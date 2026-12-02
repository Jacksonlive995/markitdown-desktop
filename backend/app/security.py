from __future__ import annotations

import ipaddress
import logging
import math
import socket
import threading
import time
from collections import deque
from functools import lru_cache
from typing import Any
from urllib.parse import parse_qsl, urlsplit

import httpx
from fastapi import HTTPException, Request
from starlette.datastructures import MutableHeaders
from starlette.types import ASGIApp, Receive, Scope, Send

from app.config import Settings, get_settings

RESTRICTED_NETWORK = "禁止访问内网或受限网络地址"
REDIRECT_STATUSES = {301, 302, 303, 307, 308}
MAX_REDIRECTS = 5
SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Frame-Options": "SAMEORIGIN",
}


@lru_cache(maxsize=32)
def _proxy_networks(proxies: str) -> tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...]:
    networks = []
    for entry in proxies.split(","):
        try:
            networks.append(ipaddress.ip_network(entry.strip(), strict=False))
        except ValueError:
            continue
    return tuple(networks)


def client_ip(request: Request) -> str | None:
    if request.client is None:
        return None
    peer = request.client.host
    networks = _proxy_networks(get_settings(request).trusted_proxies)
    if not networks:
        return peer
    try:
        peer_address = ipaddress.ip_address(peer)
    except ValueError:
        return peer
    if not any(peer_address in network for network in networks):
        return peer

    forwarded = ",".join(request.headers.getlist("x-forwarded-for"))
    client = peer
    for hop in reversed(forwarded.split(",")):
        try:
            address = ipaddress.ip_address(hop.strip())
        except ValueError:
            continue
        client = str(address)
        if not any(address in network for network in networks):
            break
    return client


def inline_headers(mime_type: str | None) -> dict[str, str]:
    headers = {"Cache-Control": "private, no-store"}
    if mime_type in {"text/html", "application/xhtml+xml", "application/xml", "text/xml", "image/svg+xml"}:
        headers["Content-Security-Policy"] = "sandbox; default-src 'none'"
    return headers


def validate_target(raw_url: str | httpx.URL, settings: Settings) -> tuple[httpx.URL, str | None]:
    try:
        authority = urlsplit(str(raw_url)).netloc
        url = httpx.URL(raw_url)
        if url.scheme not in ("http", "https") or not url.host or url.port == 0 or "@" in authority or url.userinfo:
            raise ValueError
    except (ValueError, httpx.InvalidURL) as exc:
        detail = RESTRICTED_NETWORK if settings.guard_remote_urls else "请输入有效的 http:// 或 https:// URL 地址"
        raise HTTPException(400, detail=detail) from exc
    if not settings.guard_remote_urls:
        return url, None

    try:
        records = socket.getaddrinfo(url.raw_host.decode("ascii"), url.port or (443 if url.scheme == "https" else 80),
                                     type=socket.SOCK_STREAM)
        addresses = [ipaddress.ip_address(record[4][0]) for record in records]
    except (OSError, ValueError) as exc:
        raise HTTPException(400, detail="无法解析目标网络地址") from exc
    if not addresses:
        raise HTTPException(400, detail="无法解析目标网络地址")
    for address in addresses:
        if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
            address = address.ipv4_mapped
        if (
            not address.is_global or address.is_private or address.is_loopback or address.is_link_local
            or address.is_multicast or address.is_reserved or address.is_unspecified or getattr(address, "is_site_local", False)
        ):
            raise HTTPException(400, detail=RESTRICTED_NETWORK)
    return url, str(addresses[0])


def target_request(url: httpx.URL, ip: str | None, headers: dict[str, str] | None = None) -> dict[str, Any]:
    if ip is None:
        return {"url": url, "headers": headers}
    # Connect to the checked IP while retaining the original HTTP Host and TLS identity.
    return {
        "url": url.copy_with(host=ip),
        "headers": {**(headers or {}), "Host": url.netloc.decode("ascii")},
        "extensions": {"sni_hostname": url.raw_host.decode("ascii").removesuffix(".")},
    }


class SlidingWindowLimiter:
    def __init__(self) -> None:
        self._hits: dict[tuple[str, str], deque[float]] = {}
        self._lock = threading.Lock()
        self._next_cleanup = 0.0

    def check(self, group: str, subject: str, limit: int) -> None:
        with self._lock:
            now = time.monotonic()
            if now >= self._next_cleanup:
                self._hits = {key: hits for key, hits in self._hits.items() if hits[-1] > now - 60}
                self._next_cleanup = now + 60
            hits = self._hits.setdefault((group, subject), deque())
            while hits and hits[0] <= now - 60:
                hits.popleft()
            if len(hits) >= limit:
                raise HTTPException(429, detail="请求过于频繁，请稍后重试", headers={"Retry-After": str(math.ceil(hits[0] + 60 - now))})
            hits.append(now)


class SecurityHeadersMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        async def send_with_headers(message):
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                for key, value in SECURITY_HEADERS.items():
                    headers[key] = value
            await send(message)

        await self.app(scope, receive, send_with_headers)


class CredentialQueryFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        args = record.args
        # Uvicorn access records contain client, method, target, version and status.
        if isinstance(args, tuple) and len(args) == 5 and isinstance(args[2], str):
            path, separator, query = args[2].partition("?")
            if path.startswith("/api/shares/"):
                record.args = (*args[:2], "/api/shares/[redacted]", *args[3:])
            elif path.startswith("/s/"):
                record.args = (*args[:2], "/s/[redacted]", *args[3:])
            elif separator and any(name in {"ticket", "token"} for name, _ in parse_qsl(query, keep_blank_values=True)):
                record.args = (*args[:2], path, *args[3:])
        return True


credential_query_filter = CredentialQueryFilter()
