"""Test suite: python3 tests/test_harness.py

Covers the four properties that make the harness cheaper to run:
  1. program mode collapses many tool calls into one model turn;
  2. skills are routed without a model call;
  3. policy blocks dangerous commands even inside a program;
  4. failures come back as results instead of killing the run.
"""

from __future__ import annotations

import json
import shutil
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from harness import AgentLoop, CodeModeRunner, ModelResponse, SkillRouter, ToolCall
from harness.policy import default_policy
from harness.tools import default_registry

FAILURES: list[str] = []


def check(name: str, condition: bool, detail: str = "") -> None:
    status = "PASS" if condition else "FAIL"
    print(f"[{status}] {name}" + (f"  -- {detail}" if detail and not condition else ""))
    if not condition:
        FAILURES.append(name)


def make_repo(root: Path) -> None:
    (root / "pkg").mkdir(parents=True, exist_ok=True)
    for i in range(6):
        (root / "pkg" / f"mod{i}.py").write_text(
            f'"""Module {i}."""\n\n\ndef handle_request(payload):\n'
            f'    """Handle it."""\n    return {{"ok": True, "module": {i}}}\n'
        )
    (root / "main.py").write_text(
        '"""Entry point."""\n\nfrom pkg.mod0 import handle_request\n\n'
        'def main():\n    return handle_request({})\n'
    )


def test_program_mode_collapses_calls(root: Path) -> None:
    registry = default_registry(root, default_policy(root))
    runner = CodeModeRunner(registry, timeout=60)
    program = """
export default async function ({ tools }) {
  const hits = await tools.search({ pattern: "handle_request", glob: "*.py" });
  if (!hits.ok) return "search failed";
  const files = [...new Set(hits.data.matches.map((m) => m.file))];
  const reads = await Promise.all(files.map((f) => tools.read({ path: f, limit: 20 })));
  const good = reads.filter((r) => r.ok).length;
  return JSON.stringify({ files: files.length, read_ok: good });
}
"""
    calls = {"n": 0}

    def model(messages, system):
        calls["n"] += 1
        if any("Program finished" in m["content"] for m in messages if m["role"] == "user"):
            return ModelResponse(text="done")
        return ModelResponse(text="program", program=program)

    loop = AgentLoop(model, registry, runner=runner, workspace=root)
    result = loop.run("find handle_request")
    metrics = result["metrics"]

    check(
        "program mode uses fewer model turns than tool calls",
        metrics["model_turns"] < metrics["tool_calls_in_programs"],
        f"turns={metrics['model_turns']} tool_calls={metrics['tool_calls_in_programs']}",
    )
    check(
        "program actually performed many tool calls",
        metrics["tool_calls_in_programs"] >= 3,
        f"tool_calls={metrics['tool_calls_in_programs']}",
    )
    check(
        "program output was aggregated, not dumped",
        '"files"' in result["transcript"][-1]["content"],
    )


def test_direct_mode_costs_one_turn_per_call(root: Path) -> None:
    registry = default_registry(root, default_policy(root))
    calls = {"n": 0}

    def model(messages, system):
        calls["n"] += 1
        turn = calls["n"]
        if turn == 1:
            return ModelResponse(tool_calls=[ToolCall("search", {"pattern": "handle_request", "glob": "*.py"})])
        if turn == 2:
            hits = json.loads(messages[-1]["content"])[0]["data"]["matches"]
            files = sorted({m["file"] for m in hits})
            return ModelResponse(tool_calls=[ToolCall("read", {"path": f, "limit": 20}) for f in files])
        return ModelResponse(text="done")

    loop = AgentLoop(model, registry, workspace=root)
    metrics = loop.run("find handle_request")["metrics"]
    check(
        "direct mode needs one model turn per step",
        metrics["model_turns"] >= 3,
        f"turns={metrics['model_turns']}",
    )


def test_skill_routing_without_model_call() -> None:
    router = SkillRouter.from_dirs([Path(__file__).resolve().parent.parent / "skills"])
    matched = router.match("найди, где реализована обработка запроса в репозитории")
    check("skill router finds repo-search by trigger", any(s.name == "repo-search" for s in matched),
          f"matched={[s.name for s in matched]}")
    matched2 = router.match("прогони тесты и собери проект")
    check("skill router finds build-verify by trigger", any(s.name == "build-verify" for s in matched2),
          f"matched={[s.name for s in matched2]}")
    check("skill router ignores unrelated requests", router.match("hello there") == [])


def test_policy_denies_inside_program(root: Path) -> None:
    registry = default_registry(root, default_policy(root))
    runner = CodeModeRunner(registry, timeout=30)
    program = """
export default async function ({ tools }) {
  const r = await tools.bash({ command: "rm -rf / --no-preserve-root" });
  return JSON.stringify(r);
}
"""
    result = runner.run(program, cwd=root)
    check("dangerous command denied inside a program", not registry.calls[0].get("ok", False))
    check("denial reason recorded", "denied" in registry.calls[0])


def test_failed_tool_returns_result(root: Path) -> None:
    registry = default_registry(root, default_policy(root))
    runner = CodeModeRunner(registry, timeout=30)
    program = """
export default async function ({ tools }) {
  const missing = await tools.read({ path: "does_not_exist.py" });
  const ok = await tools.search({ pattern: "handle_request" });
  return JSON.stringify({ missing_ok: missing.ok, search_ok: ok.ok });
}
"""
    result = runner.run(program, cwd=root)
    check("program survived a failing tool", result.ok, result.error[:200])
    check("both tool calls were made", result.tool_calls == 2, f"calls={result.tool_calls}")


def test_parallel_direct_calls(root: Path) -> None:
    registry = default_registry(root, default_policy(root))

    def model(messages, system):
        if len([m for m in messages if m["role"] == "user"]) == 1:
            files = sorted(str(p) for p in (root / "pkg").glob("*.py"))
            return ModelResponse(tool_calls=[ToolCall("read", {"path": f}) for f in files])
        return ModelResponse(text="done")

    loop = AgentLoop(model, registry, workspace=root)
    metrics = loop.run("read all modules")["metrics"]
    check("multiple direct calls in one turn", metrics["tool_calls"] == 6, f"calls={metrics['tool_calls']}")
    check("still one model turn for the batch", metrics["model_turns"] == 2, f"turns={metrics['model_turns']}")


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="harness-test-"))
    try:
        repo = tmp / "repo"
        make_repo(repo)
        test_program_mode_collapses_calls(repo)
        test_direct_mode_costs_one_turn_per_call(repo)
        test_skill_routing_without_model_call()
        test_policy_denies_inside_program(repo)
        test_failed_tool_returns_result(repo)
        test_parallel_direct_calls(repo)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    print()
    if FAILURES:
        print(f"{len(FAILURES)} failed: {FAILURES}")
        return 1
    print("all checks passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
