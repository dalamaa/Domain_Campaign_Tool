from datetime import date, datetime, timedelta

import pytest

from app.models.models import (
    ActionType,
    Campaign,
    CampaignEmailBlock,
    CampaignHistory,
    CampaignStatus,
    Domain,
    EmailAccount,
    HistoricalDomain,
    db,
)
from app.services.bulk_import_persistence_service import persist_ready_import
from app.services.expiry_service import ExpiryDateWarningRequired


TODAY = date(2026, 10, 4)


def patch_business_today(monkeypatch):
    monkeypatch.setattr("app.routes.api.get_business_today", lambda: TODAY)
    monkeypatch.setattr("app.services.expiry_service.get_business_today", lambda: TODAY)
    monkeypatch.setattr("app.services.expired_historical_service.get_business_today", lambda: TODAY)


def csrf_headers(client):
    token = client.get("/api/expired-historical").get_json()["csrf_token"]
    return {"X-CSRF-Token": token}


def expired_deletion_fingerprint(client, domain_id):
    rows = client.get("/api/expired-historical").get_json()["expired"]
    return next(row["deletion_fingerprint"] for row in rows if row["domain_id"] == domain_id)


def historical_deletion_fingerprint(client, historical_id):
    rows = client.get("/api/expired-historical").get_json()["historical"]
    return next(row["deletion_fingerprint"] for row in rows if row["id"] == historical_id)


def add_domain(
    name,
    expiry_date,
    *,
    status="AVAILABLE",
    campaign_status=CampaignStatus.DORMANT,
    sequence=0,
    price=0,
    last_contact_date=None,
):
    domain = Domain(domain_name=name, expiry_date=expiry_date, status=status)
    db.session.add(domain)
    db.session.flush()
    campaign = Campaign(
        domain_id=domain.id,
        status=campaign_status,
        start_date=date(2026, 9, 1),
        last_contact_date=last_contact_date,
        current_price=price,
        current_sequence=sequence,
    )
    db.session.add(campaign)
    db.session.flush()
    return domain, campaign


def test_add_future_today_and_past_expiry_warning_workflow(client, app, monkeypatch):
    patch_business_today(monkeypatch)

    future = client.post("/api/domains", json={
        "domain": "future.example.com",
        "expiry": "2026-10-05",
    })
    assert future.status_code == 200

    today = client.post("/api/domains", json={
        "domain": "today.example.com",
        "expiry": "2026-10-04",
    })
    assert today.status_code == 409
    assert today.get_json()["code"] == "EXPIRY_DATE_WARNING"
    assert today.get_json()["warning"]["business_today"] == TODAY.isoformat()

    past = client.post("/api/domains", json={
        "domain": "past.example.com",
        "expiry": "2026-10-03",
        "expiry_warning_confirmed": True,
    })
    assert past.status_code == 200

    with app.app_context():
        assert Domain.query.filter_by(domain_name="today.example.com").count() == 0
        assert Domain.query.filter_by(domain_name="past.example.com").one().expiry_date == date(2026, 10, 3)


def test_edit_and_bulk_edit_require_expiry_warning_confirmation(client, app, monkeypatch):
    patch_business_today(monkeypatch)
    with app.app_context():
        domain, campaign = add_domain("edit-warning.example.com", TODAY + timedelta(days=30))
        db.session.commit()
        domain_id = domain.id

    edit = client.put(f"/api/domains/{domain_id}", json={"expiry": "2026-10-03"})
    assert edit.status_code == 409
    assert edit.get_json()["code"] == "EXPIRY_DATE_WARNING"
    edit_confirmed = client.put(
        f"/api/domains/{domain_id}",
        json={"expiry": "2026-10-03", "expiry_warning_confirmed": True},
    )
    assert edit_confirmed.status_code == 200

    bulk = client.post(
        "/api/domains/bulk-edit",
        json={"ids": [domain_id], "updates": {"expiry": "2026-10-02"}},
    )
    assert bulk.status_code == 409
    assert bulk.get_json()["code"] == "EXPIRY_DATE_WARNING"
    bulk_confirmed = client.post(
        "/api/domains/bulk-edit",
        json={
            "ids": [domain_id],
            "updates": {"expiry": "2026-10-02"},
            "expiry_warning_confirmed": True,
        },
    )
    assert bulk_confirmed.status_code == 200


