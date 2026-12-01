"""Back up and list the old achilles chats that the browser moves into the pages zeta project.

zeta owns the move (`/project init` on each session); this side only reads files: it proves which
zeta home serve uses, picks the chats from the chat table, and copies each session's meta.json
once before the browser touches it. Backups live in $ACHILLES_HOME/backups.

Restore (undo the move by hand):
1. stop zeta serve, so no session is resident.
2. per chat, set `project_id` back to null in `<zeta home>/sessions/<id>/meta.json`, using
   `$ACHILLES_HOME/backups/pre-project-migration-<utc>/<id>.meta.json`. copy the whole backup file
   only for chats not used since the backup time; else reset only `project_id`.
3. delete `<zeta home>/sessions/<id>/project_link_pending.json` if present (zeta reconcile re-adds
   the row on next open).
4. remove those chats' rows from `<zeta home>/projects/<pid>/sessions.jsonl`. rewrite it as a
   regular file, mode 0600, one hard link (an editor that writes a temp file and renames is fine;
   do not hard-link or copy it with group/other bits), or zeta refuses it.
5. delete `<zeta home>/projects/<pid>/transcript-index-v5.sqlite3*` (derived; zeta rebuilds it).
6. delete `$ACHILLES_HOME/backups/project-migration-done.json`.
"""

from __future__ import annotations

import errno
import json
import logging
import os
import re
import stat
import tempfile
from collections.abc import Callable, Collection
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

log = logging.getLogger(__name__)
PROJECT_ID = re.compile(r"p_[0-9a-f]{32}")
SESSION_ID = re.compile(r"[0-9a-f]{32}")
BACKUP_PREFIX = "pre-project-migration-"
DONE_MARKER = "project-migration-done.json"
# chats the browser moves per connect; the rest wait for the next connect
RUN_CAP = 25
META_MAX_BYTES = 4 * 1024 * 1024


class MigrationRefused(Exception):
    """The zeta home or the registry is not the one this migration expects; nothing was written."""


class _NotRegular(OSError):
    """The file is a symlink target, a directory, a device, or bigger than META_MAX_BYTES."""


def _read_regular(directory_fd: int, name: str) -> bytes:
    """Read one regular file in `directory_fd`, refusing a symlink or any other kind of file."""
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=directory_fd)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > META_MAX_BYTES:
            raise _NotRegular(f"{name} is not a regular file of at most {META_MAX_BYTES} bytes")
        with os.fdopen(os.dup(fd), "rb") as handle:
            return handle.read(META_MAX_BYTES + 1)
    finally:
        _close_quietly(fd)


def _close_quietly(fd: int) -> None:
    """Close a read-only fd; a close error is logged so it never hides the real failure."""
    try:
        os.close(fd)
    except OSError:
        log.warning("closing fd %d failed", fd, exc_info=True)


def _open_directory(path: Path, parent_fd: int | None = None) -> int:
    return os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent_fd)


def _session_meta(sessions_fd: int, session_id: str) -> bytes | None:
    """sessions/<id>/meta.json, or None if it is missing or not a session. Follows no symlink.

    A missing or not-a-session entry is skipped; an unreadable one refuses. Not a session: a
    symlink or non-directory `<id>`, or a meta.json that is a symlink, not regular, or too big.
    Any other OSError (EACCES, EIO, EMFILE, ...) propagates, so the route refuses instead of
    taking a chat it could not read for gone and writing the done marker."""
    try:
        directory = _open_directory(Path(session_id), sessions_fd)
        try:
            return _read_regular(directory, "meta.json")
        finally:
            _close_quietly(directory)
    except (FileNotFoundError, _NotRegular):
        return None
    except OSError as exc:
        if exc.errno in (errno.ENOTDIR, errno.ELOOP):  # O_NOFOLLOW met a symlink, or a file
            return None
        raise


def _prove_home(zeta_home: Path, project_id: str, pages_root: Path) -> None:
    """The home is serve's own only if it holds this exact project at the pages root, and no other
    project sits at or inside the pages root (zeta would pick that one for some chats)."""
    projects = zeta_home / "projects"
    try:
        directory = _open_directory(projects / project_id)
        try:
            document = json.loads(_read_regular(directory, "project.json"))
        finally:
            _close_quietly(directory)
    except (OSError, ValueError) as exc:
        raise MigrationRefused(f"zeta home has no project {project_id}") from exc
    root = document.get("canonical_integration_root") if isinstance(document, dict) else None
    if root != str(pages_root):
        raise MigrationRefused(f"project {project_id} is not registered on the pages folder")
    for entry in projects.iterdir():
        if entry.name == project_id or not PROJECT_ID.fullmatch(entry.name):
            continue
        try:
            root = json.loads((entry / "project.json").read_bytes())["canonical_integration_root"]
        except (OSError, ValueError, KeyError, TypeError):
            continue
        if Path(root).is_relative_to(pages_root):
            raise MigrationRefused(f"project {entry.name} is registered inside the pages folder")


