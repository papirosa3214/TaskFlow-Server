import asyncio
import unittest
from analyzer import LatestFrames, normalize_objects, private_control_url

class VisionAnalyzerTests(unittest.IsolatedAsyncioTestCase):
    async def test_latest_frame_replaces_old(self):
        q = LatestFrames()
        for frame in range(100): q.put(frame)
        self.assertEqual(await q.get(), 99)
        self.assertEqual(q.size, 0)

    async def test_cancel_stops_wait(self):
        q = LatestFrames(); task = asyncio.create_task(q.get()); task.cancel()
        with self.assertRaises(asyncio.CancelledError): await task

    def test_only_bounded_detection_metadata(self):
        a = dict(label="speaker", confidence=.8, x=.1, y=.2, w=.4, h=.5, raw="forbidden")
        output = normalize_objects([a] * 100)
        self.assertEqual(len(output), 32)
        self.assertNotIn("raw", output[0])
        self.assertEqual(normalize_objects([dict(a, x=.9), dict(a, confidence=float("nan"))]), [])

    def test_private_endpoint(self):
        self.assertTrue(private_control_url("http://127.0.0.1:17884"))
        self.assertTrue(private_control_url("http://172.20.0.41:3001"))
        self.assertFalse(private_control_url("http://127.0.0.1:3001"))
        self.assertTrue(private_control_url("https://host.tailnet.ts.net:8463"))
        self.assertFalse(private_control_url("https://api.external.example"))
        self.assertFalse(private_control_url("http://host.tailnet.ts.net"))
        self.assertFalse(private_control_url("http://172.20.0.41@external.example"))
