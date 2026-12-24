import { chmod, mkdir, open, rm, stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

export type ProviderErrorArchive = {
  errorBodyPath?: string;
  errorBodyBytes?: number;
};

const STREAM_BUFFER_LIMIT = 1024 * 1024;
const STREAM_CARRY = 256;
const PROVIDER_TOKEN = /\b(?:sk-[a-zA-Z0-9_-]{8,}|gh[pousr]_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,})\b/g;

/** Tolerates both an exact key and "Bearer <key>" without logging either value. */
export function redactProviderSecrets(value: string, secrets: ReadonlySet<string>): string {
  let output = value;
  for (const raw of [...secrets].sort((a, b) => b.length - a.length)) {
    const secret = raw.trim();
    if (secret.length < 4 || !output.includes(secret)) continue;
    output = output.split(secret).join("<REDACTED>");
  }
  return output.replace(PROVIDER_TOKEN, "<REDACTED>");
}

function safeRedactionCut(value: string, limit: number, secrets: ReadonlySet<string>): number {
  let cut = limit;
  for (const match of value.slice(0, limit + STREAM_CARRY).matchAll(PROVIDER_TOKEN)) {
    if (match.index < limit && match.index + match[0].length > limit) cut = Math.min(cut, match.index);
  }
  for (const raw of secrets) {
    const secret = raw.trim();
    if (secret.length < 4) continue;
    const start = value.indexOf(secret, limit - secret.length + 1);
    if (start >= 0 && start < limit && start + secret.length > limit) cut = Math.min(cut, start);
  }
  return cut;
}

/**
 * Keeps a credential-sized safety margin around chunk boundaries. Long single lines are
 * emitted in bounded pieces without splitting a known key or provider token across them.
 */
export async function* redactProviderErrorStream(
  stream: ReadableStream<Uint8Array>,
  secrets: ReadonlySet<string>,
): AsyncGenerator<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let pending = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let emit = "";
      while (buffer.length > STREAM_BUFFER_LIMIT) {
        const cut = safeRedactionCut(buffer, STREAM_BUFFER_LIMIT, secrets);
        emit += redactProviderSecrets(buffer.slice(0, cut), secrets);
        buffer = buffer.slice(cut);
      }
      pending += emit + buffer;
      buffer = "";
      if (pending.length > STREAM_BUFFER_LIMIT) {
        const cut = pending.length - STREAM_CARRY;
        yield redactProviderSecrets(pending.slice(0, cut), secrets);
        pending = pending.slice(cut);
      }
    }
    pending += buffer + decoder.decode();
    if (pending) yield redactProviderSecrets(pending, secrets);
  } finally {
    reader.releaseLock();
  }
}

/** Keep the caller's Response intact by streaming a sanitized clone into a private local file. */
export async function archiveProviderErrorBody(
  response: Response,
  requestId: string,
  secrets: ReadonlySet<string> = new Set(),
): Promise<ProviderErrorArchive> {
  if (response.ok || !/^[0-9a-f-]{36}$/i.test(requestId)) return {};
  const path = join(process.cwd(), ".runtime", "provider-errors", `${requestId}-${response.status}.txt`);
  try {
    const directory = dirname(path);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    const clone = response.clone();
    if (!clone.body) return {};
    const handle = await open(path, "wx", 0o600);
    try {
      await handle.chmod(0o600);
      for await (const chunk of redactProviderErrorStream(clone.body, secrets)) {
        await handle.writeFile(chunk);
      }
    } finally {
      await handle.close();
    }
    await chmod(path, 0o600);
    return {
      errorBodyPath: relative(process.cwd(), path),
      errorBodyBytes: (await stat(path)).size,
    };
  } catch {
    await rm(path, { force: true }).catch(() => {});
    return {};
  }
}
