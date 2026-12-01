"""The versioned source document accepted from page authors."""

import json
import re
import secrets
from zoneinfo import ZoneInfoNotFoundError

from .page_data import MIGRATION_PATH
from .page_schedule import next_cron
from .page_secrets import MAX_SECRETS, SECRET_NAME
from .validation import ValidationError

FILE_PATH = (
    r"^(?:page\.json|package\.json|(?:src|server)/(?:[A-Za-z0-9_-]+/)*"
    rf"[A-Za-z0-9_-]+\.(?:tsx?|jsx?)|{MIGRATION_PATH})$"
)
EXPORT = r"[A-Za-z_$][\w$]{0,127}"
METHODS = ("GET", "POST", "PUT", "PATCH", "DELETE")
JOB_NAME = r"[A-Za-z][\w-]{0,63}"
ROUTE_PATH = r"/(?:[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*)?"
# Shapes shown in diagnostics; "?" marks an optional key.
ROUTE_SHAPE = '{"name","method":"GET|POST|PUT|PATCH|DELETE","path":"/a/b","export"}'
JOB_SHAPE = '{"name","export","max_attempts"?:1-10}'
SCHEDULE_SHAPE = '{"name","job","interval_seconds"} or {"name","job","cron","timezone"}'
WEBHOOK_SHAPE = '{"<name>":{"job","delivery_id_header"?}}'


def canonical(value):
    return json.dumps(value, indent=2, sort_keys=True, allow_nan=False) + "\n"


def _object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate JSON key")
    return result


