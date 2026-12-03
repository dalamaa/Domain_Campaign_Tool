"""Small session-bound CSRF protection for browser mutation requests."""

import hmac
import secrets

from flask import session


CSRF_SESSION_KEY = "csrf_token"


def get_csrf_token():
    token = session.get(CSRF_SESSION_KEY)
    if not isinstance(token, str) or not token:
        token = secrets.token_urlsafe(32)
        session[CSRF_SESSION_KEY] = token
    return token


def csrf_token_is_valid(token):
    expected = session.get(CSRF_SESSION_KEY)
    return (
        isinstance(expected, str)
        and bool(expected)
        and isinstance(token, str)
        and hmac.compare_digest(token, expected)
    )
