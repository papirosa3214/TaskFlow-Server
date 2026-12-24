import { execFile } from "node:child_process";
import { open, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { Type } from "typebox";
import type { Tool } from "./universalTaskflow.js";
import { safeReviewDiagnostic } from "./chatReviewDiagnostics.js";

type CommandOptions = { signal?: AbortSignal; timeout?: number; maxBuffer?: number };
type Run = (file: string, args: string[], options?: CommandOptions) => Promise<string>;
type Deps = { run?: Run; home?: string };

const STOP = Symbol("stop-scan");
const unitPattern = /^[a-zA-Z0-9_.@-]+$/u;
const markerPattern = /^\[[A-Za-z0-9_.-]+\]$/u;
const timeFilter = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?(?:Z|[+-]\d{2}:?\d{2})?$/u;
const fieldPathPattern = /^[A-Za-z0-9_$-]{1,60}(?:\.[A-Za-z0-9_$-]{1,60}){0,4}$/u;
const errorKeyPattern = /(?:error|message|body|text|detail|reason|summary)/iu;

function defaultRun(file: string, args: string[], options: CommandOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, {
      signal: options.signal,
      timeout: options.timeout ?? 6000,
      maxBuffer: options.maxBuffer ?? 2 * 1024 * 1024,
      encoding: "utf8",
      env: { ...process.env, SYSTEMD_COLORS: "0", SYSTEMD_PAGER: "" },
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}

function cleanError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return safeReviewDiagnostic(message) ?? "команда не выполнена";
}

function parseDate(raw: string): number | undefined {
  let value = raw.trim().replace(" ", "T");
  if (!/^\d{4}-\d{2}-\d{2}/u.test(value)) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/u.test(value)) value += "T00:00:00Z";
  else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/u.test(value)) value += ":00Z";
  else if (!/(?:Z|[+-]\d{2}:?\d{2})$/u.test(value)) value += "Z";
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function requireBound(raw: string, label: string): number {
  if (typeof raw !== "string" || raw.length > 40 || !timeFilter.test(raw.trim())) {
    throw Error(label + ": ожидается ISO-время, например 2026-12-18T19:30:00Z.");
  }
  const value = parseDate(raw);
  if (value === undefined) throw Error(label + ": некорректная дата.");
  return value;
}

