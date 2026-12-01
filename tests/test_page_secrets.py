import asyncio
import json
import secrets
import sqlite3
import stat
from contextlib import closing

import homes
import pytest
from starlette.testclient import TestClient
from test_page_routes import package
from test_page_runtime import _seed, docker, docker_homes  # noqa: F401 -- Docker gate fixtures

from achilles import page_routes
from achilles.page_package import validate_files
from achilles.page_runtime import PageRuntime
from achilles.page_secrets import InvalidSecret, SecretRedactor
from achilles.pages import PageStore
from achilles.validation import ValidationError


def _package(names=("API_KEY",)):
    files = package()
    manifest = json.loads(files["page.json"])
    files["page.json"] = json.dumps({**manifest, "secrets": list(names)})
    return files


def _declare(store, page="home", revision=1, names=("API_KEY",)):
    with store.transaction() as db:
        db.execute(
            "INSERT OR IGNORE INTO code_revision (page_id,version,source,dependencies,created_at) "
            "VALUES(?,?,'client','{}','now')",
            (page, revision),
        )
        db.execute(
            "UPDATE code_revision SET files=? WHERE page_id=? AND version=?",
            (json.dumps(_package(names)), page, revision),
        )
        db.execute("UPDATE page SET active_code_revision=? WHERE id=?", (revision, page))


@pytest.mark.parametrize("names", [("../../x",), ("x", "X"), ("",), ("ümlaut",), (123,)])
def test_invalid_secret_declaration(names):
    with pytest.raises(ValidationError) as exc:
        validate_files(_package(names))
    assert exc.value.code == "invalid_manifest"
    assert exc.value.path == "/files/page.json/secrets"


def test_grant_and_revision_intersection(tmp_path):
    store = PageStore(tmp_path)
    value = f"synthetic:{secrets.token_hex(16)}"
    _declare(store)
    with store.transaction() as db:
        db.execute(
            "INSERT INTO page(id,route,title,created_at,updated_at) "
            "VALUES('peer','/peer','peer','now','now')"
        )
    _declare(store, "peer")
    assert store.invocation_secrets("home", 1, "hello") == {}
    with pytest.raises(InvalidSecret):
        store.change_page_secret("home", "UNDECLARED", value=value)
    assert store.change_page_secret("home", "API_KEY", value=value) == {
        "name": "API_KEY",
        "status": "granted",
    }
    path = tmp_path / "secrets/home/API_KEY"
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert all(
        stat.S_IMODE(folder.stat().st_mode) == 0o700 for folder in (path.parent, path.parent.parent)
    )
    assert store.invocation_secrets("home", 1, "undeclared") == {}
    assert store.page_secret_status("home")[0]["last_used_at"] is None
    assert store.invocation_secrets("peer", 1, "hello") == {}
    snapshot = store.invocation_secrets("home", 1, "hello")
    assert snapshot == {"API_KEY": value}
    assert store.page_secret_status("home")[0]["last_used_at"]
    assert store.inspect_page("home")["secrets"] == {
        "declared": ["API_KEY"],
        "granted": ["API_KEY"],
        "missing": [],
    }
    _declare(store, revision=2, names=("api_key",))
    assert store.invocation_secrets("home", 2, "hello") == {}
    with pytest.raises(InvalidSecret):
        store.change_page_secret("home", "api_key", value=value)
    _declare(store, revision=2, names=())
    assert store.invocation_secrets("home", 2, "hello") == {}
    store.change_page_secret("home", "API_KEY", revoke=True)
    assert not path.exists()
    assert snapshot == {"API_KEY": value}
    _declare(store, revision=3)
    assert store.invocation_secrets("home", 3, "hello") == {}
    assert store.inspect_page("home")["secrets"]["missing"] == ["API_KEY"]
    with sqlite3.connect(tmp_path / "achilles.sqlite3") as db:
        assert value not in "\n".join(db.iterdump())


def test_case_variant_cannot_declare_or_mutate_existing_grant(tmp_path):
    store = PageStore(tmp_path)
    _declare(store)
    store.change_page_secret("home", "API_KEY", value="synthetic-canonical")
    with pytest.raises(ValidationError) as exc:
        validate_files(_package(("api_key",)))
    assert exc.value.code == "invalid_manifest"
    for args in ({"value": "synthetic-case-variant"}, {"revoke": True}):
        with pytest.raises(InvalidSecret):
            store.change_page_secret("home", "api_key", **args)
    assert store.invocation_secrets("home", 1, "hello") == {"API_KEY": "synthetic-canonical"}


