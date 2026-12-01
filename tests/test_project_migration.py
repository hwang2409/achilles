"""POST /api/zeta/project-migration: back up and name the old page chats the browser moves into
the "achilles pages" zeta project. Synthetic homes only (conftest points both at tmp_path)."""

import json
import os
from pathlib import Path

import homes
from starlette.testclient import TestClient

from achilles.pages import PageStore

PROJECT = "p_" + "a" * 32
OTHER = "p_" + "b" * 32


def sid(n: int) -> str:
    return f"{n:032x}"


class Homes:
    def __init__(self, tmp_path: Path, monkeypatch):
        self.achilles = Path(os.environ["ACHILLES_HOME"])
        self.zeta = Path(os.environ["ZETA_HOME"])
        monkeypatch.setenv("ACHILLES_ZETA_HOME", str(self.zeta))
        self.client = TestClient(
            homes.app(),
            client=("127.0.0.1", 1234),
            headers={"host": "127.0.0.1:5190", "origin": "http://127.0.0.1:5190"},
        )
        self.store = PageStore(self.achilles)
        self.pages = (self.achilles / "pages").resolve()
        self.project(PROJECT, self.pages)

    def project(self, project_id: str, root: Path) -> None:
        folder = self.zeta / "projects" / project_id
        folder.mkdir(parents=True)
        document = {"project_id": project_id, "canonical_integration_root": str(root)}
        (folder / "project.json").write_text(json.dumps(document))

    def session(self, session_id, *, cwd=None, project_id=None, chat=True, title=None) -> bytes:
        folder = self.zeta / "sessions" / session_id
        folder.mkdir(parents=True, exist_ok=True)
        meta = {
            "session_id": session_id,
            "cwd": str(cwd or self.pages / "home" / "workspace"),
            "project_id": project_id,
            "title": title,
        }
        raw = json.dumps(meta).encode()
        (folder / "meta.json").write_bytes(raw)
        if chat:
            self.store.register_chat("home", session_id)
        return raw

    def post(self, project_id=PROJECT, token=True, failed=None):
        headers = {"x-achilles-shell": self.client.app.app.state.shell_token} if token else {}
        body = {"project_id": project_id} | ({"failed": failed} if failed is not None else {})
        response = self.client.post("/api/zeta/project-migration", json=body, headers=headers)
        assert response.status_code == 200, response.text
        assert response.headers["cache-control"] == "no-store"
        return response.json()

    def backups(self) -> dict[str, dict[str, bytes]]:
        root = self.achilles / "backups"
        if not root.exists():
            return {}
        return {
            folder.name: {item.name: item.read_bytes() for item in folder.iterdir()}
            for folder in root.iterdir()
            if folder.is_dir()
        }


def test_old_page_chats_are_backed_up_once_and_named(tmp_path, monkeypatch) -> None:
    h = Homes(tmp_path, monkeypatch)
    old = h.session(sid(1))
    h.session(sid(2), project_id=PROJECT)  # joined already
    h.session(sid(3), cwd=tmp_path / "elsewhere")  # not a page workspace
    h.session(sid(4), chat=False)  # a zeta session that is not an achilles chat
    first = h.post()
    assert first["sessions"] == [sid(1)]
    [(folder, files)] = h.backups().items()
    assert folder.startswith("pre-project-migration-") and first["backup"] == folder
    assert files == {f"{sid(1)}.meta.json": old}
    # zeta rewrites the metadata on resume (the chat is still project-less, so still a candidate):
    # a later call keeps the first copy and the one folder
    assert h.session(sid(1), title="renamed", chat=False) != old
    h.session(sid(5))
    second = h.post()
    assert second["backup"] == first["backup"] and second["sessions"] == [sid(1), sid(5)]
    assert h.backups()[folder][f"{sid(1)}.meta.json"] == old
    assert sorted(h.backups()[folder]) == [f"{sid(1)}.meta.json", f"{sid(5)}.meta.json"]


def test_no_chat_left_writes_the_done_marker_and_later_calls_read_nothing(
    tmp_path, monkeypatch
) -> None:
    h = Homes(tmp_path, monkeypatch)
    h.session(sid(1))
    assert h.post()["sessions"] == [sid(1)]
    h.session(sid(1), project_id=PROJECT)  # zeta moved it
    assert h.post() == {"done": True}
    marker = json.loads((h.achilles / "backups/project-migration-done.json").read_text())
    assert marker["project_id"] == PROJECT
    before = h.backups()
    # done: even a broken zeta home is never read again, and nothing changes
    (h.zeta / "projects" / PROJECT / "project.json").unlink()
    h.session(sid(9))
    assert h.post() == {"done": True}
    assert h.backups() == before


