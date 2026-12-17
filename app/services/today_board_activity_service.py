"""Validated inline activity recording for the Today Board.

The Today Board is a work queue, not a second campaign-history system.  This
module only validates the board-specific request and delegates every write to
``record_campaign_action``.
"""

from collections import Counter
from datetime import date, datetime, time

from flask import current_app
from itsdangerous import BadSignature, URLSafeTimedSerializer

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
    TodayBoardEntry,
    db,
)
from app.services.campaign_service import (
    infer_follow_up_action_type,
    record_campaign_action,
)
from app.services.expired_historical_service import is_expired_domain
from app.services.time_service import get_business_today


TODAY_BOARD_ACTIVITY_TOKEN_MAX_AGE_SECONDS = 30 * 60
TODAY_BOARD_ACTIVITY_TOKEN_SALT = "domain-campaign-today-board-activity-preview"

ACTION_LABELS = {
    ActionType.FIRST_FOLLOW_UP.value: "First Follow-up",
    ActionType.FOLLOW_UP.value: "Follow-up",
    ActionType.PRICE_REDUCTION.value: "Price Reduction",
}
ACTION_SHORT_LABELS = {
    ActionType.FIRST_FOLLOW_UP.value: "FFU",
    ActionType.FOLLOW_UP.value: "FU",
    ActionType.PRICE_REDUCTION.value: "PR",
}


class TodayBoardActivityRequestError(ValueError):
    """A Today Board activity request is malformed or not eligible."""


class StaleTodayBoardActivityError(ValueError):
    """Today Board state changed after the user reviewed a preview."""

    def __init__(self, message, preview):
        super().__init__(message)
        self.preview = preview


def _serializer():
    secret_key = current_app.config.get("SECRET_KEY")
    if not isinstance(secret_key, (str, bytes)) or not secret_key:
        raise TodayBoardActivityRequestError(
            "Today Board activity preview signing is not configured."
        )
    return URLSafeTimedSerializer(
        secret_key,
        salt=TODAY_BOARD_ACTIVITY_TOKEN_SALT,
    )


def _is_blank(value):
    return value is None or (isinstance(value, str) and not value.strip())


def _parse_inline_price(value):
    if _is_blank(value):
        raise TodayBoardActivityRequestError(
            "New price is required. Enter the intended positive whole-number price."
        )
    if isinstance(value, bool):
        raise TodayBoardActivityRequestError(
            "New price must be a positive whole number."
        )
    if type(value) is int:
        amount = value
    elif isinstance(value, str) and value.strip().isdecimal():
        amount = int(value.strip())
    else:
        raise TodayBoardActivityRequestError(
            "New price must be a positive whole number."
        )
    if amount <= 0:
        raise TodayBoardActivityRequestError(
            "New price must be a positive whole number."
        )
    return amount


def _parse_inline_date(value):
    if _is_blank(value):
        raise TodayBoardActivityRequestError(
            "Action date is required. Choose the date the activity occurred."
        )
    if not isinstance(value, str):
        raise TodayBoardActivityRequestError(
            "Action date must be an ISO date (YYYY-MM-DD)."
        )
    try:
        return date.fromisoformat(value.strip())
    except ValueError as exc:
        raise TodayBoardActivityRequestError(
            "Action date must be an ISO date (YYYY-MM-DD)."
        ) from exc


def _as_date(value):
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.date()
    return value


def get_campaign_action_date_bounds(campaign, histories=None):
    """Return the inclusive (earliest, latest) board action date range."""
    if histories is None:
        histories = (
            CampaignHistory.query.filter_by(campaign_id=campaign.id)
            .order_by(CampaignHistory.sequence.asc(), CampaignHistory.id.asc())
            .all()
        )
    applicable_dates = [
        history.action_date.date()
        for history in histories
        if history.action_date is not None
    ]
    last_contact = _as_date(campaign.last_contact_date)
    if last_contact is not None:
        applicable_dates.append(last_contact)
    return (
        max(applicable_dates) if applicable_dates else None,
        get_business_today(),
    )


