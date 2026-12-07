import asyncio
import re
from contextlib import closing
from copy import deepcopy

import homes
import pytest
from httpx import Headers
from starlette.testclient import TestClient

from achilles.hosted_identity import HostedIdentityGate

_LOGIN = "synthetic@example.test"
_PUBLIC = "https://app.example.test:8443"
_PEER = "127.0.0.1"
_BACKEND = "http://127.0.0.1:5190"
_IDENTITY = (b"Tailscale-User-Login", _LOGIN.encode())
_ORIGIN = (b"Origin", _PUBLIC.encode())
_SAME_SITE = (b"Sec-Fetch-Site", b"same-origin")
_CONFIG = dict(login=_LOGIN, public_origin=_PUBLIC, proxy_peer=_PEER, backend_origin=_BACKEND)


def _http_response(status):
    return [
        {"type": "http.response.start", "status": status, "headers": []},
        {"type": "http.response.body", "body": b""},
    ]


@pytest.fixture
def run():
    def run(scope, **config):
        entered, reads, messages = [], [], []

        async def receive():
            event = (
                {"type": "websocket.connect"}
                if scope["type"] == "websocket"
                else {"type": "http.request", "body": b"synthetic body", "more_body": False}
            )
            reads.append(event)
            return event

        async def send(message):
            messages.append(message)

        async def probe(inner, inner_receive, inner_send):
            entered.append(inner)
            assert inner_receive is receive
            assert inner_send is send
            if inner["type"] == "http":
                assert (await inner_receive())["body"] == b"synthetic body"
                for message in _http_response(202):
                    await inner_send(message)
            if inner["type"] == "websocket":
                assert (await inner_receive())["type"] == "websocket.connect"
                await inner_send({"type": "websocket.accept", "subprotocol": "synthetic"})

        gate = HostedIdentityGate(probe, **(_CONFIG | config))
        asyncio.run(asyncio.wait_for(gate(scope, receive, send), 10))
        return entered, reads, messages

    return run


def _scope(**overrides):
    scope = (
        dict(
            type="http",
            scheme="https",
            server=("app.example.test", 8443),
            method="POST",
            path="/synthetic",
            raw_path=b"/synthetic",
            query_string=b"key=synthetic",
            client=(_PEER, 43210),
            headers=[_IDENTITY, _ORIGIN],
        )
        | overrides
    )
    if scope["type"] == "websocket":
        del scope["method"]
        scope.update(scheme="wss", subprotocols=["synthetic", "synthetic-alt"])
    return scope


def _assert_http_forbidden(result):
    assert result == ([], [], _http_response(403))


@pytest.mark.parametrize(
    ("field", "value"),
    [
        *(
            ("login", value)
            for value in (
                "",
                " ",
                " x",
                "x ",
                "x y",
                "x,y",
                "x\n",
                "x\x7f",
                "\ud800",
                "tag:synthetic@example.test",
                "a@@example.test",
            )
        ),
        *(
            ("public_origin", value)
            for value in (
                "",
                "http://app.example.test",
                "HTTPS://app.example.test",
                "https://APP.example.test",
                "https://app.example.test/",
                "https://app.example.test?",
                "https://app.example.test#",
                "https://synthetic@app.example.test",
                "https://app.example.test:",
                "https://app.example.test:443",
                "https://app.example.test:08443",
                "https://app.example.test:65536",
                "https://app.example.test:0",
                "https://app.example.test,other.example.test",
                "https://app.example.test\n",
                "https://app.exa mple.test",
                "https://app%2eexample.test",
                "https://[::1]suffix",
                "https://[::1",
                "https://127.1",
            )
        ),
        *(
            ("proxy_peer", value)
            for value in (
                "",
                "localhost",
                "127.1",
                "[::1]",
                "::1%test",
                "192.0.2.1",
                "127.0.0.1:80",
            )
        ),
        *(
            ("backend_origin", value)
            for value in (
                "https://127.0.0.1",
                "http://192.0.2.1",
                "http://app.example.test",
                "http://localhost.example.test",
                "http://127.0.0.1/",
                "http://127.0.0.1:invalid",
                "http://synthetic@127.0.0.1",
                "http://127.1",
            )
        ),
    ],
)
def test_invalid_config_raises_at_construction(field, value):
    with pytest.raises(ValueError):
        HostedIdentityGate(None, **(_CONFIG | {field: value}))


