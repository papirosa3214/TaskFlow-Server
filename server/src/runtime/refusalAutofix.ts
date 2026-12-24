/**
 * Автоисправление повторных ошибок роли (владелец 09.12.2026).
 *
 * Правило владельца: «на второй раз он сам доделывал за тебя, исправлял твою
 * ошибку». Поэтому отказ — не тупик: сервер запоминает ситуацию хода и, когда
 * та же ошибка приходит второй раз, выполняет работу сам.
 *
 * Что здесь есть:
 *  - журнал ошибок по (роль, чат/задача): сигнатура и счётчик повторов;
 *  - накопленные одиночные чтения хода — из них собирается скрипт-пачка;
 *  - снятие полей со значением null/undefined: их присылают вместо «не
 *    передавать поле», и проверка схемы падает с «expected string».
 */
import fs from "node:fs";
import path from "node:path";

export interface MistakeKey {
  role: string;
  /** чат или задача: счёт отдельный, чтобы один чат не влиял на другой */
  scope: string;
}

interface MistakeRecord {
  count: number;
  /** когда ошиблись в последний раз — старые записи не должны жить вечно */
  at: number;
}

/** Через сколько запись ошибки считается забытой. */
const MISTAKE_TTL_MS = 30 * 60 * 1000;
/** Сколько одиночных чтений помним для сборки пачки. */
const REMEMBERED_READS = 8;

const mistakes = new Map<string, MistakeRecord>();
const rememberedReads = new Map<string, string[]>();

const keyOf = (key: MistakeKey, signature: string) => `${key.role}\u0000${key.scope}\u0000${signature}`;
const scopeKey = (key: MistakeKey) => `${key.role}\u0000${key.scope}`;

/**
 * Записать ошибку и получить её номер: 1 — первая, 2 — повтор.
 * Номер нужен, чтобы решать, когда уже пора исправлять за роль.
 */
export function recordMistake(key: MistakeKey, signature: string): number {
  const now = Date.now();
  const id = keyOf(key, signature);
  const record = mistakes.get(id);
  const count = record && now - record.at < MISTAKE_TTL_MS ? record.count + 1 : 1;
  mistakes.set(id, { count, at: now });
  for (const [stored, value] of mistakes) {
    if (now - value.at > MISTAKE_TTL_MS) mistakes.delete(stored);
  }
  return count;
}

/** Сколько раз эта ошибка уже случалась в этом ходе (без записи). */
export function mistakeCount(key: MistakeKey, signature: string): number {
  const record = mistakes.get(keyOf(key, signature));
  return record && Date.now() - record.at < MISTAKE_TTL_MS ? record.count : 0;
}

/** Запомнить одиночное чтение хода — из них собирается пачка. */
export function rememberRead(key: MistakeKey, command: string): void {
  const id = scopeKey(key);
  const list = rememberedReads.get(id) ?? [];
  const text = command.trim();
  if (!text || list.includes(text)) return;
  list.push(text);
  while (list.length > REMEMBERED_READS) list.shift();
  rememberedReads.set(id, list);
}

/** Что роль читала по одному в этом ходе. */
export function rememberedReadList(key: MistakeKey): string[] {
  return [...(rememberedReads.get(scopeKey(key)) ?? [])];
}

/** Забыть чтения: пачку собрали, дальше счёт начинается заново. */
export function forgetReads(key: MistakeKey): void {
  rememberedReads.delete(scopeKey(key));
}

const BATCH_DIR = process.env.TASKFLOW_CHAIN_DIR || "/tmp/taskflow-chain";

/**
 * Собрать скрипт-пачку из накопленных чтений и текущего.
 *
 * Возвращает путь к скрипту либо null, если собирать нечего. Скрипт
 * печатает заголовок перед каждым чтением: по выводу видно, откуда строка.
 */
export function writeReadBatch(commands: string[]): string | null {
  const list = commands.map((command) => command.trim()).filter(Boolean);
  if (list.length < 2) return null;
  fs.mkdirSync(BATCH_DIR, { recursive: true, mode: 0o700 });
  const body = list
    .map((command, index) => `printf '\\n=== %d: %s\\n' ${index + 1} ${JSON.stringify(command)}\n${command}`)
    .join("\n");
  const file = path.join(BATCH_DIR, `read-batch-${Date.now()}.sh`);
  fs.writeFileSync(file, `#!/usr/bin/env bash\nset -uo pipefail\n${body}\n`, { mode: 0o700 });
  return file;
}

/**
 * Убрать поля со значением null/undefined.
 *
 * Роль присылает `action: null` вместо того, чтобы не передавать поле, и схема
 * отвечает «expected string». Поле с null — это «не задано», его надо выкинуть,
 * а не менять на пустую строку: пустая строка проходит схему, но ломает смысл.
 */
export function dropNullArguments(args: Record<string, unknown>): {
  args: Record<string, unknown>;
  dropped: string[];
} {
  const dropped: string[] = [];
  const clean: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(args)) {
    if (value === null || value === undefined) {
      dropped.push(name);
      continue;
    }
    clean[name] = value;
  }
  return { args: clean, dropped };
}
