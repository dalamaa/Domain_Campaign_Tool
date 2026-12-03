"""Expired-domain retention and lightweight historical archival rules."""

import hashlib
import json
from datetime import date, datetime, timedelta

from sqlalchemy import func, select

from app.models.models import (
    Campaign,
    CampaignEmailBlock,
    CampaignHistory,
    CampaignStatus,
    Domain,
    HistoricalDomain,
    HistoryEmailUsed,
    Reservation,
    ReservationEmailLink,
    TodayBoardEntry,
    Setting,
    db,
)
from app.services.campaign_email_service import resolve_operational_email_codes
from app.services.expiry_service import select_latest_campaign
from app.services.settings_service import get_setting
from app.services.time_service import get_business_today


EXPIRED_DOMAIN_RETENTION_SETTING = "EXPIRED_DOMAIN_RETENTION_DAYS"
EXPIRED_DOMAIN_RETENTION_DEFAULT_DAYS = 60
EXPIRED_DOMAIN_AUTO_ARCHIVE_SETTING = "EXPIRED_DOMAIN_AUTO_ARCHIVE_DAYS"
EXPIRED_DOMAIN_AUTO_ARCHIVE_DEFAULT_DAYS = 90
MAX_EXPIRED_DOMAIN_RETENTION_DAYS = 3650


class ExpiredHistoricalError(Exception):
    """Base class for expected Expired / Historical failures."""


class ExpiredHistoricalValidationError(ExpiredHistoricalError):
    def __init__(self, message, *, stale_domain_ids=None):
        super().__init__(message)
        self.stale_domain_ids = stale_domain_ids or []


class ExpiredHistoricalNotFoundError(ExpiredHistoricalError):
    """Raised when a requested expired or historical record is missing."""


class ExpiredHistoricalConflictError(ExpiredHistoricalError):
    """Raised when a lifecycle rule prevents an expired/historical mutation."""


DELETE_CONFIRMATION_REQUIRED = "DELETE DOMAIN"
HISTORICAL_DELETE_CONFIRMATION_REQUIRED = "DELETE HISTORICAL RECORD"


def validate_expired_domain_retention_days(value):
    if type(value) is not int:
        raise ValueError("Expired Domain Retention must be an integer.")
    if value < 0:
        raise ValueError("Expired Domain Retention cannot be negative.")
    if value > MAX_EXPIRED_DOMAIN_RETENTION_DAYS:
        raise ValueError(
            f"Expired Domain Retention cannot exceed {MAX_EXPIRED_DOMAIN_RETENTION_DAYS} days."
        )
    return value


def get_expired_domain_retention_days():
    stored = get_setting(EXPIRED_DOMAIN_RETENTION_SETTING, None)
    if stored is None:
        return EXPIRED_DOMAIN_RETENTION_DEFAULT_DAYS
    try:
        value = int(stored)
    except (TypeError, ValueError) as exc:
        raise ValueError("Stored Expired Domain Retention is invalid.") from exc
    return validate_expired_domain_retention_days(value)


def validate_expired_domain_auto_archive_days(value, *, retention_days=None):
    if type(value) is not int:
        raise ValueError("Automatic Expired Domain Archival must be an integer.")
    if value > MAX_EXPIRED_DOMAIN_RETENTION_DAYS:
        raise ValueError(
            f"Automatic Expired Domain Archival cannot exceed {MAX_EXPIRED_DOMAIN_RETENTION_DAYS} days."
        )
    if retention_days is None:
        retention_days = get_expired_domain_retention_days()
    retention_days = validate_expired_domain_retention_days(retention_days)
    if value <= retention_days:
        raise ValueError(
            "Automatic Expired Domain Archival must be greater than manual retention."
        )
    return value


def get_expired_domain_auto_archive_days(*, retention_days=None):
    stored = get_setting(EXPIRED_DOMAIN_AUTO_ARCHIVE_SETTING, None)
    try:
        value = (
            EXPIRED_DOMAIN_AUTO_ARCHIVE_DEFAULT_DAYS
            if stored is None else int(stored)
        )
        return validate_expired_domain_auto_archive_days(
            value,
            retention_days=retention_days,
        )
    except (TypeError, ValueError) as exc:
        raise ValueError("Stored Automatic Expired Domain Archival is invalid.") from exc