@pytest.mark.parametrize(
    ("peer", "backend", "authority", "server"),
    [
        ("127.0.0.2", "http://localhost", b"localhost", ("localhost", 80)),
        ("::1", "http://[::1]:5190", b"[::1]:5190", ("::1", 5190)),
    ],
)
def test_config_accepts_numeric_loopback_peers_and_backend_origins(
    run, peer, backend, authority, server
):
    origin = "https://app.example.test"
    login = "synthetiç@example.test"
    entered, _, messages = run(
        _scope(
            client=(peer, 43210),
            headers=[(_IDENTITY[0], login.encode()), (b"origin", origin.encode())],
        ),
        login=login,
        public_origin=origin,
        proxy_peer=peer,
        backend_origin=backend,
    )
    assert messages == _http_response(202)
    assert entered[0]["server"] == server
    assert entered[0]["headers"] == [(b"host", authority), (b"origin", backend.encode())]


@pytest.mark.parametrize(
    "client", [None, ("127.0.0.2", 43210), ("192.0.2.1", 43210), ("::1", 43210)]
)
@pytest.mark.parametrize("path", ["/live", "/synthetic"])
def test_proxy_peer_checked_before_headers(run, client, path):
    scope = _scope(client=client, method="GET", path=path)
    if client is None:
        del scope["client"]
    scope["headers"].append((b"X-Forwarded-For", _PEER.encode()))
    _assert_http_forbidden(run(scope))
    del scope["headers"]  # Any attempt to interpret headers first fails the test.
    _assert_http_forbidden(run(scope))


@pytest.mark.parametrize("method", ["GET", "HEAD"])
@pytest.mark.parametrize("headers", [[], [_IDENTITY, _IDENTITY, (b"Origin", b"invalid")]])
def test_live_is_constant_without_input_or_app_state(run, method, headers):
    assert run(_scope(method=method, path="/live", headers=headers)) == (
        [],
        [],
        _http_response(204),
    )


@pytest.mark.parametrize(
    ("method", "path"),
    [("GET", "/live/"), ("GET", "/Live"), ("POST", "/live"), ("OPTIONS", "/live")],
)
def test_live_is_not_a_prefix_or_method_exemption(run, method, path):
    _assert_http_forbidden(run(_scope(method=method, path=path, headers=[])))


@pytest.mark.parametrize(
    "headers",
    [
        pytest.param([], id="tagged-or-absent"),
        [(_IDENTITY[0], b"")],
        [_IDENTITY, (b"tailscale-user-login", _IDENTITY[1])],
        [(_IDENTITY[0], _IDENTITY[1] + b"," + _IDENTITY[1])],
        [(_IDENTITY[0], b"\xff")],
        [(_IDENTITY[0], b" " + _IDENTITY[1])],
        [(_IDENTITY[0], _IDENTITY[1] + b"\t")],
        [(_IDENTITY[0], _IDENTITY[1] + b"\x00")],
        [(_IDENTITY[0], b"other@example.test")],
        [(_IDENTITY[0], b"tag:synthetic")],
        [(_IDENTITY[0], _IDENTITY[1].upper())],
        [(b"Tailscale-User-Name", _IDENTITY[1])],
    ],
)
@pytest.mark.parametrize("kind", ["http", "websocket"])
def test_raw_identity_rejects_before_read_or_dispatch(run, kind, headers):
    result = run(_scope(type=kind, headers=[*headers, _ORIGIN]))
    if kind == "http":
        _assert_http_forbidden(result)
    else:
        assert result == ([], [], [{"type": "websocket.close", "code": 1008}])