def test_unavailable_secret_is_left_out_and_warned_once_per_change(tmp_path):
    store = PageStore(tmp_path)
    _declare(store, names=("API_KEY", "UNUSED"))
    value = f"synthetic:{secrets.token_hex(16)}"
    store.change_page_secret("home", "API_KEY", value=value)

    def warnings():
        return [
            event["summary"]
            for event in reversed(store.page_events("home")["events"])
            if event["summary"].startswith("Secret unavailable")
        ]

    for _ in range(3):
        assert store.invocation_secrets("home", 1, "hello") == {"API_KEY": value}
    assert warnings() == ["Secret unavailable: UNUSED"]
    store.change_page_secret("home", "API_KEY", revoke=True)
    for _ in range(3):
        assert store.invocation_secrets("home", 1, "hello") == {}
    assert warnings() == ["Secret unavailable: UNUSED", "Secret unavailable: API_KEY, UNUSED"]
    assert value not in json.dumps(store.page_events("home"))


@pytest.mark.parametrize("component", ["secrets", "home", "API_KEY"])
def test_secret_paths_refuse_symlinks(tmp_path, component):
    store = PageStore(tmp_path)
    _declare(store)
    store.change_page_secret("home", "API_KEY", value="synthetic-original")
    path = tmp_path / "secrets"
    if component != "secrets":
        path /= "home"
    if component == "API_KEY":
        path /= "API_KEY"
    target = tmp_path / "symlink-target"
    path.rename(target)
    path.symlink_to(target, target_is_directory=target.is_dir())
    assert store.invocation_secrets("home", 1, "hello") == {}
    if component != "API_KEY":
        with pytest.raises(OSError):
            store.change_page_secret("home", "API_KEY", value="synthetic-replacement")
        with pytest.raises(OSError):
            store.change_page_secret("home", "API_KEY", revoke=True)
        original = (target / "home" if component == "secrets" else target) / "API_KEY"
        assert original.read_text() == "synthetic-original"
    else:
        store.change_page_secret("home", "API_KEY", value="synthetic-replacement")
        assert not path.is_symlink()
        assert target.read_text() == "synthetic-original"


def test_secrets_migration_backs_up_before_create(tmp_path):
    store = PageStore(tmp_path)
    _declare(store)
    with store.transaction() as db:
        db.execute("DROP TABLE page_secret")
        db.execute("PRAGMA user_version = 10")
    backup = tmp_path / "achilles.sqlite3.pre-page-secrets-v10.backup"
    assert not backup.exists()
    migrated = PageStore(tmp_path)
    assert migrated.page_secret_status("home")[0]["status"] == "missing"
    with sqlite3.connect(backup) as db:
        assert db.execute("PRAGMA user_version").fetchone() == (10,)
        assert db.execute("SELECT COUNT(*) FROM code_revision").fetchone() == (1,)
        assert not db.execute("SELECT 1 FROM sqlite_master WHERE name='page_secret'").fetchone()
    with closing(sqlite3.connect(tmp_path / "achilles.sqlite3")) as db:
        assert db.execute("PRAGMA user_version").fetchone() == (12,)
    with closing(sqlite3.connect(tmp_path / "achilles.sqlite3.pre-page-webhooks-v11.backup")) as db:
        assert db.execute("PRAGMA user_version").fetchone() == (11,)
    original = backup.read_bytes()
    PageStore(tmp_path)
    assert backup.read_bytes() == original


def test_secret_api_requires_shell_and_only_returns_metadata(tmp_path, monkeypatch):
    monkeypatch.setenv("ACHILLES_HOME", str(tmp_path))
    store = PageStore(tmp_path)
    _declare(store)
    app = homes.app(bind_host="127.0.0.1")
    shell = {"x-achilles-shell": app.app.state.shell_token}
    bearer = {"authorization": f"Bearer {store.ensure_credential('home')}"}
    value = f"synthetic:{secrets.token_hex(16)}"
    with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 1234)) as client:
        url = "/api/pages/home/secrets"
        for headers in (bearer, shell | {"origin": "null"}):
            assert client.get(url, headers=headers).status_code == 403
            assert (
                client.put(f"{url}/API_KEY", headers=headers, json={"value": value}).status_code
                == 403
            )
            assert client.delete(f"{url}/API_KEY", headers=headers).status_code == 403
        response = client.put(f"{url}/API_KEY", headers=shell, json={"value": value})
        assert response.json() == {"name": "API_KEY", "status": "granted"}
        assert response.headers["cache-control"] == "no-store"
        assert client.get(url, headers=shell).json() == [
            {"name": "API_KEY", "declared": True, "status": "granted", "last_used_at": None}
        ]
        prefix = "x" * 1999
        report = client.post(
            "/api/pages/home/runtime-error",
            headers=bearer,
            json={"revision": 1, "error": prefix + value},
        )
        assert report.json()["error"].startswith(prefix + "[")
        assert value not in report.text
        assert value not in json.dumps(store.page_events("home"))
        assert value not in store.page_code("home")["runtime_error"]
        assert client.delete(f"{url}/API_KEY", headers=shell).json() == {
            "name": "API_KEY",
            "status": "revoked",
        }


