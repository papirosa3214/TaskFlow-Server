#!/usr/bin/env python3
"""GigaAM-v4 RNN-T: потоковое распознавание русского по WebSocket.

Зачем: телефон (TaskFlow native) умеет диктовать, но живой текст на устройстве
появляется только через 1,5 с и с ошибками — Parakeet не потоковый. Здесь
стриминговый GigaAM-v4 (Sber, MIT), экспортированный в ONNX:

    ws://<host>:8021/asr            — поток распознавания
    GET http://<host>:8021/health   — проверка живости (для наблюдателя)

Протокол (аудио — 16 кГц, моно):
  клиент → сервер, бинарные кадры: PCM s16le (по умолчанию) или f32
           (если при подключении указан ?format=f32). Размер кадра любой:
           сервер копит и режет на 320-мс куски — экспортированный контекст.
  клиент → сервер, текст: {"type":"flush"}  — закончить фразу (конец записи);
                          {"type":"reset"}  — начать новую фразу;
                          {"type":"ping"}   — проверка связи.
  сервер → клиент, текст: {"type":"ready"}                     — можно лить звук;
                          {"type":"partial","text":"..."}      — устойчивый накопленный префикс;
                          {"type":"final","text":"..."}        — тот же префикс + хвост по flush;
                          {"type":"error","message":"..."}.

Модель живёт в памяти одна; состояние потока (энкодер, кэши, LSTM-декодер)
своё у каждой WebSocket-сессии. Инференс на CPU, ~125 мс на 320-мс кусок
(28 ядер, int8-энкодер) — то есть успевает за речью с запасом ~2,5x.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
from http import HTTPStatus
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import numpy as np
import torch
import websockets
from websockets.asyncio.server import serve
from websockets.http11 import Response

from gigaam.onnx_utils import OnnxGigaAMStreaming, load_onnx

MODEL_DIR = os.environ.get("GIGA_ONNX_DIR", str(Path.home() / "giga" / "onnx_int8"))
MODEL_PREFIX = os.environ.get("GIGA_ONNX_PREFIX", os.path.join(MODEL_DIR, "v4_rnnt_dynamic"))
HOST = os.environ.get("GIGA_ASR_HOST", "0.0.0.0")
PORT = int(os.environ.get("GIGA_ASR_PORT", "8021"))
THREADS = int(os.environ.get("GIGA_ASR_THREADS", "8"))
SAMPLE_RATE = 16_000
CHUNK = 5_120  # 320 мс при 16 кГц — экспортированный future_context модели

log = logging.getLogger("giga-asr")
sessions: dict | None = None
cfg = None
started_at = time.time()
active = 0
# Один инференс за раз: у ONNX Runtime потоки общие для всех сессий, а
# параллельные прогоны на CPU только дерутся за ядра и раздувают задержку.
infer_lock = asyncio.Lock()


def load_model() -> None:
    global sessions, cfg
    t0 = time.time()
    sessions, cfg = load_onnx(MODEL_DIR, MODEL_PREFIX, num_threads=THREADS)
    # Прогрев: первый прогон грузит ядра ORT и аллоцирует буферы — если этого
    # не сделать на старте, первый пользователь платит лишние полсекунды.
    warm = OnnxGigaAMStreaming(cfg, sessions)
    warm.transcribe_partial(torch.zeros(CHUNK, dtype=torch.float32))
    warm.reset_state()
    del warm
    log.info("модель загружена за %.1f с (%s)", time.time() - t0, MODEL_PREFIX)


# GigaAM's _publish_packet/_publish already returns the exact new suffix:
# its decoder state tracks the previously published text. Never reconstruct
# words, normalize whitespace, collapse repetitions or change punctuation.
_WHITESPACE = re.compile(r"\s+")


class StreamSession:
    """One streaming decoder, one cumulative text, <CHUNK samples pending."""

    def __init__(self) -> None:
        self.model = OnnxGigaAMStreaming(cfg, sessions)
        self._reset_fields()

    def _reset_fields(self) -> None:
        self.buf = np.zeros(0, dtype=np.float32)
        self.text = ""  # already released to the client; immutable prefix
        self.pending_text = ""  # unfinished final word, including its whitespace
        self.head: str | None = None
        self.finished = False
        self.audio_samples = 0
        self.chunks = 0
        self.infer_ms = 0.0

    def _decode(self, pcm: np.ndarray, *, final: bool) -> str:
        t0 = time.monotonic()
        result = self.model.transcribe_partial(torch.from_numpy(pcm), final=final)
        self.chunks += 1
        self.infer_ms += (time.monotonic() - t0) * 1000
        # The dual-head streaming model exposes both raw and punctuated e2e.
        # Choose exactly once, including empty packets. A raw-only model is
        # supported, but never splice raw and e2e deltas in one utterance.
        if self.head is None:
            if isinstance(result, dict):
                self.head = "e2e" if "e2e" in result else "raw" if "raw" in result else ""
            else:
                self.head = ""
        if isinstance(result, dict):
            if self.head not in result:
                raise RuntimeError("ASR decoder head disappeared during stream")
            result = result[self.head]
        elif self.head != "":
            raise RuntimeError("ASR decoder head changed during stream")
        if not isinstance(result.text, str):
            raise RuntimeError("ASR decoder returned non-text delta")
        return result.text

    def _append(self, delta: str, *, final: bool = False) -> str:
        self.pending_text += delta
        if final:
            self.text += self.pending_text
            self.pending_text = ""
            return self.text

        # The next whitespace is the reliable word boundary. Punctuation
        # alone isn't one: the next delta can complete "12.5", "т.е." or "…".
        # Retain the separator and unfinished word including its punctuation
        # until the next boundary (or flush). No character is rewritten.
        end = 0
        for match in _WHITESPACE.finditer(self.pending_text):
            end = match.start()
        if not end:
            return ""
        prefix = self.pending_text[:end]
        if not prefix.strip():
            return ""
        self.text += prefix
        self.pending_text = self.pending_text[end:]
        return self.text

    def push(self, pcm: np.ndarray) -> str:
        """Consume PCM once; return a new cumulative stable prefix, or empty."""
        if self.finished:
            raise RuntimeError("ASR stream already finalized; reset before sending PCM")
        if pcm.size:
            self.buf = pcm if not self.buf.size else np.concatenate((self.buf, pcm))
            self.audio_samples += pcm.size
        # Arbitrary frame sizes are allowed (iPhone or the HTTP gateway).
        # Leave a remainder shorter than one exported context for final=True.
        ready = self.buf.size // CHUNK * CHUNK
        if not ready:
            return ""
        piece = self.buf[:ready]
        self.buf = self.buf[ready:].copy()
        return self._append(self._decode(piece, final=False))

    def flush(self) -> tuple[str, str]:
        """Finalize the existing decoder once; append only its remaining suffix."""
        if not self.finished:
            if self.audio_samples:
                piece, self.buf = self.buf, np.zeros(0, dtype=np.float32)
                self._append(self._decode(piece, final=True), final=True)
            self.finished = True
        return self.text, "streaming"

    def reset(self) -> None:
        self.model.reset_state()
        self._reset_fields()


def decode_pcm(data: bytes, fmt: str) -> np.ndarray:
    if fmt == "f32":
        return np.frombuffer(data, dtype="<f4").astype(np.float32, copy=True)
    return (np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768.0)


async def handler(ws) -> None:
    global active
    query = parse_qs(urlparse(ws.request.path).query)
    fmt = (query.get("format") or ["s16"])[0]
    if urlparse(ws.request.path).path not in ("/asr", "/"):
        await ws.close(1008, "unknown path")
        return

    stream = StreamSession()
    active += 1
    await ws.send(json.dumps({"type": "ready", "chunkMs": CHUNK * 1000 // SAMPLE_RATE}))
    log.info("подключение #%d (%s), активно %d", ws.id, fmt, active)
    try:
        async for message in ws:
            if isinstance(message, bytes):
                pcm = decode_pcm(message, fmt)
                if not pcm.size:
                    continue
                # Backwards compatibility: a new nonempty audio frame after a
                # final starts a new utterance; duplicate flush before that
                # is idempotent and can resend the already cached final.
                if stream.finished:
                    stream.reset()
                async with infer_lock:
                    new = await asyncio.to_thread(stream.push, pcm)
                if new:
                    # Размер, а не содержимое личной диктовки, в журнале.
                    log.info("partial #%s: %d symbols", ws.id, len(new))
                    await ws.send(
                        json.dumps({"type": "partial", "text": new}, ensure_ascii=False)
                    )
                continue

            try:
                command = json.loads(message)
            except json.JSONDecodeError:
                continue
            kind = command.get("type")
            if kind == "flush":
                async with infer_lock:
                    final_text, how = await asyncio.to_thread(stream.flush)
                log.info(
                    "финал #%s: %s, вызовов %d, звука %.1f с, инференс %.0f мс/вызов, символов %d",
                    ws.id,
                    how,
                    stream.chunks,
                    stream.audio_samples / SAMPLE_RATE,
                    stream.infer_ms / stream.chunks if stream.chunks else 0.0,
                    len(final_text),
                )
                # Same cumulative protocol as before. No whole-audio rerun,
                # and the client never has to replace the already visible text.
                await ws.send(
                    json.dumps({"type": "final", "text": final_text}, ensure_ascii=False)
                )
            elif kind == "reset":
                stream.reset()
            elif kind == "ping":
                await ws.send(json.dumps({"type": "pong"}))
    except websockets.ConnectionClosed:
        pass
    finally:
        active -= 1
        log.info("отключение #%d, активно %d", ws.id, active)


def process_request(connection, request):
    path = urlparse(request.path).path
    if path != "/health":
        return None
    body = json.dumps(
        {
            "status": "ok" if sessions is not None else "loading",
            "model": os.path.basename(MODEL_PREFIX),
            "chunkMs": CHUNK * 1000 // SAMPLE_RATE,
            "sampleRate": SAMPLE_RATE,
            "uptimeSec": round(time.time() - started_at, 1),
            "activeStreams": active,
        },
        ensure_ascii=False,
    )
    response = connection.respond(HTTPStatus.OK, body + "\n")
    response.headers["Content-Type"] = "application/json; charset=utf-8"
    return response


async def main() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    # Загрузка модели блокирующая и небыстрая — но сервер без модели не нужен,
    # а /health во время загрузки honest: status=loading.
    await asyncio.to_thread(load_model)
    async with serve(
        handler,
        HOST,
        PORT,
        process_request=process_request,
        max_size=None,
        ping_interval=20,
        ping_timeout=20,
    ):
        log.info("слушаю ws://%s:%d/asr", HOST, PORT)
        await asyncio.Future()


if __name__ == "__main__":
    asyncio.run(main())
