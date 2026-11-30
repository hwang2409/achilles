from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import secrets
import shutil
import socket
import subprocess
import sys
import time
from contextlib import asynccontextmanager, nullcontext
from pathlib import Path

import pytest
import uvicorn
from homes import app as guarded_app
from starlette.responses import PlainTextResponse
from starlette.routing import Route

from achilles import cli
from achilles import page_runtime as runtime
from achilles.page_build import atomic_private_write
from achilles.page_runtime import PageRuntimeError
from achilles.pages import PageStore


@pytest.mark.parametrize("host", [None, "", "0.0.0.0", "::", "example.invalid", "192.0.2.1"])
def test_unsafe_bind_refuses_before_docker(host, monkeypatch, caplog):
    def forbidden(*_args, **_kwargs):
        pytest.fail("unsafe launch attempted Docker work")

    monkeypatch.setattr(runtime, "_docker", forbidden)
    caplog.set_level(logging.INFO, logger=runtime.__name__)
    app = guarded_app(bind_host=host).app
    with pytest.raises(PageRuntimeError, match="^runtime_bind_unsafe$"):
        asyncio.run(app.state.page_runtime.invoke("home", "run", None))
    assert "runner_refused" in caplog.text
    event = app.state.store.page_events("home")["events"][0]
    assert (event["kind"], event["summary"], event["detail"]) == (
        "runner",
        "runner_refused",
        "route: runtime_bind_unsafe",
    )


def test_cli_passes_same_bind_to_app_and_uvicorn(monkeypatch):
    def run(app, *, host, port):
        assert (host, port) == ("0.0.0.0", 0)
        assert not app.app.state.page_runtime.enabled

    monkeypatch.setattr(uvicorn, "run", run)
    monkeypatch.setattr("sys.argv", ["achilles", "serve", "--host", "0.0.0.0", "--port", "0"])
    cli.main()


def test_token_is_single_use_and_scoped():
    async def exercise():
        call = runtime._Invocation("home", 1, "a" * 32, "b" * 64, 10, asyncio.Future())
        frame = {
            "kind": "result",
            "v": 1,
            "id": call.id,
            "page": call.page,
            "revision": call.revision,
            "token": call.token,
            "value": 42,
        }
        for change in ({"id": "c" * 32}, {"page": "other"}, {"revision": 2}, {"token": "d" * 64}):
            with pytest.raises(PageRuntimeError, match="^runner_unavailable$"):
                call.accept(frame | change, 9)
        with pytest.raises(PageRuntimeError, match="^runner_unavailable$"):
            call.accept(frame, 10)
        call.accept(frame, 9)
        assert call.result.result() == (None, 42)
        with pytest.raises(PageRuntimeError, match="^runner_unavailable$"):
            call.accept(frame, 9)

    asyncio.run(exercise())


@pytest.mark.parametrize("wire", [b"{ no json }\n", b"\xff\n", b"x" * runtime._FRAME + b"\n"])
def test_response_frame_rejects_malformed_and_oversize(wire):
    async def exercise():
        stream = asyncio.StreamReader(limit=runtime._FRAME)
        stream.feed_data(wire)
        stream.feed_eof()
        with pytest.raises((ValueError, PageRuntimeError, asyncio.LimitOverrunError)):
            await runtime._read_frame(stream)

    asyncio.run(exercise())


@pytest.fixture
def docker():
    binary = shutil.which("docker")
    try:
        available = (
            binary
            and subprocess.run([binary, "info"], capture_output=True, timeout=15).returncode == 0
        )
    except subprocess.TimeoutExpired:
        available = False
    if not available:
        reason = "isolated runner gate needs a working Docker daemon"
        if os.environ.get("ACHILLES_RUNTIME_DOCKER") == "required":
            pytest.fail(reason)
        pytest.skip(reason)
    return runtime._docker


