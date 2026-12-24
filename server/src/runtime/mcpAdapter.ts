// Общий шаблон MCP-адаптеров ролей: токен из хранилища .110, подключение с
// пределом времени, снятие инструментов с префиксом и кеш снимка для
// «Интеграций». До 06.12.2026 этот код дословно повторялся в
// `changedetectionMcp`, `wealthfolioMcp` и `reaMcp`; различались только
// имена, адреса и транспорты.
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { Type } from "typebox";

/** Подключение, которое отдаёт загрузчик ролей; пустое — «интеграция не для этой роли». */
export type McpConnection = {
  tools: any[];
  close: () => Promise<void>;
};

export const emptyMcpConnection = (): McpConnection => ({
  tools: [],
  close: async () => {},
});

/**
 * Ключ из хранилища .110 через `vault-get.py --raw`. Значение приходит на
 * stdout: в argv процесса попадает только имя ключа.
 */
export async function readVaultKey(key: string): Promise<string> {
  const script =
    process.env.TASKFLOW_VAULT_GET ??
    path.join(os.homedir(), ".claude", "vault-get.py");
  return new Promise<string>((resolve, reject) => {
    const child = spawn("python3", [script, "--raw", key], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      const value = out.trim();
      if (code === 0 && value) resolve(value);
      else
        reject(
          new Error(
            `хранилище не отдало ключ ${key} (код ${code})${err ? ": " + err.trim().slice(0, 200) : ""}`,
          ),
        );
    });
  });
}

/**
 * Читатель токена конкретной интеграции: прямой env, затем кеш процесса,
 * затем хранилище. Кеш живёт в замыкании — у каждого адаптера свой, как и
 * раньше: разблокировка хранилища ключом age не бесплатна.
 */
export function createVaultTokenReader(options: {
  envToken: string;
  envVaultKey: string;
  defaultVaultKey: string;
}): () => Promise<string> {
  let cached: string | undefined;
  return async () => {
    const direct = process.env[options.envToken];
    if (direct) return direct;
    if (cached) return cached;
    const key = process.env[options.envVaultKey] ?? options.defaultVaultKey;
    cached = await readVaultKey(key);
    return cached;
  };
}

export type McpToolOptions = {
  /** Имя клиента в MCP initialize — по нему интеграцию видно в журнале сервера. */
  clientName: string;
  /** Префикс инструмента: по нему загрузчик по требованию решает, что не уходит в каждый запрос. */
  toolPrefix: string;
  /** Подпись для интерфейса роли, например «Финансы · ». */
  labelPrefix: string;
  /** Источник в details результата инструмента. */
  source: string;
  connectTimeoutMs: number;
  callTimeoutMs: number;
  /** Готовый текст ошибки: у каждого адаптера свой адрес/хост в сообщении. */
  timeoutMessage: string;
};

/** Подключить готовый транспорт и обернуть его инструменты в формат роли. */
export async function connectMcpTools(
  transport: Transport,
  options: McpToolOptions,
): Promise<McpConnection> {
  const client = new Client({ name: options.clientName, version: "1.0.0" });

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.connect(transport),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(options.timeoutMessage)),
          options.connectTimeoutMs,
        );
      }),
    ]);
    const listed = await client.listTools();
    // Схемы аргументов отдаём как есть, чтобы не разойтись с сервером.
    const tools: any[] = listed.tools.map((tool) => ({
      name: options.toolPrefix + tool.name,
      label: options.labelPrefix + tool.name,
      description: tool.description ?? tool.name,
      parameters: Type.Unsafe<Record<string, unknown>>(tool.inputSchema),
      execute: async (
        _id: string,
        args: Record<string, unknown>,
        signal?: AbortSignal,
      ) => {
        const result = await client.callTool(
          { name: tool.name, arguments: args },
          undefined,
          { signal, timeout: options.callTimeoutMs },
        );
        if (result.isError) throw new Error(JSON.stringify(result.content));
        return {
          content: result.content,
          details: { source: options.source, tool: tool.name },
        };
      },
    }));

    return {
      tools,
      close: async () => {
        await client.close().catch(() => {});
      },
    };
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** HTTP MCP с Bearer-токеном: loopback-сервисы .110 и NAS-брокер. */
export async function connectHttpMcpTools(
  options: McpToolOptions & { url: string; token: string },
): Promise<McpConnection> {
  const transport = new StreamableHTTPClientTransport(new URL(options.url), {
    requestInit: { headers: { Authorization: `Bearer ${options.token}` } },
  });
  return connectMcpTools(transport, options);
}

export type McpStatusFields = {
  connected: boolean;
  toolCount: number;
  error?: string;
};

/**
 * Снимок состояния для «Интеграций» с кешем на `maxAgeMs` (60 с): экран не
 * должен поднимать соединение при каждом открытии. Ключ кеша — адрес/хост:
 * сменили адрес, кеш не врёт.
 */
export function createMcpStatusProbe<T extends McpStatusFields>(options: {
  target: () => string;
  probe: () => Promise<McpConnection>;
  build: (target: string, fields: McpStatusFields) => T;
}): (maxAgeMs?: number) => Promise<T> {
  let cache: { at: number; target: string; payload: T } | undefined;

  return async (maxAgeMs = 60_000) => {
    const target = options.target();
    const now = Date.now();
    if (cache && now - cache.at < maxAgeMs && cache.target === target) {
      return cache.payload;
    }
    let payload: T;
    try {
      const connected = await options.probe();
      payload = options.build(target, {
        connected: true,
        toolCount: connected.tools.length,
      });
      await connected.close().catch(() => {});
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      payload = options.build(target, {
        connected: false,
        toolCount: 0,
        error: message.slice(0, 200),
      });
    }
    cache = { at: now, target, payload };
    return payload;
  };
}
