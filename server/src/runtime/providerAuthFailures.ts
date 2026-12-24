// Провайдеры, у которых не обновился OAuth-токен. Pi считает такого провайдера
// «настроенным» (запись в auth.json есть), поэтому приложение показывало
// «Подключён», а роли отвечали «OAuth refresh failed». Владелец 20.11.2026.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Файл, чтобы «истёк» переживал перезапуск сервера.
const FILE = process.env.TASKFLOW_PROVIDER_AUTH_FAILURES
  ?? path.join(os.homedir(), ".local", "state", "taskflow", "provider-auth-failures.json");

function load(): Map<string, string> {
  try {
    return new Map(Object.entries(JSON.parse(fs.readFileSync(FILE, "utf8")) as Record<string, string>));
  } catch {
    return new Map();
  }
}

function save(map: Map<string, string>): void {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(Object.fromEntries(map)));
  } catch {
    // без файла статус живёт до перезапуска
  }
}

const failed = load();

const PATTERN = /OAuth refresh failed for ([\w.-]+)/i;

/** Если текст ошибки — сбой обновления токена, запомнить провайдера. */
export function noteProviderAuthFailure(message: string): string | null {
  const provider = PATTERN.exec(message)?.[1]?.toLowerCase() ?? null;
  if (provider && !failed.has(provider)) {
    console.warn(`provider-auth: ${provider} — токен не обновился, статус «истёк» до нового входа`);
  }
  if (provider) { failed.set(provider, new Date().toISOString()); save(failed); }
  return provider;
}

export function hasProviderAuthFailure(provider: string): boolean {
  return failed.has(provider.toLowerCase());
}

/** Новый вход прошёл — провайдер снова рабочий. */
export function clearProviderAuthFailure(provider: string): void {
  failed.delete(provider.toLowerCase());
  save(failed);
}

export function _resetProviderAuthFailuresForTests(): void {
  failed.clear();
  save(failed);
}
