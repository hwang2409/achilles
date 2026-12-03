import json
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from achilles import page_subprocesses as owned
from achilles.page_build import _BUILD_IMAGE


def _until(check, timeout=3):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if result := check():
            return result
        time.sleep(0.015)
    pytest.fail("the exact container did not appear before the deadline")


def _docker_reply(args, stdout=b"", stderr=b"", code=0):
    return subprocess.CompletedProcess(args, code, stdout, stderr)


@pytest.mark.parametrize(
    "defect", ["id", "inspect_id", "home", "release", "owner", "missing", "name"]
)
def test_docker_refuses_entire_set_before_removing_any(defect, monkeypatch, tmp_path):
    ids = ["a" * 64, "b" * 64]
    label_scope = owned._build_labels(tmp_path)
    owner = "1" * 32
    calls = []

    def docker(args, **_):
        if args[1] == "info":
            return _docker_reply(args)
        calls.append(args)
        if args[2] == "ls":
            assert set(args[7::2]) == {
                *(f"label={k}={v}" for k, v in label_scope.items()),
                "label=achilles.page-build",
            }
            return _docker_reply(args, f"{ids[0]}\n{ids[1] if defect != 'id' else 'b'}\n".encode())
        assert args[2] == "inspect", "no candidate may be removed"
        cid = args[-1]
        labels = {**label_scope, "achilles.page-build": owner}
        entry = {"Id": cid, "Name": f"/page-build-{owner}", "Config": {"Labels": labels}}
        if cid == ids[1]:
            if defect == "inspect_id":
                entry["Id"] = ids[0]
            if defect == "name":
                entry["Name"] = "/wrong"
            if defect == "missing":
                del labels["achilles.page-build"]
            if defect in {"home", "release", "owner"}:
                key = f"achilles.page-{defect if defect != 'owner' else 'build'}"
                labels[key] = "0" * 64
        return _docker_reply(args, json.dumps([entry]).encode())

    monkeypatch.setattr(owned.shutil, "which", lambda _: "/synthetic/docker")
    monkeypatch.setattr(owned.subprocess, "run", docker)
    with pytest.raises(owned.PageSubprocessCleanupError, match="page_build_cleanup_refused"):
        owned.recover_page_subprocesses(tmp_path)
    assert len(calls) == (1 if defect == "id" else 3)


def test_concurrent_docker_removal_accepts_only_exact_missing_id(monkeypatch, tmp_path):
    cid = "a" * 64
    owner = "1" * 32
    labels = owned._build_labels(tmp_path, owner)
    attached = {"Id": cid, "Name": f"/page-build-{owner}", "Config": {"Labels": labels}}
    removing = threading.Barrier(2, timeout=3)
    lock = threading.Lock()
    removed = []

    def docker(args, **_):
        if args[1] == "info":
            return _docker_reply(args)
        if args[2] == "ls":
            return _docker_reply(args, cid.encode())
        if args[2] == "inspect":
            return _docker_reply(args, json.dumps([attached]).encode())
        assert args[2:] == ["rm", "--force", cid]
        removing.wait()
        with lock:
            if removed:
                return _docker_reply(
                    args,
                    stderr=f"Error response from daemon: No such container: {cid}\n".encode(),
                    code=1,
                )
            removed.append(cid)
        return _docker_reply(args, cid.encode())

    monkeypatch.setattr(owned.shutil, "which", lambda _: "/synthetic/docker")
    monkeypatch.setattr(owned.subprocess, "run", docker)
    with ThreadPoolExecutor(2) as pool:
        calls = [pool.submit(owned.recover_page_subprocesses, tmp_path) for _ in range(2)]
        assert sorted(call.result(timeout=5).builds_removed for call in calls) == [0, 1]
    assert removed == [cid]


def test_missing_docker_reports_only_build_cleanup_unavailable(monkeypatch, tmp_path):
    monkeypatch.setattr(owned.shutil, "which", lambda _: None)
    assert owned.recover_page_subprocesses(tmp_path) == owned.PageSubprocessRecovery(0, False)


