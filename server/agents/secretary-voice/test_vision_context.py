import unittest
from unittest.mock import AsyncMock, MagicMock
from vision_context import VisionContextFeed, VoiceVisionContextAdapter, normalize_snapshot

def scene(gesture="open_palm",confidence=.9,points=21):
    return {"active":True,"objectsFresh":True,"posesFresh":True,
            "objects":[{"label":"speaker","count":1,"confidence":confidence,"x":.2}],
            "poses":[{"kind":"hand","gesture":gesture,"motion":"steady_in_frame","points":points}],
            "rawFrame":"must-not-forward"}

class FeedTests(unittest.IsolatedAsyncioTestCase):
    async def test_only_changed_metadata_and_one_announcement(self):
        time=[0]
        fetch=AsyncMock(return_value={"active":False})
        publish=AsyncMock(return_value=True)
        announce=AsyncMock(return_value=True)
        feed=VisionContextFeed(fetch,publish,announce,clock=lambda:time[0])
        await feed.tick()
        publish.assert_not_called();announce.assert_not_called()
        fetch.return_value={"active":True,"objectsFresh":False,"posesFresh":False}
        await feed.tick();announce.assert_not_called()
        fetch.return_value=scene()
        await feed.tick()
        self.assertEqual(publish.await_count,2);announce.assert_awaited_once()
        data=publish.call_args.args[0]
        self.assertEqual(data["objects"],[{"label":"speaker","count":1}])
        self.assertNotIn("rawFrame",data)
        time[0]=1;fetch.return_value=scene(confidence=.8,points=18)
        await feed.tick()
        self.assertEqual(publish.await_count,2);self.assertEqual(announce.await_count,1)
        time[0]=2;fetch.return_value=scene("closed_fist")
        await feed.tick();self.assertEqual(publish.await_count,2)
        time[0]=3;await feed.tick();self.assertEqual(publish.await_count,3)
        self.assertEqual(publish.call_args.args[0]["poses"][0]["gesture"],"closed_fist")
        # No stale labels after stop.
        fetch.return_value={"active":False};await feed.tick()
        self.assertEqual(publish.call_args.args[0],{"status":"inactive"})
        fetch.return_value=scene();await feed.tick();self.assertEqual(announce.await_count,2)

    async def test_busy_or_unavailable_never_claims_a_picture(self):
        fetch=AsyncMock(return_value=scene())
        publish=AsyncMock(side_effect=[False,True,True,True])
        announce=AsyncMock(side_effect=[False,True])
        feed=VisionContextFeed(fetch,publish,announce,clock=lambda:0)
        await feed.tick();announce.assert_not_called()
        await feed.tick();announce.assert_awaited_once()
        await feed.tick();self.assertEqual(announce.await_count,2)
        fetch.return_value=None;await feed.tick()
        self.assertEqual(publish.call_args.args[0],{"status":"unavailable"})
        fetch.return_value=scene();await feed.tick()
        self.assertEqual(announce.await_count,2)

    def test_normalization_never_reads_raw_data_or_invalid_labels(self):
        data=normalize_snapshot({"active":True,"objectsFresh":True,"posesFresh":False,"objects":[{"label":"a\n\x00b","count":1},{"label":"speaker","count":1,"x":.2}],"poses":[{"kind":"hand","gesture":"open_palm","points":21}]})
        self.assertEqual(data,{"status":"active","objectsFresh":True,"posesFresh":False,"objects":[{"label":"speaker","count":1}],"poses":[]})

    async def test_native_agent_context_append_is_silent_and_activation_respects_speech(self):
        agent,session=MagicMock(),MagicMock()
        agent.update_chat_ctx=AsyncMock()
        session.agent_state="listening";session.user_state="speaking"
        adapter=VoiceVisionContextAdapter(agent,session,lambda:False,MagicMock())
        snapshot=normalize_snapshot(scene())
        self.assertTrue(await adapter.publish(snapshot))
        agent.chat_ctx.copy.return_value.add_message.assert_called_once()
        kwargs=agent.chat_ctx.copy.return_value.add_message.call_args.kwargs
        self.assertEqual(kwargs["role"],"assistant")
        self.assertIn('"event":"vision_state"',kwargs["content"])
        self.assertIn("speaker",kwargs["content"])
        agent.update_chat_ctx.assert_awaited_once()
        session.generate_reply.assert_not_called()
        self.assertFalse(await adapter.announce(snapshot))
        session.user_state="listening"
        self.assertTrue(await adapter.announce(snapshot))
        session.generate_reply.assert_called_once()
        session.agent_state="thinking"
        self.assertFalse(await adapter.publish(snapshot))
        self.assertEqual(agent.update_chat_ctx.await_count,1)

if __name__=="__main__":unittest.main()