def test_redactor_replaces_exact_values_in_nested_keys_and_strings():
    value = 'test\nwith"quotes😀'
    redact = SecretRedactor([value, value + "more"]).redact
    assert redact({value: [value + "more", 1, True, None, "ok"]}) == {
        "[redacted]": ["[redacted]", 1, True, None, "ok"]
    }
    assert "[redacted]" not in SecretRedactor(["[redacted]"]).redact("[redacted]")


def test_runner_secret_snapshot_and_redaction(docker, docker_homes):  # noqa: F811
    tmp_path = docker_homes
    code = tmp_path / "probe.mjs"
    code.write_text("""
export async function hello(request, ctx) {
    const key = ctx.secrets.API_KEY;
    if (!key) return {status: 200, headers: {}, body: {configured: false}};
    if (request.query.mode === 'slow') await Bun.sleep(2000);
    if (request.query.mode === 'overflow') process.stderr.write(key.repeat(65536));
    process.stderr.write('x '.repeat(999) + key);
    if (request.query.mode === 'error') throw Error(key);
    return {status: 200, headers: {},
            body: {echo: key, env: JSON.stringify(process.env)}};
}
export function undeclared(input, ctx) { return Object.keys(ctx.secrets); }
""")
    store = PageStore(tmp_path)
    for page in ("home", "peer"):
        _seed(store, page, code)
    _declare(store)
    value = f"test:{secrets.token_hex(16)}"
    store.change_page_secret("home", "API_KEY", value=value)

    async def exercise():
        runtime = PageRuntime(store, "127.0.0.1")
        try:

            async def route(mode="echo", page="home"):
                return await page_routes.call_page_route(
                    runtime, page, {"method": "GET", "path": "/hello", "query": {"mode": mode}}
                )

            good = await route()
            assert good["body"]["echo"] == "[redacted]"
            assert good["logs"].endswith(" [r")
            assert value not in json.dumps(good)
            assert (
                value
                not in docker("inspect", runtime.runners[("home", False)].name).stdout.decode()
            )
            failed = await route("error")
            assert failed["error"] == "handler_failed" and failed["logs"].endswith(" [r")
            overflow = await route("overflow")
            assert overflow["error"] == "handler_log_overflow" and overflow["logs"] == ""
            assert await runtime.invoke("home", "undeclared", None) == []
            _declare(store, "peer", names=())
            assert (await route(page="peer"))["body"] == {"configured": False}
            running = asyncio.create_task(route("slow"))
            try:
                async with asyncio.timeout(10):
                    while runtime.runners[("home", False)].invocation is None:
                        assert not running.done()
                        await asyncio.sleep(0.01)
                store.change_page_secret("home", "API_KEY", revoke=True)
                assert (await asyncio.wait_for(running, 10))["body"]["echo"] == "[redacted]"
                # The page keeps running: the revoked name is simply absent from ctx.secrets.
                assert (await route())["body"] == {"configured": False}
                assert (await runtime.invoke("home", "hello", None))["body"] == {
                    "configured": False
                }
            finally:
                if not running.done():
                    running.cancel()
                    await asyncio.wait_for(asyncio.gather(running, return_exceptions=True), 10)
            assert value not in json.dumps(store.page_events("home"))
            assert value not in json.dumps(store.inspect_page("home", include_events=True))
            assert all(
                value.encode() not in artifact.read_bytes()
                for artifact in (tmp_path / "bundles").glob("*.mjs")
            )
        finally:
            await runtime.aclose()

    asyncio.run(exercise())


