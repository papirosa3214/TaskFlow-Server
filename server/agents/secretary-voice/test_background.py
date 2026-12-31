import json
"""Фон для долгих инструментов голосового Помощника владельца (14.10.2026)."""
import asyncio
import unittest
from unittest.mock import MagicMock, AsyncMock
from livekit.agents.voice.speech_handle import SpeechHandle

from worker import BackgroundRunner


def session_mock():
    session = MagicMock()
    session.wait_for_idle = AsyncMock()
    session.user_state = "listening"
    session.agent_state = "listening"
    handle = SpeechHandle.create(allow_interruptions=True)
    handle._mark_done()
    session.generate_reply.return_value = handle
    return session


class FakeIdleSession:
    def __init__(self):
        self.user_state = "speaking"
        self.agent_state = "listening"

    async def wait_for_idle(self):
        await asyncio.sleep(0)


class BackgroundRunnerTest(unittest.IsolatedAsyncioTestCase):
    async def test_quick_tool_answers_directly(self):
        runner = BackgroundRunner(quick_seconds=0.5)
        runner.session = session_mock()

        async def work():
            return "готово"

        self.assertEqual(await runner.run("быстрое", work), "готово")
        runner.session.generate_reply.assert_not_called()

    async def test_slow_tool_goes_background_and_reports(self):
        runner = BackgroundRunner(quick_seconds=0.05)
        runner.session = session_mock()

        async def work():
            await asyncio.sleep(0.2)
            return "задача заведена"

        answer = await runner.run("постановка задачи", work)
        self.assertEqual(json.loads(answer)["event"],"tool_pending")
        runner.session.generate_reply.assert_not_called()
        await asyncio.sleep(0.3)
        runner.session.generate_reply.assert_called_once()
        self.assertIn("задача заведена", runner.session.generate_reply.call_args.kwargs["instructions"])
        self.assertEqual(runner.jobs, set())

    async def test_closed_call_does_not_raise(self):
        runner = BackgroundRunner(quick_seconds=0.01)
        runner.session = session_mock()
        runner.session.wait_for_idle.side_effect = RuntimeError("сессия закрыта")

        async def work():
            await asyncio.sleep(0.05)
            return "итог"

        await runner.run("сводка", work)
        await asyncio.sleep(0.1)
        runner.session.generate_reply.assert_not_called()
        self.assertEqual(len(runner.pending), 1)

    async def test_watch_job_enqueues_once_when_terminal(self):
        runner = BackgroundRunner()
        runner.session = FakeIdleSession()
        runner.watch_interval = 0
        reads = iter([
            {"terminal": False, "status": "queued", "spoken_text": ""},
            {"terminal": True, "status": "answered", "spoken_text": "План: встреча в 12."},
            {"terminal": True, "status": "answered", "spoken_text": "План: встреча в 12."},
        ])
        runner.fetch_job = lambda _id: next(reads)
        runner.watch_job("ветка", "q1")
        await asyncio.sleep(0.05)
        self.assertEqual(list(runner.pending), [("ветка", "План: встреча в 12.")])

    async def test_watch_job_reports_clarification_once_and_waits_for_terminal(self):
        runner = BackgroundRunner()
        runner.session = FakeIdleSession()
        runner.watch_interval = 0
        question = {"terminal": False, "status": "awaiting_input", "clarification_id": "c1", "spoken_text": "Какая база?"}
        reads = iter([question, question, {"terminal": False, "status": "working"}, {"terminal": True, "status": "answered", "spoken_text": "Итог готов"}])
        runner.fetch_job = lambda _id: next(reads)
        runner.watch_job("Поручение", "q1")
        await asyncio.sleep(0.05)
        self.assertEqual(len(runner.pending), 2)
        self.assertIn("q1", runner.pending[0][1])
        self.assertIn("Какая база?", runner.pending[0][1])
        self.assertEqual(runner.pending[1], ("Поручение", "Итог готов"))

    async def test_close_releases_watchers_but_keeps_started_work(self):
        runner = BackgroundRunner(quick_seconds=0.001)
        started = asyncio.Event()
        cancelled = asyncio.Event()
        finish = asyncio.Event()
        async def fetch(_id):
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.set()
        async def work():
            await finish.wait()
            return "сделано"
        runner.fetch_job = fetch
        runner.watch_job("ветка", "q1")
        await asyncio.wait_for(started.wait(), 1)
        await runner.run("другая работа", work)
        await runner.close()
        self.assertTrue(cancelled.is_set())
        finish.set()
        await asyncio.sleep(0.01)
        self.assertEqual(list(runner.pending), [("другая работа", "сделано")])
        self.assertEqual(runner.jobs, set())


class GenderInstructionTest(unittest.TestCase):
    def test_voice_decides_gender(self):
        from worker import voice_configuration
        self.assertEqual(json.loads(voice_configuration("Puck"))["gender"],"male")
        self.assertEqual(json.loads(voice_configuration("Kore"))["gender"],"female")


if __name__ == "__main__":
    unittest.main()
