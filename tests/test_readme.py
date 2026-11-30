"""GET /api/project-readme: the first prose paragraph of a project folder's README.

Synthetic tmp folders only (conftest points both homes at tmp_path)."""

import os
from pathlib import Path

import homes
import pytest
from starlette.testclient import TestClient

HEADERS = {"origin": "http://127.0.0.1:5190", "host": "127.0.0.1:5190"}


@pytest.fixture
def client():
    with TestClient(homes.app(), client=("127.0.0.1", 1234), headers=HEADERS) as client:
        yield client


def ask(client, path, *, token=True, **headers):
    if token:
        headers["x-achilles-shell"] = client.app.app.state.shell_token
    return client.get("/api/project-readme", params={"path": str(path)}, headers=headers)


def readme_of(client, folder) -> str | None:
    response = ask(client, folder)
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    return response.json()["readme"]


def test_returns_the_first_prose_paragraph(client, tmp_path: Path) -> None:
    (tmp_path / "README.md").write_text(
        "# synthetic\n\n"
        '<p align="center"><img src="logo.png"></p>\n\n'
        "[![ci](https://example.test/b.svg)](https://example.test) ![x](y.png)\n\n"
        "A **small** tool for [synthetic](https://example.test) notes.\nIt keeps `them`.\n\n"
        "## setup\n\nsecond paragraph\n"
    )
    assert readme_of(client, tmp_path) == "A small tool for synthetic notes. It keeps them."


@pytest.mark.parametrize("name", ["README.md", "README", "readme.md"])
def test_each_fixed_name(client, tmp_path: Path, name: str) -> None:
    (tmp_path / name).write_text("synthetic text\n")
    assert readme_of(client, tmp_path) == "synthetic text"


def test_readme_md_wins_over_readme(client, tmp_path: Path) -> None:
    (tmp_path / "README").write_text("plain\n")
    (tmp_path / "README.md").write_text("markdown\n")
    assert readme_of(client, tmp_path) == "markdown"


def test_other_names_are_not_read(client, tmp_path: Path) -> None:
    (tmp_path / "AGENTS.md").write_text("run the checks\n")
    (tmp_path / "README.txt").write_text("synthetic text\n")
    assert readme_of(client, tmp_path) is None


def test_heading_with_no_blank_line_before_the_prose() -> None:
    from achilles.readme import paragraph  # inside: the route tests run on a base without it

    assert paragraph("# synthetic\nA synthetic line.\n") == "A synthetic line."


def test_long_paragraph_cuts_at_a_word_edge() -> None:
    from achilles.readme import paragraph

    text = " ".join(["word"] * 200)
    cut = paragraph(text)
    assert cut is not None and cut.endswith("…") and len(cut) <= 301
    assert text.startswith(cut[:-1]) and text[len(cut) - 1] == " "


@pytest.mark.parametrize(
    "body",
    [
        "# only a heading\n",
        "<div><img src='a.png'></div>\n\n<!-- note -->\n",
        "[![ci](https://example.test/b.svg)](https://example.test)\n![x](y.png)\n",
        "```sh\nmake dev\n```\n",
        "",
    ],
    ids=["heading", "html", "badges", "code", "empty"],
)
def test_no_prose_is_none(client, tmp_path: Path, body: str) -> None:
    (tmp_path / "README.md").write_text(body)
    assert readme_of(client, tmp_path) is None


def test_symlinked_readme_is_none(client, tmp_path: Path) -> None:
    secret = tmp_path / "secret.txt"
    secret.write_text("synthetic secret line\n")
    folder = tmp_path / "project"
    folder.mkdir()
    (folder / "README.md").symlink_to(secret)
    assert readme_of(client, folder) is None


def test_symlinked_folder_is_none(client, tmp_path: Path) -> None:
    real = tmp_path / "real"
    real.mkdir()
    (real / "README.md").write_text("synthetic text\n")
    link = tmp_path / "link"
    link.symlink_to(real)
    assert readme_of(client, real) == "synthetic text"
    assert readme_of(client, link) is None


def test_fifo_does_not_block(client, tmp_path: Path) -> None:
    os.mkfifo(tmp_path / "README.md")
    assert readme_of(client, tmp_path) is None


def test_directory_named_readme_is_none(client, tmp_path: Path) -> None:
    (tmp_path / "README.md").mkdir()
    assert readme_of(client, tmp_path) is None


def test_over_8_kib_is_none(client, tmp_path: Path) -> None:
    (tmp_path / "README.md").write_text("synthetic prose\n\n" + "x" * 9 * 1024)
    assert readme_of(client, tmp_path) is None


def test_binary_is_none(client, tmp_path: Path) -> None:
    (tmp_path / "README.md").write_bytes(b"\xff\xfe\x00binary\x80\n")
    assert readme_of(client, tmp_path) is None


def test_missing_folder_and_file_are_none_and_never_echo_the_path(client, tmp_path: Path) -> None:
    assert readme_of(client, tmp_path) is None
    gone = tmp_path / "synthetic-gone"
    response = ask(client, gone)
    assert response.json() == {"readme": None}
    file = tmp_path / "file.txt"
    file.write_text("not a folder\n")
    assert readme_of(client, file) is None


@pytest.mark.parametrize("path", ["relative/dir", ".", "/tmp/../etc", "/tmp/./x", "/tmp//x", ""])
def test_a_path_that_is_not_absolute_and_normal_is_400(client, path: str) -> None:
    response = ask(client, path)
    assert response.status_code == 400
    assert response.text == "path must be an absolute, normalized folder path"


def test_needs_the_shell_token(client, tmp_path: Path) -> None:
    (tmp_path / "README.md").write_text("synthetic text\n")
    response = ask(client, tmp_path, token=False)
    assert response.status_code == 403
    assert "synthetic" not in response.text and str(tmp_path) not in response.text


def test_cross_origin_is_403(client, tmp_path: Path) -> None:
    (tmp_path / "README.md").write_text("synthetic text\n")
    for headers in ({"origin": "http://evil.test"}, {"sec-fetch-site": "cross-site"}):
        response = ask(client, tmp_path, **headers)
        assert response.status_code == 403
        assert "synthetic" not in response.text


def test_helper_returns_none_for_a_relative_path() -> None:
    from achilles.readme import first_paragraph

    assert first_paragraph("relative") is None
