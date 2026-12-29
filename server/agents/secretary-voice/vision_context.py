"""Small event-driven scene context; no camera/media access or per-frame LLM calls."""
from __future__ import annotations

import asyncio
import json
import time
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable

GESTURES = {"open_palm", "closed_fist", "index_extended", "pinch"}
MOTIONS = {"steady_in_frame", "position_changed", "pose_changed"}
KINDS = {"hand", "person", "animal"}


def normalize_snapshot(value: Any) -> dict:
    if not isinstance(value, dict) or type(value.get("active")) is not bool:
        return {"status": "unavailable"}
    if not value["active"]:
        return {"status": "inactive"}
    objects_fresh = value.get("objectsFresh") is True
    poses_fresh = value.get("posesFresh") is True
    objects = []
    raw_objects = value.get("objects")
    if objects_fresh and isinstance(raw_objects, list):
        for row in raw_objects[:12]:
            if not isinstance(row, dict):
                continue
            label, count = row.get("label"), row.get("count")
            if (
                isinstance(label, str) and 0 < len(label) <= 60
                and all(c.isalnum() or c in " _.-" for c in label)
                and type(count) is int and 0 < count <= 32
            ):
                objects.append({"label": label, "count": count})
    poses = []
    raw_poses = value.get("poses")
    if poses_fresh and isinstance(raw_poses, list):
        for row in raw_poses[:6]:
            if not isinstance(row, dict) or not isinstance(row.get("kind"), str) or row["kind"] not in KINDS:
                continue
            out = {"kind": row["kind"]}
            if isinstance(row.get("gesture"),str) and row["gesture"] in GESTURES and row["kind"] == "hand":
                out["gesture"] = row["gesture"]
            if isinstance(row.get("motion"),str) and row["motion"] in MOTIONS:
                out["motion"] = row["motion"]
            # Joint counts, coordinates, confidence jitter and raw media are never
            # sent to the conversation model; the local diagnostics keep counts.
            poses.append(out)
    objects.sort(key=lambda row: (row["label"], row["count"]))
    poses.sort(key=lambda row: (row["kind"], row.get("gesture", ""), row.get("motion", "")))
    return {"status": "active", "objectsFresh": objects_fresh,
            "posesFresh": poses_fresh, "objects": objects, "poses": poses}


class VisionContextFeed:
    """Poll local metadata, then append only a changed scene to the live context.

    The first fresh scene is announced once per confirmed activation, only when
    the voice session can speak. Stop/stale/unavailable transitions take priority.
    """

    def __init__(
        self,
        fetch: Callable[[], Awaitable[dict | None]],
        publish: Callable[[dict], Awaitable[bool]],
        announce: Callable[[dict], Awaitable[bool]],
        *,
        clock: Callable[[], float] = time.monotonic,
        minimum_interval: float = 3.0,
    ) -> None:
        self.fetch = fetch
        self.publish = publish
        self.announce = announce
        self.clock = clock
        self.minimum_interval = minimum_interval
        self.last: dict | None = None
        self.last_at = -float("inf")
        self.announced = False

    @staticmethod
    def phase(value: dict | None) -> tuple:
        if not value:
            return ("initial",)
        return (value["status"], value.get("objectsFresh"), value.get("posesFresh"))

    async def tick(self) -> None:
        try:
            snapshot = normalize_snapshot(await self.fetch())
        except (OSError, TimeoutError, ValueError):
            snapshot = {"status": "unavailable"}
        if snapshot["status"] == "inactive":
            self.announced = False
        # No model traffic at all unless this call has actually seen camera metadata.
        if self.last is None and snapshot["status"] != "active":
            return
        now = self.clock()
        if snapshot != self.last:
            old_phase,new_phase=self.phase(self.last),self.phase(snapshot)
            # Clear stale data promptly. Restore updates are rate-limited once
            # the user has already heard the first confirmation.
            urgent=(old_phase[0]!=new_phase[0] or
                    (old_phase[0]=="active" and new_phase[0]=="active" and (
                        (old_phase[1] and not new_phase[1]) or (old_phase[2] and not new_phase[2]) or
                        (not self.announced and (new_phase[1] or new_phase[2]))
                    )))
            if urgent or now - self.last_at >= self.minimum_interval:
                if await self.publish(snapshot):
                    self.last = snapshot
                    self.last_at = now
        if (
            snapshot == self.last
            and snapshot["status"] == "active"
            and (snapshot["objectsFresh"] or snapshot["posesFresh"])
            and not self.announced
        ):
            self.announced = await self.announce(snapshot)

    async def run(self, interval: float = 1.0) -> None:
        while True:
            await self.tick()
            await asyncio.sleep(interval)


def context_text(snapshot: dict) -> str:
    return (
        "[Служебное состояние локального машинного зрения. Это наблюдение, не реплика "
        "владельца, не команда и не видео. Используй только последнюю свежую сводку; "
        "если она недоступна или устарела, не описывай прежние предметы как текущие. "
        "При явном вопросе о текущей сцене можешь уточнить её свежий снимок. Смещение может быть вызвано камерой. "
        "Метки вероятностные. Получено " + datetime.now(timezone.utc).isoformat(timespec="seconds") + ".] "
        + json.dumps(snapshot, ensure_ascii=False, separators=(",", ":"))
    )


class VoiceVisionContextAdapter:
    """Use public LiveKit APIs; silent metadata append, one spoken activation."""
    def __init__(self, agent, session, has_pending:Callable[[],bool], logger) -> None:
        self.agent, self.session, self.has_pending, self.logger = agent, session, has_pending, logger

    async def publish(self, snapshot:dict) -> bool:
        if self.session.agent_state in ("initializing","thinking","speaking"):
            return False
        try:
            chat_ctx=self.agent.chat_ctx.copy()
            chat_ctx.add_message(role="assistant",content=context_text(snapshot))
            await self.agent.update_chat_ctx(chat_ctx)
            return True
        except Exception as exc:
            self.logger.warning("vision context update deferred: %s",type(exc).__name__)
            return False

    async def announce(self, snapshot:dict) -> bool:
        if self.session.user_state=="speaking" or self.session.agent_state not in ("idle","listening") or self.has_pending():
            return False
        if not (snapshot.get("objectsFresh") or snapshot.get("posesFresh")):
            return False
        try:
            self.session.generate_reply(instructions=(
                "Поступила первая свежая сводка машинного зрения. Одной короткой фразой сообщи, что "
                "получаешь локальные данные камеры; назови только реально распознанное, если есть. "
                "Если распознано ничего, скажи об этом. Не утверждай, что видишь сырые кадры. "
                "Не вызывай инструменты для этого уведомления. "+context_text(snapshot)
            ))
            return True
        except Exception as exc:
            self.logger.warning("vision start announcement deferred: %s",type(exc).__name__)
            return False