def _seed(store, page, source: Path, revision=1):
    bundle = source.read_bytes()
    digest = hashlib.sha256(bundle).hexdigest()
    atomic_private_write(store.root / "bundles" / f"{digest}.mjs", bundle)
    with store.transaction() as db:
        if page != "home":
            db.execute(
                "INSERT OR IGNORE INTO page (id, route, title, created_at, updated_at) "
                "VALUES (?, ?, ?, 'test', 'test')",
                (page, f"/{page}", page),
            )
        db.execute(
            "INSERT INTO code_revision "
            "(page_id,version,source,dependencies,server_digest,created_at) "
            "VALUES(?,?,'','{}',?,'test')",
            (page, revision, digest),
        )
        db.execute("UPDATE page SET active_code_revision=? WHERE id=?", (revision, page))


@asynccontextmanager
async def _serve(bind_host: str):
    app = guarded_app(bind_host=bind_host)
    with socket.socket() as sock:
        sock.bind((bind_host, 0))
        port = sock.getsockname()[1]
        assert port != 5191
        server = uvicorn.Server(uvicorn.Config(app, access_log=False, log_level="warning"))
        # Isolate the synthetic app from any signals handled by the test process.
        server.capture_signals = nullcontext
        task = asyncio.create_task(server.serve(sockets=[sock]))
        try:
            async with asyncio.timeout(10):
                while not server.started:
                    assert not task.done()
                    await asyncio.sleep(0.01)
            yield app.app, port
        finally:
            server.should_exit = True
            await asyncio.wait_for(task, 45)


def test_non_loopback_serve_runs_but_refuses_runtime():
    async def exercise():
        async with _serve("0.0.0.0") as (app, _):
            with pytest.raises(PageRuntimeError, match="^runtime_bind_unsafe$"):
                await app.state.page_runtime.invoke("home", "run", None)

    asyncio.run(exercise())


def test_owned_cleanup_refuses_wrong_label(monkeypatch):
    calls = []

    def docker(*args):
        calls.append(args)
        return subprocess.CompletedProcess(args, 0, b"a" * 64 + b" somebody-else\n", b"")

    monkeypatch.setattr(runtime, "_docker", docker)
    with pytest.raises(PageRuntimeError, match="^runner_cleanup_failed$"):
        runtime._remove_owned("container", "exact", "this-runner")
    assert len(calls) == 1 and calls[0][1] == "inspect"


_BUNDLE = Path(__file__).with_name("fixtures") / "page-runner.mjs"


@pytest.fixture
def docker_homes(monkeypatch, tmp_path):
    # Colima may not mount the macOS system temp directory.
    if scratch := os.environ.get("ACHILLES_RUNTIME_TEST_ROOT"):
        pytest_tmp = tmp_path
        tmp_path = Path(scratch) / pytest_tmp.name
        tmp_path.mkdir(mode=0o700, exist_ok=True)
        monkeypatch.setenv("ACHILLES_HOME", str(tmp_path / "achilles"))
        monkeypatch.setenv("ZETA_HOME", str(tmp_path / "zeta"))
    if sys.platform == "darwin" and not tmp_path.resolve().is_relative_to(Path.home().resolve()):
        pytest.fail("docker tests on macOS need TMPDIR under $HOME", pytrace=False)
    return tmp_path


