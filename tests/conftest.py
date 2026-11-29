import pytest
from homes import require_test_homes


@pytest.fixture(autouse=True)
def isolated_homes(monkeypatch, tmp_path):
    monkeypatch.setenv("ACHILLES_HOME", str(tmp_path / "achilles"))
    monkeypatch.setenv("ZETA_HOME", str(tmp_path / "zeta"))
    # the migration route reads this zeta home; a test sets it to its own temp ZETA_HOME
    monkeypatch.delenv("ACHILLES_ZETA_HOME", raising=False)
    require_test_homes()
