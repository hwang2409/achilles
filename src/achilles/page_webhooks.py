"""Hook credentials are distinct from page credentials; delivery and enqueue commit together."""

import json
import re
import secrets
import sqlite3
from contextlib import closing
from functools import wraps
from hashlib import sha256

from starlette.datastructures import Headers

from .page_runtime import PageRuntimeError, _json
from .pages import append_page_event, now

TOKEN_PREFIX = "ach_wh_"
DELIVERY_IDS_KEPT = 1000
_TOKEN = re.compile(rb"ach_wh_[A-Za-z0-9_-]{43}")
_PUBLIC_ID = re.compile(r"[a-f0-9]{32}")
_FIELDS = (
    "name,job,public_id,delivery_id_header,token_hash IS NOT NULL AS enabled,"
    "last_received_at,last_receipt_id"
)
_ACTIVE = (
    "SELECT h.*,p.active_code_revision FROM page_webhook h JOIN page p ON p.id=h.page_id "
    "WHERE h.public_id=? AND p.archived_at IS NULL"
)


def _store_errors(method):
    """Callers outside the page storage modules see only `webhook_unavailable`."""

    @wraps(method)
    def call(*args):
        try:
            return method(*args)
        except sqlite3.Error:
            raise PageRuntimeError("webhook_unavailable") from None

    return call