def test_docker_startup_sweeps_only_its_home(docker, docker_homes):
    async def dc(*args):
        result = await asyncio.to_thread(docker, *args)
        assert result.returncode == 0, result.stderr.decode()

    async def exercise():
        owner = secrets.token_hex(16)
        stale, other = (f"achilles-page-sweep-{owner}-{n}" for n in ("same", "other"))
        try:
            async with _serve("127.0.0.1") as (app, _):
                service = app.state.page_runtime
                store = service.store
                _seed(store, "home", _BUNDLE)
                digest = hashlib.sha256(os.fsencode(store.root.resolve())).hexdigest()
                foreign = digest[:-1] + ("0" if digest[-1] != "0" else "1")
                for name, home in ((stale, digest), (other, foreign)):
                    labels = (
                        "--label",
                        f"{runtime._OWNER}={owner}",
                        "--label",
                        f"achilles.runtime-home={home}",
                    )
                    await dc("network", "create", *labels, name)
                    await dc(
                        "create", "--name", name, "--network", name, *labels, runtime._BUILD_IMAGE
                    )
                assert await service.invoke("home", "identity", None)
                for kind in ("container", "network"):
                    result = await asyncio.to_thread(docker, kind, "inspect", stale)
                    assert result.returncode != 0, f"startup left the stale {kind} in its own home"
                    await dc(kind, "inspect", other)

                contender = guarded_app(bind_host="127.0.0.1").app
                with pytest.raises(RuntimeError, match="already being served"):
                    async with contender.router.lifespan_context(contender):
                        pytest.fail("second app acquired the same home")
                await dc("container", "inspect", service.runners["home", False].name)

            async with _serve("127.0.0.1") as (app, _):
                assert await app.state.page_runtime.invoke("home", "identity", None)
        finally:
            for name in (stale, other):
                for kind in ("container", "network"):
                    await asyncio.to_thread(runtime._remove_owned, kind, name, owner)

    asyncio.run(asyncio.wait_for(exercise(), 180))


_KILLED_HOST = """
import asyncio, sys
from pathlib import Path
from achilles.page_runtime import PageRuntime
from achilles.pages import PageStore

async def main():
    service = PageRuntime(PageStore(Path(sys.argv[1])), "127.0.0.1")
    await service.invoke("home", "identity", None)
    print(service.owner, flush=True)
    await asyncio.Event().wait()

asyncio.run(main())
"""


def test_docker_runner_does_not_outlive_a_killed_host(docker, docker_homes):
    home = Path(os.environ["ACHILLES_HOME"])
    _seed(PageStore(home), "home", _BUNDLE)
    host = subprocess.Popen(
        [sys.executable, "-c", _KILLED_HOST, str(home)], stdout=subprocess.PIPE, text=True
    )

    def owned(owner):
        return [
            docker(kind, "ls", *extra, "-q", "--filter", f"label={runtime._OWNER}={owner}")
            .stdout.decode()
            .split()
            for kind, extra in (("container", ["-a"]), ("network", []))
        ]

    try:
        owner = host.stdout.readline().strip()
        assert all(owned(owner)), "the host started no runner"
        host.kill()
        host.wait(10)
        deadline = time.monotonic() + 60
        while any(owned(owner)) and time.monotonic() < deadline:
            time.sleep(0.5)
        assert owned(owner) == [[], []], "runner container or network outlived a killed host"
    finally:
        host.kill()
        host.wait(10)
        runtime._sweep(hashlib.sha256(os.fsencode(home.resolve())).hexdigest())