def test_correcting_expired_never_worked_domain_restores_dormant_operational_state(
    client, app, monkeypatch
):
    patch_business_today(monkeypatch)
    with app.app_context():
        domain, campaign = add_domain("restore-new.example.com", TODAY - timedelta(days=1))
        db.session.commit()
        domain_id = domain.id
        campaign_id = campaign.id

    response = client.put(
        f"/api/expired-historical/domains/{domain_id}",
        json={"expiry_date": "2026-12-31"},
        headers=csrf_headers(client),
    )
    assert response.status_code == 200
    assert response.get_json()["restored"] is True

    operational = client.get("/api/domains").get_json()
    assert any(row["id"] == domain_id for row in operational)
    with app.app_context():
        restored = db.session.get(Domain, domain_id)
        restored_campaign = db.session.get(Campaign, campaign_id)
        assert restored.status == "AVAILABLE"
        assert restored_campaign.status == CampaignStatus.DORMANT
        assert restored_campaign.current_sequence == 0
        assert CampaignHistory.query.count() == 0


def test_renewing_expired_domain_preserves_campaign_history_and_status(client, app, monkeypatch):
    patch_business_today(monkeypatch)
    with app.app_context():
        domain, campaign = add_domain(
            "renew-history.example.com",
            TODAY - timedelta(days=10),
            status="EXPIRED",
            campaign_status=CampaignStatus.RESTING,
            sequence=2,
            price=250,
            last_contact_date=TODAY - timedelta(days=12),
        )
        history = CampaignHistory(
            campaign_id=campaign.id,
            sequence=1,
            action_type=ActionType.FIRST_OUTREACH,
            action_date=datetime(2026, 9, 1),
            price_after=300,
        )
        db.session.add(history)
        db.session.commit()
        domain_id, campaign_id, history_id = domain.id, campaign.id, history.id

    response = client.put(
        f"/api/expired-historical/domains/{domain_id}",
        json={"expiry_date": "2027-01-01"},
        headers=csrf_headers(client),
    )
    assert response.status_code == 200
    with app.app_context():
        renewed = db.session.get(Domain, domain_id)
        campaign_after = db.session.get(Campaign, campaign_id)
        assert renewed.status == "AVAILABLE"
        assert campaign_after.status == CampaignStatus.RESTING
        assert campaign_after.current_sequence == 2
        assert campaign_after.current_price == 250
        assert campaign_after.last_contact_date == TODAY - timedelta(days=12)
        assert db.session.get(CampaignHistory, history_id) is not None
        preserved_history = db.session.get(CampaignHistory, history_id)
        assert preserved_history.sequence == 1
        assert preserved_history.price_after == 300


def test_expired_delete_requires_confirmation_and_preserves_unrelated_records(
    client, app, monkeypatch
):
    patch_business_today(monkeypatch)
    with app.app_context():
        target, target_campaign = add_domain("mistaken-expired.example.com", TODAY - timedelta(days=1))
        other, other_campaign = add_domain("keep.example.com", TODAY + timedelta(days=30))
        db.session.commit()
        target_id, target_campaign_id = target.id, target_campaign.id
        other_id, other_campaign_id = other.id, other_campaign.id

    missing = client.delete(
        f"/api/expired-historical/domains/{target_id}",
        json={"confirmation": "WRONG"},
        headers=csrf_headers(client),
    )
    assert missing.status_code == 400

    deleted = client.delete(
        f"/api/expired-historical/domains/{target_id}",
        json={
            "confirmation": "DELETE DOMAIN",
            "expected_deletion_fingerprint": expired_deletion_fingerprint(client, target_id),
        },
        headers=csrf_headers(client),
    )
    assert deleted.status_code == 200
    with app.app_context():
        assert db.session.get(Domain, target_id) is None
        assert db.session.get(Campaign, target_campaign_id) is None
        assert db.session.get(Domain, other_id) is not None
        assert db.session.get(Campaign, other_campaign_id) is not None


