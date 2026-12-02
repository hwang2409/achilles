"""Durable page jobs. The runtime's home lock and sweep precede restart recovery."""

import asyncio
import hashlib
import json
import logging
import re
import secrets
import sqlite3
import time
from contextlib import closing, suppress
from dataclasses import dataclass, field
from datetime import UTC, datetime

from .page_activation import ActivationError
from .page_routes import _redact, _scrub
from .page_runtime import _BODY, PageRuntimeError, _json
from .page_schedule import next_run
from .pages import FAILING_RUNS_SQL, append_page_event, page_manifest

ATTEMPT_SECONDS = 15 * 60
LEASE_MARGIN = 120
RENEW_SECONDS = 30
POLL_SECONDS = 0.25
DELIVERY = "at-least-once; enqueue keys do not deduplicate effects"
LOG_TAIL_CHARS = 16 * 1024
MESSAGE_CHARS = 2048
WEBHOOK_ATTEMPTS = 3
_LOG = logging.getLogger(__name__)


def _utc(stamp):
    return datetime.fromtimestamp(stamp, UTC).isoformat().replace("+00:00", "Z")


def _attempt(row):
    return f"{row['id']} · attempt {row['attempt']}/{row['max_attempts']}"


def _event(db, row, state, summary, redact, logs=""):
    attempt = _attempt(row)
    append_page_event(
        db,
        row["page_id"],
        row["pinned_revision"],
        kind="job",
        state=state,
        summary=redact(f"{row['name']}: {summary}"),
        trace_id=row["trace_id"],
        detail=redact(f"{attempt}\n{logs}".rstrip()),
    )


def _stored_key(key):
    # New keys are opaque; the newline cannot collide with a valid legacy key.
    return "\n" + hashlib.sha256(key.encode()).hexdigest()


def _retry_key(job_id):
    return f"retry:{job_id}"


def _redact_value(value):
    if isinstance(value, dict):
        return {
            key: "[redacted]"
            if re.search(r"authorization|cookie|password|secret|token|api[_-]?key", key, re.I)
            else _redact_value(item)
            for key, item in value.items()
        }
    if isinstance(value, list):
        return [_redact_value(item) for item in value]
    return _redact(value) if isinstance(value, str) else value


def _receipt(row, redact):
    return {key: row[key] for key in ("id", "status", "pinned_revision", "trace_id")} | {
        "delivery": DELIVERY,
        "name": redact(row["name"]),
    }


def _summary(row, redact):
    return (
        _receipt(row, redact)
        | {"error": redact(row["error"]), "message": redact(row["message"])}
        | {
            key: row[key]
            for key in (
                "attempt",
                "max_attempts",
                "available_at",
                "lease_expires_at",
                "created_at",
                "updated_at",
            )
        }
    )