def test_run_cap_names_25_chats_and_backs_up_all(tmp_path, monkeypatch) -> None:
    h = Homes(tmp_path, monkeypatch)
    for n in range(1, 31):
        h.session(sid(n))
    result = h.post()
    assert len(result["sessions"]) == 25
    [files] = h.backups().values()
    assert len(files) == 30


def test_unset_zeta_home_is_a_no_op_that_reads_no_file(tmp_path, monkeypatch) -> None:
    h = Homes(tmp_path, monkeypatch)
    h.session(sid(1))
    monkeypatch.delenv("ACHILLES_ZETA_HOME")
    import achilles.project_migration as migration

    opened: list[object] = []
    real_open = migration.os.open
    monkeypatch.setattr(
        migration.os, "open", lambda *a, **k: opened.append(a[0]) or real_open(*a, **k)
    )
    # quiet: the browser treats it like done for this page load
    assert h.post() == {"not_configured": "ACHILLES_ZETA_HOME is not set"}
    assert opened == []
    assert not (h.achilles / "backups").exists()


def test_a_home_that_is_not_serves_refuses_before_any_backup(tmp_path, monkeypatch) -> None:
    h = Homes(tmp_path, monkeypatch)
    h.session(sid(1))
    # a project id zeta never created here: this is not the home zeta serve uses
    assert "has no project" in h.post(project_id=OTHER)["refused"]
    # a project at another root
    h.project(OTHER, tmp_path / "other")
    assert "is not registered on" in h.post(project_id=OTHER)["refused"]
    assert "zeta project id" in h.post(project_id="../../etc")["refused"]
    # a project inside the pages root would take some chats instead of the pages project
    h.project("p_" + "c" * 32, h.pages / "home")
    assert "inside" in h.post()["refused"]
    assert h.backups() == {}
    # the browser gets the reason, never a local path
    for answer in (h.post(), h.post(project_id=OTHER)):
        assert str(tmp_path) not in json.dumps(answer), answer


def test_a_fresh_zeta_home_without_sessions_is_done_not_refused(tmp_path, monkeypatch) -> None:
    h = Homes(tmp_path, monkeypatch)
    assert not (h.zeta / "sessions").exists()  # zeta made no session yet: nothing to move
    assert h.post() == {"done": True}


def test_the_backup_folder_is_named_without_its_local_path(tmp_path, monkeypatch) -> None:
    h = Homes(tmp_path, monkeypatch)
    h.session(sid(1))
    answer = h.post()
    assert str(tmp_path) not in json.dumps(answer), answer


def test_symlinked_sessions_are_never_read_or_backed_up(tmp_path, monkeypatch) -> None:
    h = Homes(tmp_path, monkeypatch)
    outside = tmp_path / "outside"
    outside.mkdir()
    meta = {"session_id": sid(1), "cwd": str(h.pages / "home/workspace"), "project_id": None}
    (outside / "meta.json").write_text(json.dumps(meta))
    (h.zeta / "sessions").mkdir(parents=True)
    (h.zeta / "sessions" / sid(1)).symlink_to(outside)
    h.store.register_chat("home", sid(1))
    (h.zeta / "sessions" / sid(2)).mkdir()
    meta2 = {**meta, "session_id": sid(2)}
    (outside / "meta2.json").write_text(json.dumps(meta2))
    (h.zeta / "sessions" / sid(2) / "meta.json").symlink_to(outside / "meta2.json")
    h.store.register_chat("home", sid(2))
    h.session(sid(3))
    assert h.post()["sessions"] == [sid(3)]
    [files] = h.backups().values()
    assert sorted(files) == [f"{sid(3)}.meta.json"]


def test_a_session_entry_that_is_not_a_directory_is_skipped(tmp_path, monkeypatch) -> None:
    h = Homes(tmp_path, monkeypatch)
    h.session(sid(2))
    (h.zeta / "sessions" / sid(1)).write_text("not a session dir")
    h.store.register_chat("home", sid(1))
    assert h.post()["sessions"] == [sid(2)]
    [files] = h.backups().values()
    assert sorted(files) == [f"{sid(2)}.meta.json"]


