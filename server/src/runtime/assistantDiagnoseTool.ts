import { execFile } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { Type } from "typebox";
import type { Tool } from "./universalTaskflow.js";
import { safeReviewDiagnostic } from "./chatReviewDiagnostics.js";

type CommandOptions = { signal?: AbortSignal; timeout?: number; maxBuffer?: number };
type Run = (file: string, args: string[], options?: CommandOptions) => Promise<string>;
type Probe = (url: string, init: RequestInit) => Promise<Response>;

type Deps = {
  run?: Run;
  request?: Probe;
  home?: string;
};

const actions = ["services", "env", "http", "ports", "sqlite"] as const;
const authModes = ["none", "bearer", "query", "x-goog-api-key", "livekit"] as const;
const methods = ["GET", "HEAD", "POST"] as const;
const unitPattern = /^[a-zA-Z0-9_.@-]+\.service$/u;
const keyPattern = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const safeValueKey = /(?:URL|URI|HOST|HOSTNAME|PORT|MODEL|MODELS|ENDPOINT|REGION|PROVIDER|VERSION|MODE|ENABLED|AGENT_NAME|CHAT_ID)$/iu;
const secretValueKey = /(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|PRIVATE)/iu;
const allowedRemoteHosts = new Set(["generativelanguage.googleapis.com", "livekit.cloud"]);

function defaultRun(file: string, args: string[], options: CommandOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, {
      signal: options.signal,
      timeout: options.timeout ?? 6000,
      maxBuffer: options.maxBuffer ?? 512 * 1024,
      encoding: "utf8",
      env: { ...process.env, SYSTEMD_COLORS: "0", SYSTEMD_PAGER: "" },
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}

function cleanError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return safeReviewDiagnostic(message) ?? "команда не выполнена";
}

function parseEnv(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const raw of text.replace(/^\uFEFF/u, "").split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/u.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if (value.startsWith("\"") && value.endsWith("\"") && value.length >= 2) {
      value = value.slice(1, -1).replace(/\\(["\\])/gu, "$1");
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/u, "").trim();
    }
    values.set(match[1], value);
  }
  return values;
}

function safeEnvValue(key: string, value: string, showValues: boolean): string | undefined {
  if (!showValues || !safeValueKey.test(key) || secretValueKey.test(key)) return undefined;
  if (!/^[a-z][a-z0-9+.-]*:\/\//iu.test(value)) {
    return value.replace(/[\x00-\x1f\x7f]/gu, " ").slice(0, 200);
  }
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString().slice(0, 200);
  } catch {
    return undefined;
  }
}

function parseSockets(raw: string) {
  const rows: Array<{ address: string; port: number; processes: Array<{ name: string; pid: number }> }> = [];
  for (const line of raw.split("\n")) {
    const fields = line.trim().split(/\s+/u);
    if (fields.length < 5 || fields[0] !== "LISTEN") continue;
    const local = fields[3];
    const match = /^(.+):(\d+)$/u.exec(local);
    if (!match) continue;
    const address = match[1].replace(/^\[|\]$/gu, "");
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const processes: Array<{ name: string; pid: number }> = [];
    for (const item of line.matchAll(/\("([^"]+)",pid=(\d+),fd=\d+\)/gu)) {
      processes.push({ name: item[1], pid: Number(item[2]) });
    }
    rows.push({ address, port, processes });
  }
  return rows;
}

