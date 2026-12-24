"""Deterministic policy layer: guardrails that cost zero model turns.

This plays the role of a PreToolUse/PostToolUse hook in other harnesses:
checks run before a tool executes, digests run after, and neither of them
spends a request on the model.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path


class PermissionDenied(Exception):
    """Raised when a tool call violates the policy."""


@dataclass
class Policy:
    workspace: Path
    allow_write: bool = True
    denied_command_patterns: list[str] = field(
        default_factory=lambda: [
            r"rm\s+(-[a-zA-Z]*\s+)*-?[a-zA-Z]*f[a-zA-Z]*\s+/(\s|$)",
            r"\bmkfs\b",
            r"\bdd\s+if=.*of=/dev/",
            r"\bshutdown\b|\breboot\b",
            r"\bcurl\b[^|]*\|\s*(ba)?sh",
            r"\bchmod\s+-R\s+777\s+/(\s|$)",
        ]
    )
    max_output_chars: int = 8_000
    max_read_bytes: int = 200_000
    max_search_results: int = 80

    def check(self, tool: str, args: dict) -> str | None:
        """Return a denial reason, or None when the call is allowed."""
        if tool == "bash":
            command = str(args.get("command", ""))
            for pattern in self.denied_command_patterns:
                if re.search(pattern, command):
                    return f"command blocked by policy ({pattern}): {command[:120]}"
            return None

        if tool in {"write", "edit"}:
            if not self.allow_write:
                return "writes are disabled in this workspace"
            target = str(args.get("path", ""))
            if target and not self._inside_workspace(target):
                return f"path outside workspace: {target}"
        return None

    def _inside_workspace(self, path: str) -> bool:
        try:
            resolved = Path(path).resolve()
            root = self.workspace.resolve()
        except OSError:
            return False
        return resolved == root or root in resolved.parents

    def digest(self, text: str, tool: str) -> str:
        """Shrink a raw tool result so it stays cheap to put back in context."""
        if len(text) <= self.max_output_chars:
            return text
        head = self.max_output_chars * 2 // 3
        tail = self.max_output_chars - head
        return (
            text[:head]
            + f"\n\n... [{len(text) - self.max_output_chars} chars trimmed by policy digest for tool={tool}] ...\n\n"
            + text[-tail:]
        )


def default_policy(workspace: str | Path = ".") -> Policy:
    return Policy(workspace=Path(workspace))
