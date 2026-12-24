"""Benchmark your own repository: how many model turns does a task cost?

This is the tool to run BEFORE changing anything. Point it at a real repo,
give it a task, and it reports what the round-trip pattern costs.

    python3 bench.py --repo /path/to/your/repo --task "find where the auth token is validated"

Two modes are compared:

  direct   - the classic pattern: model -> tool -> model -> tool ...
             The model is stubbed to behave like a competent one would:
             search, then read every match, then answer.

  program  - the model writes one program that does the same work.

The numbers that matter are model_turns and context_chars: the first is the
number of requests you pay for, the second is how much junk you carry
between them.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from harness import AgentLoop, CodeModeRunner, ModelResponse, SkillRouter, ToolCall
from harness.policy import default_policy
from harness.tools import default_registry

PROGRAM_TEMPLATE = """
export default async function ({ tools }) {
  const hits = await tools.search({ pattern: %(pattern)s, glob: %(glob)s });
  if (!hits.ok) return "search failed: " + hits.error;

  const files = [...new Set(hits.data.matches.map((m) => m.file))];
  const reads = await Promise.all(
    files.map((f) => tools.read({ path: f, limit: 60 }))
  );

  const summary = reads
    .filter((r) => r.ok)
    .map((r) => ({
      file: r.data.path,
      lines: r.data.total_lines,
      first: r.data.content.split("\\n")[0] || "",
    }));

  return JSON.stringify({
    match_count: hits.data.count,
    files_read: summary.length,
    files: summary,
  }, null, 2);
}
"""


def build_direct_model(pattern: str, glob: str | None):
    """Behaves like a competent model in direct mode."""

    def model(messages, system):
        user_messages = [m for m in messages if m["role"] == "user"]
        turn = len(user_messages) - 1

        if turn == 0:
            args = {"pattern": pattern}
            if glob:
                args["glob"] = glob
            return ModelResponse(tool_calls=[ToolCall("search", args)])

        if turn == 1:
            payload = json.loads(messages[-1]["content"])
            first = payload[0]
            if not first.get("ok"):
                return ModelResponse(text="search failed")
            files = sorted({m["file"] for m in first["data"]["matches"]})
            if not files:
                return ModelResponse(text="no matches")
            return ModelResponse(
                tool_calls=[ToolCall("read", {"path": f, "limit": 60}) for f in files]
            )

        return ModelResponse(text="summary prepared")

    return model


def build_program_model(pattern: str, glob: str | None):
    program = PROGRAM_TEMPLATE % {
        "pattern": json.dumps(pattern),
        "glob": json.dumps(glob) if glob else "null",
    }
    if "null" in program:
        program = program.replace('glob: null', "glob: undefined")

    def model(messages, system):
        if any("Program finished" in m["content"] for m in messages if m["role"] == "user"):
            return ModelResponse(text="done")
        return ModelResponse(text="writing program", program=program)

    return model


def context_chars(messages: list[dict]) -> int:
    return sum(len(m["content"]) for m in messages if m["role"] != "system")


def run_mode(mode: str, repo: Path, pattern: str, glob: str | None) -> dict:
    policy = default_policy(repo)
    registry = default_registry(repo, policy)
    runner = CodeModeRunner(registry, timeout=60)
    router = SkillRouter.from_dirs([Path(__file__).parent / "skills"])

    if mode == "direct":
        model = build_direct_model(pattern, glob)
        use_runner = None
    else:
        model = build_program_model(pattern, glob)
        use_runner = runner

    loop = AgentLoop(model, registry, runner=use_runner, router=router, workspace=repo)
    result = loop.run(f"find {pattern}")
    result["context_chars"] = context_chars(result["transcript"])
    return result


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", required=True, help="path to the repository")
    parser.add_argument("--task", required=True, help="what to look for, e.g. 'auth_token'")
    parser.add_argument("--glob", default=None, help="limit search, e.g. '*.py'")
    args = parser.parse_args()

    repo = Path(args.repo).resolve()
    if not repo.is_dir():
        print(f"not a directory: {repo}")
        return 1

    pattern = args.task
    glob_filter = args.glob

    print(f"repo : {repo}")
    print(f"task : {pattern}" + (f"   glob: {glob_filter}" if glob_filter else ""))
    print()

    results = {}
    for mode in ("direct", "program"):
        result = run_mode(mode, repo, pattern, glob_filter)
        results[mode] = result
        metrics = result["metrics"]
        print(f"[{mode}]")
        print(f"  model turns        : {metrics['model_turns']}")
        print(f"  tool calls         : {metrics['tool_calls'] + metrics['tool_calls_in_programs']}")
        print(f"  program runs       : {metrics['program_runs']}")
        print(f"  context chars      : {result['context_chars']}")
        print(f"  wall seconds       : {metrics['wall_seconds']}")
        print()

    d = results["direct"]["metrics"]
    p = results["program"]["metrics"]
    dc = results["direct"]["context_chars"]
    pc = results["program"]["context_chars"]

    print("=" * 60)
    print("SAVINGS")
    print("=" * 60)
    if d["model_turns"]:
        saved = d["model_turns"] - p["model_turns"]
        pct = saved / d["model_turns"] * 100
        print(f"model turns : {d['model_turns']} -> {p['model_turns']}  ({saved} fewer, {pct:.0f}%)")
    if dc:
        saved = dc - pc
        pct = saved / dc * 100
        print(f"context     : {dc} -> {pc} chars  ({saved} fewer, {pct:.0f}%)")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
