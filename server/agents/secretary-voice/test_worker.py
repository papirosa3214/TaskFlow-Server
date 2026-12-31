import json
"""Запуск: python3 -m unittest test_worker (из server/agents/secretary-voice)."""
import os
import unittest
from unittest.mock import patch

import worker


class LoadConfigTests(unittest.TestCase):
    def test_missing_gemini_key_raises(self):
        env = {
            "LIVEKIT_URL": "wss://x.livekit.cloud",
            "LIVEKIT_API_KEY": "k",
            "LIVEKIT_API_SECRET": "s",
            "TASKFLOW_API_BASE": "http://127.0.0.1:3001",
        }
        with patch.dict(os.environ, env, clear=True):
            with self.assertRaises(worker.ConfigError):
                worker.load_config()

    def test_complete_env_loads(self):
        env = {
            "LIVEKIT_URL": "wss://x.livekit.cloud",
            "LIVEKIT_API_KEY": "k",
            "LIVEKIT_API_SECRET": "s",
            "GEMINI_API_KEY": "g",
            "TASKFLOW_API_BASE": "http://127.0.0.1:3001",
        }
        with patch.dict(os.environ, env, clear=True):
            cfg = worker.load_config()
        self.assertEqual(cfg.gemini_api_key, "g")
        self.assertTrue(cfg.taskflow_socket_path.endswith("taskflow-secretary/voice.sock"))


class AssistantInstructionSourceTests(unittest.TestCase):
    def test_requires_an_explicit_snapshot(self):
        with self.assertRaisesRegex(TypeError, "instructions"):
            worker.Assistant(owner_id="u1")

    def test_keeps_the_snapshot_and_the_required_voice_suffix(self):
        agent = worker.Assistant(owner_id="u1", instructions="fixture role snapshot",
                                 instructions_suffix="fixture voice protocol",
                                 greeting="fixture greeting")
        self.assertEqual(agent.instructions, "fixture role snapshot\n\nfixture voice protocol")
        self.assertEqual(agent.greeting, "fixture greeting")


class VoiceConfigurationTests(unittest.TestCase):
    def test_only_voice_configuration_data_is_appended(self):
        for voice in sorted(worker.SECRETARY_VOICES):
            with self.subTest(voice=voice):
                context=worker.voice_configuration(voice)
                self.assertEqual(json.loads(context)["voice"],voice)
                self.assertEqual(json.loads(context)["event"],"voice_configuration")


class PickVoiceTests(unittest.TestCase):
    def test_voice_from_attributes(self):
        self.assertEqual(worker.pick_voice({"voice": "Kore"}), "Kore")

    def test_unknown_voice_falls_back_to_default(self):
        self.assertEqual(worker.pick_voice({"voice": "Robot"}), worker.DEFAULT_VOICE)

    def test_no_attributes_default(self):
        self.assertEqual(worker.pick_voice({}), worker.DEFAULT_VOICE)


if __name__ == "__main__":
    unittest.main()