@pytest.mark.parametrize("available", [False, True])
def test_docker_availability_is_degraded_but_listing_failure_is_fatal(
    available, monkeypatch, tmp_path
):
    calls = []

    def docker(args, **_):
        calls.append(args[1:3])
        return _docker_reply(args, code=0 if available and args[1] == "info" else 1)

    monkeypatch.setattr(owned.shutil, "which", lambda _: "/synthetic/docker")
    monkeypatch.setattr(owned.subprocess, "run", docker)
    if available:
        with pytest.raises(owned.PageSubprocessCleanupError, match="page_build_cleanup_failed"):
            owned.recover_page_subprocesses(tmp_path)
        assert calls == [["info", "--format"], ["container", "ls"]]
    else:
        assert owned.recover_page_subprocesses(tmp_path) == owned.PageSubprocessRecovery(0, False)
        assert calls == [["info", "--format"]]


def test_restart_removes_only_its_hard_killed_page_build(monkeypatch, tmp_path):
    docker = shutil.which("docker")
    if not docker:
        pytest.skip("docker is not installed")

    def cli(*args, **kwargs):
        return subprocess.run([docker, *args], capture_output=True, timeout=10, **kwargs)

    if cli("image", "inspect", _BUILD_IMAGE).returncode:
        pytest.skip("pinned build image is not available locally")

    program = """
from pathlib import Path
import sys
from achilles.page_build import _run_container
root = Path(sys.argv[1])
_run_container(sys.argv[2], root, None, ['sh', '-c', 'sleep 60'], root=root,
               network='none', step='synthetic', timeout=60)
"""
    tracked = []

    def project_ids():
        output = cli(
            "container",
            "ls",
            "--all",
            "--quiet",
            "--no-trunc",
            *(arg for key, val in labels.items() for arg in ("--filter", f"label={key}={val}")),
            "--filter",
            "label=achilles.page-build",
            check=True,
        ).stdout
        return output.decode().splitlines()

    # Use a shareable synthetic workspace for Docker Desktop, not the host's home.
    cache = Path(__file__).resolve().parents[1] / ".cache"
    cache.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=cache, prefix="a5-build-") as workspace:
        root = Path(workspace)
        labels = owned._build_labels(root)
        foreign_home = owned._build_labels(tmp_path / "foreign", "1" * 32)
        foreign_release = {**owned._build_labels(root, "2" * 32), "achilles.page-release": "0" * 64}
        runtime = {**labels, "achilles.page-runtime": "3" * 32}
        suffix = owned._path_id(root)[:16]
        try:
            for index, foreign in enumerate((foreign_home, foreign_release, runtime)):
                name = f"page-build-{suffix}-{index}"
                cid = (
                    cli(
                        "container",
                        "create",
                        "--pull",
                        "never",
                        "--name",
                        name,
                        "--network",
                        "none",
                        *(
                            arg
                            for key, val in foreign.items()
                            for arg in ("--label", f"{key}={val}")
                        ),
                        _BUILD_IMAGE,
                        "true",
                        check=True,
                    )
                    .stdout.decode()
                    .strip()
                )
                assert owned._ID.fullmatch(cid)
                tracked.append(cid)
            with subprocess.Popen(
                [sys.executable, "-c", program, str(root), docker],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            ) as host:
                try:
                    (target,) = _until(project_ids, timeout=10)
                    tracked.append(target)
                    host.kill()
                finally:
                    if host.poll() is None:
                        host.kill()
                    host.wait(timeout=2)
            assert cli("container", "inspect", target).returncode == 0
            inspected = []
            run = subprocess.run

            def inspect(args, **kwargs):
                if args[:3] == [docker, "container", "inspect"]:
                    inspected.append(args[-1])
                return run(args, **kwargs)

            with monkeypatch.context() as probe:
                probe.setattr(owned.subprocess, "run", inspect)
                result = owned.recover_page_subprocesses(root)
            assert result.builds_removed == 1 and inspected == [target]
            assert not project_ids()
            assert all(cli("container", "inspect", cid).returncode == 0 for cid in tracked[:-1])
        finally:
            for cid in tracked:
                cli("container", "rm", "--force", cid)