function parseJsonObject(body: string): Record<string, unknown> | undefined {
  const trimmed = body.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function jsonAfterRecord(line: string, marker: string): Record<string, unknown> | undefined {
  const trimmed = line.trim();
  const at = trimmed.lastIndexOf(marker);
  if (at < 0) return undefined;
  const after = trimmed.slice(at + marker.length).trim();
  if (after) {
    const parsed = parseJsonObject(after);
    if (parsed) return parsed;
  }
  const before = trimmed.slice(0, at);
  const start = before.indexOf("{");
  return start >= 0 ? parseJsonObject(before.slice(start)) : undefined;
}

function timestampInJson(record: Record<string, unknown>): number | undefined {
  return typeof record.timestamp === "string" ? parseDate(record.timestamp) : undefined;
}

function timestampInLine(line: string): number | undefined {
  const markerAt = line.indexOf("[provider-diagnostics]");
  if (markerAt >= 0) {
    const after = parseJsonObject(line.slice(markerAt + "[provider-diagnostics]".length));
    const fromRecord = after ? timestampInJson(after) : undefined;
    if (fromRecord !== undefined) return fromRecord;
  }
  const matches = [...line.slice(0, 1200).matchAll(/(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/gu)].slice(0, 4);
  for (const match of matches) {
    const time = parseDate(match[1]);
    if (time !== undefined) return time;
  }
  return undefined;
}

function sanitizePlain(text: string): string {
  return (safeReviewDiagnostic(text, false) ?? "").slice(0, 500);
}

function normalizeInputFilter(raw: string): string {
  return raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, "").slice(0, 600);
}

function nestedLookup(record: Record<string, unknown>, key: string): unknown {
  const normalized = key.startsWith(".") ? key.slice(1) : key;
  if (!normalized) return undefined;
  let current: unknown = record;
  for (const segment of normalized.split(".")) {
    if (!/^[A-Za-z0-9_$-]{1,60}$/u.test(segment)) return undefined;
    if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function whereMatches(record: Record<string, unknown>, where: Record<string, unknown>): boolean {
  for (const [key, expected] of Object.entries(where)) {
    const actual = nestedLookup(record, key);
    if (typeof expected === "string") {
      if (typeof actual !== "string" || !actual.includes(expected.slice(0, 200))) return false;
    } else if (actual !== expected) return false;
  }
  return true;
}

function cleanErrorMessage(value: string): string {
  return value
    .replace(/<(?:style|script|svg)\b[^>]*>[\s\S]*?<\/(?:style|script|svg)>/giu, " ")
    .replace(/<[^>]+>/gu, " ")
    .replace(/&(?:nbsp|amp|lt|gt|quot|#39);/giu, entity => ({
      "&nbsp;": " ", "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": "\"", "&#39;": "'",
    } as Record<string, string>)[entity.toLowerCase()] ?? " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function shortenedValue(key: string, value: unknown): string | number | boolean | null | undefined {
  const leaf = key.split(".").at(-1) ?? key;
  const errorLike = errorKeyPattern.test(leaf);
  if (typeof value === "string") {
    if (errorLike) {
      const cleaned = safeReviewDiagnostic(cleanErrorMessage(value), true);
      return cleaned === undefined ? undefined : cleaned.slice(0, 320);
    }
    return sanitizePlain(value.slice(0, 300));
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (errorLike) {
    try {
      const cleaned = safeReviewDiagnostic(JSON.stringify(value).slice(0, 8000), true);
      return cleaned === undefined ? undefined : cleaned.slice(0, 320);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function formatStructured(record: Record<string, unknown>, fields?: string[]): Record<string, unknown> | undefined {
  const selected: Record<string, unknown> = {};
  if (fields?.length) {
    for (const key of fields) {
      const short = shortenedValue(key, nestedLookup(record, key));
      if (short === undefined) continue;
      selected[key] = short;
      if (Object.keys(selected).length >= 24) break;
    }
    return Object.keys(selected).length ? selected : undefined;
  }
  for (const [key, value] of Object.entries(record)) {
    const short = shortenedValue(key, value);
    if (short === undefined) continue;
    selected[key] = short;
    if (Object.keys(selected).length >= 20) break;
  }
  return Object.keys(selected).length ? selected : undefined;
}

function pathInside(base: string, target: string): boolean {
  return target === base || target.startsWith(base + path.sep);
}

function splitLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function assistantLogsTool(deps: Deps = {}): Tool {
  const run = deps.run ?? defaultRun;
  const home = deps.home ?? homedir();

  async function getFile(raw: string): Promise<{ file: string; real: string }> {
    const base = await realpath(home).catch(() => path.resolve(home));
    const expanded = raw.startsWith("~/") ? path.join(base, raw.slice(2)) : raw;
    const abs = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(base, expanded);
    if (!pathInside(base, abs)) throw Error("Путь должен находиться внутри домашней папки.");
    const real = await realpath(abs).catch(() => null);
    if (!real) throw Error("Файл лога не найден.");
    if (!pathInside(base, real)) throw Error("Путь выходит за пределы домашней папки.");
    const info = await stat(real);
    if (!info.isFile()) throw Error("Это не файл.");
    return { file: abs, real };
  }

  return {
    name: "taskflow_logs",
    description: "Read-only поиск по логам TaskFlow и сервисов без оболочки. Источник: path (файл, напр. ~/Проекты/New-Todoist-live/server/dev-server.log) ИЛИ unit+manager (journalctl --user/--system, напр. taskflow-voice-agent). Фильтры: since/until (ISO UTC, окно), contains (подстрока), regex (без флагов), json_after (маркер рядом с JSON, напр. '[provider-diagnostics]' до или после JSON; без него JSON должен занимать всю строку), where (поля JSON: строки — вхождение подстроки, числа/булевы — точно), fields (какие поля JSON вывести), limit — последние совпадения (1..20, по умолчанию 5). Файлы читаются с конца с ограничением 16 МиБ/4с, журнал — последние 200 строк; поскольку файл читается с конца, since или contains сильно сужают поиск. Секреты и URL маскируются.",
    parameters: Type.Object({
      path: Type.Optional(Type.String({ maxLength: 500 })),
      unit: Type.Optional(Type.String({ maxLength: 200 })),
      manager: Type.Optional(Type.Union([Type.Literal("user"), Type.Literal("system")])),
      since: Type.Optional(Type.String({ maxLength: 40 })),
      until: Type.Optional(Type.String({ maxLength: 40 })),
      contains: Type.Optional(Type.String({ maxLength: 200 })),
      regex: Type.Optional(Type.String({ maxLength: 200 })),
      json_after: Type.Optional(Type.String({ maxLength: 60 })),
      where: Type.Optional(Type.Record(
        Type.String({ maxLength: 100 }),
        Type.Union([Type.String({ maxLength: 200 }), Type.Number(), Type.Boolean()]),
      )),
      fields: Type.Optional(Type.Array(Type.String({ maxLength: 100 }), { maxItems: 20 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
    }, { additionalProperties: false }),
    async execute(_id, args, signal) {
      signal?.throwIfAborted();
      try {
        const hasPath = typeof args.path === "string";
        const hasUnit = typeof args.unit === "string";
        if (hasPath === hasUnit) throw Error("Укажи ровно одно: path или unit.");
        const manager = args.manager ?? "user";
        if (manager !== "user" && manager !== "system") throw Error("manager: user или system.");
        if (hasUnit) {
          if (!unitPattern.test(args.unit as string) || (args.unit as string).startsWith("-")) throw Error("Некорректное имя unit.");
          if (args.manager === undefined) throw Error("Для unit укажи manager: user или system.");
        }
        const since = args.since !== undefined ? requireBound(args.since, "since") : undefined;
        const until = args.until !== undefined ? requireBound(args.until, "until") : undefined;
        if (since !== undefined && until !== undefined && until <= since) throw Error("until должен быть позже since.");
        const contains = args.contains !== undefined ? normalizeInputFilter(args.contains) : undefined;
        let regex: RegExp | undefined;
        if (args.regex !== undefined) {
          if (args.regex.length > 200) throw Error("regex — до 200 символов.");
          try { regex = new RegExp(args.regex, "u"); }
          catch { throw Error("Некорректная регулярка regex."); }
        }
        const marker = args.json_after;
        if (marker !== undefined && !markerPattern.test(marker)) throw Error("json_after должен быть маркером вида '[provider-diagnostics]'.");
        if (args.fields !== undefined) {
          if (!Array.isArray(args.fields) || args.fields.length < 1 || args.fields.length > 20) throw Error("fields — от 1 до 20 имён.");
          for (const key of args.fields) if (!fieldPathPattern.test(key)) throw Error("Некорректное поле: " + key);
        }
        if (args.where !== undefined) {
          const entries = Object.entries(args.where);
          if (!entries.length || entries.length > 10) throw Error("where — от 1 до 10 условий.");
          for (const [key, value] of entries) {
            if (!fieldPathPattern.test(key)) throw Error("Некорректный ключ where: " + key);
            if (value === null || typeof value === "object") throw Error("Значения where — только строки, числа, булевы.");
          }
        }
        const needsJson = marker !== undefined || args.fields !== undefined || args.where !== undefined;
        const limit = Math.min(args.limit ?? 5, 20);
        const deadline = Date.now() + 4000;

        const evaluate = (line: string): Record<string, unknown> | typeof STOP | undefined => {
          const rawTs = timestampInLine(line);
          if (since !== undefined && rawTs !== undefined && rawTs < since) return STOP;
          if (until !== undefined && rawTs !== undefined && rawTs >= until) return undefined;
          if (contains !== undefined && !line.includes(contains)) return undefined;
          if (regex !== undefined && !regex.test(line)) return undefined;
          let record: Record<string, unknown> | undefined;
          if (needsJson) {
            record = marker !== undefined ? jsonAfterRecord(line, marker) : parseJsonObject(line);
            if (!record) return undefined;
            if (args.where !== undefined && !whereMatches(record, args.where)) return undefined;
          }
          if (since !== undefined && rawTs === undefined) return undefined;
          if (until !== undefined && rawTs === undefined) return undefined;
          let ts = rawTs;
          if (record) {
            const recordTs = timestampInJson(record);
            if (recordTs !== undefined) {
              ts = recordTs;
              if (since !== undefined && recordTs < since) return STOP;
              if (until !== undefined && recordTs >= until) return undefined;
            }
          }
          const stamp = ts !== undefined ? new Date(ts).toISOString() : null;
          if (record) {
            const selected = formatStructured(record, args.fields);
            if (!selected) return undefined;
            return { timestamp: stamp, selected_fields: selected };
          }
          return { timestamp: stamp, text: sanitizePlain(line) };
        };

        if (hasUnit) {
          const command: string[] = ["--no-pager", "-o", "cat", "-n", "200"];
          if (since !== undefined) command.push("--since", new Date(since).toISOString());
          if (until !== undefined) command.push("--until", new Date(until).toISOString());
          command.push(manager === "user" ? "--user" : "--system", "-u", args.unit as string);
          let output: string;
          try {
            output = await run("/usr/bin/journalctl", command, { signal, timeout: 5000, maxBuffer: 2 * 1024 * 1024 });
          } catch (error) {
            throw Error("journalctl: " + cleanError(error));
          }
          const found: Array<Record<string, unknown>> = [];
          for (const line of output.split("\n").filter(Boolean)) {
            const evaluated = evaluate(line);
            if (evaluated === STOP) break;
            if (evaluated) found.push(evaluated);
          }
          const truncated = found.length > limit;
          return {
            content: [{
              type: "text",
              text: JSON.stringify({ unit: args.unit, manager, matches: found.slice(-limit), ...(truncated ? { truncated: true } : {}) }),
            }],
          };
        }

        const file = await getFile(args.path as string);
        const info = await stat(file.real);
        if (info.size > 2 * 1024 * 1024 * 1024) throw Error("Файл лога слишком большой (больше 2 ГиБ).");
        const handle = await open(file.real, "r");
        try {
          const chunkSize = 64 * 1024;
          const scanCap = 16 * 1024 * 1024;
          let offset = info.size;
          let carry = Buffer.alloc(0);
          let scanned = 0;
          let limited: "time" | "size" | undefined;
          const found: Array<Record<string, unknown>> = [];
          let stop = false;

          while (offset > 0 && !stop) {
            if (Date.now() > deadline) { limited = "time"; break; }
            if (scanned >= scanCap) { limited = "size"; break; }
            signal?.throwIfAborted();
            const length = Math.min(chunkSize, offset);
            offset -= length;
            const buffer = Buffer.alloc(length);
            const { bytesRead } = await handle.read(buffer, 0, length, offset);
            if (bytesRead !== length) throw Error("Не удалось прочитать фрагмент лога.");
            scanned += bytesRead;
            const combined = Buffer.concat([buffer, carry]);
            let completeLines: string[];
            if (offset > 0) {
              const newline = combined.indexOf(0x0a);
              if (newline < 0) {
                carry = combined;
                continue;
              }
              carry = combined.subarray(0, newline + 1);
              completeLines = splitLines(combined.subarray(newline + 1).toString("utf8"));
            } else {
              completeLines = splitLines(combined.toString("utf8"));
              carry = Buffer.alloc(0);
            }
            for (let index = completeLines.length - 1; index >= 0; index--) {
              const evaluated = evaluate(completeLines[index]);
              if (evaluated === STOP) { stop = true; break; }
              if (!evaluated) continue;
              found.push(evaluated);
              if (found.length > limit) { stop = true; break; }
            }
          }

          if (limited === "size" && found.length < limit) {
            if (!found.length) throw Error("Просмотрены последние 16 МиБ лога — совпадений нет; сузь поиск через since или contains.");
          }
          if (limited === "time" && found.length < limit) {
            if (!found.length) throw Error("Поиск остановлен по таймауту 4с — совпадений нет; сузь окно since или contains.");
          }
          const truncated = found.length > limit;
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                file: file.file,
                matches: found.slice(0, limit).reverse(),
                ...(truncated ? { truncated: true } : {}),
                ...(limited && found.length < limit ? { scan_limited: limited } : {}),
              }),
            }],
          };
        } finally {
          await handle.close();
        }
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        throw Error(cleanError(error));
      }
    },
  };
}
