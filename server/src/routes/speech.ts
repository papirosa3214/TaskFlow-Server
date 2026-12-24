// Озвучка текста: каталог TTS и синтез внешними либо локальными серверными движками.
//
// Границы (ARCHITECTURE-v1 §4.8.2): локальные голоса iPhone синтезирует само
// устройство и на сервер не ходят; серверные движки вызываются здесь.
// Ключи облачных провайдеров не уезжают в телефон.
//
// Ключи не читаются из .env: их отдаёт vault 110
// (`~/.claude/vault-get.py --raw ИМЯ`) — то же хранилище, что у воркера
// голосового Помощника. Каталог кэшируется на минуту, чтобы список не
// запускал python на каждое открытие экрана.
import type { FastifyInstance } from "fastify";
import { execFile } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { authOrApiToken } from "../auth.js";

const execFileAsync = promisify(execFile);

const VAULT_GET = path.join(os.homedir(), ".claude", "vault-get.py");
const CATALOG_TTL_MS = 60_000;
const TTS_TIMEOUT_MS = 30_000;
// Уже действующий OpenBot gateway и его голоса; модель/сервис не создаются.
const LOCAL_TTS_URL = "http://127.0.0.1:8769/v1/audio";

/// Голоса Gemini Live/TTS — тот же закрытый список, что у звонка Помощнику.
const GEMINI_VOICES = ["Puck", "Charon", "Kore", "Fenrir", "Aoede", "Leda", "Orus", "Zephyr"] as const;
const GEMINI_TTS_MODEL = "gemini-2.5-flash-preview-tts";

type Provider = {
  id: string;
  title: string;
  kind: "local" | "cloud" | "server";
  available: boolean;
  detail: string;
  voices: string[];
  default_voice: string | null;
};

async function vaultKey(name: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("python3", [VAULT_GET, "--raw", name], { timeout: 5000 });
    const value = stdout.trim();
    return value || null;
  } catch {
    return null;
  }
}

let catalogCache: { at: number; providers: Provider[] } | null = null;

async function localProvider(): Promise<Provider> {
  let voices: string[] = [];
  try {
    const response = await fetch(`${LOCAL_TTS_URL}/voices`, { signal: AbortSignal.timeout(3000) });
    if (response.ok) {
      const payload = await response.json() as { voices?: unknown };
      if (Array.isArray(payload.voices)) {
        voices = [...new Set(payload.voices.filter((v): v is string => typeof v === "string" && v.trim().length > 0))];
      }
    }
  } catch { /* Недоступный gateway остаётся видимым с причиной. */ }
  return {
    id: "qwen3-tts", title: "Локальная Qwen3-TTS", kind: "server",
    available: voices.length > 0,
    detail: voices.length ? "Локальный синтез на .110, без облака" : "Локальная озвучка на .110 недоступна",
    voices, default_voice: voices[0] ?? null,
  };
}

