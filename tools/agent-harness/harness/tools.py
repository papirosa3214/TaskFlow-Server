"""Tool registry: one place where every tool call passes through.

Two rules from the PTC design notes drive this file:
  1. Tools return structured data with a documented return format, so a
     program can pick fields instead of forwarding raw output.
  2. A failed tool returns an error result instead of raising, so a program
     can keep the work it already did.
"""

from __future__ import annotations

import json
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from . import retrieval
from .policy import PermissionDenied, Policy


@dataclass
class ToolSpec:
    name: str
    description: str
    parameters: dict
    handler: Callable[..., dict]
    side_effects: bool = False
    example: str = ""


@dataclass
class ToolRegistry:
    tools: dict[str, ToolSpec] = field(default_factory=dict)
    policy: Policy | None = None
    calls: list[dict] = field(default_factory=list)
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    def register(self, spec: ToolSpec) -> None:
        self.tools[spec.name] = spec

    def schema(self) -> list[dict]:
        return [
            {
                "name": t.name,
                "description": t.description,
                "parameters": t.parameters,
                "example": t.example,
            }
            for t in self.tools.values()
        ]

    def call(self, name: str, arguments: dict) -> dict:
        """Execute one tool call. Never raises: failures come back as results."""
        spec = self.tools.get(name)
        if spec is None:
            return {"ok": False, "error": f"unknown tool: {name}"}

        if self.policy is not None:
            reason = self.policy.check(name, arguments)
            if reason:
                with self._lock:
                    self.calls.append({"tool": name, "arguments": arguments, "denied": reason})
                return {"ok": False, "error": reason}

        # The registry is mutated from parallel workers, so guard it.
        record = {"tool": name, "arguments": arguments}
        with self._lock:
            self.calls.append(record)

        try:
            data = spec.handler(**arguments)
            ok = "error" not in data
            result = {"ok": ok, "data": data}
        except TypeError as exc:
            result = {"ok": False, "error": f"bad arguments for {name}: {exc}"}
        except Exception as exc:  # noqa: BLE001 - a tool crash must not kill the run
            result = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}

        with self._lock:
            record["ok"] = result["ok"]
        return result


def default_registry(workspace: str | Path = ".", policy: Policy | None = None) -> ToolRegistry:
    registry = ToolRegistry(policy=policy)
    workspace = Path(workspace)

    registry.register(ToolSpec(
        name="read",
        description="Read a slice of a text file with line numbers.",
        parameters={"path": "string", "offset": "int?", "limit": "int?"},
        handler=lambda path, offset=1, limit=None: retrieval.read(path, offset, limit),
        example='{"path": "src/app.py", "offset": 1, "limit": 200}',
    ))
    registry.register(ToolSpec(
        name="read_many",
        description="Read several files in one call under a shared character budget.",
        parameters={"paths": "string[]", "max_chars": "int?"},
        handler=lambda paths, max_chars=40000: retrieval.read_many(paths, max_chars),
        example='{"paths": ["a.py", "b.py"]}',
    ))
    registry.register(ToolSpec(
        name="search",
        description="Search file contents. Returns file:line:text triples, never whole files.",
        parameters={"pattern": "string", "path": "string?", "glob": "string?", "context": "int?", "max_results": "int?"},
        handler=lambda pattern, path=None, glob=None, context=1, max_results=80, case_sensitive=False:
            retrieval.search(pattern, path or str(workspace), glob, context, max_results, case_sensitive),
        example='{"pattern": "def main", "glob": "*.py"}',
    ))
    registry.register(ToolSpec(
        name="outline",
        description="Structural summary of one source file: symbols and signatures.",
        parameters={"path": "string"},
        handler=lambda path: retrieval.outline(path),
        example='{"path": "src/app.py"}',
    ))
    registry.register(ToolSpec(
        name="tree",
        description="Directory outline with file sizes, for orienting before reading.",
        parameters={"path": "string?", "depth": "int?"},
        handler=lambda path=None, depth=2: retrieval.tree(path or str(workspace), depth),
        example='{"path": ".", "depth": 3}',
    ))
    registry.register(ToolSpec(
        name="bash",
        description="Run one shell command in the workspace. Use for builds and tests, not for file reading.",
        parameters={"command": "string", "timeout": "int?"},
        handler=lambda command, timeout=60: retrieval.bash(command, workspace, timeout),
        side_effects=True,
        example='{"command": "pytest -q tests/test_x.py"}',
    ))
    return registry
