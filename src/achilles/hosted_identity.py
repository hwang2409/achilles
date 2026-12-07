import re
from ipaddress import ip_address
from urllib.parse import urlsplit

from starlette.types import ASGIApp, Receive, Scope, Send

_IDENTITY = b"tailscale-user-login"
_STRIP = {
    _IDENTITY,
    b"tailscale-user-name",
    b"tailscale-user-profile-pic",
    b"forwarded",
    b"host",
    b"origin",
}
_LOGIN = re.compile(r"[^\s,@]+@[^\s,@]+")
_SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}
_DNS_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")


def _origin(value: str, *, scheme: str) -> tuple[bytes, tuple[str, int]]:
    if not isinstance(value, str):
        raise ValueError(f"invalid {scheme} origin")
    try:
        parsed = urlsplit(value)
        host, port = parsed.hostname, parsed.port
    except ValueError:
        raise ValueError(f"invalid {scheme} origin") from None
    if not host or port == 0 or "%" in host:
        raise ValueError(f"invalid {scheme} origin")
    try:
        address = ip_address(host)
    except ValueError:
        address = None
    if address is not None:
        authority = f"[{address}]" if address.version == 6 else str(address)
    else:
        labels = host.removesuffix(".").split(".")
        # Browsers parse numeric final labels as IPv4, not DNS names.
        if (
            not all(_DNS_LABEL.fullmatch(label) for label in labels)
            or labels[-1].isdigit()
            or re.fullmatch(r"0x[0-9a-f]*", labels[-1])
        ):
            raise ValueError(f"invalid {scheme} origin")
        authority = host
    if scheme == "http" and not (host == "localhost" or (address and address.is_loopback)):
        raise ValueError("backend origin must be loopback")
    if port is not None and not (scheme == "https" and port == 443):
        authority += f":{port}"
    if value != f"{scheme}://{authority}":
        raise ValueError(f"invalid {scheme} origin")
    return authority.encode("ascii"), (host, port or (443 if scheme == "https" else 80))


def _is_fresh_navigation(
    scope: Scope, headers: list[tuple[bytes, bytes]], sites: list[bytes], origins: list[bytes]
) -> bool:
    # An address-bar or bookmark navigation has no initiator ("none"). "same-site" is
    # any https origin on the same registrable domain (for a tailnet host, the whole
    # tailnet, any port); it is allowed so links from sibling tailnet apps open the app.
    # Safe because the inner app refuses same-site on every mutating or shell-guarded
    # route. "cross-site" stays refused so an arbitrary website cannot open the app.
    return (
        scope["type"] == "http"
        and scope["method"] in {"GET", "HEAD"}
        and not origins
        and sites in ([b"none"], [b"same-site"])
        and [value for name, value in headers if name == b"sec-fetch-mode"] == [b"navigate"]
        and [value for name, value in headers if name == b"sec-fetch-dest"] == [b"document"]
    )


async def _empty_http(send: Send, status: int) -> None:
    await send({"type": "http.response.start", "status": status, "headers": []})
    await send({"type": "http.response.body", "body": b""})


class HostedIdentityGate:
    """Trust identity headers only from the configured loopback transport peer.

    The ASGI server must supply the actual peer, not a forwarded client address.
    V0 trusts same-user loopback processes; this is not proxy authentication.
    """

    def __init__(
        self,
        app: ASGIApp,
        *,
        login: str,
        public_origin: str,
        proxy_peer: str,
        backend_origin: str,
    ) -> None:
        if (
            not isinstance(login, str)
            or len(login) > 254
            or not login.isprintable()
            or login.startswith("tag:")
            or not _LOGIN.fullmatch(login)
        ):
            raise ValueError("invalid hosted login")
        if not isinstance(proxy_peer, str) or "%" in proxy_peer:
            raise ValueError("proxy peer must be a numeric loopback IP")
        try:
            loopback = ip_address(proxy_peer).is_loopback
        except ValueError:
            loopback = False
        if not loopback:
            raise ValueError("proxy peer must be a numeric loopback IP")
        _origin(public_origin, scheme="https")
        self._host, self._server = _origin(backend_origin, scheme="http")
        self._backend_origin = backend_origin.encode("ascii")
        self._public_origin = public_origin.encode("ascii")
        self._login = login.encode("utf-8")
        self._proxy_peer = proxy_peer
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        kind = scope["type"]
        if kind not in {"http", "websocket"}:
            await self.app(scope, receive, send)
            return

        peer = scope.get("client")
        if peer and peer[0] == self._proxy_peer:
            if kind == "http" and scope["method"] in {"GET", "HEAD"} and scope["path"] == "/live":
                await _empty_http(send, 204)
                return

            raw_headers = list(scope["headers"])
            if self._allows(scope, [(name.lower(), value) for name, value in raw_headers]):
                inner_headers = [
                    (name, value)
                    for name, value in raw_headers
                    if name.lower() not in _STRIP and not name.lower().startswith(b"x-forwarded-")
                ]
                inner_headers += [(b"host", self._host), (b"origin", self._backend_origin)]
                inner = dict(scope, headers=inner_headers, scheme="http", server=self._server)
                await self.app(inner, receive, send)
                return

        if kind == "http":
            await _empty_http(send, 403)
        else:
            await send({"type": "websocket.close", "code": 1008})

    def _allows(self, scope: Scope, headers: list[tuple[bytes, bytes]]) -> bool:
        # Only exact bytes for the validated UTF-8 login can pass.
        if [value for name, value in headers if name == _IDENTITY] != [self._login]:
            return False
        sites = [value for name, value in headers if name == b"sec-fetch-site"]
        origins = [value for name, value in headers if name == b"origin"]
        if sites not in ([], [b"same-origin"]):
            return _is_fresh_navigation(scope, headers, sites, origins)
        if origins:
            return origins == [self._public_origin]
        return scope["type"] == "http" and (
            scope["method"] in _SAFE_METHODS
            or not any(name.startswith(b"sec-fetch-") for name, _ in headers)
        )
