import asyncio
import unittest
from livekit.agents import llm
from worker import VoiceConversationRecorder, context_from_messages


class ConversationTests(unittest.IsolatedAsyncioTestCase):
    async def test_records_final_user_and_assistant_once_in_event_order(self):
        rows = []
        async def write(item_id, role, text):
            await asyncio.sleep(0)
            rows.append((item_id, role, text))
        recorder = VoiceConversationRecorder(write)
        user = llm.ChatMessage(id="user-1", role="user", content=["Привет"])
        assistant = llm.ChatMessage(id="answer-1", role="assistant", content=["Отвечаю"])
        recorder.record(user)
        recorder.record(user)
        recorder.record(assistant)
        self.assertTrue(await recorder.flush())
        self.assertEqual(rows, [("user-1","user","Привет"),("answer-1","assistant","Отвечаю")])
        await recorder.close()

    async def test_retries_same_event_after_write_failure(self):
        attempts = []
        async def write(item_id, role, text):
            attempts.append(item_id)
            if len(attempts)==1:
                raise RuntimeError("temporary disconnect")
        recorder = VoiceConversationRecorder(write)
        recorder.record(llm.ChatMessage(id="stable",role="user",content=["Текст"]))
        self.assertTrue(await recorder.flush())
        self.assertEqual(attempts,["stable","stable"])
        await recorder.close()

    async def test_context_preserves_roles_and_order(self):
        context = context_from_messages([{"role":"user","text":"Первый вопрос"},{"role":"assistant","text":"Первый ответ"}])
        self.assertEqual([(i.role,i.text_content) for i in context.items],[("user","Первый вопрос"),("assistant","Первый ответ")])

    async def test_system_and_empty_events_are_not_persisted(self):
        rows=[]
        async def write(*item): rows.append(item)
        recorder = VoiceConversationRecorder(write)
        recorder.record(llm.ChatMessage(role="system",content=["secret instructions"]))
        recorder.record(llm.ChatMessage(role="user",content=[]))
        self.assertTrue(await recorder.flush())
        self.assertEqual(rows,[])
        await recorder.close()

    async def test_close_reports_whether_all_text_was_saved(self):
        async def write(*_): pass
        recorder=VoiceConversationRecorder(write)
        recorder.record(llm.ChatMessage(id="one",role="user",content=["слова"]))
        self.assertIs(await recorder.close(),True)

    async def test_finalization_excludes_history_before_this_call_and_keeps_source_times(self):
        import worker
        finalizer=getattr(worker,"finalize_voice_call",None)
        self.assertTrue(callable(finalizer),"call finalizer is missing")
        rows=[];finished=[]
        async def write(*row): rows.append(row)
        async def finish(**values): finished.append(values)
        old=llm.ChatMessage(id="old",role="user",content=["Из прежнего чата"],created_at=10)
        user=llm.ChatMessage(id="new",role="user",content=["В звонке"],created_at=20.25)
        answer=llm.ChatMessage(id="tail",role="assistant",content=["Ответ"],created_at=21)
        class Session:
            user_state="listening";agent_state="listening"
            history=type("History",(),{"items":[old,user,answer]})()
            async def aclose(self): pass
        recorder=VoiceConversationRecorder(write);recorder.record(user)
        await finalizer(Session(),recorder,finish,{"old"})
        self.assertEqual([r[0] for r in rows],["new","tail"])
        self.assertEqual(recorder.timestamp_ms("new"),20250)
        self.assertEqual(finished,[{"complete":True,"expected_count":2}])

    async def test_interrupt_or_unfinished_speech_is_marked_incomplete(self):
        import worker
        finalizer=getattr(worker,"finalize_voice_call",None)
        self.assertTrue(callable(finalizer),"call finalizer is missing")
        finished=[]
        async def write(*_): pass
        async def finish(**values):finished.append(values)
        item=llm.ChatMessage(id="cut",role="assistant",content=["Оборвано"],interrupted=True)
        class Session:
            user_state="speaking";agent_state="speaking"
            history=type("History",(),{"items":[item]})()
            async def aclose(self): pass
        await finalizer(Session(),VoiceConversationRecorder(write),finish,set())
        self.assertEqual(finished,[{"complete":False,"expected_count":1}])

    async def test_disconnect_snapshot_survives_sdk_state_reset(self):
        import worker
        from types import SimpleNamespace
        observe=getattr(worker,"observe_voice_disconnect",None)
        self.assertTrue(callable(observe))
        class Room:
            def on(self,event):
                def register(callback):self.callback=callback
                return register
        class Session:
            user_state="speaking";agent_state="listening"
            history=SimpleNamespace(items=[])
            async def aclose(self):pass
        room=Room();session=Session();state={"uncertain":False}
        observe(room,session,"owner",state)
        room.callback(SimpleNamespace(identity="other"));self.assertFalse(state["uncertain"])
        state["pending_transcription"]=True
        session.user_state="listening"
        room.callback(SimpleNamespace(identity="owner"))
        session.user_state="listening";session.agent_state="initializing"
        finished=[]
        async def write(*_):pass
        async def finish(**values):finished.append(values)
        await worker.finalize_voice_call(session,VoiceConversationRecorder(write),finish,set(),failed=lambda:state["uncertain"])
        self.assertFalse(finished[0]["complete"])