def test_an_oversize_meta_json_is_skipped(tmp_path, monkeypatch) -> None:
    from achilles import project_migration

    h = Homes(tmp_path, monkeypatch)
    h.session(sid(1))
    h.session(sid(2))
    with open(h.zeta / "sessions" / sid(1) / "meta.json", "ab") as handle:
        handle.write(b" " * project_migration.META_MAX_BYTES)  # still valid JSON, too big
    assert h.post()["sessions"] == [sid(2)]
    [files] = h.backups().values()
    assert sorted(files) == [f"{sid(2)}.meta.json"]


def test_route_needs_the_shell_token(tmp_path, monkeypatch) -> None:
    h = Homes(tmp_path, monkeypatch)
    h.session(sid(1))
    response = h.client.post("/api/zeta/project-migration", json={"project_id": PROJECT})
    assert response.status_code == 403
    assert h.backups() == {}


def test_chat_session_ids_lists_every_chat_oldest_first(tmp_path, monkeypatch) -> None:
    h = Homes(tmp_path, monkeypatch)
    for n in (3, 1, 2):
        h.store.register_chat("home", sid(n))
    with h.store.transaction() as db:
        db.execute("UPDATE chat SET message_sent=0 WHERE session_id=?", (sid(1),))  # unsent too
    assert h.store.chat_session_ids() == [sid(3), sid(1), sid(2)]


def test_a_cwd_that_only_looks_inside_the_pages_root_is_not_a_candidate(
    tmp_path, monkeypatch
) -> None:
    h = Homes(tmp_path, monkeypatch)
    outside = tmp_path / "outside"
    outside.mkdir()
    h.session(sid(1), cwd=f"{h.pages}/../outside")
    (h.pages / "home").mkdir(parents=True, exist_ok=True)
    (h.pages / "home" / "link").symlink_to(outside)
    h.session(sid(2), cwd=h.pages / "home" / "link")
    h.session(sid(3))
    assert h.post()["sessions"] == [sid(3)]
    [files] = h.backups().values()
    assert sorted(files) == [f"{sid(3)}.meta.json"]


def test_a_meta_json_that_is_not_an_object_is_skipped(tmp_path, monkeypatch) -> None:
    h = Homes(tmp_path, monkeypatch)
    h.session(sid(1))
    (h.zeta / "sessions" / sid(1) / "meta.json").write_text("[1, 2]")
    h.session(sid(2))
    assert h.post()["sessions"] == [sid(2)]


def test_chats_the_browser_could_not_move_go_last(tmp_path, monkeypatch) -> None:
    h = Homes(tmp_path, monkeypatch)
    for n in range(1, 31):
        h.session(sid(n))
    assert h.post()["sessions"] == [sid(n) for n in range(1, 26)]
    # these always fail: they must not keep the other chats out of the capped list
    first = h.post(failed=[sid(n) for n in range(1, 26)] + ["not-an-id"])["sessions"]
    assert first == [sid(n) for n in range(26, 31)] + [sid(n) for n in range(1, 21)]
    # the server remembers them for this process: a later call without the report keeps the order
    assert h.post()["sessions"] == first


def test_a_meta_read_error_refuses_and_never_writes_the_done_marker(tmp_path, monkeypatch) -> None:
    from achilles import project_migration

    h = Homes(tmp_path, monkeypatch)
    h.session(sid(1))
    h.session(sid(2))
    real = project_migration._read_regular

    def denied(directory_fd, name):
        if name == "meta.json":
            raise PermissionError(13, "Permission denied", name)
        return real(directory_fd, name)

    monkeypatch.setattr(project_migration, "_read_regular", denied)
    answer = h.post()
    assert "refused" in answer, answer  # not done: these chats were not read, not gone
    assert not (h.achilles / "backups" / project_migration.DONE_MARKER).exists()
    assert h.backups() == {}


