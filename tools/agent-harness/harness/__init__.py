"""Reference agent harness that keeps the model out of the I/O loop.

The point of this package: the model should spend its turns on decisions,
not on shuttling one command at a time to the model and back.
"""

from .policy import Policy, PermissionDenied, default_policy
from .tools import ToolSpec, ToolRegistry, default_registry
from .skills import Skill, SkillRouter
from .code_mode import CodeModeRunner
from .loop import AgentLoop, ModelResponse, ToolCall, Metrics

__all__ = [
    "Policy",
    "PermissionDenied",
    "default_policy",
    "ToolSpec",
    "ToolRegistry",
    "default_registry",
    "Skill",
    "SkillRouter",
    "CodeModeRunner",
    "AgentLoop",
    "ModelResponse",
    "ToolCall",
    "Metrics",
]
