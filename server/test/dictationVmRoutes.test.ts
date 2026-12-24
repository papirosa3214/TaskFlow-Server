import Fastify from "fastify";
import websocket from "@fastify/websocket";
import { once } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { registerTranscribeRoutes } from "../src/routes/transcribe.js";

vi.mock("../src/auth.js", () => ({
  authOrApiToken: async (req: any, reply: any) => {
    if (req.headers.authorization !== "Bearer test-auth") return reply.code(401).send({});
  },
}));

const auth = { authorization: "Bearer test-auth" };
const stream = "/api/audio/transcribe/stream";

function wave(): Buffer {
  const size = 3200;
  const wav = Buffer.alloc(44 + size);
  wav.write("RIFF"); wav.writeUInt32LE(36 + size, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("data", 36); wav.writeUInt32LE(size, 40);
  return wav;
}

describe("VM dictation through the API", () => {
  let app: ReturnType<typeof Fastify>;
  let asr: WebSocketServer;
  let url: string;
  let forwarded: Buffer[];
  let upstreamConnections: number;
  let client: WebSocket | undefined;
  beforeEach(async () => {
    forwarded = [];
    upstreamConnections = 0;
    asr = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(asr, "listening");
    asr.on("connection", (peer) => {
      upstreamConnections++;
      peer.send(JSON.stringify({ type: "ready" }));
      peer.on("message", (payload, binary) => {
        if (binary) {
          forwarded.push(Buffer.from(payload as Buffer));
          peer.send(JSON.stringify({ type: "partial", text: "Проверка" }));
        } else if (JSON.parse(payload.toString()).type === "flush") {
          peer.send(JSON.stringify({ type: "final", text: "Проверка диктовки." }));
        }
      });
    });
    const address = asr.address() as { port: number };
    app = Fastify();
    await app.register(websocket);
    app.addContentTypeParser("audio/wav", { parseAs: "buffer" }, (_, body, done) => done(null, body));
    registerTranscribeRoutes(app, `ws://127.0.0.1:${address.port}/asr`);
    url = (await app.listen({ host: "127.0.0.1", port: 0 })).replace(/^http/, "ws");
  });

  afterEach(async () => {
    client?.terminate();
    client = undefined;
    for (const peer of asr.clients) peer.terminate();
    await Promise.all([app.close(), new Promise<void>((done) => asr.close(() => done()))]);
  });

  it("requires authentication before reaching the model", async () => {
    expect((await app.inject({ url: stream, headers: { upgrade: "websocket" } })).statusCode).toBe(401);
    expect(upstreamConnections).toBe(0);
  });

  it("forwards audio and flush in order and returns live and final text", async () => {
    const peer = client = new WebSocket(url + stream, { headers: auth });
    const types: string[] = [];
    const final = new Promise<string>((resolve, reject) => {
      peer.once("error", reject);
      peer.on("message", (raw) => {
        const event = JSON.parse(raw.toString());
        types.push(event.type);
        if (event.type === "final") resolve(event.text);
      });
    });
    peer.on("open", () => { peer.send(Buffer.from([1, 0, 2, 0])); peer.send('{"type":"flush"}'); });
    expect(await final).toBe("Проверка диктовки.");
    expect(types).toEqual(["ready", "partial", "final"]);
    expect(Buffer.concat(forwarded)).toEqual(Buffer.from([1, 0, 2, 0]));
  });

  it("keeps the previous POST client working by decoding its WAV to local GigaAM", async () => {
    const reply = await app.inject({
      method: "POST", url: "/api/audio/transcribe", headers: { ...auth, "content-type": "audio/wav" },
      payload: wave(),
    });
    expect(reply.statusCode).toBe(200);
    expect(reply.json()).toEqual({ text: "Проверка диктовки." });
    expect(Buffer.concat(forwarded)).toEqual(Buffer.alloc(3200));
  });
});
