import { spawn } from "node:child_process";

const LIMIT_SECONDS = 120;
const PCM_LIMIT = LIMIT_SECONDS * 16000 * 2;
const PCM_CHUNK = 32 * 1024;
const SOCKET_TIMEOUT_MS = 30_000;

export function decodeDictationAudio(audio: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const decoder = spawn("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "pipe",
      "-i", "pipe:0", "-vn", "-t", String(LIMIT_SECONDS + 1),
      "-f", "s16le", "-ac", "1", "-ar", "16000", "pipe:1",
    ], { stdio: ["pipe", "pipe", "ignore"], timeout: SOCKET_TIMEOUT_MS, killSignal: "SIGKILL" });
    let count = 0;
    const chunks: Buffer[] = [];
    decoder.once("error", () => reject(new Error("Конвертер звука недоступен.")));
    decoder.stdin.on("error", () => {}); // Плохой контейнер: ffmpeg закроет stdin и завершится.
    decoder.stdout.on("data", (chunk: Buffer) => {
      count += chunk.length;
      if (count > PCM_LIMIT) {
        decoder.kill("SIGKILL");
        reject(new Error("Диктовка длиннее двух минут. Запишите её частями."));
      } else {
        chunks.push(chunk);
      }
    });
    decoder.once("close", (code) => {
      if (code !== 0 || !count) reject(new Error("Не удалось прочитать аудиозапись."));
      else if (count <= PCM_LIMIT) resolve(Buffer.concat(chunks, count));
    });
    decoder.stdin.end(audio);
  });
}

export function recognizeDictationPcm(pcm: Buffer, url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const peer = new WebSocket(url);
    const timer = setTimeout(fail, SOCKET_TIMEOUT_MS);
    function shutdown() {
      clearTimeout(timer);
      peer.close();
    }
    function fail() {
      shutdown();
      reject(new Error("Локальное распознавание речи недоступно или не ответило вовремя."));
    }
    peer.addEventListener("open", () => {
      for (let start = 0; start < pcm.length; start += PCM_CHUNK) {
        peer.send(Uint8Array.from(pcm.subarray(start, start + PCM_CHUNK)));
      }
      peer.send('{"type":"flush"}');
    }, { once: true });
    peer.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      let payload: { type?: string; text?: string };
      try { payload = JSON.parse(event.data); } catch { return; }
      if (payload?.type !== "final" || typeof payload.text !== "string") return;
      resolve(payload.text);
      shutdown();
    });
    peer.addEventListener("error", fail, { once: true });
    peer.addEventListener("close", () => {
      clearTimeout(timer);
      reject(new Error("Локальное распознавание прервало соединение."));
    }, { once: true });
  });
}
