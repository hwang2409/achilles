"""Private page values and the redaction seam for complete invocation results."""

import os
import re
import stat
from datetime import UTC, datetime
from pathlib import Path

from .page_build import atomic_private_write

SECRET_NAME = r"[A-Z][A-Z0-9_]{0,63}"
MAX_SECRETS = 32
MAX_SECRET_BYTES = 4096


class SecretUnavailable(Exception):
    pass


class InvalidSecret(Exception):
    pass


def create_table(db):
    db.execute("""
        CREATE TABLE IF NOT EXISTS page_secret (
            page_id TEXT NOT NULL REFERENCES page(id),
            name TEXT NOT NULL,
            granted INTEGER NOT NULL CHECK(granted IN (0, 1)),
            last_used_at TEXT,
            PRIMARY KEY (page_id, name)
        )
    """)


class PageSecrets:
    def __init__(self, root: Path):
        self.root = root / "secrets"

    def _directory(self, page_id):
        if not re.fullmatch(r"[a-z0-9_-]{1,64}", page_id):
            raise KeyError(page_id)
        return self.root / page_id

    def _check_directories(self, directory, *, create=False):
        for folder in (self.root, directory):
            if create:
                folder.mkdir(mode=0o700, exist_ok=True)
            info = folder.lstat()
            if info.st_uid != os.geteuid() or info.st_mode != (stat.S_IFDIR | 0o700):
                raise OSError("unsafe page secret directory")

    def status(self, db, page_id, declared):
        rows = {
            row["name"]: row
            for row in db.execute("SELECT * FROM page_secret WHERE page_id=?", (page_id,))
        }
        names = sorted(rows.keys() | set(declared))
        return [
            {
                "name": name,
                "declared": name in declared,
                "status": ("granted" if rows[name]["granted"] else "revoked")
                if name in rows
                else "missing",
                "last_used_at": rows[name]["last_used_at"] if name in rows else None,
            }
            for name in names
        ]

    def change(self, db, page_id, declared, name, *, value=None, revoke=False):
        if not isinstance(name, str) or not re.fullmatch(SECRET_NAME, name):
            raise InvalidSecret
        directory = self._directory(page_id)
        if revoke:
            if not db.execute(
                "SELECT 1 FROM page_secret WHERE page_id=? AND name=?", (page_id, name)
            ).fetchone():
                raise InvalidSecret
            try:
                self._check_directories(directory)
                (directory / name).unlink(missing_ok=True)
            except FileNotFoundError:
                pass
            db.execute(
                "UPDATE page_secret SET granted=0 WHERE page_id=? AND name=?", (page_id, name)
            )
            return {"name": name, "status": "revoked"}
        if name not in declared or not isinstance(value, str):
            raise InvalidSecret
        try:
            content = value.encode("utf-8")
        except UnicodeError:
            raise InvalidSecret from None
        if not 1 <= len(content) <= MAX_SECRET_BYTES:
            raise InvalidSecret
        self._check_directories(directory, create=True)
        atomic_private_write(directory / name, content)
        db.execute(
            "INSERT INTO page_secret(page_id,name,granted) VALUES (?,?,1) "
            "ON CONFLICT(page_id,name) DO UPDATE SET granted=1, last_used_at=NULL",
            (page_id, name),
        )
        return {"name": name, "status": "granted"}

    def snapshot(self, db, page_id, declared):
        """Return granted, readable values and the sorted names left out."""
        directory = self._directory(page_id)
        values, missing = {}, []
        for name in declared:
            row = db.execute(
                "SELECT 1 FROM page_secret WHERE page_id=? AND name=? AND granted=1",
                (page_id, name),
            ).fetchone()
            try:
                if row is None:
                    raise SecretUnavailable
                values[name] = self._read(directory, name)
            except SecretUnavailable:
                missing.append(name)
        stamp = datetime.now(UTC).isoformat()
        db.executemany(
            "UPDATE page_secret SET last_used_at=? WHERE page_id=? AND name=?",
            [(stamp, page_id, name) for name in values],
        )
        return values, sorted(missing)

    def _read(self, directory, name):
        if not re.fullmatch(SECRET_NAME, name):
            raise SecretUnavailable
        try:
            self._check_directories(directory)
            fd = os.open(directory / name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, "rb") as file:
                info = os.fstat(file.fileno())
                if (
                    info.st_uid != os.geteuid()
                    or info.st_mode != (stat.S_IFREG | 0o600)
                    or info.st_nlink != 1
                ):
                    raise SecretUnavailable
                raw = file.read(MAX_SECRET_BYTES + 1)
            if not 1 <= len(raw) <= MAX_SECRET_BYTES:
                raise SecretUnavailable
            return raw.decode("utf-8")
        except (OSError, UnicodeError):
            raise SecretUnavailable from None

    def redactor(self, db, page_id, extra=()):
        directory = self._directory(page_id)
        values = list(extra)
        for row in db.execute(
            "SELECT name FROM page_secret WHERE page_id=? AND granted=1", (page_id,)
        ):
            try:
                values.append(self._read(directory, row["name"]))
            except SecretUnavailable:
                continue  # a missing file has no stored value to redact
        return SecretRedactor(values)


class SecretRedactor:
    def __init__(self, values=()):
        self.values = sorted({value for value in values if value}, key=len, reverse=True)

    def redact(self, value, marker="[redacted]"):
        if not self.values:
            return value
        if isinstance(value, str):
            for secret in self.values:
                value = value.replace(secret, marker)
            # A short secret may match the marker or span its edges.
            return "" if any(secret in value for secret in self.values) else value
        if isinstance(value, dict):
            return {
                self.redact(key, marker): self.redact(item, marker) for key, item in value.items()
            }
        if isinstance(value, list):
            return [self.redact(item, marker) for item in value]
        return value