@pytest.mark.parametrize(
    "path",
    [
        "/api/zeta/discovery",
        "/api/zeta/project-migration",
        "/api/project-readme",
        "/api/pages",
        "/api/chats",
        "/api/chats/unsent",
        "/api/chats/synthetic-session",
        "/api/pages/synthetic/chats",
        "/api/pages/synthetic/session",
        "/api/pages/synthetic/credential",
        "/api/pages/synthetic/events",
        "/api/pages/synthetic/events/live",
        "/api/pages/synthetic/webhooks/synthetic/rotate",
        "/api/pages/synthetic/secrets",
        "/api/pages/synthetic/secrets/name",
        "/api/pages/synthetic/runtime-error",
        "/api/pages/synthetic/frame",
        "/api/pages/synthetic/route",
        "/api/pages/synthetic/jobs",
        "/api/pages/synthetic/jobs/job/retry",
        "/api/pages/synthetic/frame-bootstrap.js",
        "/api/pages/synthetic/artifact/digest",
        "/api/pages/synthetic/create-mode",
        "/api/pages/synthetic/tools",
        "/api/pages/synthetic/tools/tool/invoke",
        "/api/pages/synthetic/tools/tool/rollback",
        "/api/pages/synthetic/versions",
        "/api/pages/synthetic/instructions",
        "/api/pages/synthetic/code/restore",
        "/api/pages/synthetic/records/collection",
        "/api/pages/synthetic/records/collection/record",
        "/api/pages/synthetic",
        "/api/pages/synthetic/nested",
        "/mcp/",
        "/",
        "/assets/app.js",
        "/synthetic-catch-all",
        "/api/hooks/synthetic-public-id",
        "/ready",
    ],
)
def test_every_route_class_is_protected_before_dispatch(run, path):
    for headers in ([], [(_IDENTITY[0], b"other@example.test")]):
        _assert_http_forbidden(run(_scope(path=path, headers=[*headers, _ORIGIN])))


@pytest.mark.parametrize("method", ["GET", "HEAD", "OPTIONS"])
def test_safe_browser_request_may_omit_origin(run, method):
    _, _, messages = run(_scope(method=method, headers=[_IDENTITY, _SAME_SITE]))
    assert messages == _http_response(202)


@pytest.mark.parametrize("method", ["GET", "POST"])
@pytest.mark.parametrize(
    "headers",
    [
        [(b"Origin", b"https://other.example.test:8443")],
        [(b"Origin", b"https://app.example.test")],
        [(b"Origin", b"https://APP.example.test:8443")],
        [(b"Origin", _ORIGIN[1] + b"/")],
        [(b"Origin", _ORIGIN[1] + b" " + _ORIGIN[1])],
        [(b"Origin", _ORIGIN[1] + b"," + _ORIGIN[1])],
        [(b"Origin", b"null")],
        [(b"Origin", b"")],
        [(b"Origin", b"\xff")],
        [_ORIGIN, (b"origin", _ORIGIN[1])],
        [_ORIGIN, _SAME_SITE, (b"sec-fetch-site", b"same-origin")],
        [_ORIGIN, (b"Sec-Fetch-Site", b"same-origin, same-origin")],
        [_ORIGIN, (b"Sec-Fetch-Site", b"cross-site")],
        [_ORIGIN, (b"Sec-Fetch-Site", b"same-site")],
        [_ORIGIN, (b"Sec-Fetch-Site", b"none")],
    ],
)
def test_supplied_http_origin_and_fetch_site_must_be_exact(run, method, headers):
    _assert_http_forbidden(run(_scope(method=method, headers=[_IDENTITY, *headers])))


@pytest.mark.parametrize(
    "name", [b"Sec-Fetch-Site", b"Sec-Fetch-Mode", b"Sec-Fetch-Dest", b"Sec-Fetch-User"]
)
def test_unsafe_browser_request_needs_origin_with_any_fetch_metadata(run, name):
    metadata = (name, b"same-origin" if name == _SAME_SITE[0] else b"synthetic")
    _assert_http_forbidden(run(_scope(headers=[_IDENTITY, metadata])))
    _, _, messages = run(_scope(headers=[_IDENTITY, metadata, _ORIGIN]))
    assert messages == _http_response(202)


@pytest.mark.parametrize("path", ["/mcp/", "/api/hooks/synthetic-public-id"])
def test_non_browser_post_without_origin_reaches_inner_authorization(run, path):
    auth = (b"authorization", b"Bearer synthetic")
    entered, _, messages = run(_scope(path=path, headers=[_IDENTITY, auth]))
    assert messages == _http_response(202)
    assert entered[0]["headers"] == [
        auth,
        (b"host", b"127.0.0.1:5190"),
        (b"origin", _BACKEND.encode()),
    ]


@pytest.mark.parametrize(
    "overrides",
    [
        {"path": "/live", "headers": []},
        {"client": ("127.0.0.2", 43210)},
        {"headers": [_IDENTITY]},
        {"headers": [_IDENTITY, (b"Origin", b"https://other.example.test")]},
        {"headers": [_IDENTITY, _ORIGIN, (b"origin", _ORIGIN[1])]},
        {"headers": [_IDENTITY, _ORIGIN, (b"Sec-Fetch-Site", b"cross-site")]},
        {"headers": [_IDENTITY, _ORIGIN, _SAME_SITE, _SAME_SITE]},
    ],
)
def test_websocket_rejects_before_connect_is_read_or_accepted(run, overrides):
    assert run(_scope(type="websocket", **overrides)) == (
        [],
        [],
        [{"type": "websocket.close", "code": 1008}],
    )


