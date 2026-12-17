from datetime import datetime, time, timedelta

import pytest

from app.models.models import (
    ActionType,
    Campaign,
    CampaignEmailBlock,
    CampaignHistory,
    CampaignStatus,
    Domain,
    EmailAccount,
    HistoryEmailUsed,
    Reservation,
    ReservationEmailLink,
    ReservationStatus,
    db,
)
from app.services.time_service import get_business_today


def _csrf_headers(client):
    token = client.get("/api/csrf-token").get_json()["csrf_token"]
    return {"X-CSRF-Token": token}


def _email(code="M04"):
    account = EmailAccount.query.filter_by(code=code).first()
    if account is None:
        account = EmailAccount(
            code=code,
            group="M",
            profile_order=4,
            enabled=True,
        )
        db.session.add(account)
        db.session.flush()
    return account


def _campaign_with_history(
    name="inline.example",
    *,
    sequence=1,
    price=350,
    history_dates=None,
    last_contact=None,
    email_code="M04",
):
    today = get_business_today()
    history_dates = history_dates or [today - timedelta(days=3)]
    last_contact = last_contact if last_contact is not None else max(history_dates)
    domain = Domain(domain_name=name, status="AVAILABLE")
    db.session.add(domain)
    db.session.flush()
    campaign = Campaign(
        domain_id=domain.id,
        status=CampaignStatus.ACTIVE,
        start_date=today - timedelta(days=10),
        last_contact_date=last_contact,
        current_price=price,
        current_sequence=sequence,
    )
    db.session.add(campaign)
    db.session.flush()
    _email(email_code)
    for history_sequence, action_date in enumerate(history_dates, start=1):
        history = CampaignHistory(
            campaign_id=campaign.id,
            sequence=history_sequence,
            action_type=(
                ActionType.FIRST_OUTREACH
                if history_sequence == 1
                else ActionType.FOLLOW_UP
            ),
            action_date=datetime.combine(action_date, time.min),
            price_before=0 if history_sequence == 1 else price,
            price_after=price,
            sequence_before=history_sequence - 1,
            sequence_after=history_sequence,
        )
        db.session.add(history)
        db.session.flush()
        db.session.add(HistoryEmailUsed(history_id=history.id, email_code=email_code))
    db.session.commit()
    return campaign


def _reserve(campaign, email_code="M04", *, with_link=True):
    reservation = Reservation(
        campaign_id=campaign.id,
        date=get_business_today(),
        status=ReservationStatus.RESERVED,
    )
    db.session.add(reservation)
    db.session.commit()
    if with_link:
        db.session.add(
            ReservationEmailLink(
                reservation_id=reservation.id,
                email_code=email_code,
            )
        )
    db.session.commit()
    return reservation


def _preview(client, rows):
    # The browser loads Today Board first; that read synchronizes visible board
    # entries before an activity preview is submitted.
    board_response = client.get("/api/dashboard/todays-campaigns")
    assert board_response.status_code == 200
    return client.post(
        "/api/dashboard/todays-campaigns/activity/preview",
        json={"rows": rows},
        headers=_csrf_headers(client),
    )


def _confirm(client, token):
    return client.post(
        "/api/dashboard/todays-campaigns/activity",
        json={"preview_token": token},
        headers=_csrf_headers(client),
    )


def test_inline_activity_mutations_require_csrf(client):
    response = client.post(
        "/api/dashboard/todays-campaigns/activity/preview",
        json={"rows": []},
    )
    assert response.status_code == 403