def test_meaningful_expired_delete_requires_exact_domain_name(client, app, monkeypatch):
    patch_business_today(monkeypatch)
    with app.app_context():
        domain, campaign = add_domain(
            "worked-expired.example.com",
            TODAY - timedelta(days=20),
            campaign_status=CampaignStatus.ACTIVE,
            sequence=1,
            price=300,
        )
        db.session.add(CampaignHistory(
            campaign_id=campaign.id,
            sequence=1,
            action_type=ActionType.FIRST_OUTREACH,
            action_date=datetime(2026, 9, 1),
            price_after=300,
        ))
        db.session.commit()
        domain_id = domain.id

    for typed_name in (None, "wrong.example.com"):
        response = client.delete(
            f"/api/expired-historical/domains/{domain_id}",
            json={
                "confirmation": "DELETE DOMAIN",
                "typed_domain_name": typed_name,
                "expected_deletion_fingerprint": expired_deletion_fingerprint(client, domain_id),
            },
            headers=csrf_headers(client),
        )
        assert response.status_code == 400

    deleted = client.delete(
        f"/api/expired-historical/domains/{domain_id}",
        json={
            "confirmation": "DELETE DOMAIN",
            "typed_domain_name": "worked-expired.example.com",
            "expected_deletion_fingerprint": expired_deletion_fingerprint(client, domain_id),
        },
        headers=csrf_headers(client),
    )
    assert deleted.status_code == 200


def test_historical_edit_and_delete_are_snapshot_only_and_require_confirmation(client, app):
    with app.app_context():
        historical = HistoricalDomain(
            domain_name="historical-only.example.com",
            expiry_date=date(2025, 1, 1),
        )
        other = HistoricalDomain(domain_name="keep-historical.example.com")
        db.session.add_all([historical, other])
        db.session.commit()
        historical_id, other_id = historical.id, other.id

    edited = client.put(
        f"/api/expired-historical/historical/{historical_id}",
        json={"expiry_date": "2026-01-01"},
        headers=csrf_headers(client),
    )
    assert edited.status_code == 200

    cancelled = client.delete(
        f"/api/expired-historical/historical/{historical_id}",
        json={
            "confirmation": "WRONG",
            "expected_deletion_fingerprint": historical_deletion_fingerprint(client, historical_id),
        },
        headers=csrf_headers(client),
    )
    assert cancelled.status_code == 400

    deleted = client.delete(
        f"/api/expired-historical/historical/{historical_id}",
        json={
            "confirmation": "DELETE HISTORICAL RECORD",
            "expected_deletion_fingerprint": historical_deletion_fingerprint(client, historical_id),
        },
        headers=csrf_headers(client),
    )
    assert deleted.status_code == 200
    with app.app_context():
        assert db.session.get(HistoricalDomain, historical_id) is None
        assert db.session.get(HistoricalDomain, other_id) is not None


def test_historical_snapshot_delete_does_not_touch_matching_operational_records(
    client, app
):
    with app.app_context():
        account = EmailAccount(code="H01", group="H", profile_order=1, enabled=True)
        operational, campaign = add_domain(
            "same-name.example.com",
            TODAY + timedelta(days=30),
            campaign_status=CampaignStatus.ACTIVE,
            sequence=1,
            price=200,
        )
        historical = HistoricalDomain(
            domain_name="same-name.example.com",
            expiry_date=TODAY - timedelta(days=60),
        )
        db.session.add_all([account, historical])
        db.session.commit()
        operational_id, campaign_id = operational.id, campaign.id
        historical_id = historical.id

    response = client.delete(
        f"/api/expired-historical/historical/{historical_id}",
        json={
            "confirmation": "DELETE HISTORICAL RECORD",
            "expected_deletion_fingerprint": historical_deletion_fingerprint(client, historical_id),
        },
        headers=csrf_headers(client),
    )
    assert response.status_code == 200
    with app.app_context():
        assert db.session.get(HistoricalDomain, historical_id) is None
        assert db.session.get(Domain, operational_id) is not None
        assert db.session.get(Campaign, campaign_id) is not None
        assert db.session.get(EmailAccount, "H01") is not None