@pytest.mark.parametrize("kind", ["http", "websocket"])
def test_success_normalizes_copy_and_preserves_inner_auth_and_stream(run, kind):
    keep = [
        _SAME_SITE,
        (b"sec-fetch-dest", b"synthetic"),
        (b"authorization", b"Bearer synthetic-page"),
        (b"x-achilles-shell", b"synthetic-shell"),
        (b"sec-websocket-protocol", b"synthetic, synthetic-alt"),
        (b"x-unrelated", b"one"),
        (b"x-unrelated", b"two"),
    ]
    scope = _scope(
        type=kind,
        headers=[
            _IDENTITY,
            _ORIGIN,
            (b"Host", b"app.example.test:8443"),
            (b"Tailscale-User-Name", b"synthetic"),
            (b"Tailscale-User-Profile-Pic", b"synthetic"),
            (b"Forwarded", b"host=other.example.test"),
            (b"X-Forwarded-Host", b"other.example.test"),
            (b"X-Forwarded-Proto", b"https"),
            (b"X-Forwarded-For", b"192.0.2.1"),
            (b"X-Forwarded-Synthetic", b"synthetic"),
            *keep,
        ],
    )
    before = deepcopy(scope)
    entered, reads, messages = run(scope)
    assert scope == before
    (inner,) = entered
    assert inner is not scope
    assert inner == before | dict(
        scheme="http",
        server=("127.0.0.1", 5190),
        headers=[*keep, (b"host", b"127.0.0.1:5190"), (b"origin", _BACKEND.encode())],
    )
    assert len(reads) == 1
    if kind == "http":
        assert messages == _http_response(202)
    else:
        assert messages == [{"type": "websocket.accept", "subprotocol": "synthetic"}]


@pytest.mark.parametrize("kind", ["lifespan", "synthetic-extension"])
def test_other_scope_types_pass_through_untouched(run, kind):
    scope = {"type": kind}
    entered, reads, messages = run(scope)
    assert entered[0] is scope
    assert not reads
    assert not messages


@pytest.fixture
def hosted_env(monkeypatch, tmp_path):
    monkeypatch.setenv("ACHILLES_HOSTED_LOGIN", _LOGIN)
    monkeypatch.setenv("ACHILLES_HOSTED_ORIGIN", _PUBLIC)
    monkeypatch.setenv("ACHILLES_HOSTED_ZETA_ORIGIN", _BACKEND)
    monkeypatch.setenv("ACHILLES_ZETA_DISCOVERY", str(tmp_path / "discovery.json"))


def test_hosted_app_rejects_before_chat_registration(hosted_env):
    app = homes.app(bind_host=_PEER)
    store = app.app.state.store
    payload = {"session_id": "a" * 32}
    path = "/api/pages/home/chats"
    with closing(TestClient(app, base_url=_BACKEND, client=(_PEER, 43210))) as client:
        response = client.post(path, json=payload)
        assert response.status_code == 403 and response.content == b""
        identity = {"tailscale-user-login": _LOGIN, "sec-fetch-site": "same-origin"}
        for headers in (identity, identity | {"origin": "https://wrong.example.test"}):
            response = client.post(path, json=payload, headers=headers)
            assert response.status_code == 403 and response.content == b""
        with store.transaction() as db:
            assert not db.execute("SELECT 1 FROM chat WHERE session_id=?", ("a" * 32,)).fetchone()
        response = client.post(path, json=payload, headers=identity | {"origin": _PUBLIC})
        assert response.status_code == 200


@pytest.fixture
def hosted_client(hosted_env):
    with closing(
        TestClient(homes.app(bind_host=_PEER), base_url=_BACKEND, client=(_PEER, 43210))
    ) as client:
        yield client