def test_docker_runner_isolation(docker, monkeypatch, docker_homes):
    tmp_path = docker_homes
    zeta_home = Path(os.environ["ZETA_HOME"])
    zeta_home.mkdir(mode=0o700)
    zeta_sentinel = zeta_home / "discovery.json"
    monkeypatch.setenv("ACHILLES_ZETA_DISCOVERY", str(zeta_sentinel))
    tokens = []
    original = runtime._Invocation.accept

    def remember(call, frame, now):
        original(call, frame, now)
        tokens.append(call.token)  # Assert freshness without printing a token.

    monkeypatch.setattr(runtime._Invocation, "accept", remember)

    async def dc(*args):
        result = await asyncio.to_thread(docker, *args)
        assert result.returncode == 0, result.stderr.decode()
        return result.stdout.decode().strip()

    async def check_removed(name):
        for kind in ("container", "network"):
            result = await asyncio.to_thread(docker, kind, "inspect", name)
            assert result.returncode != 0 and (
                b"not found" in result.stderr or b"No such" in result.stderr
            )

    async def exercise():
        async with _serve("127.0.0.1") as (app, port):
            reached = []

            class Observe:
                def __init__(self, inner):
                    self.inner = inner

                async def __call__(self, scope, receive, send):
                    if scope["type"] == "http":
                        reached.append(scope["path"])
                    await self.inner(scope, receive, send)

            # Record even rejected discovery requests, not just credential disclosures.
            async def sentinel(_request):
                return PlainTextResponse("loopback-fixture")

            app.router.routes.insert(0, Route("/test-loopback", sentinel))
            app.middleware_stack = Observe(app.middleware_stack)
            origin = f"http://127.0.0.1:{port}"
            zeta_sentinel.write_text(
                json.dumps(
                    {
                        "port": port,
                        "pid": os.getpid(),
                        "controller_token": "fixture-only-controller",
                        "observer_token": "fixture-only-observer",
                        "origins": [origin],
                    }
                )
            )
            zeta_sentinel.chmod(0o600)
            service = app.state.page_runtime
            store = service.store
            secret = store.root / "synthetic-secret"
            secret.touch(mode=0o600)
            _seed(store, "home", _BUNDLE)
            _seed(store, "peer", _BUNDLE)
            with monkeypatch.context() as rules:
                rules.setattr(runtime, "_firewall_rules", lambda _gateway: b"invalid nft syntax\n")
                with pytest.raises(PageRuntimeError, match="^runner_firewall_unavailable$"):
                    await service.invoke("home", "identity", None)
            assert not service.runners
            first = await service.invoke("home", "identity", {"ok": 1})
            name = service.runners["home", False].name
            ident = await dc("container", "inspect", "--format", "{{.Id}}", name)
            second = await service.invoke("home", "identity", {"ok": 2})
            assert (first["input"], second["input"]) == ({"ok": 1}, {"ok": 2})
            assert first["pid"] != second["pid"] and first["ppid"] == second["ppid"]
            assert len(tokens) == 2 and len(set(tokens)) == 2, "invocation tokens must differ"
            assert await dc("container", "inspect", "--format", "{{.Id}}", name) == ident
            gateway = await dc(
                "network", "inspect", "--format", "{{(index .IPAM.Config 0).Gateway}}", name
            )
            check = await dc("container", "inspect", "--format", "{{json .Mounts}}", name)
            assert {m["Destination"] for m in json.loads(check)} == {
                "/run/achilles-server.mjs",
                "/run/achilles-supervisor.ts",
            }
            assert all(not m["RW"] for m in json.loads(check))
            for m in json.loads(check):
                src = Path(m["Source"])
                assert src.stat().st_mode & 0o777 == 0o600
                assert src.parent.stat().st_mode & 0o777 == 0o700

            fixture = f"achilles-page-gate-{service.owner}"
            # Publish only the synthetic fixture, on the runner's VM-side gateway address.
            try:
                await dc(
                    "run",
                    "-d",
                    "--name",
                    fixture,
                    "--label",
                    f"{runtime._OWNER}={service.owner}",
                    "-p",
                    f"{gateway}::8080",
                    "--entrypoint=bun",
                    runtime._BUILD_IMAGE,
                    "-e",
                    'Bun.serve({port:8080,fetch:()=>new Response("outbound-fixture")})',
                )
                fixture_port = int((await dc("port", fixture, "8080/tcp")).rsplit(":", 1)[-1])
                assert fixture_port != 5191
                assert await service.invoke("peer", "identity", None)
                peer = service.runners["peer", False].name
                peer_ip = await dc(
                    "inspect",
                    "--format",
                    "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
                    peer,
                )
                claimed = []

                async def claim():
                    claimed.append(True)
                    return True

                peer_listener = asyncio.create_task(
                    service.invoke("peer", "listener", None, claim_job=claim)
                )
                try:
                    local_probe = [
                        "bun",
                        "-e",
                        'const r = await fetch("http://127.0.0.1:32801"); '
                        'if (await r.text() !== "peer") process.exit(1);',
                    ]
                    async with asyncio.timeout(10):
                        while (
                            await asyncio.to_thread(docker, "exec", peer, *local_probe)
                        ).returncode != 0:
                            await asyncio.sleep(0.05)
                    assert claimed == [True]
                    with pytest.raises(PageRuntimeError, match="^runtime_busy$"):
                        await service.invoke("home", "identity", None, claim_job=claim)
                    assert claimed == [True], "the second job must not acquire a lease"
                    result = await service.invoke(
                        "home",
                        "isolation",
                        {
                            "origin": origin,
                            "port": port,
                            "peer": f"http://{peer_ip}:32801",
                            "fixture": f"http://{gateway}:{fixture_port}",
                            "paths": [str(secret), str(zeta_sentinel), str(tmp_path), str(_BUNDLE)],
                        },
                    )
                    assert result["positive"] == "reachable:200"
                    assert len(result["caps"]) == 5
                    assert all(int(cap.split()[1], 16) == 0 for cap in result["caps"])
                    assert result["noNewPrivs"]
                    assert {k: v for k, v in result["network"].items() if v != "unreachable"} == {}
                    assert not any(result["files"].values()), result
                    assert not reached, (
                        "runner reached the host sentinel or the real discovery endpoint"
                    )
                finally:
                    peer_listener.cancel()
                    await asyncio.gather(peer_listener, return_exceptions=True)
                await check_removed(peer)
            finally:
                await asyncio.to_thread(runtime._remove_owned, "container", fixture, service.owner)

            for export, code in (
                ("stall", "handler_timeout"),
                ("exit", "handler_exit"),
                ("overflow", "result_too_large"),
                ("logOverflow", "handler_log_overflow"),
                ("badResponse", "handler_protocol"),
            ):
                with pytest.raises(PageRuntimeError, match=f"^{code}$"):
                    await service.invoke(
                        "home", export, None, timeout=0.5 if export == "stall" else 5
                    )
                assert await dc("container", "inspect", "--format", "{{.Id}}", name) == ident

            assert await service.invoke("peer", "identity", None)
            peer_id = await dc("container", "inspect", "--format", "{{.Id}}", peer)
            for export in ("killSupervisor", "oom", "orphan"):
                since = str(int(time.time()) - 1)
                with pytest.raises(PageRuntimeError, match="^runner_unavailable$"):
                    await service.invoke("home", export, None, timeout=12)
                await check_removed(name)
                assert await dc("container", "inspect", "--format", "{{.Id}}", peer) == peer_id
                if export == "oom":
                    events = await dc(
                        "events",
                        "--since",
                        since,
                        "--until",
                        str(time.time()),
                        "--filter",
                        f"container={ident}",
                        "--filter",
                        "event=oom",
                        "--format",
                        "{{.Action}}",
                    )
                    assert "oom" in events.splitlines(), "Docker did not report cgroup OOM"
                assert await service.invoke("home", "identity", None)
                new_id = await dc("container", "inspect", "--format", "{{.Id}}", name)
                assert new_id != ident
                ident = new_id

            for raw in (b"invalid frame\n", b"x" * (runtime._FRAME + 1)):
                runner = service.runners["home", False]
                runner.app.stdin.write(raw)
                await asyncio.wait_for(runner.task, 10)
                assert runner.error == "runner_unavailable"
                await check_removed(name)
                assert await service.invoke("home", "identity", None)

            for page in ("three", "four", "five"):
                _seed(store, page, _BUNDLE)
                assert await service.invoke(page, "identity", None)
            assert {page for page, job in service.runners if not job} == {
                "home",
                "three",
                "four",
                "five",
            }
            await check_removed(peer)
            names = [runner.name for runner in service.runners.values()]
            summaries = {e["summary"] for e in store.page_events("home")["events"]}
            assert {"runner_crashed", "runner_restarted"} <= summaries
        for owned in names:
            await check_removed(owned)
        assert not service.runners

    asyncio.run(asyncio.wait_for(exercise(), 180))
