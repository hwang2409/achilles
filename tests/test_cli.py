import os
import subprocess
from pathlib import Path

from achilles.pages import PageStore


def test_version() -> None:
    result = subprocess.run(["achilles", "--version"], capture_output=True, text=True)
    assert result.returncode == 0
    assert result.stdout.strip() == "achilles 0.1.0"


def test_second_serve_on_a_home_prints_one_line(tmp_path: Path) -> None:
    home = tmp_path / "achilles"
    env = {**os.environ, "ACHILLES_HOME": str(home), "XDG_DATA_HOME": str(tmp_path / "data")}
    env["ZETA_HOME"] = str(tmp_path / "zeta")
    with PageStore(home).serve_lock():
        result = subprocess.run(
            ["achilles", "serve", "--port", "0"],
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
        )
    assert result.returncode != 0
    assert "Traceback" not in result.stderr, result.stderr
    assert result.stderr.strip() == "achilles: Achilles home is already being served"
