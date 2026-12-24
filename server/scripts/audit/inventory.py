#!/usr/bin/env python3
"""Инвентарь серверного кода: что действительно используется, а что нет.

Зачем: «почистить проект» проваливается, когда агент читает код и угадывает,
что лишнее. Здесь всё наоборот — механические проверки по дереву, каждая
находка с доказательством. Скрипт ничего не меняет: только читает и пишет
отчёт.

Пять разделов отчёта:

1. Мёртвые файлы и экспорты — по knip (штатный `npm run audit:unused`).
2. «Живёт только на тесте или комментарии» — 0 ссылок в src, но есть в test.
3. Комментарии, противоречащие коду — упомянутое имя/путь не существует.
4. Параллельные пути одной логики — одно имя в двух модулях, одинаковый набор
   строк, обработка одного события в двух местах.
5. Клоны функций — похожие тела (грубо, по форме, без учёта имён).

Запуск:  python3 scripts/audit/inventory.py            (отчёт в docs/)
         python3 scripts/audit/inventory.py --stdout   (просто напечатать)
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from collections import Counter, defaultdict
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
SERVER = ROOT / "server"
SRC = SERVER / "src"
TEST = SERVER / "test"
DOCS = ROOT / "docs"

# Слова, которые в комментариях выглядят как имена, но типами не являются.
NOT_A_TYPE = {
    "iPad", "iPhone", "MacBook", "GitHub", "TaskFlow", "JSON", "HTTP", "HTTPS",
    "WebSocket", "SQLite", "ASCII", "UTF", "ISO", "UUID", "URL", "URI", "API",
    "SDK", "MCP", "JWT", "CLI", "TUI", "PDF", "PNG", "JPEG", "CPU", "RAM",
    "Windows", "Linux", "Docker", "Telegram", "Linear", "Composio", "Things",
    "Mnemosyne", "DeepSeek", "Claude", "Codex", "OpenCode", "Pi", "Hermes",
}


def ts_files(base: Path) -> list[Path]:
    return sorted(p for p in base.rglob("*.ts") if p.is_file())


def read(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8")
    except Exception:
        return ""


def rel(path: Path) -> str:
    try:
        return str(path.relative_to(ROOT))
    except ValueError:
        return str(path)


# ── 1. knip: мёртвые файлы и экспорты ─────────────────────────────────────


def knip_section() -> tuple[list[str], dict[str, int]]:
    out: list[str] = []
    counts: dict[str, int] = {}
    # `--files` — неиспользуемые файлы; без него — неиспользуемые экспорты.
    for args, title in (
        (["--production", "--include", "files", "--reporter", "compact"], "файлы"),
        (["--production", "--include", "exports", "--reporter", "compact"], "экспорты"),
    ):
        try:
            run = subprocess.run(
                ["npx", "--yes", "knip", *args],
                cwd=SERVER, capture_output=True, text=True, timeout=240,
                env={**os.environ, "NO_COLOR": "1", "CI": "1"},
            )
        except Exception as error:  # knip может быть не установлен
            out.append(f"- knip не запустился ({title}): {error}")
            continue
        text = (run.stdout or "") + (run.stderr or "")
        lines = [l.strip() for l in text.splitlines() if l.strip()]
        lines = [l for l in lines if not l.startswith(("$", ">", "npm"))]
        # Строки вида «src/x.ts: src/x.ts» считаем находками, остальное — шапкой.
        findings = [l for l in lines if "src/" in l or "scripts/" in l]
        counts[title] = len(findings)
        if not findings:
            out.append(f"- {title}: чисто")
            continue
        out.append(f"- **{title}: {len(findings)}**")
        out.append("```")
        out.extend(findings[:120])
        if len(findings) > 120:
            out.append(f"… ещё {len(findings) - 120} строк — полный вывод в журнале прогона")
        out.append("```")
    return out, counts


# ── Разбор объявлений и ссылок ────────────────────────────────────────────

DECL = re.compile(
    r"^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?"
    r"(?:function|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)",
    re.MULTILINE,
)
EXPORT_DECL = re.compile(
    r"^\s*export\s+(?:default\s+)?(?:async\s+)?"
    r"(?:function|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)",
    re.MULTILINE,
)


def strip_comments(text: str) -> str:
    text = re.sub(r"/\*[\s\S]*?\*/", " ", text)
    return re.sub(r"(?<![:\"'`])//[^\n]*", " ", text)


_TEXT_CACHE: dict[str, str] = {}
_IDENT_CACHE: dict[str, set[str]] = {}


def text_of(path: Path) -> str:
    key = str(path)
    if key not in _TEXT_CACHE:
        _TEXT_CACHE[key] = read(path)
    return _TEXT_CACHE[key]


def idents_of(path: Path) -> set[str]:
    key = str(path)
    if key not in _IDENT_CACHE:
        _IDENT_CACHE[key] = set(re.findall(r"[A-Za-z_$][\w$]*", strip_comments(text_of(path))))
    return _IDENT_CACHE[key]


def declared_names(files: list[Path]) -> dict[str, set[str]]:
    """Имя → файлы, где оно объявлено."""
    where: dict[str, set[str]] = defaultdict(set)
    for path in files:
        for name in DECL.findall(text_of(path)):
            where[name].add(rel(path))
    return where


def symbol_references(name: str, files: list[Path]) -> list[str]:
    """Где имя встречается: по заранее собранным наборам, без чтения с диска."""
    hits: list[str] = []
    for path in files:
        if name in idents_of(path):
            hits.append(rel(path))
    return hits


def test_only_section() -> list[str]:
    src_files = ts_files(SRC)
    test_files = ts_files(TEST)
    where = declared_names(src_files)
    src_names = declared_names(src_files)
    out: list[str] = []
    findings: list[tuple[str, str, int]] = []
    for name, files in where.items():
        # Себя считаем за ссылку: имя объявлено и, возможно, используется рядом.
        src_hits = [f for f in symbol_references(name, src_files) if f not in files or len(files) > 1]
        own_file_hits = [f for f in symbol_references(name, src_files) if f in files]
        outside = [f for f in src_hits if f not in files]
        if outside:
            continue
        test_hits = symbol_references(name, test_files)
        if own_file_hits and not test_hits:
            continue  # объявлено и упомянуто только в своём файле — см. раздел 1
        if not own_file_hits and not test_hits:
            continue  # объявление без тела внутри своего файла — не наш случай
        if own_file_hits and len(own_file_hits) == 1 and len(files) == 1:
            # один файл: имя встречается только там, где объявлено
            if not test_hits:
                findings.append((name, ", ".join(sorted(files)), 0))
            else:
                findings.append((name, ", ".join(sorted(files)), len(test_hits)))
        elif test_hits and not own_file_hits:
            findings.append((name, ", ".join(sorted(files)), len(test_hits)))
    for name, files, tests in findings[:200]:
        where_text = f"только тесты ({tests})" if tests else "нигде, кроме объявления"
        out.append(f"| `{name}` | `{files}` | {where_text} |")
    if not out:
        out.append("- Не найдено.")
    return out


# ── 3. Комментарии, противоречащие коду ───────────────────────────────────

CASE = re.compile(r"\b[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+\b")
PATHISH = re.compile(r"(?:src|server|test|docs|scripts)/[A-Za-z0-9_./-]+\.(?:ts|js|mjs|md|json|py)")


def comments_of(text: str) -> list[tuple[int, str]]:
    found: list[tuple[int, str]] = []
    for match in re.finditer(r"//[^\n]*|/\*[\s\S]*?\*/", text):
        found.append((text[: match.start()].count("\n") + 1, match.group(0)))
    return found


def lying_comments_section() -> list[str]:
    files = ts_files(SRC)
    declared = set(declared_names(files))
    declared.update(n for n in re.findall(r"\b([A-Z][A-Za-z0-9_]+)\b", "\n".join(read(f) for f in files)))
    rows: list[str] = []
    for path in files:
        for line, comment in comments_of(read(path)):
            for name in CASE.findall(comment):
                if name in declared or name in NOT_A_TYPE:
                    continue
                rows.append(f"| `{rel(path)}:{line}` | `{name}` | имени нет в дереве |")
            for mentioned in PATHISH.findall(comment):
                if not (ROOT / mentioned).exists() and not (SERVER / mentioned).exists():
                    rows.append(f"| `{rel(path)}:{line}` | `{mentioned}` | файла нет |")
    unique: list[str] = []
    seen: set[str] = set()
    for row in rows:
        key = row.split("|")[2].strip()
        if key in seen:
            continue
        seen.add(key)
        unique.append(row)
    if not unique:
        return ["- Не найдено."]
    return unique[:300]


# ── 4. Параллельные пути одной логики ─────────────────────────────────────

LITERAL = re.compile(r"[\"'`]([^\"'`\n]{6,})[\"'`]")


def parallel_section() -> list[str]:
    files = ts_files(SRC)
    out: list[str] = []

    # (а) одно имя в нескольких модулях
    names = declared_names(files)
    shared = {n: fs for n, fs in names.items() if len({f.split("/")[-1] for f in fs}) > 1 and len(fs) > 1}
    spread = {n: fs for n, fs in shared.items() if len(fs) > 1}
    if spread:
        out.append("**Одно имя объявлено в нескольких файлах:**")
        for name, fs in sorted(spread.items())[:40]:
            out.append(f"- `{name}` → {', '.join(f'`{f}`' for f in sorted(fs))}")
    else:
        out.append("- Одинаковых имён в разных файлах не найдено.")

    # (б) одинаковые наборы строк: пять и больше общих литералов в двух файлах
    literals: dict[str, set[str]] = {}
    for path in files:
        body = strip_comments(read(path))
        values = {v for v in LITERAL.findall(body) if not v.startswith(("http", "/", "./", "../"))}
        if len(values) >= 5:
            literals[rel(path)] = values
    pairs: list[tuple[int, str, str]] = []
    by_literal: dict[str, list[str]] = defaultdict(list)
    for path, values in literals.items():
        for value in values:
            by_literal[value].append(path)
    counts: Counter[tuple[str, str]] = Counter()
    for value, owners in by_literal.items():
        # Литерал, встречающийся в десятках файлов, — это словарь, а не логика.
        if len(owners) > 12:
            continue
        for i, left in enumerate(owners):
            for right in owners[i + 1:]:
                counts[(min(left, right), max(left, right))] += 1
    for (left, right), count in counts.items():
        if count >= 5:
            pairs.append((count, left, right))
    pairs.sort(reverse=True)
    if pairs:
        out.append("")
        out.append("**Одинаковые строки в двух файлах (≥5 общих) — обычно одна и та же логика:**")
        for count, left, right in pairs[:40]:
            out.append(f"- {count} общих строк: `{left}` ↔ `{right}`")
    else:
        out.append("")
        out.append("- Файлов с большим набором общих строк не найдено.")
    return out


# ── 5. Клоны функций ─────────────────────────────────────────────────────

FUNC = re.compile(
    r"(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{",
    re.MULTILINE,
)
TOKEN = re.compile(r"[A-Za-z_$][\w$]*|\d+|[^\s\w]")


def body_at(text: str, start: int) -> str | None:
    depth = 0
    for index in range(start, len(text)):
        char = text[index]
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return text[start + 1: index]
    return None


def shape(body: str) -> tuple[str, int]:
    tokens = TOKEN.findall(strip_comments(body))
    # Идентификаторы и числа обезличиваем: важна форма, а не имена.
    normal = ["ID" if re.match(r"[A-Za-z_$]", t) else ("N" if t.isdigit() else t) for t in tokens]
    return " ".join(normal), len(tokens)


def clones_section() -> list[str]:
    files = ts_files(SRC)
    groups: dict[str, list[tuple[str, str, int]]] = defaultdict(list)
    for path in files:
        text = read(path)
        for match in FUNC.finditer(text):
            body = body_at(text, match.end() - 1)
            if body is None:
                continue
            key, size = shape(body)
            if size < 60:  # короче — это не «одна логика», а общий шаблон
                continue
            groups[key].append((rel(path), match.group(1), size))
    rows = [(len(v), v) for k, v in groups.items() if len({x[0] for x in v}) > 1]
    rows.sort(key=lambda item: -item[0])
    if not rows:
        return ["- Похожих тел функций не найдено."]
    out: list[str] = []
    for count, group in rows[:25]:
        names = ", ".join(f"`{name}` ({path})" for path, name, _ in group[:4])
        out.append(f"- {count} функции одной формы: {names}")
    return out


def main() -> int:
    today = date.today().isoformat()
    knip_lines, knip_counts = knip_section()
    test_rows = test_only_section()
    lie_rows = lying_comments_section()
    parallel_lines = parallel_section()
    clone_lines = clones_section()
    counts = {
        "dead_files": knip_counts.get("файлы", 0),
        "dead_exports": knip_counts.get("экспорты", 0),
        "test_only": len(test_rows) if test_rows[:1] != ["- Не найдено."] else 0,
        "lying_comments": len(lie_rows) if lie_rows[:1] != ["- Не найдено."] else 0,
        "parallel": sum(1 for l in parallel_lines if l.startswith("- ")),
        "clones": sum(1 for l in clone_lines if l.startswith("- ")),
    }
    history_path = DOCS / "audit-history.json"
    history: list[dict] = []
    if history_path.exists():
        try:
            history = json.loads(history_path.read_text(encoding="utf-8"))
        except Exception:
            history = []
    previous = history[-1] if history else None
    parts: list[str] = [
        f"# Инвентарь серверного кода — {today}",
        "",
        "Отчёт прибора, а не мнение: каждая находка получена проверкой по дереву.",
        "Ничего не удалено и не изменено. Разделы идут от самого доказуемого к",
        "самому эвристическому; эвристика помечена словами «похоже», «форма».",
        "",
        "## 1. Мёртвые файлы и экспорты (knip)",
        "",
        *knip_lines,
        "",
        "## 2. Живёт только на тесте или на собственном объявлении",
        "",
        "| Имя | Где объявлено | Ссылки |",
        "| --- | --- | --- |",
        *test_rows,
        "",
        "## 3. Комментарии, противоречащие коду",
        "",
        "| Где | Что упомянуто | Почему противоречит |",
        "| --- | --- | --- |",
        *lie_rows,
        "",
        "## 4. Параллельные пути одной логики",
        "",
        *parallel_lines,
        "",
        "## 5. Клоны функций (форма тела, без учёта имён)",
        "",
        *clone_lines,
        "",
    ]
    # Счётчик прогресса: те же цифры на каждом прогоне и разница с прошлым.
    parts.insert(5, "")
    parts.insert(6, "## Счётчик")
    parts.insert(7, "")
    parts.insert(8, "| Что | Сейчас | Δ с прошлого прогона |")
    parts.insert(9, "| --- | --- | --- |")
    labels = {
        "dead_files": "мёртвые файлы",
        "dead_exports": "мёртвые экспорты",
        "test_only": "живёт только на тесте",
        "lying_comments": "противоречивые комментарии",
        "parallel": "параллельные пути",
        "clones": "клоны функций",
    }
    for index, (key, label) in enumerate(labels.items()):
        now = counts[key]
        was = previous["counts"].get(key) if previous else None
        delta = "—" if was is None else (f"{now - was:+d}" if now != was else "0")
        parts.insert(10 + index, f"| {label} | {now} | {delta} |")
    text = "\n".join(parts)
    if "--stdout" in sys.argv:
        print(text)
        return 0
    DOCS.mkdir(parents=True, exist_ok=True)
    target = DOCS / f"{today}-audit-server.md"
    target.write_text(text, encoding="utf-8")
    if not previous or previous.get("date") != today:
        history.append({"date": today, "counts": counts})
    else:
        history[-1] = {"date": today, "counts": counts}
    history_path.write_text(json.dumps(history, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"отчёт: {target}")
    print("счётчик: " + ", ".join(f"{labels[k]} {v}" for k, v in counts.items()))
    return 0


if __name__ == "__main__":
    sys.exit(main())
