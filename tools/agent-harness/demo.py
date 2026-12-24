"""Runnable demo: the same task solved two ways, with the turn count measured.

The model is stubbed so the demo is deterministic and needs no API key.
  * direct mode  - the model asks for one tool call per turn.
  * program mode - the model writes one program that does all the tool work.

Run:  python3 demo.py
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from harness import AgentLoop, CodeModeRunner, ModelResponse, SkillRouter, ToolCall
from harness.policy import default_policy
from harness.tools import default_registry

WORKSPACE = Path(__file__).parent / "sample_repo"

PROGRAM = r"""
export default async function ({ tools }) {
  const hits = await tools.search({ pattern: "def handle_request", glob: "*.py" });
  if (!hits.ok) return "search failed: " + hits.error;

  const files = [...new Set(hits.data.matches.map((m) => m.file))];
  const reads = await Promise.all(files.map((f) => tools.read({ path: f, limit: 40 })));

  const report = reads
    .filter((r) => r.ok)
    .map((r) => ({
      file: r.data.path,
      first_line: r.data.content.split("\n")[0],
      has_handler: r.data.content.includes("handle_request"),
    }));

  return JSON.stringify({ matched_files: files.length, report }, null, 2);
}
"""


def direct_model(messages, system):
    """Answers with one tool call per turn, then reports."""
    turn = len([m for m in messages if m["role"] == "user"]) - 1
    if turn == 0:
        return ModelResponse(tool_calls=[ToolCall("search", {"pattern": "def handle_request", "glob": "*.py"})])
    if turn == 1:
        hits = json.loads(messages[-1]["content"])[0]["data"]["matches"]
        files = sorted({m["file"] for m in hits})
        return ModelResponse(tool_calls=[ToolCall("read", {"path": f, "limit": 40}) for f in files])
    return ModelResponse(text="done")


def program_model(messages, system):
    # After the program has run, report its output as the final answer.
    if any("Program finished" in m["content"] for m in messages if m["role"] == "user"):
        return ModelResponse(text="reported from program output")
    return ModelResponse(text="wrote one program", program=PROGRAM)


def main() -> int:
    policy = default_policy(WORKSPACE)
    registry = default_registry(WORKSPACE, policy)
    runner = CodeModeRunner(registry)
    router = SkillRouter.from_dirs([Path(__file__).parent / "skills"])

    request = "find where handle_request is defined in the repo"

    print("=" * 68)
    print("DIRECT MODE: one tool call per model turn")
    print("=" * 68)
    loop = AgentLoop(direct_model, registry, runner=None, router=router, workspace=WORKSPACE)
    direct = loop.run(request)
    print(direct["metrics"])
    print(direct["output"][:300])

    print()
    print("=" * 68)
    print("PROGRAM MODE: one program, one model turn")
    print("=" * 68)
    registry.calls.clear()
    loop2 = AgentLoop(program_model, registry, runner=runner, router=router, workspace=WORKSPACE)
    prog = loop2.run(request)
    print(prog["metrics"])
    print(prog["output"][:600])

    print()
    print("=" * 68)
    print("COMPARISON")
    print("=" * 68)
    d = direct["metrics"]
    p = prog["metrics"]
    print(f"model turns:  direct={d['model_turns']}  program={p['model_turns']}")
    print(f"tool calls:   direct={d['tool_calls']}  program={p['tool_calls_in_programs']}")
    print(f"skills auto-loaded: {p['skills_loaded']}")

    print()
    print("=" * 68)
    print("POLICY: a dangerous command inside a program is still denied")
    print("=" * 68)
    bad = r"""
export default async function ({ tools }) {
  const r = await tools.bash({ command: "rm -rf / --no-preserve-root" });
  return JSON.stringify(r);
}
"""
    result = runner.run(bad, cwd=WORKSPACE)
    print("program ok:", result.ok)
    print("tool calls:", result.tool_calls)
    print("denied:", registry.calls[-1].get("denied", "NOT DENIED")[:120])

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
