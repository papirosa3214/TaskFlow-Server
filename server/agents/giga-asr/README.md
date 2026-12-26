# GigaAM streaming dictation

Versioned source for the separate GigaAM-v4 RNN-T WebSocket service used by
TaskFlow. This is not the TaskFlow HTTP server or the voice-call worker.

The native decoder emits incremental text with its own spacing and punctuation.
Every committed native character suffix is published immediately as an immutable
cumulative prefix (including word fragments); `flush`
consumes the residual audio on the same decoder and appends the remaining text.
Repeated `flush` returns the cached final. Existing PCM WebSocket and WAV gateway
clients retain the cumulative `partial`/`final` JSON contract.

Runtime uses the existing local GigaAM ONNX installation, PyTorch, NumPy and
websockets. No model weights, user recordings, credentials or runtime logs belong
in this repository. Configure model location, bind address and port using the
existing `GIGA_ASR_*` environment variables. The service is separate from the
TaskFlow server; do not restart TaskFlow for a dictation-only update.

Targeted test from this directory, using the existing GigaAM Python environment:

```sh
python -m unittest -v test_asr_server.py
```

Before deploying, validate the candidate against the actual installed ONNX model,
wait for `/health` to show zero `activeStreams`, deploy the approved version of
`asr_server.py` to the service entry point, restart only the ASR service, and verify
health plus one synthetic streaming request. Keep temporary rollback material
outside repositories; never commit such copies. Do not retain user speech in logs.