async function localSpeech(text: string, voice: string): Promise<{ audio: Buffer; type: string }> {
  const response = await fetch(`${LOCAL_TTS_URL}/speech`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ input: text, voice, response_format: "wav" }),
    signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Локальная озвучка: HTTP ${response.status}`);
  const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? "";
  if (!["audio/wav", "audio/x-wav", "audio/wave"].includes(type)) {
    throw new Error("Локальная озвучка не вернула WAV-аудио");
  }
  const audio = Buffer.from(await response.arrayBuffer());
  if (!audio.length) throw new Error("Локальная озвучка вернула пустой файл");
  return { audio, type };
}

async function buildCatalog(): Promise<Provider[]> {
  const [gemini, openai, eleven, local] = await Promise.all([
    vaultKey("GEMINI_API_KEY"),
    vaultKey("OPENAI_API_KEY"),
    vaultKey("ELEVENLABS_API_KEY"),
    localProvider(),
  ]);
  const providers: Provider[] = [
    {
      id: "system",
      title: "Голоса iPhone",
      kind: "local",
      available: true,
      detail: "Системный синтез iOS: работает без сети, читает на устройстве",
      voices: [],
      default_voice: null,
    },
    local,
    {
      id: "gemini",
      title: "Google Gemini TTS",
      kind: "cloud",
      available: Boolean(gemini),
      detail: gemini ? "Ключ на 110, синтез через сервер" : "Нет ключа GEMINI_API_KEY в хранилище 110",
      voices: [...GEMINI_VOICES],
      default_voice: "Kore",
    },
    {
      id: "openai",
      title: "OpenAI TTS",
      kind: "cloud",
      available: Boolean(openai),
      detail: openai ? "Ключ на 110, синтез через сервер" : "Нет ключа OPENAI_API_KEY в хранилище 110",
      voices: ["alloy", "echo", "fable", "onyx", "nova", "shimmer"],
      default_voice: "nova",
    },
    {
      id: "elevenlabs",
      title: "ElevenLabs",
      kind: "cloud",
      available: Boolean(eleven),
      detail: eleven ? "Ключ на 110, синтез через сервер" : "Нет ключа ELEVENLABS_API_KEY в хранилище 110",
      voices: ["Rachel", "Adam", "Bella", "Antoni"],
      default_voice: "Rachel",
    },
  ];
  return providers;
}

async function catalog(force = false): Promise<Provider[]> {
  if (!force && catalogCache && Date.now() - catalogCache.at < CATALOG_TTL_MS) {
    return catalogCache.providers;
  }
  const providers = await buildCatalog();
  catalogCache = { at: Date.now(), providers };
  return providers;
}

/// Gemini отдаёт PCM 24 кГц моно в base64; в телефон кладём m4a (AAC).
async function geminiSpeech(text: string, voice: string, key: string): Promise<Buffer> {
  const room = path.join(os.tmpdir(), `tf-tts-${randomUUID()}`);
  const pcmPath = `${room}.pcm`;
  const m4aPath = `${room}.m4a`;
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_TTS_MODEL}:generateContent?key=${encodeURIComponent(key)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text }] }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
          },
        }),
        signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
      },
    );
    if (!res.ok) {
      const body = (await res.text()).slice(0, 400);
      throw new Error(`Gemini TTS ${res.status}: ${body}`);
    }
    const payload = (await res.json()) as any;
    const inline = payload?.candidates?.[0]?.content?.parts?.find((p: any) => p?.inlineData)?.inlineData;
    const data = inline?.data;
    if (!data) throw new Error("Gemini TTS: пустой аудиоответ");
    await writeFile(pcmPath, Buffer.from(data, "base64"));
    await execFileAsync(
      "ffmpeg",
      ["-y", "-loglevel", "error", "-f", "s16le", "-ar", "24000", "-ac", "1", "-i", pcmPath, "-c:a", "aac", "-b:a", "64k", m4aPath],
      { timeout: TTS_TIMEOUT_MS },
    );
    return await readFile(m4aPath);
  } finally {
    await rm(pcmPath, { force: true });
    await rm(m4aPath, { force: true });
  }
}

export function registerSpeechRoutes(app: FastifyInstance): void {
  app.get("/api/speech/providers", { preHandler: authOrApiToken }, async (_req, reply) => {
    const providers = await catalog();
    return reply.send({ providers });
  });

  app.post("/api/speech/tts", { preHandler: authOrApiToken }, async (req: any, reply) => {
    const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
    if (!text) return reply.code(400).send({ error: "пустой текст" });
    if (text.length > 4000) return reply.code(400).send({ error: "текст длиннее 4000 символов" });

    const providerID = typeof req.body?.provider === "string" ? req.body.provider : "gemini";
    const providers = await catalog();
    const provider = providers.find((p) => p.id === providerID);
    if (!provider) return reply.code(404).send({ error: "неизвестный провайдер" });
    if (provider.kind === "local") {
      return reply.code(400).send({ error: "локальный голос читает само устройство" });
    }
    if (!provider.available) return reply.code(503).send({ error: provider.detail });

    const voice = typeof req.body?.voice === "string" && provider.voices.includes(req.body.voice)
      ? req.body.voice
      : provider.default_voice;

    try {
      if (provider.id === "qwen3-tts") {
        const { audio, type } = await localSpeech(text, voice!);
        return reply.header("content-type", type).header("cache-control", "no-store").send(audio);
      }
      if (provider.id === "gemini") {
        const key = await vaultKey("GEMINI_API_KEY");
        if (!key) return reply.code(503).send({ error: "нет ключа Gemini" });
        const audio = await geminiSpeech(text, voice ?? "Kore", key);
        return reply
          .header("content-type", "audio/mp4")
          .header("cache-control", "no-store")
          .send(audio);
      }
      return reply.code(501).send({ error: `провайдер ${provider.id} ещё не подключён` });
    } catch (error: any) {
      return reply.code(502).send({ error: String(error?.message ?? error).slice(0, 300) });
    }
  });
}
