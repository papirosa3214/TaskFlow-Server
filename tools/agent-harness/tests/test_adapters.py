"""Tests for the adapters that plug into an existing harness.

    python3 tests/test_adapters.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from harness.adapter import (
    BorrowedLoop,
    OpenAIAdapter,
    ProgramAdapter,
    ScriptedAdapter,
    _to_json_schema,
)
from harness.loop import ModelResponse, ToolCall
from harness.policy import default_policy
from harness.tools import default_registry

FAILURES: list[str] = []


def check(name: str, condition: bool, detail: str = "") -> None:
    print(f"[{'PASS' if condition else 'FAIL'}] {name}" + (f"  -- {detail}" if detail and not condition else ""))
    if not condition:
        FAILURES.append(name)


def test_schema_conversion() -> None:
    schema = _to_json_schema({"path": "string", "offset": "int?", "paths": "string[]"})
    check("optional params are not required", "offset" not in schema.get("required", []))
    check("required params are listed", schema["required"] == ["path", "paths"], str(schema.get("required")))
    check("array type detected", schema["properties"]["paths"]["type"] == "array")
    check("integer type detected", schema["properties"]["offset"]["type"] == "integer")


def test_program_adapter_extracts_code() -> None:
    program = "export default async function ({ tools }) { return 'x'; }"
    base = ScriptedAdapter(responses=[
        ModelResponse(text="here:\n```javascript\n" + program + "\n```"),
    ])
    adapter = ProgramAdapter(base)
    response = adapter.complete([], "system")
    check("program extracted from code block", response.program == program, str(response.program))


def test_program_adapter_falls_back_to_tool_calls() -> None:
    base = ScriptedAdapter(responses=[
        ModelResponse(text="no code here", tool_calls=[ToolCall("search", {"pattern": "x"})]),
    ])
    adapter = ProgramAdapter(base)
    response = adapter.complete([], "system")
    check("falls back to direct tool calls", response.program is None and len(response.tool_calls) == 1)


def test_borrowed_loop(tmp: Path) -> None:
    registry = default_registry(tmp, default_policy(tmp))
    (tmp / "a.py").write_text("def target():\n    return 1\n")
    borrowed = BorrowedLoop(registry, workspace=str(tmp))

    program = """
export default async function ({ tools }) {
  const r = await tools.search({ pattern: "def target" });
  return r.ok ? String(r.data.count) : "fail";
}
"""
    result = borrowed.run_program(program)
    check("borrowed loop runs a program", result.ok, result.error[:200])
    check("borrowed loop returns program output", "1" in result.stdout, result.stdout[:100])

    direct = borrowed.call("search", {"pattern": "def target"})
    check("borrowed loop exposes direct calls", direct["ok"] and direct["data"]["count"] == 1)


def test_openai_adapter_shape() -> None:
    class FakeMessage:
        content = "hello"
        tool_calls = None

    class FakeChoice:
        message = FakeMessage()

    class FakeResponse:
        choices = [FakeChoice()]

    class FakeCompletions:
        def create(self, **kwargs):
            self.kwargs = kwargs
            return FakeResponse()

    class FakeChat:
        def __init__(self):
            self.completions = FakeCompletions()

    class FakeClient:
        def __init__(self):
            self.chat = FakeChat()

    client = FakeClient()
    adapter = OpenAIAdapter(client=client, model="test-model", tools=[
        {"name": "search", "description": "find", "parameters": {"pattern": "string"}}
    ])
    response = adapter.complete([{"role": "user", "content": "hi"}], "sys")
    check("openai adapter returns text", response.text == "hello")
    check("openai adapter passes system prompt", client.chat.completions.kwargs["messages"][0]["role"] == "system")
    check("openai adapter converts tools", client.chat.completions.kwargs["tools"][0]["function"]["name"] == "search")


def main() -> int:
    import shutil
    import tempfile

    tmp = Path(tempfile.mkdtemp(prefix="adapter-test-"))
    try:
        test_schema_conversion()
        test_program_adapter_extracts_code()
        test_program_adapter_falls_back_to_tool_calls()
        test_borrowed_loop(tmp)
        test_openai_adapter_shape()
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
