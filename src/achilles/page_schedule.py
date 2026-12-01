"""Calendar rules shared by manifest validation, promotion, and the durable job loop."""

import re
from datetime import UTC, datetime
from zoneinfo import ZoneInfo

from cronsim import CronSim, CronSimError


def next_cron(cron: str, timezone: str, after: float) -> float:
    if (
        len(cron) > 256
        or len(cron.split()) != 5
        or not all(re.fullmatch(r"[0-9*,/-]+", field) for field in cron.split())
    ):
        raise ValueError("expected five numeric cron fields")
    if timezone in {"localtime", "posixrules"}:
        raise ValueError("expected an IANA timezone")
    zone = ZoneInfo(timezone)
    try:
        simulator = CronSim(cron, datetime.fromtimestamp(after, UTC).astimezone(zone))
    except CronSimError as exc:
        raise ValueError("invalid cron") from exc
    for occurrence in simulator:
        stamp = occurrence.timestamp()
        # In the repeated hour, fixed-time cron can return a fold=0 time in the past.
        if stamp > after:
            return stamp
    raise ValueError("cron has no future occurrence")


def next_run(schedule, after: float, *, anchor: float | None = None) -> float:
    interval = schedule["interval_seconds"]
    if interval is None:
        return next_cron(schedule["cron"], schedule["timezone"], after)
    if anchor is None:
        return after + interval
    steps = int((after - anchor) // interval) + 1
    future = anchor + steps * interval
    # Across a float precision boundary, the rounded occurrence can equal `after`.
    return future if future > after else anchor + (steps + 1) * interval