def _order_valid_email_codes(codes):
    unique_codes = list(dict.fromkeys(codes))
    if not unique_codes:
        return []
    accounts = EmailAccount.query.filter(
        EmailAccount.code.in_(unique_codes)
    ).all()
    account_by_code = {account.code: account for account in accounts}
    if len(account_by_code) != len(unique_codes):
        return []
    return sorted(
        unique_codes,
        key=lambda code: (account_by_code[code].profile_order, code),
    )


def _resolve_email_context(campaign, reservation, latest_history):
    """Resolve the immutable email association used by a board action."""
    reservation_codes = [
        link.email_code
        for link in ReservationEmailLink.query.filter_by(
            reservation_id=reservation.id
        ).order_by(ReservationEmailLink.id.asc()).all()
    ]
    if reservation_codes:
        resolved = _order_valid_email_codes(reservation_codes)
        if not resolved:
            raise TodayBoardActivityRequestError(
                "The current reservation has an invalid email allocation. "
                "Correct the reservation before recording activity."
            )
        return {"codes": resolved, "source": "reservation"}

    history_codes = []
    if latest_history is not None:
        history_codes = [
            item.email_code
            for item in HistoryEmailUsed.query.filter_by(
                history_id=latest_history.id
            ).order_by(HistoryEmailUsed.id.asc()).all()
        ]
    resolved = _order_valid_email_codes(history_codes)
    if resolved:
        return {"codes": resolved, "source": "history"}

    block_codes = [
        block.email_code
        for block in CampaignEmailBlock.query.filter_by(
            campaign_id=campaign.id
        ).order_by(CampaignEmailBlock.id.asc()).all()
    ]
    resolved = _order_valid_email_codes(block_codes)
    if resolved:
        return {"codes": resolved, "source": "campaign_block"}
    raise TodayBoardActivityRequestError(
        "No valid email association exists for this campaign. "
        "Assign an email block or correct the reservation first."
    )


def _load_context(campaign_id, *, lock_rows=False):
    campaign_query = db.session.query(Campaign).filter(
        Campaign.id == campaign_id
    )
    if lock_rows:
        campaign_query = campaign_query.with_for_update()
    campaign = campaign_query.one_or_none()
    if campaign is None:
        raise TodayBoardActivityRequestError("Campaign was not found.")

    domain_query = db.session.query(Domain).filter(Domain.id == campaign.domain_id)
    if lock_rows:
        domain_query = domain_query.with_for_update()
    domain = domain_query.one_or_none()
    if domain is None:
        raise TodayBoardActivityRequestError("Campaign domain was not found.")

    business_today = get_business_today()
    entry_query = db.session.query(TodayBoardEntry).filter(
        TodayBoardEntry.business_date == business_today,
        TodayBoardEntry.campaign_id == campaign.id,
    )
    if lock_rows:
        entry_query = entry_query.with_for_update()
    board_entry = entry_query.one_or_none()

    reservation_query = db.session.query(Reservation).filter(
        Reservation.campaign_id == campaign.id,
        Reservation.date == business_today,
        Reservation.status == ReservationStatus.RESERVED,
    )
    if lock_rows:
        reservation_query = reservation_query.with_for_update()
    reservation = reservation_query.order_by(Reservation.id.asc()).first()

    history_query = db.session.query(CampaignHistory).filter(
        CampaignHistory.campaign_id == campaign.id
    ).order_by(
        CampaignHistory.sequence.desc(),
        CampaignHistory.id.desc(),
    )
    if lock_rows:
        history_query = history_query.with_for_update()
    histories = history_query.all()

    if lock_rows:
        latest_history_for_lock = histories[0] if histories else None
        reservation_links = []
        if reservation is not None:
            reservation_links = (
                db.session.query(ReservationEmailLink)
                .filter(ReservationEmailLink.reservation_id == reservation.id)
                .with_for_update()
                .all()
            )
        if latest_history_for_lock is not None:
            db.session.query(HistoryEmailUsed).filter(
                HistoryEmailUsed.history_id == latest_history_for_lock.id
            ).with_for_update().all()
        db.session.query(CampaignEmailBlock).filter(
            CampaignEmailBlock.campaign_id == campaign.id
        ).with_for_update().all()
        email_codes = [link.email_code for link in reservation_links]
        if email_codes:
            db.session.query(EmailAccount).filter(
                EmailAccount.code.in_(email_codes)
            ).with_for_update().all()

    return {
        "campaign": campaign,
        "domain": domain,
        "board_entry": board_entry,
        "reservation": reservation,
        "histories": histories,
        "business_today": business_today,
    }