def test_inline_first_follow_up_uses_shared_write_path_and_reservation_email(client, app):
    campaign = _campaign_with_history()
    reservation = _reserve(campaign)

    preview = _preview(client, [{
        "campaign_id": campaign.id,
        "price": "350",
        "action_date": get_business_today().isoformat(),
    }])

    assert preview.status_code == 200
    body = preview.get_json()
    assert body["can_update"] is True
    assert body["rows"][0]["action_short_label"] == "FFU"
    assert body["rows"][0]["sequence_after"] == 2

    response = _confirm(client, body["preview_token"])

    assert response.status_code == 200
    with app.app_context():
        updated = db.session.get(Campaign, campaign.id)
        history = CampaignHistory.query.filter_by(campaign_id=campaign.id).order_by(
            CampaignHistory.sequence
        ).all()
        current_reservation = db.session.get(type(reservation), reservation.id)
        assert len(history) == 2
        assert history[-1].action_type == ActionType.FIRST_FOLLOW_UP
        assert history[-1].price_before == 350
        assert history[-1].price_after == 350
        assert history[-1].sequence_after == 2
        assert history[-1].action_date.date() == get_business_today()
        assert updated.current_sequence == 2
        assert updated.last_contact_date == get_business_today()
        assert current_reservation.status == ReservationStatus.RESERVED
        assert [item.email_code for item in history[-1].history_email_used] == ["M04"]
        assert CampaignEmailBlock.query.filter_by(campaign_id=campaign.id).count() == 0


def test_price_reduction_inference_and_campaign_block_fallback(client, app):
    campaign = _campaign_with_history(email_code="M05")
    _reserve(campaign, email_code="M05", with_link=False)
    db.session.add(CampaignEmailBlock(campaign_id=campaign.id, email_code="M05"))
    db.session.commit()

    preview = _preview(client, [{
        "campaign_id": campaign.id,
        "price": "300",
        "action_date": get_business_today().isoformat(),
    }])
    body = preview.get_json()
    assert body["can_update"] is True
    assert body["rows"][0]["action_short_label"] == "PR"

    assert _confirm(client, body["preview_token"]).status_code == 200
    with app.app_context():
        history = CampaignHistory.query.filter_by(
            campaign_id=campaign.id,
            sequence=2,
        ).one()
        assert history.action_type == ActionType.PRICE_REDUCTION
        assert history.price_before == 350
        assert history.price_after == 300
        assert [item.email_code for item in history.history_email_used] == ["M05"]
        assert CampaignEmailBlock.query.filter_by(campaign_id=campaign.id).count() == 1


@pytest.mark.parametrize(
    ("price", "action_date", "expected_error"),
    [
        ("", "2026-01-01", "New price is required"),
        ("0", "2026-01-01", "positive whole number"),
        ("100.5", "2026-01-01", "positive whole number"),
        ("400", None, "higher than the current price"),
        ("350", "", "Action date is required"),
    ],
)
def test_inline_activity_requires_explicit_valid_price_and_date(
    client,
    app,
    price,
    action_date,
    expected_error,
):
    campaign = _campaign_with_history()
    _reserve(campaign)
    response = _preview(client, [{
        "campaign_id": campaign.id,
        "price": price,
        "action_date": (
            get_business_today().isoformat()
            if action_date is None
            else action_date
        ),
    }])

    assert response.status_code == 200
    body = response.get_json()
    assert body["can_update"] is False
    assert expected_error in " ".join(body["rows"][0]["errors"])
    with app.app_context():
        assert CampaignHistory.query.filter_by(campaign_id=campaign.id).count() == 1


def test_inline_activity_excludes_untouched_rows_and_rejects_s0(client, app):
    dormant_domain = Domain(domain_name="not-started.example")
    db.session.add(dormant_domain)
    db.session.flush()
    dormant = Campaign(
        domain_id=dormant_domain.id,
        status=CampaignStatus.DORMANT,
        start_date=None,
        current_price=0,
        current_sequence=0,
    )
    db.session.add(dormant)
    db.session.commit()
    _reserve(dormant)

    untouched = _preview(client, [{"campaign_id": dormant.id, "price": "", "action_date": ""}])
    assert untouched.get_json()["rows"] == []
    assert untouched.get_json()["can_update"] is False

    incomplete = _preview(client, [{
        "campaign_id": dormant.id,
        "price": "100",
        "action_date": get_business_today().isoformat(),
    }])
    assert incomplete.get_json()["can_update"] is False
    assert "First Outreach" in " ".join(incomplete.get_json()["rows"][0]["errors"])