def get_expired_domain_settings():
    retention_days = get_expired_domain_retention_days()
    return {
        "expired_domain_retention_days": retention_days,
        "expired_domain_auto_archive_days": get_expired_domain_auto_archive_days(
            retention_days=retention_days,
        ),
    }


def update_expired_domain_settings(*, retention_days=None, auto_archive_days=None):
    current_retention = get_expired_domain_retention_days()
    current_auto = get_expired_domain_auto_archive_days(
        retention_days=current_retention,
    )
    next_retention = (
        current_retention if retention_days is None
        else validate_expired_domain_retention_days(retention_days)
    )
    next_auto = (
        current_auto if auto_archive_days is None else auto_archive_days
    )
    validate_expired_domain_auto_archive_days(
        next_auto,
        retention_days=next_retention,
    )

    try:
        if retention_days is not None:
            setting = Setting.query.filter_by(key=EXPIRED_DOMAIN_RETENTION_SETTING).first()
            if setting is None:
                db.session.add(Setting(
                    key=EXPIRED_DOMAIN_RETENTION_SETTING,
                    value=str(next_retention),
                ))
            else:
                setting.value = str(next_retention)
        if auto_archive_days is not None:
            setting = Setting.query.filter_by(key=EXPIRED_DOMAIN_AUTO_ARCHIVE_SETTING).first()
            if setting is None:
                db.session.add(Setting(
                    key=EXPIRED_DOMAIN_AUTO_ARCHIVE_SETTING,
                    value=str(next_auto),
                ))
            else:
                setting.value = str(next_auto)
        db.session.commit()
    except Exception:
        db.session.rollback()
        raise
    return get_expired_domain_settings()


def update_expired_domain_retention_days(value):
    return update_expired_domain_settings(retention_days=value)[
        "expired_domain_retention_days"
    ]


def update_expired_domain_auto_archive_days(value):
    return update_expired_domain_settings(auto_archive_days=value)[
        "expired_domain_auto_archive_days"
    ]


def historical_eligibility_date(expiry_date, retention_days):
    if expiry_date is None:
        return None
    if not isinstance(expiry_date, date):
        raise TypeError("expiry_date must be a date.")
    retention_days = validate_expired_domain_retention_days(retention_days)
    return expiry_date + timedelta(days=retention_days)


def is_expired_domain(domain, *, business_today=None):
    """Return whether a domain should leave operational work views."""
    today = business_today or get_business_today()
    status = str(domain.status or "").upper()
    return status == "EXPIRED" or (
        domain.expiry_date is not None and domain.expiry_date < today
    )


def is_historical_eligible(domain, *, business_today=None, retention_days=None):
    today = business_today or get_business_today()
    retention_days = (
        get_expired_domain_retention_days()
        if retention_days is None else validate_expired_domain_retention_days(retention_days)
    )
    eligible_on = historical_eligibility_date(domain.expiry_date, retention_days)
    return (
        is_expired_domain(domain, business_today=today)
        and eligible_on is not None
        and today >= eligible_on
    )


def is_auto_archive_eligible(domain, *, business_today=None, auto_archive_days=None):
    today = business_today or get_business_today()
    auto_archive_days = (
        get_expired_domain_auto_archive_days()
        if auto_archive_days is None else validate_expired_domain_auto_archive_days(
            auto_archive_days
        )
    )
    eligible_on = historical_eligibility_date(domain.expiry_date, auto_archive_days)
    return (
        is_expired_domain(domain, business_today=today)
        and eligible_on is not None
        and today >= eligible_on
    )


