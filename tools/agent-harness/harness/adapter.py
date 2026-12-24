"""Adapters that plug the reference loop into an existing harness.

Two directions are covered:

  * OUTBOUND - wrap your own model client so the reference AgentLoop can
    drive it. Implement complete(messages, system) -> ModelResponse.
  * INBOUND  - keep your own loop and borrow only the pieces that pay off:
    the program runner, the skill router, the bulk retrieval tools.

The second direction is usually cheaper. A typical harness needs the
program runner and the skill router; the loop itself is often fine.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Any

from .loop import ModelResponse, ToolCall

CODE_BLOCK = re.compile(r"```(?:js|javascript|mjs)?\s*\n(.*?)```", re.DOTALL)


# ---------------------------------------------------------------- outbound

class BaseAdapter:
    """Minimal interface the reference loop expects."""

    def complete(self, messages: list[dict], system: str) -> ModelResponse:
        raise NotImplementedError


@dataclass
class OpenAIAdapter(BaseAdapter):
    """Wraps an OpenAI-compatible chat client."""

    client: Any
    model: str = "gpt-4o-mini"
    tools: list[dict] = field(default_factory=list)

    def complete(self, messages: list[dict], system: str) -> ModelResponse:
        payload: list[dict] = [{"role": "system", "content": system}] + messages
        kwargs: dict = {"model": self.model, "messages": payload}
        if self.tools:
            kwargs["tools"] = [
                {
                    "type": "function",
                    "function": {
                        "name": t["name"],
                        "description": t["description"],
                        "parameters": _to_json_schema(t["parameters"]),
                    },
                }
                for t in self.tools
            ]
        response = self.client.chat.completions.create(**kwargs)
        message = response.choices[0].message

        tool_calls: list[ToolCall] = []
        for call in getattr(message, "tool_calls", None) or []:
            try:
                arguments = json.loads(call.function.arguments or "{}")
            except json.JSONDecodeError:
                arguments = {}
            tool_calls.append(ToolCall(name=call.function.name, arguments=arguments))

        return ModelResponse(text=message.content or "", tool_calls=tool_calls)


@dataclass
class AnthropicAdapter(BaseAdapter):
    """Wraps an Anthropic Messages client."""

    client: Any
    model: str = "claude-sonnet-4-5"
    max_tokens: int = 4096
    tools: list[dict] = field(default_factory=list)

    def complete(self, messages: list[dict], system: str) -> ModelResponse:
        kwargs: dict = {
            "model": self.model,
            "max_tokens": self.max_tokens,
            "system": system,
            "messages": [m for m in messages if m["role"] != "system"],
        }
        if self.tools:
            kwargs["tools"] = [
                {
                    "name": t["name"],
                    "description": t["description"],
                    "input_schema": _to_json_schema(t["parameters"]),
                }
                for t in self.tools
            ]
        response = self.client.messages.create(**kwargs)

        text_parts: list[str] = []
        tool_calls: list[ToolCall] = []
        for block in response.content:
            if getattr(block, "type", "") == "text":
                text_parts.append(block.text)
            elif getattr(block, "type", "") == "tool_use":
                tool_calls.append(ToolCall(name=block.name, arguments=dict(block.input or {})))

        return ModelResponse(text="\n".join(text_parts), tool_calls=tool_calls)


PROGRAM_INSTRUCTION = """You have two modes of operation.

If you need to see an intermediate result before deciding, call tools directly.

If the work can be decided up front, write ONE JavaScript program that does it.
The program runs in a single turn and may call tools any number of times.

Program shape:
    export default async function ({ tools }) {
      const result = await tools.<name>({ ...arguments });
      if (!result.ok) return "error: " + result.error;
      return JSON.stringify(result.data);
    }

Rules:
- Print only what the answer needs. Never print raw tool output wholesale.
- A failed tool returns { ok: false, error }, it does not throw.
- Do the filtering and aggregation inside the program.

Reply with the program inside a single javascript code block, and nothing else."""


@dataclass
class ProgramAdapter(BaseAdapter):
    """Wraps any BaseAdapter and asks for a program instead of tool calls.

    Falls back to direct tool calls when the model does not return code, so
    the loop keeps working with a model that ignores the instruction.
    """

    base: BaseAdapter
    system_suffix: str = PROGRAM_INSTRUCTION

    def complete(self, messages: list[dict], system: str) -> ModelResponse:
        response = self.base.complete(messages, system + "\n\n" + self.system_suffix)

        if response.tool_calls:
            return response

        match = CODE_BLOCK.search(response.text or "")
        if not match:
            return response

        program = match.group(1).strip()
        return ModelResponse(text=response.text, program=program)


@dataclass
class ScriptedAdapter(BaseAdapter):
    """Replays a fixed list of responses. Useful for tests and benchmarks."""

    responses: list[ModelResponse] = field(default_factory=list)
    index: int = 0

    def __post_init__(self) -> None:
        self.responses = list(self.responses)

    def complete(self, messages: list[dict], system: str) -> ModelResponse:
        if self.index < len(self.responses):
            response = self.responses[self.index]
            self.index += 1
            return response
        return ModelResponse(text="done")


# ---------------------------------------------------------------- inbound

class BorrowedLoop:
    """Use the program runner and skill router inside an existing loop.

    Typical use inside someone else's agent:

        borrowed = BorrowedLoop(registry, router=router)
        result = borrowed.run_program(program_source)
        if result.ok:
            context.append(result.stdout)
        else:
            context.append("program failed: " + result.error)
    """

    def __init__(self, registry, runner=None, router=None, workspace: str = "."):
        from .code_mode import CodeModeRunner

        self.registry = registry
        self.runner = runner or CodeModeRunner(registry)
        self.router = router
        self.workspace = workspace

    def match_skills(self, request: str, limit: int = 3) -> list:
        if self.router is None:
            return []
        return self.router.match(request, limit=limit)

    def run_program(self, program: str):
        return self.runner.run(program, cwd=self.workspace)

    def call(self, name: str, arguments: dict) -> dict:
        return self.registry.call(name, arguments)


def _to_json_schema(parameters: Any) -> dict:
    """Convert the compact parameter notation into a JSON Schema object."""
    if isinstance(parameters, dict) and "type" in parameters:
        return parameters
    if not isinstance(parameters, dict):
        return {"type": "object", "properties": {}}

    properties: dict = {}
    required: list[str] = []
    for key, value in parameters.items():
        # Optionality is marked by a trailing "?" in the type string,
        # e.g. {"offset": "int?"}. The key itself is never modified.
        optional = isinstance(value, str) and value.strip().endswith("?")
        kind = "string"
        if isinstance(value, str):
            head = value.split("?", 1)[0].strip()
            if head.startswith("string[]"):
                kind = "array"
            elif head.startswith("int") or head.startswith("number"):
                kind = "integer"
            elif head.startswith("bool"):
                kind = "boolean"
            elif head.startswith("dict") or head.startswith("object"):
                kind = "object"
        properties[key] = {"type": kind}
        if not optional:
            required.append(key)

    schema: dict = {"type": "object", "properties": properties}
    if required:
        schema["required"] = required
    return schema