def test_job_secret_snapshot_and_redaction(docker, docker_homes):  # noqa: F811
    from achilles.page_jobs import PageJobs

    code = docker_homes / "job.mjs"
    code.write_text("""
export async function work(input, ctx) {
    const key = ctx.secrets.API_KEY;
    if (!key) throw Error('missing private injection');
    const start = await ctx.enqueueJob('followup', { phase: 'start' });
    while (!(await ctx.sql('SELECT 1 FROM ready')).rows.length) await Bun.sleep(20);
    await ctx.enqueueJob('followup', { echo: key }, {idempotencyKey: key});
    process.stderr.write('x '.repeat(999) + key);
    return { [key]: [key], input, job: ctx.job,
             envPresent: Object.values(process.env).includes(key),
             started: !!start.id };
}
export function followup(input) { return input; }
""")
    store = PageStore(docker_homes)
    _seed(store, "home", code)
    files = _package()
    manifest = json.loads(files["page.json"])
    manifest.update(
        jobs=[
            {"name": "work", "export": "work", "max_attempts": 2},
            {"name": "followup", "export": "followup"},
        ],
        capabilities=["sql"],
    )
    files["page.json"] = json.dumps(manifest)
    with store.transaction() as db:
        db.execute("UPDATE code_revision SET files=?", (json.dumps(files),))
    sql_path = docker_homes / "pages/home/data.sqlite3"
    with sqlite3.connect(sql_path) as db:
        db.execute("CREATE TABLE ready (flag)")
    value = f"test:{secrets.token_hex(8)}"
    store.change_page_secret("home", "API_KEY", value=value)

    async def exercise():
        runtime = PageRuntime(store, "127.0.0.1")
        jobs = PageJobs(runtime)
        receipt = jobs.enqueue("home", {"name": "work", "input": {"echo": value}})
        attempt = asyncio.create_task(jobs._attempt(jobs._ready()[0]))
        try:
            async with asyncio.timeout(40):
                while not any(row["name"] == "followup" for row in jobs.list("home")):
                    assert not attempt.done(), jobs.inspect("home", receipt["id"])
                    await asyncio.sleep(0.02)
            for runner in runtime.runners.values():
                assert value not in docker("inspect", runner.name).stdout.decode()
            store.change_page_secret("home", "API_KEY", revoke=True)
            with sqlite3.connect(sql_path) as db:
                db.execute("INSERT INTO ready VALUES (1)")
            assert await asyncio.wait_for(attempt, 10)
            done = jobs.inspect("home", receipt["id"])
            assert done["status"] == "succeeded"
            assert done["input"] == {"echo": "[redacted]"}
            assert done["output"] == {
                "[redacted]": ["[redacted]"],
                "input": done["input"],
                "job": {"id": "[redacted]", "name": "work", "attempt": 1},
                "envPresent": False,
                "started": True,
            }
            assert done["logs"].endswith(" [redacted]")  # the tail is kept
            for row in jobs.list("home"):
                if row["name"] == "followup":
                    jobs.cancel("home", row["id"])
            denied = jobs.enqueue("home", {"name": "work"})
            assert await asyncio.wait_for(jobs._attempt(jobs._ready()[0]), 10)
            failed = jobs.inspect("home", denied["id"])
            assert (failed["status"], failed["attempt"], failed["error"]) == (
                "queued",
                1,
                "handler_failed",
            )
            assert failed["message"] == "missing private injection"
            health = jobs.list("home", health=True)
            assert value not in json.dumps(health)
            assert any(
                row["output_preview"] and "[redacted]" in row["output_preview"] for row in health
            )
            events = store.page_events("home")["events"]
            assert any(event["summary"] == "Secret unavailable: API_KEY" for event in events)
            with sqlite3.connect(docker_homes / "achilles.sqlite3") as db:
                assert value not in "\n".join(db.iterdump())
                assert db.execute(
                    "SELECT COUNT(*) FROM page_job WHERE input=?", ('{"echo":"[redacted]"}',)
                ).fetchone() == (2,)
        finally:
            attempt.cancel()
            await asyncio.wait_for(asyncio.gather(attempt, return_exceptions=True), 10)
            await runtime.aclose()

    asyncio.run(exercise())


def test_job_attempt_uses_its_pinned_revision_secrets(docker, docker_homes):  # noqa: F811
    from achilles.page_jobs import PageJobs

    code = docker_homes / "keys.mjs"
    code.write_text("export function keys(input, ctx) { return Object.keys(ctx.secrets); }\n")
    store = PageStore(docker_homes)

    def publish(revision, names):
        _seed(store, "home", code, revision)
        files = _package(names)
        manifest = json.loads(files["page.json"])
        manifest["jobs"] = [{"name": "keys", "export": "keys"}]
        files["page.json"] = json.dumps(manifest)
        with store.transaction() as db:
            db.execute(
                "UPDATE code_revision SET files=? WHERE page_id='home' AND version=?",
                (json.dumps(files), revision),
            )

    publish(1, ("API_KEY",))
    store.change_page_secret("home", "API_KEY", value=f"test:{secrets.token_hex(8)}")

    async def exercise():
        runtime = PageRuntime(store, "127.0.0.1")
        jobs = PageJobs(runtime)
        try:
            # Declared on the pinned revision 1, though the active revision 2 does not declare it.
            pinned_old = jobs.enqueue("home", {"name": "keys"})
            publish(2, ())
            pinned_new = jobs.enqueue("home", {"name": "keys"})
            for _ in range(2):
                assert await asyncio.wait_for(jobs._attempt(jobs._ready()[0]), 40)
            old, new = (
                jobs.inspect("home", pinned_old["id"]),
                jobs.inspect("home", pinned_new["id"]),
            )
            assert (old["pinned_revision"], old["status"], old["output"]) == (
                1,
                "succeeded",
                ["API_KEY"],
            )
            assert (new["pinned_revision"], new["status"], new["output"]) == (2, "succeeded", [])
        finally:
            await runtime.aclose()

    asyncio.run(exercise())