def test_inline_activity_date_bounds_allow_same_day_and_valid_backdate(client, app):
    today = get_business_today()
    campaign = _campaign_with_history(
        history_dates=[today - timedelta(days=10), today - timedelta(days=5)],
        sequence=2,
        last_contact=today - timedelta(days=5),
    )
    _reserve(campaign)

    valid = _preview(client, [{
        "campaign_id": campaign.id,
        "price": "350",
        "action_date": (today - timedelta(days=3)).isoformat(),
    }])
    assert valid.get_json()["can_update"] is True
    assert _confirm(client, valid.get_json()["preview_token"]).status_code == 200

    with app.app_context():
        updated = db.session.get(Campaign, campaign.id)
        assert updated.last_contact_date == today - timedelta(days=3)


@pytest.mark.parametrize("invalid_date", [
    lambda today: today - timedelta(days=6),
    lambda today: today + timedelta(days=1),
])
def test_inline_activity_rejects_dates_before_latest_contact_or_in_future(
    client,
    invalid_date,
):
    today = get_business_today()
    campaign = _campaign_with_history()
    _reserve(campaign)
    response = _preview(client, [{
        "campaign_id": campaign.id,
        "price": "350",
        "action_date": invalid_date(today).isoformat(),
    }])

    body = response.get_json()
    assert body["can_update"] is False
    assert body["rows"][0]["errors"]


def test_invalid_reservation_email_does_not_fall_back_to_history(client, app):
    campaign = _campaign_with_history()
    reservation = _reserve(campaign, with_link=False)
    db.session.add(
        ReservationEmailLink(reservation_id=reservation.id, email_code="M99")
    )
    db.session.commit()

    response = _preview(client, [{
        "campaign_id": campaign.id,
        "price": "350",
        "action_date": get_business_today().isoformat(),
    }])

    body = response.get_json()
    assert body["can_update"] is False
    assert "invalid email allocation" in " ".join(body["rows"][0]["errors"])


def test_repeated_inline_confirmation_is_stale_and_creates_no_duplicate(client, app):
    campaign = _campaign_with_history()
    _reserve(campaign)
    payload = [{
        "campaign_id": campaign.id,
        "price": "350",
        "action_date": get_business_today().isoformat(),
    }]
    preview = _preview(client, payload).get_json()

    first = _confirm(client, preview["preview_token"])
    second = _confirm(client, preview["preview_token"])

    assert first.status_code == 200
    assert second.status_code == 409
    with app.app_context():
        assert CampaignHistory.query.filter_by(campaign_id=campaign.id).count() == 2


def test_bulk_confirmation_is_atomic_when_one_row_becomes_stale(client, app):
    first = _campaign_with_history(name="first-bulk.example")
    second = _campaign_with_history(name="second-bulk.example", email_code="M05")
    _reserve(first)
    _reserve(second, email_code="M05")
    today = get_business_today().isoformat()
    preview = _preview(client, [
        {"campaign_id": first.id, "price": "350", "action_date": today},
        {"campaign_id": second.id, "price": "350", "action_date": today},
    ]).get_json()
    assert preview["can_update"] is True

    external_update = client.post(
        f"/api/campaigns/{second.id}/actions",
        json={
            "action_type": "FOLLOW_UP",
            "action_date": today,
            "email_codes": [],
        },
    )
    assert external_update.status_code == 201

    response = _confirm(client, preview["preview_token"])

    assert response.status_code == 409
    with app.app_context():
        assert CampaignHistory.query.filter_by(campaign_id=first.id).count() == 1
        assert CampaignHistory.query.filter_by(campaign_id=second.id).count() == 2