def _latest_campaign_values(domain):
    campaign = select_latest_campaign(domain.campaigns)
    if campaign is None:
        return {
            "campaign_id": None,
            "last_contact_date": None,
            "sequence": None,
            "last_price": None,
            "last_email_used": None,
        }
    latest_history = CampaignHistory.query.filter_by(
        campaign_id=campaign.id
    ).order_by(
        CampaignHistory.sequence.desc(), CampaignHistory.id.desc()
    ).first()
    email_codes = resolve_operational_email_codes(campaign, latest_history)["codes"]
    return {
        "campaign_id": campaign.id,
        "last_contact_date": campaign.last_contact_date,
        "sequence": campaign.current_sequence,
        "last_price": campaign.current_price,
        "last_email_used": ", ".join(email_codes) or None,
    }


def _campaign_management_summary(domain):
    """Describe deletion scope without changing the domain lifecycle."""
    campaigns = list(domain.campaigns or [])
    campaign_ids = [campaign.id for campaign in campaigns]
    history_count = (
        CampaignHistory.query.filter(CampaignHistory.campaign_id.in_(campaign_ids)).count()
        if campaign_ids else 0
    )
    block_count = (
        CampaignEmailBlock.query.filter(CampaignEmailBlock.campaign_id.in_(campaign_ids)).count()
        if campaign_ids else 0
    )
    reservation_count = (
        Reservation.query.filter(Reservation.campaign_id.in_(campaign_ids)).count()
        if campaign_ids else 0
    )
    board_count = (
        TodayBoardEntry.query.filter(TodayBoardEntry.campaign_id.in_(campaign_ids)).count()
        if campaign_ids else 0
    )
    meaningful_campaign_state = any(
        campaign.status != CampaignStatus.DORMANT
        or campaign.current_sequence != 0
        or campaign.current_price != 0
        or campaign.last_contact_date is not None
        for campaign in campaigns
    )
    has_meaningful_activity = bool(
        len(campaigns) > 1
        or history_count
        or block_count
        or reservation_count
        or board_count
        or meaningful_campaign_state
    )
    requires_name_confirmation = has_meaningful_activity
    if has_meaningful_activity:
        deletion_scope = (
            "This will permanently remove the domain, its campaign records, "
            "campaign history, campaign-email associations, reservations, planner "
            "entries, and their linked email-use records. "
            "Email account records and unrelated historical records are not deleted."
        )
    elif not campaigns:
        deletion_scope = (
            "This will permanently remove this domain. Email account records and "
            "unrelated historical records are not deleted. This action cannot be undone."
        )
    else:
        deletion_scope = (
            "This will permanently remove this domain and its unstarted campaign record. "
            "Email account records and unrelated historical records are not deleted. "
            "This action cannot be undone."
        )
    return {
        "campaign_count": len(campaigns),
        "history_count": history_count,
        "email_association_count": block_count,
        "reservation_count": reservation_count,
        "planner_entry_count": board_count,
        "has_meaningful_activity": has_meaningful_activity,
        "requires_name_confirmation": requires_name_confirmation,
        "deletion_scope": deletion_scope,
        "delete_eligible": str(domain.status or "").upper() != "SOLD",
        "deletion_fingerprint": _domain_deletion_fingerprint(domain),
    }


def domain_deletion_summary(domain):
    """Expose the shared deletion-scope policy to other domain endpoints."""
    return _campaign_management_summary(domain)


def _fingerprint_value(value):
    if isinstance(value, (date, datetime)):
        return value.isoformat()
    if hasattr(value, "value"):
        return value.value
    return value


def _fingerprint_row(row, fields):
    return {
        field: _fingerprint_value(getattr(row, field))
        for field in fields
    }


