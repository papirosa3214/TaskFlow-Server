import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
vi.mock("../src/auth.js", () => ({ authOrApiToken: async () => {} }));
vi.mock("node:child_process", () => ({ execFile: (_file: unknown, _args: unknown, _opts: unknown, cb: Function) => cb(new Error("no cloud keys in test")) }));
let app: ReturnType<typeof Fastify>;
const wav = Buffer.from("RIFFtestWAVEdata");
const fetchMock = vi.fn();
beforeEach(async () => {
  vi.resetModules(); vi.stubGlobal("fetch", fetchMock); fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => String(url).endsWith("/voices")
    ? new Response(JSON.stringify({ voices: ["calm", "expressive"] }), { headers: { "content-type": "application/json" } })
    : new Response(wav, { headers: { "content-type": "audio/wav" } }));
  const { registerSpeechRoutes } = await import("../src/routes/speech.js");
  app = Fastify(); registerSpeechRoutes(app); await app.ready();
});
afterEach(async () => { await app.close(); vi.unstubAllGlobals(); });
describe("existing local Qwen speech gateway", () => {
  it("discovers the existing voices and marks server synthesis separately from iPhone", async () => {
    const response = await app.inject({ method: "GET", url: "/api/speech/providers" });
    const provider = response.json().providers.find((p: any) => p.id === "qwen3-tts");
    expect(provider).toMatchObject({ kind: "server", available: true, voices: ["calm", "expressive"], default_voice: "calm" });
  });
  it("forwards chosen voice to the existing gateway and preserves WAV", async () => {
    const response = await app.inject({ method: "POST", url: "/api/speech/tts", payload: { text: "Ответ роли", provider: "qwen3-tts", voice: "expressive" } });
    expect(response.statusCode).toBe(200); expect(response.headers["content-type"]).toContain("audio/wav");
    expect(response.rawPayload).toEqual(wav);
    const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/audio/speech"));
    expect(call?.[0]).toBe("http://127.0.0.1:8769/v1/audio/speech");
    expect(JSON.parse(call?.[1].body)).toMatchObject({ input: "Ответ роли", voice: "expressive" });
    expect(call?.[1].signal).toBeInstanceOf(AbortSignal);
  });
  it("uses gateway default when previous provider voice is incompatible", async () => {
    const response = await app.inject({ method: "POST", url: "/api/speech/tts", payload: { text: "Текст", provider: "qwen3-tts", voice: "Kore" } });
    expect(response.statusCode).toBe(200);
    const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/audio/speech"));
    expect(JSON.parse(call?.[1].body).voice).toBe("calm");
  });
  it("reports unavailable local service without silently selecting system or cloud", async () => {
    fetchMock.mockRejectedValue(new Error("offline"));
    const response = await app.inject({ method: "POST", url: "/api/speech/tts", payload: { text: "Текст", provider: "qwen3-tts" } });
    expect(response.statusCode).toBe(503);
  });
  it("rejects an error document instead of returning it as audio", async () => {
    fetchMock.mockImplementation(async (url: string) => String(url).endsWith("/voices")
      ? new Response(JSON.stringify({ voices: ["calm"] }), { headers: { "content-type": "application/json" } })
      : new Response("error", { headers: { "content-type": "text/plain" } }));
    const response = await app.inject({ method: "POST", url: "/api/speech/tts", payload: { text: "Текст", provider: "qwen3-tts" } });
    expect(response.statusCode).toBe(502);
  });
  it("continues to reject device-only system synthesis at the server", async () => {
    const response = await app.inject({ method: "POST", url: "/api/speech/tts", payload: { text: "Текст", provider: "system" } });
    expect(response.statusCode).toBe(400);
  });
});
