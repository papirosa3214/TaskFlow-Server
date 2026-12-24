"""Bulk retrieval primitives.

Every function here answers a question in ONE call and returns a compact
structure with file:line references, instead of dumping raw file bodies
into the conversation.
"""

from __future__ import annotations

import ast
import os
import re
import shutil
import subprocess
from pathlib import Path

SKIP_DIRS = {
    ".git", ".hg", ".svn", "node_modules", "__pycache__", ".venv", "venv",
    ".mypy_cache", ".pytest_cache", "dist", "build", ".next", ".tox",
}


def _walk(root: Path, limit: int = 20_000):
    count = 0
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS and not d.startswith(".")]
        for name in filenames:
            count += 1
            if count > limit:
                return
            yield Path(dirpath) / name


def tree(path: str | Path = ".", depth: int = 2, max_entries: int = 300) -> dict:
    """Directory outline with file counts, so the model can aim before reading."""
    root = Path(path).resolve()
    root_depth = len(root.parts)

    def walk(current: Path, level: int):
        if level > depth:
            return None
        node = {"name": current.name or str(current), "type": "dir"}
        if current.is_file():
            node = {"name": current.name, "type": "file", "size": current.stat().st_size}
            return node
        dirs, files = [], []
        try:
            entries = sorted(current.iterdir(), key=lambda p: (p.is_file(), p.name))
        except OSError as exc:
            return {"name": current.name, "type": "dir", "error": str(exc)}
        for entry in entries:
            if entry.name in SKIP_DIRS or entry.name.startswith("."):
                continue
            if entry.is_dir():
                if level < depth:
                    dirs.append(walk(entry, level + 1))
            else:
                files.append({"name": entry.name, "size": entry.stat().st_size})
        node["dirs"] = [d for d in dirs if d]
        node["files"] = files
        return node

    tree_data = walk(root, 0) or {}
    tree_data["root"] = str(root)
    tree_data["root_depth"] = root_depth
    return tree_data


def search(
    pattern: str,
    path: str | Path = ".",
    glob: str | None = None,
    context: int = 1,
    max_results: int = 80,
    case_sensitive: bool = False,
) -> dict:
    """Text search returning file:line:text triples, not whole files."""
    root = Path(path).resolve()
    matches: list[dict] = []
    truncated = False
    use_rg = shutil.which("rg") is not None

    if use_rg:
        cmd = ["rg", "--no-heading", "--line-number", "--color", "never"]
        if not case_sensitive:
            cmd.append("--ignore-case")
        if glob:
            cmd += ["--glob", glob]
        cmd += ["--max-count", "20", pattern, str(root)]
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
            row = re.compile(r"^(.*?):(\d+):(.*)$")
            for line in proc.stdout.splitlines():
                found = row.match(line)
                if not found:
                    continue
                file_part, line_no, text = found.groups()
                matches.append({"file": file_part, "line": int(line_no), "text": text.rstrip()[:300]})
                if len(matches) >= max_results:
                    truncated = True
                    break
        except (subprocess.TimeoutExpired, OSError):
            matches = []
    if not use_rg or not matches:
        try:
            rx = re.compile(re.escape(pattern), 0 if case_sensitive else re.IGNORECASE)
        except re.error:
            rx = re.compile(re.escape(pattern), re.IGNORECASE)
        for file_path in _walk(root):
            if glob and not fnmatch(file_path.name, glob):
                continue
            try:
                if file_path.stat().st_size > 2_000_000:
                    continue
                text = file_path.read_text(errors="ignore")
            except OSError:
                continue
            for idx, line_text in enumerate(text.splitlines(), 1):
                if rx.search(line_text):
                    matches.append({"file": str(file_path), "line": idx, "text": line_text[:300]})
                    if len(matches) >= max_results:
                        truncated = True
                        break
            if truncated:
                break

    return {
        "pattern": pattern,
        "count": len(matches),
        "truncated": truncated,
        "matches": matches,
    }


def fnmatch(name: str, pattern: str) -> bool:
    import fnmatch as _fn

    return _fn.fnmatch(name, pattern)