def _fsync_directory(directory: Path) -> None:
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _write_once(directory: Path, name: str, data: bytes) -> bool:
    """Write `directory/name` atomically and durably unless it exists; never replace it."""
    if os.path.lexists(directory / name):
        return False  # already backed up: no write on every retry; the link below handles a race
    fd, temporary = tempfile.mkstemp(prefix=f".{name}.", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.link(temporary, directory / name)
        _fsync_directory(directory)  # the link survives a power loss before zeta's move does
        return True
    except FileExistsError:
        return False
    finally:
        Path(temporary).unlink(missing_ok=True)


def _backup_folder(backups: Path) -> Path:
    """The one backup folder of this migration: the existing one, else a new dated one."""
    backups.mkdir(mode=0o700, parents=True, exist_ok=True)
    existing = sorted(
        entry
        for entry in backups.iterdir()
        if entry.name.startswith(BACKUP_PREFIX) and entry.is_dir() and not entry.is_symlink()
    )
    if existing:
        return existing[0]
    folder = backups / f"{BACKUP_PREFIX}{datetime.now(UTC).strftime('%Y%m%dT%H%M%SZ')}"
    folder.mkdir(mode=0o700, exist_ok=True)
    _fsync_directory(backups)
    return folder


def prepare(
    achilles_home: Path,
    zeta_home: Path | None,
    project_id: object,
    chat_session_ids: Callable[[], list[str]],
    failed: Collection[str] = (),
) -> dict[str, Any]:
    """Back up every old page chat's session metadata once, then name up to RUN_CAP of them, the
    `failed` ones (the browser could not move them before) last, so they cannot starve the rest.

    `{"done": true}` when no chat is left (and from then on, without reading anything);
    `{"not_configured": ...}` when the launcher did not name serve's zeta home (reads nothing);
    `{"sessions": [...], "backup": <folder name in backups>}` otherwise; no answer holds a local
    path. Raises MigrationRefused when the zeta home
    is not serve's, so the browser moves nothing.
    """
    if zeta_home is None:
        return {"not_configured": "ACHILLES_ZETA_HOME is not set"}
    if not isinstance(project_id, str) or not PROJECT_ID.fullmatch(project_id):
        raise MigrationRefused("project_id is not a zeta project id")
    backups = achilles_home / "backups"
    if (backups / DONE_MARKER).exists():
        return {"done": True}
    pages_root = (achilles_home / "pages").resolve()
    _prove_home(zeta_home, project_id, pages_root)
    ids = chat_session_ids()
    candidates: dict[str, bytes] = {}
    try:
        sessions_fd = _open_directory(zeta_home / "sessions")
    except FileNotFoundError:
        return {"done": True}  # a fresh zeta home made no session yet; ask again next load
    try:
        for session_id in ids:
            if not isinstance(session_id, str) or not SESSION_ID.fullmatch(session_id):
                continue
            raw = _session_meta(sessions_fd, session_id)
            if raw is None:
                continue  # the zeta session was deleted: nothing to move
            try:
                meta = json.loads(raw)
            except ValueError:
                continue
            if not isinstance(meta, dict):
                continue
            cwd = meta.get("cwd")
            if (
                meta.get("session_id") == session_id
                and meta.get("project_id") is None
                and isinstance(cwd, str)
                and Path(cwd).resolve().is_relative_to(pages_root)
            ):
                candidates[session_id] = raw
    finally:
        _close_quietly(sessions_fd)
    if not candidates:
        backups.mkdir(mode=0o700, parents=True, exist_ok=True)
        marker = {"project_id": project_id, "at": datetime.now(UTC).isoformat()}
        _write_once(backups, DONE_MARKER, json.dumps(marker).encode())
        return {"done": True}
    folder = _backup_folder(backups)
    for session_id, raw in candidates.items():
        _write_once(folder, f"{session_id}.meta.json", raw)
    ordered = sorted(
        candidates, key=lambda session_id: session_id in failed
    )  # stable: oldest first
    return {"sessions": ordered[:RUN_CAP], "backup": folder.name}
