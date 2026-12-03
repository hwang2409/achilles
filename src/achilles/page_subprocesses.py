from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path

_RELEASE_ROOT = Path(__file__).resolve().parents[2]
_BUILD = "achilles.page-build"
_HOME = "achilles.page-home"
_RELEASE = "achilles.page-release"
_OWNER = re.compile(r"[0-9a-f]{32}")
_ID = re.compile(r"[0-9a-f]{64}")


class PageSubprocessCleanupError(RuntimeError):
    pass


def _path_id(path: Path) -> str:
    return hashlib.sha256(os.fsencode(path.resolve())).hexdigest()


def _build_labels(root: Path, owner: str | None = None) -> dict[str, str]:
    labels = {_HOME: _path_id(root), _RELEASE: _path_id(_RELEASE_ROOT)}
    if owner is not None:
        labels[_BUILD] = owner
    return labels


def _docker(docker: str, *args: str, missing_ok: bool = False) -> str | None:
    try:
        result = subprocess.run(
            [docker, "container", *args], capture_output=True, timeout=10, check=False
        )
    except (OSError, subprocess.TimeoutExpired):
        raise PageSubprocessCleanupError("page_build_cleanup_failed") from None
    if not result.returncode:
        return result.stdout.decode(errors="replace")
    if missing_ok and any(
        result.stderr.strip() == f"Error response from daemon: No such {kind}: {args[-1]}".encode()
        for kind in ("object", "container")
    ):
        return None
    raise PageSubprocessCleanupError("page_build_cleanup_failed")


def _remove_builds(docker: str, labels: dict[str, str]) -> int:
    filters = [f"label={key}={value}" for key, value in labels.items()]
    if _BUILD not in labels:
        filters.append(f"label={_BUILD}")
    listing = _docker(
        docker,
        "ls",
        "--all",
        "--quiet",
        "--no-trunc",
        *(arg for label in filters for arg in ("--filter", label)),
    )
    ids = list(dict.fromkeys((listing or "").splitlines()))
    if any(not _ID.fullmatch(cid) for cid in ids):
        raise PageSubprocessCleanupError("page_build_cleanup_refused")
    validated = []
    for cid in ids:
        # A successful --rm or another cleanup may have removed this immutable id.
        payload = _docker(docker, "inspect", cid, missing_ok=True)
        if payload is None:
            continue
        try:
            (container,) = json.loads(payload)
            actual = container["Config"]["Labels"]
            owner = actual[_BUILD]
            valid = (
                isinstance(actual, dict)
                and isinstance(owner, str)
                and _OWNER.fullmatch(owner)
                and container["Id"] == cid
                and container["Name"] == f"/page-build-{owner}"
                and all(actual.get(key) == value for key, value in labels.items())
            )
        except (ValueError, TypeError, KeyError):
            valid = False
        if not valid:
            raise PageSubprocessCleanupError("page_build_cleanup_refused")
        validated.append(cid)
    return sum(
        _docker(docker, "rm", "--force", cid, missing_ok=True) is not None for cid in validated
    )


@dataclass(frozen=True)
class PageSubprocessRecovery:
    builds_removed: int
    builds_available: bool


def recover_page_subprocesses(root: Path) -> PageSubprocessRecovery:
    """Remove exact page builds after their Achilles host has stopped."""
    docker = shutil.which("docker")
    if docker is None:
        return PageSubprocessRecovery(0, False)
    # Probe capability before listing candidates. Once listing starts, any
    # error makes it unsafe to assume there are no orphaned builds.
    try:
        probe = subprocess.run(
            [docker, "info", "--format", "{{.ServerVersion}}"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=5,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return PageSubprocessRecovery(0, False)
    if probe.returncode:
        return PageSubprocessRecovery(0, False)
    return PageSubprocessRecovery(_remove_builds(docker, _build_labels(root)), True)