def _validate_row(raw_row, context):
    campaign = context["campaign"]
    domain = context["domain"]
    board_entry = context["board_entry"]
    reservation = context["reservation"]
    histories = context["histories"]
    business_today = context["business_today"]
    latest_history = histories[0] if histories else None
    errors = []
    parsed_price = None
    parsed_date = None
    email_context = None

    if board_entry is None or board_entry.is_removed:
        errors.append("This campaign is no longer on today's board.")
    if reservation is None:
        errors.append("This campaign no longer has a current-day reservation.")
    if is_expired_domain(domain, business_today=business_today):
        errors.append("Expired domains cannot receive Today Board activity.")
    if campaign.status != CampaignStatus.ACTIVE:
        errors.append(
            "Only active campaigns can receive inline activity. "
            "Use the existing lifecycle workflow for this campaign."
        )

    latest_sequence = latest_history.sequence if latest_history else None
    if not histories or latest_sequence in (None, 0) or campaign.current_sequence == 0:
        errors.append(
            "This campaign has not started. Record First Outreach in the existing workflow."
        )
    elif campaign.current_sequence != latest_sequence:
        errors.append(
            "Campaign sequence is inconsistent with its latest history. "
            "Review the campaign history before recording activity."
        )

    try:
        parsed_price = _parse_inline_price(raw_row.get("price"))
    except TodayBoardActivityRequestError as exc:
        errors.append(str(exc))

    try:
        parsed_date = _parse_inline_date(raw_row.get("action_date"))
    except TodayBoardActivityRequestError as exc:
        errors.append(str(exc))

    earliest_date, latest_date = get_campaign_action_date_bounds(
        campaign,
        histories,
    )
    if parsed_date is not None:
        if parsed_date > latest_date:
            errors.append(
                f"Action date cannot be later than today ({latest_date.isoformat()})."
            )
        if earliest_date is not None and parsed_date < earliest_date:
            errors.append(
                "Action date cannot be earlier than the campaign's latest contact "
                f"date ({earliest_date.isoformat()}). Use Edit History for older corrections."
            )

    current_price = int(campaign.current_price or 0)
    action_type = None
    if parsed_price is not None and not errors:
        if parsed_price > current_price:
            errors.append(
                f"New price ${parsed_price:,} is higher than the current price of ${current_price:,}."
            )
        elif parsed_price == current_price:
            action_type = infer_follow_up_action_type(latest_sequence).value
        else:
            action_type = ActionType.PRICE_REDUCTION.value

    if reservation is not None and latest_history is not None and not errors:
        try:
            email_context = _resolve_email_context(
                campaign,
                reservation,
                latest_history,
            )
        except TodayBoardActivityRequestError as exc:
            errors.append(str(exc))

    sequence_before = campaign.current_sequence if campaign.current_sequence else latest_sequence
    sequence_after = sequence_before + 1 if sequence_before is not None else None
    public_row = {
        "campaign_id": campaign.id,
        "domain": domain.domain_name,
        "action_type": action_type,
        "action_label": ACTION_LABELS.get(action_type, "—"),
        "action_short_label": ACTION_SHORT_LABELS.get(action_type, "—"),
        "action_date": parsed_date.isoformat() if parsed_date else raw_row.get("action_date"),
        "sequence_before": sequence_before,
        "sequence_after": sequence_after,
        "current_price": current_price,
        "new_price": parsed_price,
        "action_date_min": earliest_date.isoformat() if earliest_date else None,
        "action_date_max": latest_date.isoformat(),
        "errors": errors,
        "ready": not errors and action_type is not None,
        "validation_status": "Ready" if not errors and action_type else "Needs attention",
    }
    snapshot = {
        "campaign_id": campaign.id,
        "domain_id": domain.id,
        "domain_status": str(domain.status or "").upper(),
        "expiry_date": domain.expiry_date.isoformat() if domain.expiry_date else None,
        "campaign_status": campaign.status.value,
        "campaign_sequence": campaign.current_sequence,
        "campaign_price": campaign.current_price,
        "last_contact_date": (
            campaign.last_contact_date.isoformat()
            if campaign.last_contact_date
            else None
        ),
        "history_latest_id": latest_history.id if latest_history else None,
        "history_latest_sequence": latest_sequence,
        "history_latest_date": (
            latest_history.action_date.isoformat()
            if latest_history and latest_history.action_date
            else None
        ),
        "board_entry": {
            "id": board_entry.id if board_entry else None,
            "business_date": (
                board_entry.business_date.isoformat()
                if board_entry and board_entry.business_date
                else None
            ),
            "position": board_entry.position if board_entry else None,
            "is_done": board_entry.is_done if board_entry else None,
            "is_removed": board_entry.is_removed if board_entry else None,
        },
        "reservation_id": reservation.id if reservation else None,
        "reservation_status": reservation.status.value if reservation else None,
        "email_context": {
            "source": email_context["source"] if email_context else None,
            "codes": list(email_context["codes"]) if email_context else [],
        },
        "price": parsed_price,
        "action_date": parsed_date.isoformat() if parsed_date else raw_row.get("action_date"),
    }
    internal_row = {
        "campaign_id": campaign.id,
        "action_type": action_type,
        "action_date": (
            datetime.combine(parsed_date, time.min) if parsed_date else None
        ),
        "price": parsed_price,
        "email_codes": email_context["codes"] if email_context else [],
        "snapshot": snapshot,
    }
    return public_row, internal_row