class PageJobs:
    def __init__(self, runtime):
        self.runtime = runtime
        self.store = runtime.store
        self.task = None
        runtime.jobs = self

    def enqueue(self, page, args, *, revision=None):
        with self.store.transaction() as db:
            return self._enqueue(db, page, args, revision)

    def _enqueue(self, db, page, args, revision=None, extra=()):
        if not isinstance(args, dict) or set(args) - {"name", "input", "idempotency_key"}:
            raise PageRuntimeError("invalid_job_request")
        name, key = args.get("name"), args.get("idempotency_key")
        if (
            not isinstance(name, str)
            or not re.fullmatch(r"[A-Za-z][\w-]{0,63}", name, re.ASCII)
            or (
                key is not None
                and (not isinstance(key, str) or not re.fullmatch(r"[!-~]{1,128}", key))
            )
        ):
            raise PageRuntimeError("invalid_job_request")
        redact = self.store.secrets.redactor(db, page, extra).redact
        try:
            input_value = args.get("input")
            payload = _json(input_value)
        except (ValueError, TypeError, UnicodeError, RecursionError):
            raise PageRuntimeError("invalid_job_request") from None
        if len(payload) > _BODY:
            raise PageRuntimeError("request_too_large")
        payload = _json(redact(input_value))
        if len(payload) > _BODY:
            # Mask without expanding input that was already at the byte cap.
            payload = _json(redact(input_value, ""))
        code = db.execute(
            "SELECT r.* FROM page p JOIN code_revision r ON r.page_id=p.id AND "
            "r.version=p.active_code_revision WHERE p.id=? AND p.archived_at IS NULL",
            (page,),
        ).fetchone()
        if revision is not None and (not code or code["version"] != revision):
            raise PageRuntimeError("stale_revision")
        stored_key = None
        if key is not None:
            stored_key = _stored_key(key)
            prior = db.execute(
                "SELECT * FROM page_job WHERE page_id=? AND name=? AND idempotency_key IN (?,?)",
                (page, name, stored_key, key),
            ).fetchone()
            if prior:
                return _receipt(prior, redact)
        manifest = page_manifest(code) if code else {}
        job = next((j for j in manifest.get("jobs", []) if j["name"] == name), None)
        if job is None:
            raise PageRuntimeError("job_not_found")
        # A webhook sender cannot resend a delivery achilles already accepted, so retry it.
        hooked = any(hook["job"] == name for hook in manifest.get("webhooks", {}).values())
        stamp = time.time()
        row = db.execute(
            "INSERT INTO page_job (id,page_id,pinned_revision,name,input,idempotency_key,status,"
            "max_attempts,available_at,trace_id,created_at,updated_at) "
            "VALUES (?,?,?,?,?,?,'queued',?,?,?,?,?)"
            " RETURNING *",
            (
                secrets.token_hex(16),
                page,
                code["version"],
                name,
                payload.decode(),
                stored_key,
                job.get("max_attempts", WEBHOOK_ATTEMPTS if hooked else 1),
                stamp,
                secrets.token_hex(16),
                stamp,
                stamp,
            ),
        ).fetchone()
        _event(db, row, "info", "queued", redact)
        return _receipt(row, redact)

    def retry(self, page, job_id):
        """Queue a new job with a failed job's stored input, on the active revision."""
        with self.store.transaction() as db:
            row = db.execute(
                "SELECT name,input,status FROM page_job WHERE page_id=? AND id=?", (page, job_id)
            ).fetchone()
            if row is None:
                raise PageRuntimeError("job_not_found")
            if row["status"] != "failed":
                raise PageRuntimeError("job_not_failed")
            # One retry per failed job: a repeat returns the first retry's receipt.
            args = {"name": row["name"], "input": json.loads(row["input"])}
            return self._enqueue(db, page, args | {"idempotency_key": _retry_key(job_id)})

    def inspect(self, page, job_id):
        with self.store.transaction() as db:
            row = db.execute(
                "SELECT * FROM page_job WHERE page_id=? AND id=?", (page, job_id)
            ).fetchone()
            redact = self.store.secrets.redactor(db, page).redact
        if row is None:
            raise PageRuntimeError("job_not_found")
        return _summary(row, redact) | {
            "input": redact(json.loads(row["input"])),
            "logs": redact(row["logs"]),
            "output": redact(json.loads(row["output"])) if row["output"] is not None else None,
        }

    def list(self, page, *, health=False):
        fields = (
            "id,name,status,pinned_revision,trace_id,attempt,max_attempts,available_at,"
            "lease_expires_at,created_at,updated_at,error,message"
        )
        if health:
            fields += ",logs,output"
        with self.store.transaction() as db:
            redact = self.store.secrets.redactor(db, page).redact
            if health:
                # the newest 20 runs plus each failing job's newest failed run
                newest = "SELECT id FROM page_job WHERE page_id=? ORDER BY created_at DESC,id DESC"
                rows = db.execute(
                    f"SELECT {fields} FROM page_job WHERE page_id=? AND (id IN ({newest} LIMIT 20) "
                    f"OR id IN ({FAILING_RUNS_SQL.format(page='?')})) "
                    "ORDER BY created_at DESC,id DESC",
                    (page, page, page),
                ).fetchall()
            else:
                rows = db.execute(
                    f"SELECT {fields} FROM page_job WHERE page_id=? "
                    "ORDER BY created_at DESC,id DESC LIMIT 50",
                    (page,),
                ).fetchall()
            retries = {}
            if health:
                for row in rows:
                    if row["status"] == "failed":
                        retry = db.execute(
                            "SELECT id,status FROM page_job "
                            "WHERE page_id=? AND name=? AND idempotency_key=?",
                            (page, row["name"], _stored_key(_retry_key(row["id"]))),
                        ).fetchone()
                        retries[row["id"]] = dict(retry) if retry else None
        return [
            _summary(row, redact)
            | (
                {
                    "logs": redact(row["logs"]),
                    "output_preview": _json(redact(json.loads(row["output"]))).decode()[:2000]
                    if row["output"] is not None
                    else None,
                    "retried_by": retries.get(row["id"]),
                }
                if health
                else {}
            )
            for row in rows
        ]

    def cancel(self, page, job_id):
        with self.store.transaction() as db:
            redact = self.store.secrets.redactor(db, page).redact
            row = db.execute(
                "UPDATE page_job SET status='cancelled',lease_owner=NULL,"
                "lease_expires_at=NULL,updated_at=? "
                "WHERE page_id=? AND id=? AND status IN ('queued','running') RETURNING *",
                (time.time(), page, job_id),
            ).fetchone()
            if row:
                _event(db, row, "info", "cancelled", redact)
            else:
                row = db.execute(
                    "SELECT * FROM page_job WHERE page_id=? AND id=?", (page, job_id)
                ).fetchone()
        if row is None:
            raise PageRuntimeError("job_not_found")
        return _receipt(row, redact)

    def capability(self, call, operations):
        try:
            return self._capability(call, operations)
        except sqlite3.Error:
            raise PageRuntimeError("job_store_unavailable") from None

    def _capability(self, call, operations):
        lease = call.job
        is_enqueue = isinstance(operations, dict) and set(operations) == {"enqueue_job"}
        is_progress = isinstance(operations, dict) and set(operations) == {"job_progress"}
        if is_progress and lease is None:
            raise PageRuntimeError("job_progress_unavailable")
        if lease is None and not is_enqueue:
            return self.store.data.execute(call, operations)
        # Serialize the ownership check with cancellation and reassignment through the host effect.
        with self.store.transaction() as db:
            expires = lease.expires(db) if lease is not None else None
            if lease is not None:
                if expires is None:
                    raise PageRuntimeError("job_lease_lost")
                call.lease_stopped = lambda: time.time() >= expires
            if call.stopped() or not self.store.activation.registered(call.page, call.task):
                raise PageRuntimeError("invocation_stopped")
            if is_progress:
                percent = operations["job_progress"]
                if type(percent) is not int or not 0 <= percent <= 100:
                    raise PageRuntimeError("invalid_job_progress")
                extra = call.redactor.values if call.redactor else ()
                redact = self.store.secrets.redactor(db, call.page, extra).redact
                # Keep only the latest progress row per attempt, so a chatty job cannot push
                # the page's other events out of its bounded history.
                db.execute(
                    "DELETE FROM page_event WHERE page_id=? AND kind='job' AND detail=? "
                    "AND summary GLOB '*: progress [0-9]*%'",
                    (call.page, redact(_attempt(lease.row))),
                )
                _event(db, lease.row, "info", f"progress {percent}%", redact)
                return {"results": None}
            if is_enqueue:
                result = self._enqueue(
                    db,
                    call.page,
                    operations["enqueue_job"],
                    None if lease is not None else call.revision,
                    call.redactor.values if call.redactor else (),
                )
                if call.stopped():
                    raise PageRuntimeError("invocation_stopped")
                return {"results": result}
            return self.store.data.execute(call, operations)

    def list_schedules(self, page):
        with closing(self.store._connect()) as db:
            rows = db.execute(
                "SELECT name,job,interval_seconds,cron,timezone,enabled,last_run_at,next_run_at,"
                "error FROM page_schedule WHERE page_id=? ORDER BY enabled DESC,name",
                (page,),
            ).fetchall()
            redact = self.store.secrets.redactor(db, page).redact
        return [
            {key: redact(value) for key, value in dict(row).items()}
            | {
                "enabled": bool(row["enabled"]),
                "last_run_at": _utc(row["last_run_at"]) if row["last_run_at"] is not None else None,
                "next_run_at": _utc(row["next_run_at"]) if row["enabled"] else None,
            }
            for row in rows
        ]

    def tick_schedules(self):
        due = (
            "FROM page_schedule s JOIN page p ON p.id=s.page_id "
            "WHERE s.enabled=1 AND s.next_run_at<=? AND p.archived_at IS NULL "
            "AND NOT EXISTS (SELECT 1 FROM activation_intent i WHERE i.page_id=s.page_id) "
            "ORDER BY s.next_run_at,s.page_id,s.name"
        )
        stamp = self.store.clock()
        with closing(self.store._connect()) as db:
            if db.execute(f"SELECT 1 {due} LIMIT 1", (stamp,)).fetchone() is None:
                return
        with self.store.transaction() as db:
            for row in db.execute(
                f"SELECT s.*,p.active_code_revision {due} LIMIT 64", (stamp,)
            ).fetchall():
                occurrence = row["next_run_at"]
                key = f"schedule:{row['name']}:{_utc(occurrence)}"
                error, receipt, outcome = None, None, "queued " + row["job"]
                last = row["last_run_at"]
                try:
                    future = next_run(row, stamp, anchor=occurrence)
                except Exception:
                    # One bad row (for example a zone dropped from tzdata) must not stop the loop.
                    future, error = None, "schedule_invalid"
                else:
                    # A schedule faster than its job skips occurrences instead of queueing them.
                    # last_run_at stays on the occurrence whose job may still be active.
                    previous = f"schedule:{row['name']}:{_utc(last)}" if last is not None else ""
                    if (
                        previous
                        and db.execute(
                            "SELECT 1 FROM page_job WHERE page_id=? AND name=? "
                            "AND status IN ('queued','running') AND idempotency_key IN (?,?)",
                            (row["page_id"], row["job"], _stored_key(previous), previous),
                        ).fetchone()
                    ):
                        outcome = "coalesced, previous work still active"
                        occurrence = last
                    else:
                        try:
                            receipt = self._enqueue(
                                db, row["page_id"], {"name": row["job"], "idempotency_key": key}
                            )
                        except PageRuntimeError as exc:
                            error = exc.code
                redact = self.store.secrets.redactor(db, row["page_id"]).redact
                db.execute(
                    "UPDATE page_schedule SET last_run_at=?,next_run_at=?,error=?,enabled=? "
                    "WHERE page_id=? AND name=?",
                    (occurrence, future, error, future is not None, row["page_id"], row["name"]),
                )
                append_page_event(
                    db,
                    row["page_id"],
                    row["active_code_revision"],
                    kind="schedule",
                    state="error" if error else "ok",
                    summary=redact(f"{row['name']}: {error or outcome}"),
                    detail=redact(key),
                    trace_id=receipt["trace_id"] if receipt else None,
                )

    def _ready(self):
        with closing(self.store._connect()) as db:
            return db.execute(
                """SELECT id,page_id,pinned_revision,name,trace_id FROM (
                    SELECT *, row_number() OVER (PARTITION BY page_id ORDER BY available_at,id) n
                    FROM page_job WHERE status='queued' AND available_at<=?
                ) WHERE n=1 ORDER BY available_at,id""",
                (time.time(),),
            ).fetchall()

    def _recover(self):
        with self.store.transaction() as db:
            for row in db.execute("SELECT * FROM page_job WHERE status='running'").fetchall():
                self._settle(db, row, "job_interrupted")

    def _settle(self, db, row, error, *, output=None, logs="", message=None, terminal=False):
        redact = self.store.secrets.redactor(db, row["page_id"]).redact
        stamp = time.time()
        retry = error and not terminal and row["attempt"] < row["max_attempts"]
        status = "queued" if retry else "failed" if error else "succeeded"
        available = stamp + min(60, 2 ** row["attempt"]) if retry else stamp
        updated = db.execute(
            "UPDATE page_job SET status=?,available_at=?,lease_owner=NULL,lease_expires_at=NULL,"
            "error=?,message=?,output=?,logs=?,updated_at=? "
            "WHERE id=? AND status='running' AND lease_owner=? RETURNING *",
            (
                status,
                available,
                redact(error),
                redact(message),
                output,
                redact(logs),
                stamp,
                row["id"],
                row["lease_owner"],
            ),
        ).fetchone()
        if updated:
            if status == "succeeded":
                # A succeeded job keeps one timeline row: drop its queued, running and progress
                # rows. Error rows from earlier attempts stay.
                db.execute(
                    "DELETE FROM page_event WHERE page_id=? AND kind='job' AND trace_id=? "
                    "AND state='info'",
                    (updated["page_id"], updated["trace_id"]),
                )
            _event(
                db,
                updated,
                "error" if error else "ok",
                f"{status} ({error})" if error else status,
                redact,
                logs,
            )

    async def _attempt(self, row):
        lease = _Lease(self, row)
        error, output, message = None, None, None
        child = asyncio.create_task(self._invoke(lease))
        try:
            next_renew = time.monotonic() + RENEW_SECONDS
            while not child.done():
                done, _ = await asyncio.wait((child,), timeout=POLL_SECONDS)
                if done:
                    break
                if lease.claimed:
                    renew = time.monotonic() >= next_renew
                    if not await asyncio.to_thread(lease.check, renew):
                        error = "job_lease_lost"
                        break
                    if renew:
                        next_renew = time.monotonic() + RENEW_SECONDS
            if error is None:
                output = await asyncio.shield(child)
        except (PageRuntimeError, ActivationError) as exc:
            error, message = str(exc), getattr(exc, "message", None)
        except sqlite3.Error:
            error = "job_store_unavailable"
            raise
        except asyncio.CancelledError:
            error = "job_interrupted"
            raise
        finally:
            if not child.done():
                child.cancel()
                with suppress(asyncio.CancelledError, ActivationError, PageRuntimeError):
                    await child
            if lease.claimed and lease.cleanup_ok:
                await asyncio.to_thread(lease.finish, error, output, message)
        return lease.claimed

    async def _invoke(self, lease):
        row = lease.row
        page, revision = row["page_id"], row["pinned_revision"]
        code = await asyncio.to_thread(self.store.page_code, page, revision=revision)
        job = next(j for j in page_manifest(code)["jobs"] if j["name"] == row["name"])
        return await self.store.activation.run(
            page,
            lambda: self.runtime.invoke_admitted(
                page,
                job["export"],
                None,
                timeout=ATTEMPT_SECONDS,
                job_lease=lease,
                trace_id=row["trace_id"],
                logs=lease.logs.append,
            ),
        )

    async def _run(self):
        recovered = False
        attempt = None
        tick = None
        try:
            while True:
                try:
                    tick = asyncio.create_task(asyncio.to_thread(self.tick_schedules))
                    await asyncio.shield(tick)
                    if not recovered:
                        # Don't start Docker on homes that have never used jobs.
                        if await asyncio.to_thread(self._has_work):
                            await self.runtime._ensure_started()
                            await asyncio.to_thread(self._recover)
                            recovered = True
                    if attempt is not None and attempt.done():
                        finished, attempt = attempt, None
                        finished.result()
                    if recovered and attempt is None:
                        attempt = asyncio.create_task(self._run_ready())
                except (PageRuntimeError, sqlite3.Error) as exc:
                    _LOG.warning("page jobs unavailable: %s", type(exc).__name__)
                    await asyncio.sleep(2)
                await asyncio.sleep(POLL_SECONDS)
        finally:
            if attempt is not None:
                attempt.cancel()
                with suppress(asyncio.CancelledError, PageRuntimeError, sqlite3.Error):
                    await attempt
            if tick is not None:
                # Keep the home lock until any in-flight schedule write commits or rolls back.
                with suppress(sqlite3.Error):
                    await tick

    async def _run_ready(self):
        for row in await asyncio.to_thread(self._ready):
            if await self._attempt(row):
                break

    def _has_work(self):
        with closing(self.store._connect()) as db:
            return (
                db.execute(
                    "SELECT 1 FROM page_job WHERE status IN ('queued','running') LIMIT 1"
                ).fetchone()
                is not None
            )

    def start(self):
        if self.runtime.enabled:
            self.task = asyncio.create_task(self._run())

    async def aclose(self):
        if self.task is not None:
            self.task.cancel()
            with suppress(asyncio.CancelledError):
                await self.task