def test_all_hosted_http_routes_and_webhook_stop_before_page_auth(hosted_client, monkeypatch):
    from starlette.routing import Mount, Route, WebSocketRoute

    from achilles.web import PageAuthMiddleware

    async def unexpected_dispatch(*args):
        pytest.fail("unauthenticated request reached PageAuthMiddleware")

    monkeypatch.setattr(PageAuthMiddleware, "dispatch", unexpected_dispatch)
    matrix = {("POST", "/api/hooks/synthetic"), ("GET", "/mcp")}
    for route in hosted_client.app.app.routes:
        if isinstance(route, WebSocketRoute):
            continue
        path = re.sub(r"\{[^}]+\}", "synthetic", route.path)
        if isinstance(route, Mount):
            matrix.update((method, path + "/") for method in ("GET", "POST", "DELETE"))
        else:
            assert isinstance(route, Route)
            matrix.update((method, path) for method in route.methods)
    for method, path in sorted(matrix):
        response = hosted_client.request(method, path, follow_redirects=False)
        assert (response.status_code, response.content) == (403, b""), (method, path)


def test_hosted_probe_and_inner_auth(hosted_client):
    identity = {"tailscale-user-login": _LOGIN}
    for method in ("GET", "HEAD"):
        for headers in ({}, identity | {"origin": "https://wrong.example.test"}):
            live = hosted_client.request(method, "/live", headers=headers)
            assert (live.status_code, live.content, dict(live.headers)) == (204, b"", {})
    assert hosted_client.get("/ready").status_code == 403
    assert hosted_client.get("/ready", headers=identity).status_code == 503
    assert hosted_client.post("/mcp/", headers=identity).status_code == 401
    assert (
        hosted_client.get("/api/project-readme", headers=identity).text == "shell request required"
    )
    webhook = hosted_client.post("/api/hooks/synthetic", headers=identity)
    assert webhook.status_code == 401


def test_hosted_websocket_rejects_before_upstream_or_accept(hosted_env, monkeypatch):
    from starlette.websockets import WebSocketDisconnect

    from achilles.hosted_zeta import HostedZetaGateway

    entered = []

    async def accept(gateway, websocket):
        entered.append(True)
        await websocket.accept()
        await websocket.close()

    monkeypatch.setattr(HostedZetaGateway, "websocket", accept)
    app = homes.app(bind_host=_PEER)
    path = "/api/zeta/socket"
    login = ("tailscale-user-login", _LOGIN)
    origin = ("origin", _PUBLIC)
    fetch_site = ("sec-fetch-site", "same-origin")
    valid = [login, origin, fetch_site]
    with closing(TestClient(app, base_url=_PUBLIC, client=(_PEER, 43210))) as client:
        for headers in (
            [origin],
            [login],
            [login, login, origin],
            [login, ("origin", "https://wrong.example.test")],
            [login, origin, ("sec-fetch-site", "cross-site")],
        ):
            with (
                pytest.raises(WebSocketDisconnect) as exc,
                client.websocket_connect(path, headers=Headers(headers)),
            ):
                pytest.fail("rejected upgrade accepted")
            assert exc.value.code == 1008
            assert not entered
        with client.websocket_connect(path, headers=Headers(valid)) as socket:
            assert socket.receive()["type"] == "websocket.close"
        assert entered == [True]
    with (
        closing(TestClient(app, base_url=_PUBLIC, client=("127.0.0.2", 43210))) as client,
        pytest.raises(WebSocketDisconnect) as exc,
        client.websocket_connect(path, headers=Headers([*valid, ("x-forwarded-for", _PEER)])),
    ):
        pytest.fail("non-proxy peer accepted")
    assert exc.value.code == 1008
    assert entered == [True]


def test_direct_keeps_loopback_origin_and_no_hosted_gate():
    with closing(
        TestClient(homes.app(bind_host=_PEER), base_url=_BACKEND, client=(_PEER, 43210))
    ) as client:
        payload = {"session_id": "b" * 32}
        path = "/api/pages/home/chats"
        assert client.post(path, json=payload, headers={"origin": _PUBLIC}).status_code == 403
        assert client.post(path, json=payload).status_code == 200


def test_hosted_cli_leaves_transport_peer_unmodified(hosted_env, monkeypatch):
    from achilles import cli

    def run(app, **kwargs):
        assert kwargs["proxy_headers"] is False
        assert kwargs["host"] == _PEER
        with closing(TestClient(app, base_url=_BACKEND, client=(_PEER, 43210))) as client:
            assert client.get("/ready").status_code == 403

    monkeypatch.setattr("uvicorn.run", run)
    monkeypatch.setattr("sys.argv", ["achilles", "serve"])
    cli.main()