class PageWebhooks:
    def __init__(self, jobs):
        self.jobs = jobs
        self.store = jobs.store

    @staticmethod
    def _metadata(row, redact):
        result = dict(row)
        result["path"] = f"/api/hooks/{result.pop('public_id')}"
        result["enabled"] = bool(result["enabled"])
        # Only page-authored fields; a short secret must not mangle generated ids or paths.
        return result | {key: redact(result[key]) for key in ("name", "job", "delivery_id_header")}

    def list(self, page):
        with closing(self.store._connect()) as db:
            redact = self.store.secrets.redactor(db, page).redact
            return [
                self._metadata(row, redact)
                for row in db.execute(
                    f"SELECT {_FIELDS} FROM page_webhook WHERE page_id=? ORDER BY name", (page,)
                )
            ]

    @_store_errors
    def configure(self, page, name, action):
        token = TOKEN_PREFIX + secrets.token_urlsafe(32) if action == "rotate" else None
        digest = sha256(token.encode()).digest() if token else None
        with self.store.transaction() as db:
            revision = db.execute(
                "SELECT active_code_revision FROM page WHERE id=? AND archived_at IS NULL", (page,)
            ).fetchone()
            if revision is None:
                raise PageRuntimeError("webhook_not_found")
            row = db.execute(
                "UPDATE page_webhook SET token_hash=? WHERE page_id=? AND name=? "
                f"RETURNING {_FIELDS}",
                (digest, page, name),
            ).fetchone()
            if row is None:
                raise PageRuntimeError("webhook_not_found")
            redact = self.store.secrets.redactor(db, page).redact
            append_page_event(
                db,
                page,
                revision[0],
                kind="webhook",
                state="info",
                summary=redact(f"{name}: credential {'rotated' if token else 'revoked'}"),
            )
        # The new bearer is added after redaction so a short secret cannot mangle it.
        result = self._metadata(row, redact)
        return result | {"bearer": token} if token else result

    @staticmethod
    def _authenticate(db, public_id, authorization, page=None):
        row = (
            db.execute(_ACTIVE, (public_id,)).fetchone()
            if _PUBLIC_ID.fullmatch(public_id)
            else None
        )
        if page is not None:
            # A test delivery: the caller's page credential stands in for the hashed bearer.
            if row is None or row["page_id"] != page or row["token_hash"] is None:
                raise PageRuntimeError("webhook_unauthorized")
            return row
        token = authorization.removeprefix("Bearer ").encode("utf-8")
        expected = row["token_hash"] if row else None
        matched = secrets.compare_digest(sha256(token).digest(), expected or bytes(32))
        if not (
            matched and expected and authorization.startswith("Bearer ") and _TOKEN.fullmatch(token)
        ):
            raise PageRuntimeError("webhook_unauthorized")
        return row

    @_store_errors
    def authenticate(self, public_id, authorization):
        with closing(self.store._connect()) as db:
            self._authenticate(db, public_id, authorization)

    @_store_errors
    def test(self, page, name, body, delivery_id=None):
        """Sends one delivery to this page's enabled hook through `deliver`, without its bearer."""
        if not self.jobs.runtime.enabled:
            raise PageRuntimeError("webhook_unavailable")
        with closing(self.store._connect()) as db:
            hook = db.execute(
                "SELECT public_id,token_hash,delivery_id_header FROM page_webhook "
                "WHERE page_id=? AND name=?",
                (page, name),
            ).fetchone()
        if hook is None:
            raise PageRuntimeError("webhook_not_found")
        if hook["token_hash"] is None:
            raise PageRuntimeError("webhook_disabled")
        headers = {"content-type": "application/json"}
        if hook["delivery_id_header"] and delivery_id is not None:
            headers[hook["delivery_id_header"]] = delivery_id
        try:
            raw = json.dumps(body).encode()
        except (TypeError, ValueError, RecursionError):
            raise PageRuntimeError("invalid_webhook_body") from None
        receipt = self.deliver(hook["public_id"], "", Headers(headers), raw, page)
        return {"receipt_id": receipt, "job_id": receipt}

    @_store_errors
    def deliver(self, public_id, authorization, headers, raw, page=None):
        try:
            body = json.loads(raw.decode("utf-8"))
            # Check parsed keys/values too: JSON escapes must not carry a bearer into a job.
            if _TOKEN.search(_json(body)):
                raise ValueError
        except (ValueError, UnicodeError, RecursionError):
            raise PageRuntimeError("invalid_webhook_body") from None
        safe_headers = {}
        if headers.get("content-type", "").split(";", 1)[0].strip().lower() == "application/json":
            safe_headers["content-type"] = "application/json"
        with self.store.transaction() as db:
            # A rotation, revoke, removal or archive can commit while a caller streams its body.
            hook = self._authenticate(db, public_id, authorization, page)
            field = hook["delivery_id_header"]
            digest = None
            if field is not None:
                values = headers.getlist(field)
                if (
                    len(values) != 1
                    or not re.fullmatch(r"[!-~]{1,256}", values[0])
                    or "," in values[0]
                ):
                    raise PageRuntimeError("invalid_delivery_id")
                if _TOKEN.search(values[0].encode()):
                    raise PageRuntimeError("invalid_delivery_id")
                digest = sha256(values[0].encode()).digest()
                prior = db.execute(
                    "SELECT receipt_id FROM page_webhook_delivery "
                    "WHERE public_id=? AND delivery_hash=?",
                    (public_id, digest),
                ).fetchone()
                if prior is not None:
                    return prior["receipt_id"]
            page, revision = hook["page_id"], hook["active_code_revision"]
            receipt = self.jobs._enqueue(
                db,
                page,
                {
                    "name": hook["job"],
                    "input": {"body": body, "headers": safe_headers},
                },
                revision,
            )
            if digest is not None:
                db.execute(
                    "INSERT INTO page_webhook_delivery VALUES(?,?,?)",
                    (public_id, digest, receipt["id"]),
                )
                # Dedupe covers the newest DELIVERY_IDS_KEPT ids per hook, so rows stay bounded.
                db.execute(
                    "DELETE FROM page_webhook_delivery WHERE public_id=? AND rowid NOT IN "
                    "(SELECT rowid FROM page_webhook_delivery WHERE public_id=? "
                    "ORDER BY rowid DESC LIMIT ?)",
                    (public_id, public_id, DELIVERY_IDS_KEPT),
                )
            db.execute(
                "UPDATE page_webhook SET last_received_at=?,last_receipt_id=? WHERE public_id=?",
                (now(), receipt["id"], public_id),
            )
            append_page_event(
                db,
                page,
                revision,
                kind="webhook",
                state="ok",
                summary=self.store.secrets.redactor(db, page).redact(
                    f"{hook['name']}: delivery queued"
                ),
                trace_id=receipt["trace_id"],
                detail=receipt["id"],
            )
            return receipt["id"]
