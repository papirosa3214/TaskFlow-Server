import type { FastifyInstance } from "fastify";
import type {} from "@fastify/websocket";
import { authOrApiToken } from "../auth.js";
import { decodeDictationAudio, recognizeDictationPcm } from "../lib/dictationGateway.js";

const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_BYTES = 4 * 1024 * 1024;

export function registerTranscribeRoutes(
  app: FastifyInstance,
  gigaURL = process.env.GIGA_ASR_WS_URL || "ws://127.0.0.1:8021/asr",
) {
  // Fastify авторизует соединение до апгрейда. GigaAM остаётся внутри Linux.
  app.get("/api/audio/transcribe/stream", { websocket: true, preHandler: authOrApiToken }, (client) => {
    const upstream = new WebSocket(gigaURL);
    let queued: (Uint8Array<ArrayBuffer> | string)[] = [];
    let queuedBytes = 0;
    const timer = setTimeout(unavailable, 5000);
    function unavailable() {
      client.close(1011, "Local dictation unavailable");
      upstream.close();
    }
    upstream.addEventListener("open", () => {
      clearTimeout(timer);
      for (const data of queued) upstream.send(data);
      queued = [];
      queuedBytes = 0;
    });
    upstream.addEventListener("message", (event) => {
      if (client.readyState === 1 && typeof event.data === "string") client.send(event.data);
    });
    upstream.addEventListener("error", unavailable);
    upstream.addEventListener("close", (event) => {
      clearTimeout(timer);
      if (client.readyState === 1) client.close(event.code === 1000 ? 1000 : 1011);
    });
    client.on("message", (raw: Buffer | ArrayBuffer | Buffer[], binary: boolean) => {
      const buffer = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
      if (buffer.length > MAX_PENDING_BYTES || queuedBytes + upstream.bufferedAmount + buffer.length > MAX_PENDING_BYTES) {
        client.close(1009, "Dictation buffer limit");
        upstream.close();
        return;
      }
      const data = binary ? Uint8Array.from(buffer) : buffer.toString("utf8");
      if (upstream.readyState === WebSocket.OPEN) upstream.send(data);
      else if (upstream.readyState === WebSocket.CONNECTING) {
        if (queued.length >= 256) {
          client.close(1009, "Dictation buffer limit");
          upstream.close();
          return;
        }
        queued.push(data);
        queuedBytes += buffer.length;
      }
    });
    function stop() {
      clearTimeout(timer);
      upstream.close();
    }
    client.once("close", stop);
    client.once("error", stop);
  });

  // Та же форма ответа для старых сборок, которые отправляют готовый WAV/M4A.
  app.post(
    "/api/audio/transcribe",
    { preHandler: authOrApiToken, bodyLimit: MAX_UPLOAD_BYTES },
    async (req, reply) => {
      if (!Buffer.isBuffer(req.body) || !req.body.length) {
        return reply.code(400).send({ error: "Ожидалась непустая запись audio/*." });
      }
      try {
        return { text: await recognizeDictationPcm(await decodeDictationAudio(req.body), gigaURL) };
      } catch (error) {
        return reply.code(502).send({
          error: error instanceof Error ? error.message : "Не удалось распознать речь.",
        });
      }
    },
  );
}