def _normalize_rows(raw_rows):
    if not isinstance(raw_rows, list):
        raise TodayBoardActivityRequestError("rows must be a list.")
    if len(raw_rows) > 100:
        raise TodayBoardActivityRequestError("A maximum of 100 rows may be reviewed at once.")

    normalized = []
    for raw_row in raw_rows:
        if not isinstance(raw_row, dict):
            raise TodayBoardActivityRequestError("Each activity row must be an object.")
        campaign_id = raw_row.get("campaign_id")
        if type(campaign_id) is not int or campaign_id <= 0:
            raise TodayBoardActivityRequestError(
                "Each activity row requires a positive campaign_id."
            )
        price = raw_row.get("price")
        action_date = raw_row.get("action_date")
        if _is_blank(price) and _is_blank(action_date):
            continue
        normalized.append({
            "campaign_id": campaign_id,
            "price": price,
            "action_date": action_date,
        })
    return normalized


def _build_preview(raw_rows, *, lock_rows=False):
    rows = _normalize_rows(raw_rows)
    duplicate_ids = {
        campaign_id
        for campaign_id, count in Counter(row["campaign_id"] for row in rows).items()
        if count > 1
    }
    contexts = {}
    for campaign_id in sorted({row["campaign_id"] for row in rows}):
        try:
            contexts[campaign_id] = _load_context(
                campaign_id,
                lock_rows=lock_rows,
            )
        except TodayBoardActivityRequestError as exc:
            contexts[campaign_id] = exc

    public_rows = []
    internal_rows = []
    snapshots = []
    for raw_row in rows:
        context = contexts[raw_row["campaign_id"]]
        if isinstance(context, Exception):
            public_row = {
                "campaign_id": raw_row["campaign_id"],
                "domain": "Unknown campaign",
                "action_type": None,
                "action_label": "—",
                "action_short_label": "—",
                "action_date": raw_row.get("action_date"),
                "sequence_before": None,
                "sequence_after": None,
                "current_price": None,
                "new_price": None,
                "action_date_min": None,
                "action_date_max": get_business_today().isoformat(),
                "errors": [str(context)],
                "ready": False,
                "validation_status": "Needs attention",
            }
            internal_row = {
                "campaign_id": raw_row["campaign_id"],
                "action_type": None,
                "action_date": None,
                "price": None,
                "email_codes": [],
                "snapshot": None,
            }
        else:
            public_row, internal_row = _validate_row(raw_row, context)

        if raw_row["campaign_id"] in duplicate_ids:
            public_row["errors"].append(
                "This campaign appears more than once. Review it only once."
            )
            public_row["ready"] = False
            public_row["validation_status"] = "Needs attention"
        public_rows.append(public_row)
        internal_rows.append(internal_row)
        if internal_row["snapshot"] is not None:
            snapshots.append(internal_row["snapshot"])

    error_count = sum(1 for row in public_rows if not row["ready"])
    can_update = bool(public_rows) and error_count == 0
    return {
        "rows": public_rows,
        "ready_count": len(public_rows) - error_count,
        "error_count": error_count,
        "draft_count": len(public_rows),
        "can_update": can_update,
        "preview_token": None,
        "message": (
            "Enter a price and action date for at least one campaign."
            if not public_rows
            else "All drafted rows are ready." if can_update
            else "Fix every drafted row before confirming updates."
        ),
    }, internal_rows, snapshots


