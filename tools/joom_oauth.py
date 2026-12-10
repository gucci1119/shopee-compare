"""Exchange and refresh Joom Merchant API tokens without exposing them in logs."""

import json
from dataclasses import dataclass, field
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, build_opener

from .joom_orders import API_ORIGIN, NoRedirects


OAUTH_URL = API_ORIGIN + "/api/v2/oauth"
TOKEN_RESPONSE_LIMIT = 64 * 1024


class JoomOAuthError(Exception):
    pass


@dataclass(frozen=True)
class Tokens:
    access_token: str = field(repr=False)
    refresh_token: str = field(repr=False)
    expires_in: int
    expiry_time: int


def authorization_url(client_id):
    if not client_id:
        raise JoomOAuthError("Joom client ID is required.")
    return OAUTH_URL + "/authorize?" + urlencode({"client_id": client_id})


def exchange_code(client_id, client_secret, code, redirect_uri, *, opener=None):
    return _request_tokens("access_token", {
        "client_id": client_id,
        "client_secret": client_secret,
        "grant_type": "authorization_code",
        "code": code,
        "redirect_uri": redirect_uri,
    }, opener)


def refresh(client_id, client_secret, refresh_token, *, opener=None):
    return _request_tokens("refresh_token", {
        "client_id": client_id,
        "client_secret": client_secret,
        "grant_type": "refresh_token",
        "refresh_token": refresh_token,
    }, opener)


def _request_tokens(endpoint, form, opener):
    if any(not isinstance(value, str) or not value.strip() for value in form.values()):
        raise JoomOAuthError("Required Joom OAuth information is missing.")
    request = Request(
        OAUTH_URL + "/" + endpoint,
        data=urlencode(form).encode("ascii"),
        headers={"Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json"},
        method="POST",
    )
    try:
        with (opener or build_opener(NoRedirects())).open(request, timeout=20) as response:
            body = response.read(TOKEN_RESPONSE_LIMIT + 1)
    except HTTPError as error:
        raise JoomOAuthError(f"Joom OAuth request failed (HTTP {error.code}).") from None
    except (URLError, TimeoutError, OSError):
        raise JoomOAuthError("Joom OAuth request failed to connect or timed out.") from None
    if len(body) > TOKEN_RESPONSE_LIMIT:
        raise JoomOAuthError("Joom OAuth response exceeds the size limit.")

    try:
        response = json.loads(body)
        status = response["code"]
        if type(status) is not int:
            raise ValueError
        if status != 0:
            raise JoomOAuthError(f"Joom declined the OAuth request (code {status}).")
        fields = response["data"]
        access, next_refresh = fields["access_token"], fields["refresh_token"]
        duration, expiry = fields["expires_in"], fields["expiry_time"]
        if not all(isinstance(value, str) and value.strip() for value in (access, next_refresh)):
            raise ValueError
        if any(type(value) is not int or value <= 0 for value in (duration, expiry)):
            raise ValueError
        return Tokens(access, next_refresh, duration, expiry)
    except (KeyError, TypeError, ValueError):
        raise JoomOAuthError("Joom returned an invalid OAuth response.") from None
