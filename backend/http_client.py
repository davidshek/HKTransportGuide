"""Lightweight HTTP client using Python stdlib + certifi."""

import gzip
import json
import ssl
import time
import urllib.error
import urllib.request
from typing import Any, Dict, Optional

import certifi

SSL_CTX = ssl.create_default_context(cafile=certifi.where())

DEFAULT_HEADERS = {
    "User-Agent": "Mozilla/5.0",
    "Accept": "*/*",
}


def _read_response(resp) -> bytes:
    raw = resp.read()
    if resp.headers.get("Content-Encoding", "").lower() == "gzip":
        return gzip.decompress(raw)
    return raw


def request_bytes(
    url: str,
    method: str = "GET",
    body: Optional[Dict[str, Any]] = None,
    headers: Optional[Dict[str, str]] = None,
    timeout: float = 20.0,
    retries: int = 2,
) -> bytes:
    hdrs = dict(DEFAULT_HEADERS)
    if headers:
        hdrs.update(headers)
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        hdrs["Content-Type"] = "application/json"

    last_err: Optional[Exception] = None
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
            with urllib.request.urlopen(req, context=SSL_CTX, timeout=timeout) as resp:
                return _read_response(resp)
        except urllib.error.HTTPError as exc:
            # Retry transient 403 (WAF burst limit) and 429; don't retry other 4xx
            if 400 <= exc.code < 500 and exc.code not in (403, 429):
                raise
            last_err = exc
        except Exception as exc:
            last_err = exc
        if attempt < retries:
            time.sleep(1.2 * (attempt + 1))
    assert last_err is not None
    raise last_err


def get_json(url: str, timeout: float = 20.0, retries: int = 2) -> Any:
    raw = request_bytes(url, method="GET", timeout=timeout, retries=retries)
    return json.loads(raw.decode("utf-8"))


def post_json(url: str, payload: Dict[str, Any], timeout: float = 20.0, retries: int = 2) -> Any:
    raw = request_bytes(url, method="POST", body=payload, timeout=timeout, retries=retries)
    return json.loads(raw.decode("utf-8"))


def get_text(url: str, timeout: float = 25.0, retries: int = 2) -> str:
    raw = request_bytes(url, method="GET", timeout=timeout, retries=retries)
    return raw.decode("utf-8-sig")