def test_a_close_error_never_hides_the_read_error(tmp_path, monkeypatch, caplog) -> None:
    from achilles import project_migration

    h = Homes(tmp_path, monkeypatch)
    h.session(sid(1))
    sessions = str(h.zeta.resolve() / "sessions")
    real_open, real_close = project_migration.os.open, project_migration.os.close
    real_read = project_migration._read_regular
    sessions_fds: list[int] = []

    def tracking_open(path, *args, **kwargs):
        fd = real_open(path, *args, **kwargs)
        if str(path) == sessions:
            sessions_fds.append(fd)
        return fd

    def denied(directory_fd, name):
        if name == "meta.json":
            raise PermissionError(13, "Permission denied", name)
        return real_read(directory_fd, name)

    def failing_close(fd):
        real_close(fd)  # really closed: the test leaks no fd
        if fd in sessions_fds:
            sessions_fds.remove(fd)
            raise OSError(5, "Input/output error on close")

    monkeypatch.setattr(project_migration.os, "open", tracking_open)
    monkeypatch.setattr(project_migration.os, "close", failing_close)
    monkeypatch.setattr(project_migration, "_read_regular", denied)
    with caplog.at_level("WARNING", logger=project_migration.__name__):
        answer = h.post()
    assert "Permission denied" in answer["refused"], answer
    assert "Input/output error on close" not in answer["refused"]
    assert any(
        "Input/output error on close" in str(record.exc_info[1]) for record in caplog.records
    ), caplog.records


def test_a_missing_session_dir_is_still_gone(tmp_path, monkeypatch) -> None:
    h = Homes(tmp_path, monkeypatch)
    h.store.register_chat("home", sid(1))  # no zeta session dir: deleted
    h.session(sid(2))
    assert h.post()["sessions"] == [sid(2)]
    (h.zeta / "sessions" / sid(2) / "meta.json").unlink()  # meta.json gone too
    assert h.post() == {"done": True}


def test_failed_ids_that_are_not_candidates_are_never_named_or_backed_up(
    tmp_path, monkeypatch
) -> None:
    h = Homes(tmp_path, monkeypatch)
    h.session(sid(1))
    h.session(sid(2), chat=False)  # a zeta session that is not an achilles chat
    assert h.post(failed=[sid(2), sid(99)])["sessions"] == [sid(1)]
    [files] = h.backups().values()
    assert sorted(files) == [f"{sid(1)}.meta.json"]


def test_the_failed_set_keeps_only_the_newest_200_ids(tmp_path, monkeypatch) -> None:
    h = Homes(tmp_path, monkeypatch)
    h.session(sid(1))
    for batch in range(9):  # 225 reported ids, 25 per request
        h.post(failed=[sid(1000 + batch * 25 + n) for n in range(25)])
    remembered = list(h.client.app.app.state.migration_failed)
    assert remembered == [sid(1000 + n) for n in range(25, 225)]


def test_a_re_reported_id_moves_to_the_newest_end(tmp_path, monkeypatch) -> None:
    h = Homes(tmp_path, monkeypatch)
    h.session(sid(1))
    h.post(failed=[sid(7), sid(8)])
    h.post(failed=[sid(7)])  # reported again: it drops last at the cap, not first
    assert list(h.client.app.app.state.migration_failed) == [sid(8), sid(7)]


def test_a_retry_with_the_same_chats_writes_nothing(tmp_path, monkeypatch) -> None:
    h = Homes(tmp_path, monkeypatch)
    h.session(sid(1))
    h.session(sid(2))
    first = h.post()
    folder = h.achilles / "backups" / first["backup"]
    os.utime(folder, ns=(1_000_000_000, 1_000_000_000))  # any write in the folder moves this
    listing = sorted(os.listdir(folder))
    assert h.post() == first  # both still unmoved, e.g. in use
    assert os.stat(folder).st_mtime_ns == 1_000_000_000
    assert sorted(os.listdir(folder)) == listing == [f"{sid(1)}.meta.json", f"{sid(2)}.meta.json"]


def test_a_backup_made_by_a_racing_call_is_never_replaced(tmp_path, monkeypatch) -> None:
    from achilles import project_migration

    (tmp_path / "x.meta.json").write_bytes(b"first")
    # the other call links its copy after this call's exists check
    monkeypatch.setattr(project_migration.os.path, "lexists", lambda path: False)
    assert project_migration._write_once(tmp_path, "x.meta.json", b"second") is False
    assert (tmp_path / "x.meta.json").read_bytes() == b"first"
    assert os.listdir(tmp_path) == ["x.meta.json"]  # no temporary file left