def validate_files(files):
    trace = secrets.token_hex(16)

    def invalid(path, hint, code="invalid_manifest"):
        raise ValidationError(path, hint, code, hint, {"trace_id": trace})

    if not isinstance(files, dict) or not 2 <= len(files) <= 64:
        invalid("/files", "2 to 64 package files")
    for path, text in files.items():
        if not isinstance(path, str) or len(path) > 200 or not re.fullmatch(FILE_PATH, path):
            invalid(
                "/files",
                "a listed package path under src/, server/, or migrations/",
                "invalid_path",
            )
        try:
            valid_text = isinstance(text, str) and len(text.encode()) <= 1024 * 1024
        except UnicodeError:
            valid_text = False
        if not valid_text:
            invalid("/files", "UTF-8 text up to 1 MiB per file")
    if sum(len(text.encode()) for text in files.values()) > 2 * 1024 * 1024:
        invalid("/files", "a package up to 2 MiB")
    try:
        manifest = json.loads(files["page.json"], object_pairs_hook=_object)
        package = json.loads(files["package.json"], object_pairs_hook=_object)
    except (KeyError, ValueError, RecursionError):
        invalid("/files", "valid page.json and package.json without duplicate keys")
    if (
        not isinstance(manifest, dict)
        or set(manifest)
        - {
            "format_version",
            "client",
            "server",
            "routes",
            "capabilities",
            "migrations",
            "jobs",
            "schedules",
            "webhooks",
            "secrets",
        }
        or type(manifest.get("format_version")) is not int
        or manifest["format_version"] != 1
    ):
        invalid(
            "/files/page.json",
            'an object with "format_version":1 and only client, server, routes, capabilities, '
            "migrations, jobs, schedules, webhooks, secrets",
        )
    for key, prefix in (("client", "src/"), ("server", "server/")):
        if key == "server" and key not in manifest:
            continue
        entry = manifest.get(key)
        if not isinstance(entry, str) or not entry.startswith(prefix) or entry not in files:
            invalid(f"/files/page.json/{key}", f"a listed file under {prefix}", "invalid_path")
    capabilities = manifest.get("capabilities", [])
    if capabilities not in ([], ["sql"]):
        invalid("/files/page.json/capabilities", "an array containing only the optional sql grant")
    migrations = manifest.get("migrations", [])
    if (
        not isinstance(migrations, list)
        or not all(
            isinstance(name, str) and re.fullmatch(MIGRATION_PATH, name) for name in migrations
        )
        or migrations != sorted(migrations)
        or len({name.split("_", 1)[0] for name in migrations}) != len(migrations)
        or set(migrations) != {name for name in files if name.startswith("migrations/")}
        or (migrations and "sql" not in capabilities)
    ):
        invalid(
            "/files/page.json/migrations",
            "all migration files in increasing order with sql granted",
        )
    declared = manifest.get("secrets", [])
    if (
        not isinstance(declared, list)
        or len(declared) > MAX_SECRETS
        or (declared and "server" not in manifest)
        or not all(isinstance(name, str) and re.fullmatch(SECRET_NAME, name) for name in declared)
        or len(set(declared)) != len(declared)
    ):
        invalid(
            "/files/page.json/secrets", "up to 32 unique uppercase secret names with a server entry"
        )
    routes = manifest.get("routes", [])
    if not isinstance(routes, list) or len(routes) > 64 or (routes and "server" not in manifest):
        invalid("/files/page.json/routes", f"up to 64 routes [{ROUTE_SHAPE}] with a server entry")
    names, addresses = set(), set()
    for index, route in enumerate(routes):
        path = f"/files/page.json/routes/{index}"
        if (
            not isinstance(route, dict)
            or set(route) != {"name", "method", "path", "export"}
            or not all(isinstance(value, str) for value in route.values())
            or not re.fullmatch(r"[A-Za-z][\w-]{0,63}", route["name"], re.ASCII)
            or route["method"] not in METHODS
            or len(route["path"]) > 200
            or not re.fullmatch(ROUTE_PATH, route["path"])
        ):
            invalid(path, f"expected {ROUTE_SHAPE}")
        if not re.fullmatch(EXPORT, route["export"], re.ASCII):
            invalid(f"{path}/export", "a JavaScript export identifier", "invalid_export")
        address = route["method"], route["path"]
        if route["name"] in names or address in addresses:
            invalid(path, "a unique name and method/path pair")
        names.add(route["name"])
        addresses.add(address)
    jobs = manifest.get("jobs", [])
    if not isinstance(jobs, list) or len(jobs) > 64 or (jobs and "server" not in manifest):
        invalid("/files/page.json/jobs", f"up to 64 jobs [{JOB_SHAPE}] with a server entry")
    names = set()
    for index, job in enumerate(jobs):
        if (
            not isinstance(job, dict)
            or set(job) - {"name", "export", "max_attempts"}
            or not isinstance(job.get("name"), str)
            or not re.fullmatch(JOB_NAME, job["name"], re.ASCII)
            or job["name"] in names
            or not isinstance(job.get("export"), str)
            or not re.fullmatch(EXPORT, job["export"], re.ASCII)
            or type(job.get("max_attempts", 1)) is not int
            or not 1 <= job.get("max_attempts", 1) <= 10
        ):
            invalid(f"/files/page.json/jobs/{index}", f"a unique name; expected {JOB_SHAPE}")
        names.add(job["name"])
    schedules = manifest.get("schedules", [])
    if not isinstance(schedules, list) or len(schedules) > 64:
        invalid("/files/page.json/schedules", f"up to 64 schedules [{SCHEDULE_SHAPE}]")
    schedule_names = set()
    for index, schedule in enumerate(schedules):
        path = f"/files/page.json/schedules/{index}"
        if (
            not isinstance(schedule, dict)
            or not isinstance(schedule.get("name"), str)
            or not re.fullmatch(JOB_NAME, schedule["name"], re.ASCII)
            or schedule["name"] in schedule_names
            or not isinstance(schedule.get("job"), str)
            or schedule["job"] not in names
        ):
            invalid(path, f"a unique name and a declared job; expected {SCHEDULE_SHAPE}")
        schedule_names.add(schedule["name"])
        fields = set(schedule) - {"name", "job"}
        if fields == {"interval_seconds"}:
            interval = schedule["interval_seconds"]
            if type(interval) is not int or not 1 <= interval <= 2**31 - 1:
                invalid(path, "interval_seconds: an integer between 1 and 2147483647")
        elif fields == {"cron", "timezone"}:
            cron, timezone = schedule["cron"], schedule["timezone"]
            if not isinstance(cron, str) or not isinstance(timezone, str) or len(timezone) > 128:
                invalid(path, "five-field numeric cron and an IANA timezone")
            try:
                next_cron(cron, timezone, 946684800)  # A fixed reference date for validation.
            except (ValueError, ZoneInfoNotFoundError, OSError, UnicodeError):
                invalid(path, "possible five-field numeric cron and an IANA timezone")
        else:
            invalid(path, f"expected {SCHEDULE_SHAPE}")
    hooks = manifest.get("webhooks", {})
    if not isinstance(hooks, dict) or len(hooks) > 64:
        invalid("/files/page.json/webhooks", f"an object of up to 64 webhooks {WEBHOOK_SHAPE}")
    for name, hook in hooks.items():
        path = "/files/page.json/webhooks"
        if re.fullmatch(JOB_NAME, name, re.ASCII):
            path += f"/{name}"
        if (
            not re.fullmatch(JOB_NAME, name, re.ASCII)
            or not isinstance(hook, dict)
            or set(hook) - {"job", "delivery_id_header"}
            or not isinstance(hook.get("job"), str)
            or hook["job"] not in names
        ):
            invalid(path, f"a name like my-hook and a declared job; expected {WEBHOOK_SHAPE}")
        if "delivery_id_header" in hook:
            header = hook["delivery_id_header"]
            if (
                not isinstance(header, str)
                or not re.fullmatch(r"[A-Za-z][A-Za-z0-9-]{0,63}", header)
                or header.lower()
                in {
                    "authorization",
                    "proxy-authorization",
                    "cookie",
                    "x-achilles-shell",
                    "content-type",
                    "content-length",
                    "host",
                    "transfer-encoding",
                }
            ):
                invalid(path, "a delivery ID header, not a credential or transport header")
            hook["delivery_id_header"] = header.lower()
    if (
        not isinstance(package, dict)
        or set(package) != {"dependencies"}
        or not isinstance(package["dependencies"], dict)
        or not all(isinstance(value, str) for value in package["dependencies"].values())
    ):
        invalid("/files/package.json", "package.json with only a dependencies string map")
    return (
        manifest,
        {**files, "page.json": canonical(manifest), "package.json": canonical(package)},
        package["dependencies"],
    )