def test_only_safe_top_level_navigation_may_have_no_initiator(run):
    headers = [
        _IDENTITY,
        (b"sec-fetch-site", b"none"),
        (b"sec-fetch-mode", b"navigate"),
        (b"sec-fetch-dest", b"document"),
    ]
    _, _, messages = run(_scope(method="GET", headers=headers))
    assert messages == _http_response(202)
    _assert_http_forbidden(run(_scope(method="POST", headers=headers)))
    _assert_http_forbidden(run(_scope(method="GET", headers=headers[:-1])))
    assert run(_scope(type="websocket", headers=headers)) == (
        [],
        [],
        [{"type": "websocket.close", "code": 1008}],
    )


_NAV = [(b"sec-fetch-mode", b"navigate"), (b"sec-fetch-dest", b"document")]


@pytest.mark.parametrize("method", ["GET", "HEAD"])
def test_same_site_link_navigation_passes(run, method):
    # A plain link from a sibling https app on the same registrable domain.
    headers = [_IDENTITY, (b"Sec-Fetch-Site", b"same-site"), *_NAV]
    _, _, messages = run(_scope(method=method, headers=headers))
    assert messages == _http_response(202)


@pytest.mark.parametrize(
    "method,headers",
    [
        ("GET", [(b"Sec-Fetch-Site", b"cross-site"), *_NAV]),
        ("GET", [(b"Sec-Fetch-Site", b"same-site"), _ORIGIN, *_NAV]),
        ("GET", [(b"Sec-Fetch-Site", b"same-site"), (b"sec-fetch-mode", b"cors"), _NAV[1]]),
        ("GET", [(b"Sec-Fetch-Site", b"same-site"), _NAV[0], (b"sec-fetch-dest", b"iframe")]),
        ("GET", [(b"Sec-Fetch-Site", b"same-site"), _NAV[0], (b"sec-fetch-dest", b"empty")]),
        ("POST", [(b"Sec-Fetch-Site", b"same-site"), *_NAV]),
        ("GET", [(b"Sec-Fetch-Site", b"same-site"), (b"sec-fetch-site", b"same-site"), *_NAV]),
        ("GET", [(b"Sec-Fetch-Site", b"same-site"), (b"sec-fetch-site", b"none"), *_NAV]),
    ],
)
def test_other_same_site_or_cross_site_requests_stay_forbidden(run, method, headers):
    _assert_http_forbidden(run(_scope(method=method, headers=[_IDENTITY, *headers])))


def test_same_site_navigation_with_wrong_login_is_forbidden(run):
    headers = [(b"Tailscale-User-Login", b"other@example.test"), (b"Sec-Fetch-Site", b"same-site")]
    _assert_http_forbidden(run(_scope(method="GET", headers=[*headers, *_NAV])))


def test_same_site_websocket_still_closes(run):
    headers = [_IDENTITY, (b"Sec-Fetch-Site", b"same-site"), *_NAV]
    assert run(_scope(type="websocket", headers=headers)) == (
        [],
        [],
        [{"type": "websocket.close", "code": 1008}],
    )


def test_hosted_readiness_requires_verified_attachment_and_interaction(hosted_client, monkeypatch):
    from achilles.hosted_zeta import HostedZetaGateway, HostedZetaStatus

    monkeypatch.setattr(HostedZetaGateway, "fixed_session_id", "a" * 32)
    monkeypatch.setattr(HostedZetaGateway, "status", lambda self: HostedZetaStatus(True, "live"))
    response = hosted_client.get("/ready", headers={"tailscale-user-login": _LOGIN})
    assert response.status_code == 503, "connected/live alone must not imply hosted readiness"
    assert response.json()["interaction"] == "unavailable"
    assert response.json()["fixed_session"] == "unavailable"


def test_hosted_lifespan_recovers_builds_before_gateway(hosted_env, monkeypatch):
    from achilles import page_subprocesses, web
    from achilles.hosted_zeta import HostedZetaGateway

    calls = []

    def recover(root):
        calls.append(root)
        return page_subprocesses.PageSubprocessRecovery(0, False)

    async def start(gateway):
        assert calls == [gateway._home], "gateway started before hosted page-build recovery"

    monkeypatch.setattr(page_subprocesses, "recover_page_subprocesses", recover)
    monkeypatch.setattr(web, "recover_page_subprocesses", recover, raising=False)
    monkeypatch.setattr(HostedZetaGateway, "start", start)
    app = homes.app(bind_host=_PEER)
    with TestClient(app, base_url=_BACKEND, client=(_PEER, 43210)) as client:
        response = client.get("/ready", headers={"tailscale-user-login": _LOGIN})
        assert response.json()["page_build_cleanup"] == "degraded"
