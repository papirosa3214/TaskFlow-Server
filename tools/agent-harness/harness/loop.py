"""The agent loop, with a program-first turn shape.

Two loop modes share one implementation:

  * direct mode  - the model requests tools one at a time (fallback, and the
                   right choice when a decision is genuinely needed between
                   steps).
  * program mode - the model writes one program that performs a whole batch
                   of tool work, and the loop executes it in a single turn.

The loop is deliberately boring: it collects tool calls, runs them in
parallel when they do not depend on each other, and only comes back to the
model when there is genuinely something new to reason about.
"""

from __future__ import annotations

import json
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

from .code_mode import CodeModeRunner, ProgramResult
from .skills import SkillRouter
from .tools import ToolRegistry


@dataclass
class ToolCall:
    name: str
    arguments: dict = field(default_factory=dict)


@dataclass
class ModelResponse:
    """What the model returns for one turn.

    text       - reasoning shown to the user.
    tool_calls - direct tool calls, used in direct mode.
    program    - JavaScript source that calls tools, used in program mode.
    """

    text: str = ""
    tool_calls: list[ToolCall] = field(default_factory=list)
    program: str | None = None


@dataclass
class Metrics:
    model_turns: int = 0
    tool_calls: int = 0
    program_runs: int = 0
    tool_calls_in_programs: int = 0
    wall_seconds: float = 0.0
    skills_loaded: list[str] = field(default_factory=list)

    def as_dict(self) -> dict:
        return {
            "model_turns": self.model_turns,
            "tool_calls": self.tool_calls,
            "program_runs": self.program_runs,
            "tool_calls_in_programs": self.tool_calls_in_programs,
            "wall_seconds": round(self.wall_seconds, 2),
            "skills_loaded": self.skills_loaded,
        }


SYSTEM_PROMPT = """You are an agent that works directly on its environment.

Operating rules:
- Prefer writing ONE program that performs the whole batch of tool work over
  issuing one tool call at a time. A program runs in a single turn; a call
  sequence costs one turn each.
- In a program, use tools.<name>({...}). Results come back as
  { ok: true, data: {...} } or { ok: false, error: "..." }.
- A failed tool returns an error result, it does not throw. Keep going and
  report the failure at the end.
- Filter inside the program and print only what you need. Never print raw
  tool output wholesale; that just moves the context problem.
- Use the bundled skills when the task matches their triggers; they contain
  the runbook for that kind of work.
- Use direct tool calls only when you need to see an intermediate result to
  decide the next step.
"""


class AgentLoop:
    def __init__(
        self,
        model: Callable[[list[dict], str], ModelResponse],
        registry: ToolRegistry,
        runner: CodeModeRunner | None = None,
        router: SkillRouter | None = None,
        workspace: str | Path = ".",
        max_turns: int = 40,
    ) -> None:
        self.model = model
        self.registry = registry
        self.runner = runner
        self.router = router
        self.workspace = Path(workspace)
        self.max_turns = max_turns
        self.metrics = Metrics()

    def run(self, request: str) -> dict:
        started = time.time()
        messages: list[dict] = []

        system = SYSTEM_PROMPT
        if self.router is not None:
            matched = self.router.match(request)
            if matched:
                self.metrics.skills_loaded = [s.name for s in matched]
                system += "\n\n# Matched skills\n\n" + self.router.render(matched)
        messages.append({"role": "system", "content": system})
        messages.append({"role": "user", "content": request})

        final_text = ""
        for _ in range(self.max_turns):
            self.metrics.model_turns += 1
            response = self.model(messages, system)

            if response.text:
                final_text = response.text

            if response.program and self.runner is not None:
                result = self.runner.run(response.program, cwd=self.workspace)
                self.metrics.program_runs += 1
                self.metrics.tool_calls_in_programs += result.tool_calls
                messages.append({"role": "assistant", "content": response.text or "[program]"})
                messages.append({
                    "role": "user",
                    "content": _render_program_result(result),
                })
                if result.ok and not response.text:
                    final_text = result.stdout.strip()
                continue

            if response.tool_calls:
                self.metrics.tool_calls += len(response.tool_calls)
                results = self._execute(response.tool_calls)
                messages.append({"role": "assistant", "content": response.text or "[tool calls]"})
                messages.append({
                    "role": "user",
                    "content": json.dumps(results, ensure_ascii=False, indent=2),
                })
                continue

            break

        self.metrics.wall_seconds = time.time() - started
        return {
            "output": final_text,
            "metrics": self.metrics.as_dict(),
            "transcript": messages,
        }

    def _execute(self, calls: list[ToolCall]) -> list[dict]:
        """Run tool calls. Independent calls run in parallel."""
        if len(calls) == 1:
            call = calls[0]
            return [self.registry.call(call.name, call.arguments)]

        with ThreadPoolExecutor(max_workers=min(8, len(calls))) as pool:
            futures = [
                pool.submit(self.registry.call, call.name, call.arguments)
                for call in calls
            ]
            return [future.result() for future in futures]


def _render_program_result(result: ProgramResult) -> str:
    if result.ok:
        return f"Program finished. Output:\n{result.stdout}\n\nTools called: {result.tool_calls}"
    return (
        f"Program failed: {result.error}\n"
        f"Partial output:\n{result.stdout}\n"
        f"Tools called before the failure: {result.tool_calls}"
    )