def preview_today_board_activity(raw_rows):
    result, _internal_rows, snapshots = _build_preview(raw_rows)
    if result["can_update"]:
        result["preview_token"] = _serializer().dumps({
            "rows": _normalize_rows(raw_rows),
            "snapshot": snapshots,
        })
    return result


def _load_preview_token(token):
    if not isinstance(token, str) or not token:
        raise TodayBoardActivityRequestError(
            "Preview expired. Review the drafted rows again."
        )
    try:
        return _serializer().loads(
            token,
            max_age=TODAY_BOARD_ACTIVITY_TOKEN_MAX_AGE_SECONDS,
        )
    except BadSignature as exc:
        raise TodayBoardActivityRequestError(
            "Preview expired or is invalid. Review the drafted rows again."
        ) from exc


def confirm_today_board_activity(token):
    payload = _load_preview_token(token)
    raw_rows = payload.get("rows")
    expected_snapshot = payload.get("snapshot")
    if not isinstance(raw_rows, list) or not isinstance(expected_snapshot, list):
        raise TodayBoardActivityRequestError(
            "Preview expired or is invalid. Review the drafted rows again."
        )

    try:
        current, internal_rows, current_snapshot = _build_preview(
            raw_rows,
            lock_rows=True,
        )
        if not current["can_update"] or current_snapshot != expected_snapshot:
            db.session.rollback()
            try:
                fresh_preview = preview_today_board_activity(raw_rows)
            except Exception:
                fresh_preview = {
                    "rows": current["rows"],
                    "can_update": False,
                    "preview_token": None,
                    "message": "Today Board data changed. Review the drafted rows again.",
                }
            raise StaleTodayBoardActivityError(
                "Today Board data changed after Review. Nothing was recorded. "
                "Review the refreshed rows and confirm again.",
                fresh_preview,
            )

        history_ids = []
        for row in internal_rows:
            history = record_campaign_action(
                campaign_id=row["campaign_id"],
                action_type=row["action_type"],
                action_date=row["action_date"],
                price=row["price"],
                notes="",
                email_codes=row["email_codes"],
                campaign_status=None,
                commit=False,
                update_campaign_email_block=False,
            )
            history_ids.append(history.id)
        db.session.commit()
        return {
            "updated_count": len(history_ids),
            "campaign_ids": [row["campaign_id"] for row in internal_rows],
            "history_ids": history_ids,
        }
    except StaleTodayBoardActivityError:
        raise
    except Exception:
        db.session.rollback()
        raise
