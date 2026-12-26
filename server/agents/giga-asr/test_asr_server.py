"""Tests for the public cumulative WebSocket contract without model weights."""
import asyncio
import json
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
import asr_server as asr


class FakeDecoder:
    def __init__(self, fragments):
        self.fragments = iter(fragments)
        self.calls = []
        self.resets = 0

    def transcribe_partial(self, wave, final=False):
        self.calls.append((wave.numpy().copy(), final))
        return {"e2e": SimpleNamespace(text=next(self.fragments)), "raw": SimpleNamespace(text="WRONG")}

    def reset_state(self):
        self.resets += 1


class StreamTest(unittest.TestCase):
    def make_stream(self, fragments):
        decoder = FakeDecoder(fragments)
        factory = patch.object(asr, "OnnxGigaAMStreaming", return_value=decoder)
        mocked = factory.start()
        self.addCleanup(factory.stop)
        return asr.StreamSession(), decoder, mocked

    def test_exact_native_spacing_punctuation_stable_prefix_and_final_suffix(self):
        stream, decoder, factory = self.make_stream([
            "При", "вет", ",", " Мак", "сим.", " Сегодня", " проверим",
            " поток", "овое", " распознавание", " речи", "."
        ])
        frame = np.ones(asr.CHUNK, dtype=np.float32)
        previews = [stream.push(frame) for _ in range(11)]
        # Native decoder fragments are committed character suffixes. The last
        # word is visible immediately, without awaiting the next whitespace.
        self.assertEqual(previews[:5], ["При", "Привет", "Привет,", "Привет, Мак", "Привет, Максим."])
        self.assertEqual(previews[5:9], [
            "Привет, Максим. Сегодня", "Привет, Максим. Сегодня проверим",
            "Привет, Максим. Сегодня проверим поток", "Привет, Максим. Сегодня проверим потоковое"
        ])
        self.assertEqual(previews[9:], [
            "Привет, Максим. Сегодня проверим потоковое распознавание",
            "Привет, Максим. Сегодня проверим потоковое распознавание речи",
        ])
        final, method = stream.flush()
        self.assertEqual(final, "Привет, Максим. Сегодня проверим потоковое распознавание речи.")
        self.assertEqual(method, "streaming")
        published = [x for x in previews if x] + [final]
        self.assertTrue(all(b.startswith(a) for a,b in zip(published, published[1:])))
        self.assertEqual(factory.call_count,1)
        self.assertEqual(sum(last for _,last in decoder.calls),1)
        self.assertEqual(decoder.calls[-1][0].size,0)
        self.assertEqual(stream.flush()[0],final)
        self.assertEqual(sum(last for _,last in decoder.calls),1)

    def test_decimal_abbreviation_ellipsis_are_not_word_boundaries(self):
        stream, _, _ = self.make_stream(["Цена 12.", "5 руб.", " и т.", "е. ", "Всё...", ""])
        frame=np.ones(asr.CHUNK,dtype=np.float32)
        self.assertEqual([stream.push(frame) for _ in range(5)],[
            "Цена 12.", "Цена 12.5 руб.", "Цена 12.5 руб. и т.", "Цена 12.5 руб. и т.е. ", "Цена 12.5 руб. и т.е. Всё..."
        ])
        self.assertEqual(stream.flush()[0],"Цена 12.5 руб. и т.е. Всё...")

    def test_large_gateway_frames_and_last_buffer_consumed_exactly_once(self):
        stream, decoder, factory = self.make_stream(["И", " и", " это."])
        audio = np.arange(asr.CHUNK*4+321, dtype=np.float32)
        stream.push(audio[:16384])
        stream.push(audio[16384:])
        final, _ = stream.flush()
        self.assertEqual(final, "И и это.")
        self.assertEqual(factory.call_count,1)
        self.assertEqual(decoder.calls[-1][0].size,321)
        np.testing.assert_array_equal(np.concatenate([w for w,_ in decoder.calls]),audio)
        self.assertEqual(stream.audio_samples,audio.size)

    def test_short_recording_flush_has_the_pcm_not_an_empty_wave(self):
        stream, decoder, factory = self.make_stream(["Коротко."])
        pcm = np.arange(1234, dtype=np.float32)
        self.assertEqual(stream.push(pcm),"")
        self.assertEqual(stream.flush()[0],"Коротко.")
        self.assertEqual(factory.call_count,1)
        self.assertEqual(len(decoder.calls),1)
        np.testing.assert_array_equal(decoder.calls[0][0],pcm)
        self.assertTrue(decoder.calls[0][1])

    def test_empty_flush_no_decoder_pass_and_reset_reuses_decoder(self):
        stream, decoder, factory = self.make_stream(["Эй!", " Да.", ""])
        self.assertEqual(stream.flush()[0],"")
        self.assertEqual(len(decoder.calls),0)
        stream.reset()
        self.assertEqual(stream.push(np.ones(asr.CHUNK,dtype=np.float32)),"Эй!")
        self.assertEqual(stream.flush()[0],"Эй! Да.")
        stream.reset()
        self.assertEqual(stream.flush()[0],"")
        self.assertEqual(factory.call_count,1)
        self.assertEqual(decoder.resets,2)

    def test_missing_e2e_does_not_splice_raw_head_into_published_text(self):
        stream, decoder, _ = self.make_stream(["Привет."])
        original = decoder.transcribe_partial
        stream.push(np.ones(asr.CHUNK,dtype=np.float32))
        decoder.transcribe_partial = lambda wave,final=False: {"raw":SimpleNamespace(text="wrong")}
        with self.assertRaises(RuntimeError):
            stream.flush()
        decoder.transcribe_partial=original

    def test_existing_gateway_websocket_contract_ready_full_pcm_flush(self):
        decoder = FakeDecoder(["Привет", ", Максим."])
        class Socket:
            id = 1
            request = SimpleNamespace(path="/asr")
            def __init__(self):
                self.sent=[]
            async def send(self,payload):
                self.sent.append(json.loads(payload))
            async def __aiter__(self):
                yield np.zeros(asr.CHUNK+319,dtype="<i2").tobytes()
                yield '{"type":"flush"}'
                yield '{"type":"flush"}'
        ws=Socket()
        with patch.object(asr,"OnnxGigaAMStreaming",return_value=decoder) as factory:
            asyncio.run(asr.handler(ws))
        self.assertEqual(ws.sent[0],{"type":"ready","chunkMs":320})
        self.assertEqual(ws.sent[1],{"type":"partial","text":"Привет"})
        self.assertEqual(ws.sent[-2:],[
            {"type":"final","text":"Привет, Максим."},
            {"type":"final","text":"Привет, Максим."},
        ])
        self.assertEqual(factory.call_count,1)
        self.assertEqual([last for _,last in decoder.calls],[False,True])
        self.assertEqual(decoder.calls[-1][0].size,319)
        self.assertEqual(decoder.resets,0)

    def test_existing_websocket_implicitly_resets_only_on_next_pcm(self):
        decoder=FakeDecoder(["Первый.","Второй."])
        class Socket:
            id=1
            request=SimpleNamespace(path="/asr")
            def __init__(self):self.sent=[]
            async def send(self,payload):self.sent.append(json.loads(payload))
            async def __aiter__(self):
                yield np.zeros(2000,dtype="<i2").tobytes()
                yield '{"type":"flush"}'
                yield '{"type":"flush"}'
                yield np.zeros(1000,dtype="<i2").tobytes()
                yield '{"type":"flush"}'
        ws=Socket()
        with patch.object(asr,"OnnxGigaAMStreaming",return_value=decoder) as factory:
            asyncio.run(asr.handler(ws))
        self.assertEqual([x["text"] for x in ws.sent if x["type"]=="final"],["Первый.","Первый.","Второй."])
        self.assertEqual([(w.size,last) for w,last in decoder.calls],[(2000,True),(1000,True)])
        self.assertEqual(decoder.resets,1)
        self.assertEqual(factory.call_count,1)


if __name__=="__main__":
    unittest.main()