def test_expired_delete_only_removes_owned_records_and_preserves_unrelated_data(
    client, app, monkeypatch
):
    patch_business_today(monkeypatch)
    with app.app_context():
        account = EmailAccount(code="D01", group="D", profile_order=1, enabled=True)
        target, target_campaign = add_domain(
            "owned-expired.example.com",
            TODAY - timedelta(days=30),
            campaign_status=CampaignStatus.ACTIVE,
            sequence=1,
            price=300,
        )
        db.session.add(account)
        db.session.flush()
        db.session.add(CampaignEmailBlock(campaign_id=target_campaign.id, email_code="D01"))
        db.session.add(CampaignHistory(
            campaign_id=target_campaign.id,
            sequence=1,
            action_type=ActionType.FIRST_OUTREACH,
            action_date=datetime(2026, 9, 1),
        ))
        unrelated, unrelated_campaign = add_domain(
            "unrelated-expired.example.com",
            TODAY - timedelta(days=31),
        )
        historical = HistoricalDomain(
            domain_name="unrelated-history.example.com",
            expiry_date=TODAY - timedelta(days=90),
        )
        db.session.add(historical)
        db.session.commit()
        target_id, target_campaign_id = target.id, target_campaign.id
        unrelated_id, unrelated_campaign_id = unrelated.id, unrelated_campaign.id
        historical_id = historical.id

    response = client.delete(
        f"/api/expired-historical/domains/{target_id}",
        json={
            "confirmation": "DELETE DOMAIN",
            "typed_domain_name": "owned-expired.example.com",
            "expected_deletion_fingerprint": expired_deletion_fingerprint(client, target_id),
        },
        headers=csrf_headers(client),
    )
    assert response.status_code == 200
    with app.app_context():
        assert db.session.get(Domain, target_id) is None
        assert db.session.get(Campaign, target_campaign_id) is None
        assert db.session.get(Domain, unrelated_id) is not None
        assert db.session.get(Campaign, unrelated_campaign_id) is not None
        assert db.session.get(HistoricalDomain, historical_id) is not None
        assert db.session.get(EmailAccount, "D01") is not None


def test_deletion_rejects_stale_domain_association_confirmation(client, app, monkeypatch):
    patch_business_today(monkeypatch)
    with app.app_context():
        domain, campaign = add_domain("stale-expired.example.com", TODAY - timedelta(days=5))
        db.session.commit()
        domain_id, campaign_id = domain.id, campaign.id

    stale_fingerprint = expired_deletion_fingerprint(client, domain_id)
    with app.app_context():
        db.session.add(CampaignHistory(
            campaign_id=campaign_id,
            sequence=1,
            action_type=ActionType.FIRST_OUTREACH,
            action_date=datetime(2026, 9, 1),
        ))
        db.session.commit()

    response = client.delete(
        f"/api/expired-historical/domains/{domain_id}",
        json={
            "confirmation": "DELETE DOMAIN",
            "expected_deletion_fingerprint": stale_fingerprint,
        },
        headers=csrf_headers(client),
    )
    assert response.status_code == 409
    assert "stale" in response.get_json()["error"].lower()
    with app.app_context():
        assert db.session.get(Domain, domain_id) is not None


def test_deletion_rejects_stale_historical_snapshot_confirmation(client, app):
    with app.app_context():
        historical = HistoricalDomain(
            domain_name="stale-history.example.com",
            expiry_date=TODAY - timedelta(days=60),
        )
        db.session.add(historical)
        db.session.commit()
        historical_id = historical.id

    stale_fingerprint = historical_deletion_fingerprint(client, historical_id)
    edited = client.put(
        f"/api/expired-historical/historical/{historical_id}",
        json={"expiry_date": "2026-01-01"},
        headers=csrf_headers(client),
    )
    assert edited.status_code == 200

    response = client.delete(
        f"/api/expired-historical/historical/{historical_id}",
        json={
            "confirmation": "DELETE HISTORICAL RECORD",
            "expected_deletion_fingerprint": stale_fingerprint,
        },
        headers=csrf_headers(client),
    )
    assert response.status_code == 409
    with app.app_context():
        assert db.session.get(HistoricalDomain, historical_id) is not None


