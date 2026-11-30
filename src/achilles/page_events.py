"""The retained page timeline; producers pass only safe, projected diagnostics."""

import re
import sqlite3
from datetime import UTC, datetime
from typing import Literal

PAGE_EVENT_LIMIT = 100
PAGE_EVENT_DETAIL_CHARS = 4000
TRUNCATED = "… [truncated]"


def append_page_event(
    db: sqlite3.Connection,
    page_id: str,
    revision: int | None,
    *,
    kind: str,
    state: Literal["ok", "error", "info"],
    summary: str,
    detail: str = "",
    trace_id: str | None = None,
) -> None:
    """Append and prune in the caller's write transaction. Never pass raw payloads or secrets."""
    if len(detail) > PAGE_EVENT_DETAIL_CHARS:
        detail = detail[: PAGE_EVENT_DETAIL_CHARS - len(TRUNCATED)] + TRUNCATED
    db.execute(
        "INSERT INTO page_event(page_id,revision,kind,state,created_at,trace_id,summary,detail) "
        "VALUES(?,?,?,?,?,?,?,?)",
        (page_id, revision, kind, state, datetime.now(UTC).isoformat(), trace_id, summary, detail),
    )
    db.execute(
        "DELETE FROM page_event WHERE page_id=? AND id <= ("
        "SELECT id FROM page_event WHERE page_id=? ORDER BY id DESC LIMIT 1 OFFSET ?) ",
        (page_id, page_id, PAGE_EVENT_LIMIT),
    )


def build_diagnostic(code: str, diagnostics: str) -> str:
    # Build output can echo source, package specs and URLs. Keep only the code and source location.
    match = re.search(r"\b(src/Page\.tsx|package\.json):(\d{1,8}):(\d{1,8})\b", diagnostics)
    location = f" at {match[0]}" if match else ""
    note = f"\n{TRUNCATED}" if len(diagnostics) > PAGE_EVENT_DETAIL_CHARS else ""
    return f"{code}{location}. See the build diagnostics in the building chat.{note}"


def runtime_diagnostic(error: str, line: int | None, column: int | None) -> str:
    # A page can put anything in an exception message, including secrets without a known pattern.
    match = re.match(
        r"(?:Uncaught (?:\(in promise\) )?)?((?:Type|Reference|Syntax|Range)?Error)\b", error
    )
    label = match[1] if match else "Runtime error"
    location = f" at bundle line {line}, column {column}" if line and column else ""
    note = f" {TRUNCATED}" if len(error) > PAGE_EVENT_DETAIL_CHARS else ""
    return f"{label}{location}. Frame message: {len(error)} characters (text not saved).{note}"
