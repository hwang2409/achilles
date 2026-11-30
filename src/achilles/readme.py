"""The first prose paragraph of a project folder's README, for the project page's About.

Reads only README.md, README or readme.md directly inside the folder. The folder and the file
are opened without following a symlink, the file by name relative to the folder's fd (never a
joined path string), and only a regular file of at most MAX_BYTES of UTF-8 is read. Every read
problem means "no README": the caller never learns why, and nothing names the path."""

from __future__ import annotations

import html
import os
import re
import stat

NAMES = ("README.md", "README", "readme.md")  # first one that exists wins
MAX_BYTES = 8 * 1024
MAX_CHARS = 300


def normal_absolute(path: str) -> bool:
    return os.path.isabs(path) and os.path.normpath(path) == path


def first_paragraph(folder: str) -> str | None:
    if not normal_absolute(folder):
        return None
    try:
        directory = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:  # missing, not a folder, a symlink, no access
        return None
    try:
        for name in NAMES:
            try:
                text = _read(directory, name)
            except FileNotFoundError:
                continue
            return paragraph(text) if text is not None else None
        return None
    finally:
        os.close(directory)


def _read(directory: int, name: str) -> str | None:
    try:
        # O_NONBLOCK: opening a fifo must not wait for a writer; fstat below refuses it
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    except FileNotFoundError:
        raise
    except OSError:  # a symlink (ELOOP), no access, ...
        return None
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_BYTES:
            return None
        raw = os.read(fd, MAX_BYTES + 1)
        if len(raw) > MAX_BYTES:  # grew since fstat
            return None
        return raw.decode("utf-8")
    except (OSError, UnicodeDecodeError):
        return None
    finally:
        os.close(fd)


_SKIP_START = re.compile(r"#|\||>|[-*+] |\d+[.)] |\[[^\]]+\]:\s")  # heading, table, quote, list
_RULE = re.compile(r"[=\-*_ ]{3,}")  # setext underline or a horizontal rule
_PLAIN = (
    (re.compile(r"<(h[1-6]|script|style)\b.*?</\1\s*>", re.I | re.S), " "),
    (re.compile(r"<[^>]*>"), " "),
    (re.compile(r"!\[[^\]]*\](\([^)]*\)|\[[^\]]*\])"), " "),  # images and badges
    (re.compile(r"\[([^\]]*)\](\([^)]*\)|\[[^\]]*\])"), r"\1"),  # links keep their text
    (re.compile(r"\*\*|__|`|\*"), ""),
    (re.compile(r"\s+"), " "),
)


def paragraph(text: str) -> str | None:
    """The first block of plain prose: no heading, html, badge, code, list, table or quote."""
    text = re.sub(r"<!--.*?-->", "", text, flags=re.S)
    blocks: list[list[str]] = [[]]
    fence = None
    for line in text.splitlines():
        stripped = line.strip()
        if fence:
            fence = None if stripped.startswith(fence) else fence
        elif stripped.startswith(("```", "~~~")):
            fence = stripped[:3]
            blocks.append([])
        elif stripped.startswith("#"):  # an ATX heading is a block of its own
            blocks += [[stripped], []]
        elif stripped:
            blocks[-1].append(stripped)
        else:
            blocks.append([])
    for block in blocks:
        if not block or _SKIP_START.match(block[0]) or _RULE.fullmatch(block[-1]):
            continue
        prose = " ".join(block)
        for pattern, replacement in _PLAIN:
            prose = pattern.sub(replacement, prose)
        prose = html.unescape(prose).strip()
        if prose:
            return _cap(prose)
    return None


def _cap(prose: str) -> str:
    if len(prose) <= MAX_CHARS:
        return prose
    cut = prose[:MAX_CHARS]
    edge = cut.rfind(" ")
    return (cut[:edge] if edge > MAX_CHARS // 2 else cut).rstrip() + "…"