def _domain_deletion_fingerprint(domain):
    """Return a stable snapshot of the domain and owned campaign records."""
    campaigns = sorted(domain.campaigns or [], key=lambda campaign: campaign.id)
    campaign_ids = [campaign.id for campaign in campaigns]
    history = (
        CampaignHistory.query.filter(CampaignHistory.campaign_id.in_(campaign_ids))
        .order_by(CampaignHistory.id.asc())
        .all()
        if campaign_ids else []
    )
    history_ids = [item.id for item in history]
    email_blocks = (
        CampaignEmailBlock.query.filter(
            CampaignEmailBlock.campaign_id.in_(campaign_ids)
        ).order_by(CampaignEmailBlock.id.asc()).all()
        if campaign_ids else []
    )
    reservations = (
        Reservation.query.filter(Reservation.campaign_id.in_(campaign_ids))
        .order_by(Reservation.id.asc())
        .all()
        if campaign_ids else []
    )
    reservation_ids = [item.id for item in reservations]
    reservation_email_links = (
        ReservationEmailLink.query.filter(
            ReservationEmailLink.reservation_id.in_(reservation_ids)
        ).order_by(ReservationEmailLink.id.asc()).all()
        if reservation_ids else []
    )
    planner_entries = (
        TodayBoardEntry.query.filter(
            TodayBoardEntry.campaign_id.in_(campaign_ids)
        ).order_by(TodayBoardEntry.id.asc()).all()
        if campaign_ids else []
    )
    history_email_used = (
        HistoryEmailUsed.query.filter(
            HistoryEmailUsed.history_id.in_(history_ids)
        ).order_by(HistoryEmailUsed.id.asc()).all()
        if history_ids else []
    )
    snapshot = {
        "domain": _fingerprint_row(domain, (
            "id", "domain_name", "expiry_date", "status", "notes", "created_at",
        )),
        "campaigns": [
            _fingerprint_row(campaign, (
                "id", "domain_id", "status", "start_date", "last_contact_date",
                "current_price", "current_sequence", "rest_start_date",
                "rest_end_date", "handled_by", "last_action", "notes",
                "created_at", "updated_at",
            ))
            for campaign in campaigns
        ],
        "history": [
            _fingerprint_row(item, (
                "id", "campaign_id", "sequence", "action_type", "action_date",
                "edited_at", "price_before", "price_after", "sequence_before",
                "sequence_after", "notes",
            ))
            for item in history
        ],
        "history_email_used": [
            _fingerprint_row(item, ("id", "history_id", "email_code"))
            for item in history_email_used
        ],
        "email_blocks": [
            _fingerprint_row(item, ("id", "campaign_id", "email_code"))
            for item in email_blocks
        ],
        "reservations": [
            _fingerprint_row(item, (
                "id", "campaign_id", "date", "status", "is_override",
                "created_at", "updated_at",
            ))
            for item in reservations
        ],
        "reservation_email_links": [
            _fingerprint_row(item, ("id", "reservation_id", "email_code"))
            for item in reservation_email_links
        ],
        "planner_entries": [
            _fingerprint_row(item, (
                "id", "business_date", "campaign_id", "position", "is_done",
                "is_removed", "created_at", "updated_at",
            ))
            for item in planner_entries
        ],
    }
    encoded = json.dumps(
        snapshot,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _historical_deletion_fingerprint(record):
    snapshot = _fingerprint_row(record, (
        "id", "domain_name", "expiry_date", "last_email_used", "retired_at",
    ))
    encoded = json.dumps(
        snapshot,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _serialize_expired_domain(
    domain,
    *,
    business_today,
    retention_days,
    auto_archive_days,
):
    values = _latest_campaign_values(domain)
    eligible_on = historical_eligibility_date(domain.expiry_date, retention_days)
    days_expired = (
        max(0, (business_today - domain.expiry_date).days)
        if domain.expiry_date else None
    )
    days_remaining = (
        max(0, (eligible_on - business_today).days)
        if eligible_on else None
    )
    auto_archive_on = historical_eligibility_date(domain.expiry_date, auto_archive_days)
    days_until_auto_archive = (
        max(0, (auto_archive_on - business_today).days)
        if auto_archive_on else None
    )
    return {
        "domain_id": domain.id,
        "domain_name": domain.domain_name,
        "expiry_date": domain.expiry_date.isoformat() if domain.expiry_date else None,
        "days_expired": days_expired,
        "days_remaining_before_historical": days_remaining,
        "eligible": is_historical_eligible(
            domain,
            business_today=business_today,
            retention_days=retention_days,
        ),
        "auto_eligible": is_auto_archive_eligible(
            domain,
            business_today=business_today,
            auto_archive_days=auto_archive_days,
        ),
        "days_until_auto_archive": days_until_auto_archive,
        "auto_archive_on": auto_archive_on.isoformat() if auto_archive_on else None,
        "campaign_id": values["campaign_id"],
        "last_contact_date": (
            values["last_contact_date"].isoformat()
            if values["last_contact_date"] else None
        ),
        "sequence": values["sequence"],
        "email_used": values["last_email_used"],
        "last_price": values["last_price"],
        "status": str(domain.status or ""),
        "eligible_on": eligible_on.isoformat() if eligible_on else None,
        **_campaign_management_summary(domain),
    }


def list_expired_domains(*, search=None, business_today=None):
    today = business_today or get_business_today()
    retention_days = get_expired_domain_retention_days()
    auto_archive_days = get_expired_domain_auto_archive_days(
        retention_days=retention_days,
    )
    query = Domain.query
    if search and search.strip():
        query = query.filter(Domain.domain_name.ilike(f"%{search.strip()}%"))
    rows = [
        domain for domain in query.all()
        if str(domain.status or "").upper() != "SOLD"
        and is_expired_domain(domain, business_today=today)
    ]
    serialized = [
        _serialize_expired_domain(
            domain,
            business_today=today,
            retention_days=retention_days,
            auto_archive_days=auto_archive_days,
        )
        for domain in rows
    ]
    return sorted(
        serialized,
        key=lambda row: (
            row["days_remaining_before_historical"] is None,
            row["days_remaining_before_historical"]
            if row["days_remaining_before_historical"] is not None else 0,
            row["expiry_date"] or "",
            row["domain_name"].lower(),
            row["domain_id"],
        ),
    )


def serialize_historical_domain(record):
    return {
        "id": record.id,
        "domain_name": record.domain_name,
        "expiry_date": record.expiry_date.isoformat() if record.expiry_date else None,
        "last_email_used": record.last_email_used,
        "retired_at": record.retired_at.isoformat() if record.retired_at else None,
        "delete_eligible": True,
        "deletion_fingerprint": _historical_deletion_fingerprint(record),
        "deletion_scope": (
            "This removes only the lightweight Historical snapshot. "
            "It does not recreate or delete an operational domain or campaign. "
            "Email account records are not deleted."
        ),
    }


def list_historical_domains(*, search=None):
    query = HistoricalDomain.query
    if search and search.strip():
        query = query.filter(HistoricalDomain.domain_name.ilike(f"%{search.strip()}%"))
    return [
        serialize_historical_domain(record)
        for record in query.order_by(
            HistoricalDomain.retired_at.desc(),
            HistoricalDomain.domain_name.asc(),
            HistoricalDomain.id.asc(),
        ).all()
    ]


def list_expired_historical(*, expired_search=None, historical_search=None, business_today=None):
    today = business_today or get_business_today()
    retention_days = get_expired_domain_retention_days()
    return {
        "business_today": today.isoformat(),
        "retention_days": retention_days,
        "auto_archive_days": get_expired_domain_auto_archive_days(
            retention_days=retention_days,
        ),
        "expired": list_expired_domains(
            search=expired_search,
            business_today=today,
        ),
        "historical": list_historical_domains(search=historical_search),
    }


def _require_expired_domain(domain_id, *, business_today=None, for_update=False):
    if for_update:
        domain = db.session.execute(
            select(Domain)
            .where(Domain.id == domain_id)
            .with_for_update()
        ).scalar_one_or_none()
        if domain is not None:
            db.session.execute(
                select(Campaign)
                .where(Campaign.domain_id == domain_id)
                .with_for_update()
            ).scalars().all()
            db.session.expire(domain, ["campaigns"])
    else:
        domain = db.session.get(Domain, domain_id)
    if domain is None:
        raise ExpiredHistoricalNotFoundError("Expired domain not found.")
    if str(domain.status or "").upper() == "SOLD":
        raise ExpiredHistoricalConflictError(
            "Sold domains cannot be restored or deleted from Expired / Historical."
        )
    if not is_expired_domain(domain, business_today=business_today):
        raise ExpiredHistoricalConflictError(
            "This domain is no longer in Expired / Historical. Refresh the page and try again."
        )
    return domain


def correct_expired_domain_expiry(domain_id, expiry_date, *, business_today=None):
    """Correct an expired operational domain without restarting completed work."""
    today = business_today or get_business_today()
    if not isinstance(expiry_date, date):
        raise TypeError("expiry_date must be a date.")
    domain = _require_expired_domain(domain_id, business_today=today)
    domain.expiry_date = expiry_date

    # An explicit EXPIRED status must not prevent a corrected future/today
    # expiry from returning to the operational view.
    restored = expiry_date >= today
    if restored and str(domain.status or "").upper() == "EXPIRED":
        domain.status = "AVAILABLE"

    latest_campaign = select_latest_campaign(domain.campaigns)
    if restored and latest_campaign is not None:
        has_history = CampaignHistory.query.filter_by(
            campaign_id=latest_campaign.id
        ).count() > 0
        if (
            not has_history
            and latest_campaign.current_sequence == 0
            and latest_campaign.current_price == 0
            and latest_campaign.last_contact_date is None
        ):
            # A newly added, never-worked domain returns to the dormant state.
            latest_campaign.status = CampaignStatus.DORMANT

    try:
        db.session.commit()
    except Exception:
        db.session.rollback()
        raise
    return {
        "domain": _serialize_expired_domain(
            domain,
            business_today=today,
            retention_days=get_expired_domain_retention_days(),
            auto_archive_days=get_expired_domain_auto_archive_days(),
        ),
        "restored": restored,
    }


def correct_historical_domain_expiry(historical_id, expiry_date):
    """Correct only a lightweight historical snapshot."""
    if not isinstance(expiry_date, date):
        raise TypeError("expiry_date must be a date.")
    record = db.session.get(HistoricalDomain, historical_id)
    if record is None:
        raise ExpiredHistoricalNotFoundError("Historical domain not found.")
    record.expiry_date = expiry_date
    try:
        db.session.commit()
    except Exception:
        db.session.rollback()
        raise
    return serialize_historical_domain(record)


def delete_expired_domain(
    domain_id,
    *,
    confirmation,
    typed_domain_name=None,
    expected_deletion_fingerprint=None,
    business_today=None,
):
    """Delete one expired domain and its owned campaign records atomically."""
    if confirmation != DELETE_CONFIRMATION_REQUIRED:
        raise ExpiredHistoricalValidationError(
            "Explicit deletion confirmation is required."
        )
    today = business_today or get_business_today()
    domain = _require_expired_domain(
        domain_id,
        business_today=today,
        for_update=True,
    )
    summary = _campaign_management_summary(domain)
    if expected_deletion_fingerprint != summary["deletion_fingerprint"]:
        raise ExpiredHistoricalConflictError(
            "This deletion confirmation is stale because the domain or its "
            "campaign associations changed. Refresh Expired / Historical and try again."
        )
    if summary["requires_name_confirmation"]:
        if (typed_domain_name or "").strip().casefold() != domain.domain_name.strip().casefold():
            raise ExpiredHistoricalValidationError(
                "Type the exact domain name to confirm deletion of its campaign history."
            )
    domain_name = domain.domain_name
    try:
        db.session.delete(domain)
        db.session.flush()
        db.session.commit()
    except Exception:
        db.session.rollback()
        raise
    return {
        "domain_name": domain_name,
        "deleted_campaign_count": summary["campaign_count"],
        "had_meaningful_activity": summary["has_meaningful_activity"],
    }


def delete_historical_domain(
    historical_id,
    *,
    confirmation,
    expected_deletion_fingerprint=None,
):
    """Delete a lightweight snapshot without touching operational records."""
    if confirmation != HISTORICAL_DELETE_CONFIRMATION_REQUIRED:
        raise ExpiredHistoricalValidationError(
            "Explicit historical-record deletion confirmation is required."
        )
    record = db.session.execute(
        select(HistoricalDomain)
        .where(HistoricalDomain.id == historical_id)
        .with_for_update()
    ).scalar_one_or_none()
    if record is None:
        raise ExpiredHistoricalNotFoundError("Historical domain not found.")
    if expected_deletion_fingerprint != _historical_deletion_fingerprint(record):
        raise ExpiredHistoricalConflictError(
            "This historical deletion confirmation is stale because the snapshot "
            "changed. Refresh Expired / Historical and try again."
        )
    domain_name = record.domain_name
    try:
        db.session.delete(record)
        db.session.commit()
    except Exception:
        db.session.rollback()
        raise
    return {"domain_name": domain_name}


def _historical_snapshot(domain):
    values = _latest_campaign_values(domain)
    return {
        "domain_name": domain.domain_name.strip().lower(),
        "expiry_date": domain.expiry_date,
        "last_email_used": values["last_email_used"],
        "retired_at": datetime.utcnow(),
    }


def archive_eligible_domains(
    domain_ids=None,
    *,
    business_today=None,
    archive_after_days=None,
):
    """Archive selected eligible domains, or every eligible domain, atomically."""
    today = business_today or get_business_today()
    retention_days = get_expired_domain_retention_days()
    archive_after_days = (
        retention_days if archive_after_days is None else
        validate_expired_domain_auto_archive_days(archive_after_days)
    )

    if domain_ids is None:
        domains = Domain.query.order_by(Domain.id.asc()).all()
    else:
        if not isinstance(domain_ids, list) or not domain_ids:
            raise ExpiredHistoricalValidationError(
                "domain_ids must be a non-empty list when provided."
            )
        if any(type(domain_id) is not int or domain_id <= 0 for domain_id in domain_ids):
            raise ExpiredHistoricalValidationError(
                "domain_ids must contain positive integer IDs."
            )
        ordered_ids = list(dict.fromkeys(domain_ids))
        domains = Domain.query.filter(Domain.id.in_(ordered_ids)).all()
        found_ids = {domain.id for domain in domains}
        stale_ids = [domain_id for domain_id in ordered_ids if domain_id not in found_ids]
        if stale_ids:
            raise ExpiredHistoricalValidationError(
                "One or more selected domains no longer exist.",
                stale_domain_ids=stale_ids,
            )

    candidates = [
        domain for domain in domains
        if str(domain.status or "").upper() != "SOLD"
        and is_expired_domain(domain, business_today=today)
    ]
    ineligible = [
        domain for domain in candidates
        if not is_historical_eligible(
            domain,
            business_today=today,
            retention_days=archive_after_days,
        )
    ]
    if domain_ids is not None:
        selected_by_id = {domain.id: domain for domain in domains}
        invalid_selected = [
            selected_by_id[domain_id]
            for domain_id in dict.fromkeys(domain_ids)
            if selected_by_id[domain_id] not in candidates
            or selected_by_id[domain_id] in ineligible
        ]
        if invalid_selected:
            names = ", ".join(domain.domain_name for domain in invalid_selected)
            raise ExpiredHistoricalValidationError(
                f"These domains are not eligible for Historical: {names}."
            )
    else:
        candidates = [domain for domain in candidates if domain not in ineligible]

    if not candidates:
        return {"archived_count": 0, "domains": []}

    try:
        snapshots = [_historical_snapshot(domain) for domain in candidates]
        archived_names = []
        for snapshot, domain in zip(snapshots, candidates):
            historical = HistoricalDomain.query.filter(
                func.lower(HistoricalDomain.domain_name) == snapshot["domain_name"]
            ).first()
            if historical is None:
                historical = HistoricalDomain(**snapshot)
                db.session.add(historical)
            else:
                historical.expiry_date = snapshot["expiry_date"]
                historical.last_email_used = snapshot["last_email_used"]
                historical.retired_at = snapshot["retired_at"]
            archived_names.append(domain.domain_name)
        db.session.flush()
        for domain in candidates:
            db.session.delete(domain)
        db.session.commit()
    except Exception:
        db.session.rollback()
        raise

    return {"archived_count": len(archived_names), "domains": archived_names}


def archive_auto_eligible_domains(*, business_today=None):
    """Archive all domains that have reached the automatic threshold."""
    auto_archive_days = get_expired_domain_auto_archive_days()
    return archive_eligible_domains(
        business_today=business_today,
        archive_after_days=auto_archive_days,
    )