def test_new_management_mutations_require_csrf_token(client, app, monkeypatch):
    patch_business_today(monkeypatch)
    with app.app_context():
        domain, campaign = add_domain("csrf-expired.example.com", TODAY - timedelta(days=1))
        historical = HistoricalDomain(domain_name="csrf-history.example.com")
        db.session.add(historical)
        db.session.commit()
        domain_id, historical_id = domain.id, historical.id

    expired_fingerprint = expired_deletion_fingerprint(client, domain_id)
    historical_fingerprint = historical_deletion_fingerprint(client, historical_id)
    requests = [
        client.put(
            f"/api/expired-historical/domains/{domain_id}",
            json={"expiry_date": "2027-01-01"},
        ),
        client.put(
            f"/api/expired-historical/historical/{historical_id}",
            json={"expiry_date": "2027-01-01"},
        ),
        client.delete(
            f"/api/expired-historical/domains/{domain_id}",
            json={
                "confirmation": "DELETE DOMAIN",
                "expected_deletion_fingerprint": expired_fingerprint,
            },
        ),
        client.delete(
            f"/api/expired-historical/historical/{historical_id}",
            json={
                "confirmation": "DELETE HISTORICAL RECORD",
                "expected_deletion_fingerprint": historical_fingerprint,
            },
        ),
    ]
    assert [response.status_code for response in requests] == [403, 403, 403, 403]
    with app.app_context():
        assert db.session.get(Domain, domain_id) is not None
        assert db.session.get(HistoricalDomain, historical_id) is not None


def test_sold_domains_cannot_be_restored_or_deleted_from_expired_workflow(
    client, app, monkeypatch
):
    patch_business_today(monkeypatch)
    with app.app_context():
        domain, campaign = add_domain(
            "sold-expired.example.com",
            TODAY - timedelta(days=2),
            status="SOLD",
            campaign_status=CampaignStatus.ACTIVE,
            sequence=1,
            price=100,
        )
        db.session.commit()
        domain_id, campaign_id = domain.id, campaign.id

    assert all(row["domain_id"] != domain_id for row in client.get("/api/expired-historical").get_json()["expired"])
    restore = client.put(
        f"/api/expired-historical/domains/{domain_id}",
        json={"expiry_date": "2027-01-01"},
        headers=csrf_headers(client),
    )
    assert restore.status_code == 409
    delete = client.delete(
        f"/api/expired-historical/domains/{domain_id}",
        json={"confirmation": "DELETE DOMAIN"},
        headers=csrf_headers(client),
    )
    assert delete.status_code == 409
    with app.app_context():
        assert db.session.get(Domain, domain_id).status == "SOLD"
        assert db.session.get(Campaign, campaign_id) is not None


def test_import_requires_expiry_warning_confirmation_before_persistence(app):
    record = {
        "domain": "import-past.example.com",
        "mapping_classification": "NEW",
        "final_eligibility": "READY_TO_IMPORT",
        "proposed_status": "DORMANT",
        "proposed_current_sequence": 0,
        "proposed_current_price": 0,
        "last_contact": None,
        "start_date": None,
        "expiry_date": "2026-10-03",
        "historical_progression": [],
        "validated_campaign_email_codes": [],
    }
    with app.app_context():
        with pytest.raises(ExpiryDateWarningRequired):
            persist_ready_import({"results": [record]})
        assert Domain.query.count() == 0
        result = persist_ready_import(
            {"results": [record]},
            expiry_warning_confirmed=True,
        )
        assert result[0]["status"] == "IMPORTED"
        assert Domain.query.count() == Campaign.query.count() == 1