@dataclass
class _Lease:
    jobs: PageJobs
    row: sqlite3.Row
    owner: str = field(default_factory=lambda: secrets.token_hex(16))
    claimed: bool = False
    cleanup_ok: bool = True
    deadline: float = 0
    logs: list[str] = field(default_factory=list)

    def _claim(self):
        with self.jobs.store.transaction() as db:
            stamp = time.time()
            row = db.execute(
                "UPDATE page_job SET status='running',attempt=attempt+1,"
                "lease_owner=?,lease_expires_at=?,"
                "updated_at=? WHERE id=? AND status='queued' AND available_at<=? "
                "AND attempt<max_attempts RETURNING *",
                (self.owner, stamp + ATTEMPT_SECONDS + LEASE_MARGIN, stamp, self.row["id"], stamp),
            ).fetchone()
            if row:
                _event(
                    db,
                    row,
                    "info",
                    "running",
                    self.jobs.store.secrets.redactor(db, row["page_id"]).redact,
                )
        if row:
            self.row = row
            self.deadline = time.monotonic() + ATTEMPT_SECONDS
            self.claimed = True
        return self.claimed

    async def claim(self):
        task = asyncio.create_task(asyncio.to_thread(self._claim))
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            await task
            raise

    def expires(self, db):
        row = db.execute(
            "SELECT lease_expires_at FROM page_job "
            "WHERE id=? AND status='running' AND lease_owner=?",
            (self.row["id"], self.owner),
        ).fetchone()
        return row[0] if row and row[0] > time.time() else None

    def check(self, renew):
        if not renew:
            with closing(self.jobs.store._connect()) as db:
                return self.expires(db) is not None
        with self.jobs.store.transaction() as db:
            stamp = time.time()
            expires = stamp + max(0, self.deadline - time.monotonic()) + LEASE_MARGIN
            return (
                db.execute(
                    "UPDATE page_job SET lease_expires_at=? WHERE id=? AND status='running' "
                    "AND lease_owner=? AND lease_expires_at>?",
                    (expires, self.row["id"], self.owner, stamp),
                ).rowcount
                == 1
            )

    clean_output = staticmethod(_redact_value)

    @staticmethod
    def clean_logs(logs):
        return _scrub(logs)[-LOG_TAIL_CHARS:]

    @staticmethod
    def clean_message(message):
        return _scrub(message)[:MESSAGE_CHARS]

    def finish(self, error, output, message=None):
        try:
            wire = _json(output) if not error else None
        except RecursionError:
            wire = None
            error = "result_too_large"
        if wire is not None and len(wire) > _BODY:
            wire = None
            error = "result_too_large"
        with self.jobs.store.transaction() as db:
            if self.expires(db) is None:
                error = "job_lease_lost"
                wire = None
            self.jobs._settle(
                db,
                self.row,
                error,
                output=wire.decode() if wire is not None else None,
                logs="\n".join(self.logs),
                message=message if error and error != "job_lease_lost" else None,
                terminal=error
                in (
                    "revision_schema_stale",
                    "page_not_found",
                    "export_not_found",
                ),
            )