def read(path: str | Path, offset: int = 1, limit: int | None = None) -> dict:
    """Read a slice of a text file with 1-based line numbers."""
    file_path = Path(path)
    try:
        raw = file_path.read_text(errors="replace")
    except OSError as exc:
        return {"path": str(file_path), "error": str(exc)}
    lines = raw.splitlines()
    start = max(1, offset)
    end = len(lines) if limit is None else min(len(lines), start + limit - 1)
    selected = lines[start - 1 : end]
    return {
        "path": str(file_path),
        "total_lines": len(lines),
        "start": start,
        "end": end,
        "content": "\n".join(f"{i:>5}| {text}" for i, text in enumerate(selected, start)),
        "truncated": end < len(lines),
    }


def read_many(paths: list[str], max_chars: int = 40_000) -> dict:
    """Read several files in one call, under a shared character budget."""
    out, used, skipped = [], 0, []
    for path in paths:
        result = read(path)
        if "error" in result:
            skipped.append(result)
            continue
        content = result.pop("content")
        if used + len(content) > max_chars:
            skipped.append({"path": path, "error": "character budget exhausted"})
            continue
        used += len(content)
        result["content"] = content
        out.append(result)
    return {"files": out, "skipped": skipped, "chars": used}


def outline(path: str | Path) -> dict:
    """Structural summary of one source file (defs, classes, signatures)."""
    file_path = Path(path)
    try:
        source = file_path.read_text(errors="replace")
    except OSError as exc:
        return {"path": str(file_path), "error": str(exc)}

    symbols: list[dict] = []
    if file_path.suffix == ".py":
        try:
            tree = ast.parse(source)
            for node in ast.walk(tree):
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                    kind = "class" if isinstance(node, ast.ClassDef) else "def"
                    symbols.append({
                        "kind": kind,
                        "name": node.name,
                        "line": node.lineno,
                        "signature": _py_signature(node),
                    })
        except SyntaxError:
            symbols = []
    if not symbols:
        pattern = re.compile(
            r"^\s*(?:export\s+)?(?:async\s+)?(?:function|def|class|fn|func|const|let|var|interface|struct|type|impl)\s+([A-Za-z_][\w]*)",
            re.MULTILINE,
        )
        for match in pattern.finditer(source):
            symbols.append({
                "kind": "symbol",
                "name": match.group(1),
                "line": source[: match.start()].count("\n") + 1,
                "signature": match.group(0).strip(),
            })

    symbols.sort(key=lambda s: s["line"])
    return {
        "path": str(file_path),
        "total_lines": source.count("\n") + 1,
        "symbols": symbols,
        "imports": [line.strip() for line in source.splitlines() if re.match(r"^\s*(import|from|use|require|#include)", line)][:40],
    }


def _py_signature(node) -> str:
    if isinstance(node, ast.ClassDef):
        return f"class {node.name}"
    args = []
    a = node.args
    for arg in list(a.posonlyargs) + list(a.args):
        args.append(arg.arg)
    if a.vararg:
        args.append("*" + a.vararg.arg)
    for arg in a.kwonlyargs:
        args.append(arg.arg)
    if a.kwarg:
        args.append("**" + a.kwarg.arg)
    prefix = "async def" if isinstance(node, ast.AsyncFunctionDef) else "def"
    return f"{prefix} {node.name}({', '.join(args)})"


def bash(command: str, cwd: str | Path = ".", timeout: int = 60) -> dict:
    """Run one shell command; used sparingly, mostly via skill scripts."""
    try:
        proc = subprocess.run(
            command,
            shell=True,
            cwd=str(cwd),
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        return {
            "command": command,
            "exit_code": proc.returncode,
            "stdout": proc.stdout[:20_000],
            "stderr": proc.stderr[:4_000],
        }
    except subprocess.TimeoutExpired:
        return {"command": command, "error": f"timeout after {timeout}s"}
    except OSError as exc:
        return {"command": command, "error": str(exc)}
