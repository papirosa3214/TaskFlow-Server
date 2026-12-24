"""Skill loading with a deterministic router.

A skill is a directory with a SKILL.md whose frontmatter declares when it
applies. The router matches the request against those triggers, loads the
matching SKILL.md bodies, and hands the agent the right runbook up front
instead of letting it rediscover the workflow one tool call at a time.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path


@dataclass
class Skill:
    name: str
    description: str
    triggers: list[str]
    body: str
    path: Path

    def summary(self) -> str:
        return f"{self.name}: {self.description}"


@dataclass
class SkillRouter:
    """Matches skills against a request and returns their bodies.

    The match is intentionally cheap and deterministic: regex over the
    frontmatter triggers, plus a fallback on the description. No model call
    is needed to decide which runbook applies.
    """

    skills: list[Skill] = field(default_factory=list)
    loaded: list[str] = field(default_factory=list)

    @classmethod
    def from_dirs(cls, dirs: list[Path]) -> "SkillRouter":
        router = cls()
        for directory in dirs:
            for skill_file in sorted(Path(directory).glob("*/SKILL.md")):
                skill = _parse_skill(skill_file)
                if skill:
                    router.skills.append(skill)
        return router

    def match(self, request: str, limit: int = 3) -> list[Skill]:
        """Return skills whose triggers fire on the request."""
        text = request.lower()
        scored: list[tuple[int, Skill]] = []
        for skill in self.skills:
            score = 0
            for trigger in skill.triggers:
                pattern = trigger.strip().lower()
                if not pattern:
                    continue
                if pattern in text:
                    score += 3
                    continue
                try:
                    if re.search(pattern, text):
                        score += 2
                except re.error:
                    pass
            if score == 0 and skill.description and skill.description.lower().split()[0] in text:
                score = 1
            if score:
                scored.append((score, skill))
        scored.sort(key=lambda pair: (-pair[0], pair[1].name))
        chosen = [skill for _, skill in scored[:limit]]
        for skill in chosen:
            if skill.name not in self.loaded:
                self.loaded.append(skill.name)
        return chosen

    def render(self, skills: list[Skill]) -> str:
        """Render matched skills as one runbook block for the system prompt."""
        if not skills:
            return ""
        blocks = []
        for skill in skills:
            blocks.append(f"### Skill: {skill.name}\n{skill.description}\n\n{skill.body}")
        return "\n\n".join(blocks)


def _parse_skill(skill_file: Path) -> Skill | None:
    try:
        text = skill_file.read_text()
    except OSError:
        return None

    name = skill_file.parent.name
    description = ""
    triggers: list[str] = []
    body = text

    if text.startswith("---"):
        parts = text.split("---", 2)
        if len(parts) >= 3:
            front_matter, body = parts[1], parts[2].strip()
            for line in front_matter.strip().splitlines():
                if ":" not in line:
                    continue
                key, _, value = line.partition(":")
                key = key.strip().lower()
                value = value.strip()
                if key == "name":
                    name = value
                elif key == "description":
                    description = value
                elif key == "triggers":
                    triggers = [t.strip() for t in value.split(",") if t.strip()]

    return Skill(name=name, description=description, triggers=triggers, body=body, path=skill_file)