function validateSql(query: string): string {
  const trimmed = query.trim();
  if (!trimmed || trimmed.length > 2000) throw Error("SQL-запрос должен быть от 1 до 2000 символов.");
  const sql = trimmed.replace(/;\s*$/u, "");
  if (sql.includes(";")) throw Error("Разрешён только один SQL-запрос.");
  if (!/^(?:SELECT|WITH|PRAGMA\s+(?:table_info|table_xinfo|index_list|index_info|foreign_key_list|table_list)\s*\()/iu.test(sql))
    throw Error("Разрешены только read-only SELECT/WITH и справочные PRAGMA.");
  if (/\b(?:ATTACH|DETACH|VACUUM|LOAD_EXTENSION|INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|REINDEX|ANALYZE)\b/iu.test(sql))
    throw Error("Запрос изменяет базу или загружает расширение — запрещено.");
  return sql;
}

function inside(base: string, target: string): boolean {
  return target === base || target.startsWith(base + path.sep);
}

export function assistantDiagnoseTool(deps: Deps = {}): Tool {
  const run = deps.run ?? defaultRun;
  const request = deps.request ?? fetch;
  const home = deps.home ?? homedir();

  async function homePath(raw: unknown, maxLength = 500): Promise<{abs: string; base: string; real: string | null}> {
    if (typeof raw !== "string" || !raw || raw.length > maxLength) throw Error("Укажи корректный путь к файлу.");
    const base = await realpath(home).catch(() => path.resolve(home));
    const expanded = raw.startsWith("~/") ? path.join(base, raw.slice(2)) : raw;
    const abs = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(base, expanded);
    if (!inside(base, abs)) throw Error("Путь должен находиться внутри домашней папки.");
    const real = await realpath(abs).catch(() => null);
    if (real && !inside(base, real)) throw Error("Путь выходит за пределы домашней папки.");
    return { abs, base, real };
  }

  async function readEnvFile(raw: string): Promise<{ file: string; exists: boolean; values: Map<string, string> }> {
    const { abs, real } = await homePath(raw);
    if (!real) return { file: abs, exists: false, values: new Map() };
    const info = await stat(real);
    if (!info.isFile()) throw Error("Это не файл: " + abs);
    if (info.size > 512 * 1024) throw Error("Файл окружения больше 512 КиБ.");
    return { file: abs, exists: true, values: parseEnv(await readFile(real, "utf8")) };
  }

  async function serviceRows(units: string[], manager: "user" | "system", signal?: AbortSignal) {
    const scope = manager === "user" ? ["--user"] : [];
    let names = units;
    let truncated = false;
    if (!names.length) {
      const raw = await run("/usr/bin/systemctl", [...scope, "list-unit-files", "--type=service", "--plain", "--no-legend"], { signal });
      names = raw.split("\n").map(line => line.trim().split(/\s+/u)[0]).filter(name => unitPattern.test(name));
      if (names.length > 64) { names = names.slice(0, 64); truncated = true; }
      if (!names.length) return { services: [], truncated };
    }
    const rows: Array<Record<string, unknown>> = [];
    for (let index = 0; index < names.length; index += 48) {
      const batch = names.slice(index, index + 48);
      const raw = await run("/usr/bin/systemctl", [
        ...scope, "show", "--no-pager",
        "--property=Id,LoadState,ActiveState,SubState,UnitFileState,MainPID,WorkingDirectory",
        "--", ...batch,
      ], { signal });
      for (const block of raw.trim().split(/\n\s*\n/u)) {
        const fields = new Map(block.split("\n").map(line => {
          const at = line.indexOf("=");
          return [line.slice(0, at), line.slice(at + 1)] as const;
        }));
        const unit = fields.get("Id");
        if (!unit) continue;
        const cwd = fields.get("WorkingDirectory");
        rows.push({
          unit,
          load: fields.get("LoadState") ?? "unknown",
          active: fields.get("ActiveState") ?? "unknown",
          sub: fields.get("SubState") ?? "unknown",
          enabled: fields.get("UnitFileState") ?? null,
          pid: Number(fields.get("MainPID")) || 0,
          ...(cwd ? { cwd } : {}),
        });
      }
    }
    return { services: rows, truncated };
  }

  async function httpProbe(args: {
    url?: string; method?: string; body?: string; auth?: string; auth_file?: string;
    auth_key?: string; auth_param?: string;
  }, signal?: AbortSignal) {
    if (typeof args.url !== "string" || !args.url || args.url.length > 1000) throw Error("Укажи url для локальной или разрешённой внешней проверки.");
    const url = new URL(args.url);
    if (url.username || url.password) throw Error("Не передавай логин и пароль в URL.");
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
    const loopback = hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
    const remoteAllowed = allowedRemoteHosts.has(hostname) || hostname.endsWith(".livekit.cloud");
    if (!loopback && !remoteAllowed) throw Error("Хост не входит в разрешённый список диагностических HTTP-проверок.");
    if (!loopback && url.protocol !== "https:") throw Error("Внешние проверки разрешены только по HTTPS.");
    if (url.protocol !== "http:" && url.protocol !== "https:") throw Error("Поддерживаются только http/https.");
    const method = args.method ?? "GET";
    if (!methods.includes(method as typeof methods[number])) throw Error("Метод HTTP: GET, HEAD или POST.");
    const mode = args.auth ?? "none";
    if (!authModes.includes(mode as typeof authModes[number])) throw Error("Неизвестный режим авторизации.");
    const headers: Record<string, string> = {};
    if (mode !== "none") {
      const file = await readEnvFile(args.auth_file ?? "");
      if (!file.exists) throw Error("Файл авторизации не найден.");
      if (mode === "livekit") {
        const apiKey = file.values.get("LIVEKIT_API_KEY");
        const apiSecret = file.values.get("LIVEKIT_API_SECRET");
        if (!apiKey || !apiSecret) throw Error("В файле нет LIVEKIT_API_KEY/LIVEKIT_API_SECRET.");
        const { AccessToken } = await import("livekit-server-sdk");
        const token = new AccessToken(apiKey, apiSecret, { identity: "taskflow-diagnose", ttl: 60 });
        token.addGrant({ roomList: true });
        headers.Authorization = "Bearer " + await token.toJwt();
      } else {
        if (typeof args.auth_key !== "string" || !keyPattern.test(args.auth_key)) throw Error("Укажи auth_key — имя ключа в файле.");
        const secret = file.values.get(args.auth_key);
        if (!secret) throw Error("Ключ " + args.auth_key + " отсутствует или пуст.");
        if (mode === "bearer") headers.Authorization = "Bearer " + secret;
        else if (mode === "x-goog-api-key") headers["x-goog-api-key"] = secret;
        else {
          const param = args.auth_param ?? "key";
          if (!/^[A-Za-z0-9_.-]{1,40}$/u.test(param)) throw Error("Некорректное имя query-параметра.");
          url.searchParams.set(param, secret);
        }
      }
    }
    const init: RequestInit = { method, redirect: "manual", headers };
    if (method === "POST") {
      if (typeof args.body === "string" && args.body.length > 2000) throw Error("Тело запроса — до 2000 символов.");
      if (args.body) {
        try { JSON.parse(args.body); } catch { throw Error("body для POST должен быть JSON."); }
        headers["content-type"] = "application/json";
        init.body = args.body;
      }
    } else if (args.body !== undefined) throw Error("body допустим только для POST.");
    const timeout = AbortSignal.timeout(6000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    init.signal = combined;
    let response: Response;
    try {
      response = await request(url.toString(), init);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      return { status: "unreachable", reason: cleanError(error) };
    }
    const text = await response.text().catch(() => "");
    return {
      status: response.status,
      ok: response.ok,
      content_type: response.headers.get("content-type") ?? null,
      body: safeReviewDiagnostic(text.slice(0, 4000), true)?.slice(0, 1000) ?? "",
    };
  }

  return {
    name: "taskflow_diagnose",
    description: "Read-only диагностика сервера .110 без оболочки. services — состояние systemd-сервисов (units или pattern, manager user/system). env — проверить .env-файлы (files, keys, show_values): вернёт наличие, длину и только безопасные значения URL/HOST/PORT/MODEL и т.п., секреты не выводит. http — GET/HEAD/POST к localhost или разрешённым внешним API (generativelanguage.googleapis.com, *.livekit.cloud); авторизация из файла через auth=bearer|query|x-goog-api-key|livekit, auth_file, auth_key, auth_param. ports — слушающие TCP-порты и процессы (pid, port). sqlite — один read-only SELECT/WITH/справочный PRAGMA к .db-файлу (path, query, limit).",
    parameters: Type.Object({
      action: Type.Union(actions.map(action => Type.Literal(action))),
      manager: Type.Optional(Type.Union([Type.Literal("user"), Type.Literal("system")])),
      units: Type.Optional(Type.Array(Type.String({ maxLength: 200 }), { maxItems: 20 })),
      pattern: Type.Optional(Type.String({ maxLength: 120 })),
      files: Type.Optional(Type.Array(Type.String({ maxLength: 500 }), { minItems: 1, maxItems: 8 })),
      keys: Type.Optional(Type.Array(Type.String({ maxLength: 100 }), { maxItems: 40 })),
      show_values: Type.Optional(Type.Boolean()),
      url: Type.Optional(Type.String({ maxLength: 1000 })),
      method: Type.Optional(Type.Union(methods.map(method => Type.Literal(method)))),
      body: Type.Optional(Type.String({ maxLength: 2000 })),
      auth: Type.Optional(Type.Union(authModes.map(mode => Type.Literal(mode)))),
      auth_file: Type.Optional(Type.String({ maxLength: 500 })),
      auth_key: Type.Optional(Type.String({ maxLength: 100 })),
      auth_param: Type.Optional(Type.String({ maxLength: 40 })),
      pid: Type.Optional(Type.Integer({ minimum: 1 })),
      port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535 })),
      path: Type.Optional(Type.String({ maxLength: 500 })),
      query: Type.Optional(Type.String({ maxLength: 2000 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
    }, { additionalProperties: false }),
    async execute(_id, args, signal) {
      signal?.throwIfAborted();
      let result: unknown;
      try {
        switch (args.action) {
          case "services": {
            const manager = args.manager ?? "user";
            if (manager !== "user" && manager !== "system") throw Error("manager: user или system.");
            let names: string[] = [];
            if (args.units !== undefined) {
              if (!Array.isArray(args.units) || args.units.length < 1 || args.units.length > 20) throw Error("units — от 1 до 20 сервисов.");
              for (const unit of args.units) {
                if (typeof unit !== "string" || !unitPattern.test(unit) || unit.startsWith("-")) throw Error("Некорректное имя сервиса: " + String(unit));
              }
              names = args.units;
            } else if (args.pattern !== undefined) {
              if (typeof args.pattern !== "string" || args.pattern.length > 120) throw Error("pattern — регулярка до 120 символов.");
              let regex: RegExp;
              try { regex = new RegExp(args.pattern, "iu"); } catch { throw Error("Некорректная регулярка pattern."); }
              const listed = await serviceRows([], manager, signal);
              names = (listed.services as Array<{ unit?: string }>).map(row => String(row.unit ?? "")).filter(unit => unitPattern.test(unit) && regex.test(unit));
              if (names.length > 40) names = names.slice(0, 40);
              result = await serviceRows(names, manager, signal);
              break;
            }
            result = await serviceRows(names, manager, signal);
            break;
          }
          case "env": {
            if (!Array.isArray(args.files) || args.files.length < 1 || args.files.length > 8) throw Error("files — от 1 до 8 .env-файлов.");
            const wanted = args.keys;
            if (wanted !== undefined) {
              if (!Array.isArray(wanted) || wanted.length < 1 || wanted.length > 40) throw Error("keys — от 1 до 40 имён.");
              for (const key of wanted) if (typeof key !== "string" || !keyPattern.test(key)) throw Error("Некорректное имя ключа: " + String(key));
            }
            const showValues = args.show_values !== false;
            const files: Array<Record<string, unknown>> = [];
            for (const raw of args.files) {
              const file = await readEnvFile(raw);
              if (!file.exists) {
                files.push({ file: file.file, exists: false, keys: {} });
                continue;
              }
              const names = wanted ?? [...file.values.keys()].sort().slice(0, 80);
              const keys: Record<string, unknown> = {};
              for (const key of names) {
                const value = file.values.get(key);
                if (value === undefined) { keys[key] = { present: false }; continue; }
                const safe = safeEnvValue(key, value, showValues);
                keys[key] = { present: true, length: value.length, ...(safe !== undefined ? { value: safe } : { value: "[скрыто]" }) };
              }
              files.push({ file: file.file, exists: true, keys });
            }
            result = { files };
            break;
          }
          case "http":
            result = await httpProbe(args, signal);
            break;
          case "ports": {
            const raw = await run("/usr/bin/ss", ["-H", "-ltnp"], { signal });
            let rows = parseSockets(raw);
            if (args.pid !== undefined) rows = rows.filter(row => row.processes.some(process => process.pid === args.pid));
            if (args.port !== undefined) rows = rows.filter(row => row.port === args.port);
            const limit = Math.min(args.limit ?? 80, 200);
            result = { ports: rows.slice(0, limit), ...(rows.length > limit ? { truncated: true } : {}) };
            break;
          }
          case "sqlite": {
            if (typeof args.path !== "string") throw Error("Укажи path к .db-файлу.");
            const { real } = await homePath(args.path);
            if (!real) throw Error("База не найдена.");
            if (!/\.(?:db|sqlite|sqlite3)$/iu.test(real)) throw Error("Разрешены только файлы .db/.sqlite.");
            const info = await stat(real);
            if (!info.isFile()) throw Error("Это не файл базы.");
            if (typeof args.query !== "string") throw Error("Укажи read-only SQL-запрос.");
            const sql = validateSql(args.query);
            let stdout: string;
            try {
              stdout = await run("/usr/bin/sqlite3", ["-readonly", "-json", "-cmd", ".timeout 2000", real, sql], {
                signal, timeout: 5000, maxBuffer: 512 * 1024,
              });
            } catch (error) {
              throw Error("SQLite: " + cleanError(error));
            }
            if (!stdout.trim()) { result = { rows: [] }; break; }
            let parsed: unknown;
            try { parsed = JSON.parse(stdout); }
            catch { result = { text: safeReviewDiagnostic(stdout.slice(0, 2000), true) }; break; }
            const rows: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
            const limit = Math.min(args.limit ?? 30, 100);
            result = { rows: rows.slice(0, limit), ...(rows.length > limit ? { truncated: true } : {}) };
            break;
          }
          default:
            throw Error("Неизвестное действие диагностики.");
        }
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        throw Error(cleanError(error));
      }
      return { content: [{ type: "text", text: JSON.stringify({ action: args.action, result }) }] };
    },
  };
}
