import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { McpConnection } from "./mcpAdapter.js";
import {
  connectHttpMcpTools,
  createMcpStatusProbe,
  emptyMcpConnection,
} from "./mcpAdapter.js";

/**
 * Библиотека компонентов 21st.dev (владелец 11.12.2026).
 *
 * Зачем напрямую, а не через Composio: у Composio toolkit `21ST_MCP` есть,
 * но OAuth там не managed (docs.composio.dev/toolkits/21st_mcp), то есть
 * всё равно нужен ключ 21st — Composio добавил бы лишнее звено и отдельную
 * авторизацию. Наш адаптер умеет ровно то, что нужно: HTTP MCP + токен.
 *
 * Адрес — hosted MCP самого 21st: `https://21st.dev/api/mcp`. Он принимает
 * `x-api-key` либо `Authorization: Bearer` (21st.dev/mcp), а наш
 * `connectHttpMcpTools` шлёт именно Bearer.
 *
 * Ключ: владелец ввёл его пилюлей 11.12.2026 → он лежит в Agent Secret
 * Broker как `API_21ST_DEV`. Значение читается с сервера по owner-токену и
 * никуда не печатается.
 */

export const DEV21ST_PREFIX = "dev21st_";
const DEFAULT_URL = "https://21st.dev/api/mcp";
const CONNECT_TIMEOUT_MS = 20_000;
const CALL_TIMEOUT_MS = 120_000;
const SECRET_ID = "API_21ST_DEV";

/** Демо и дизайну нужны чужие компоненты; ролям без клиентского кода — нет. */
const ALLOWED_ROLES = new Set([
  "secretary",
  "builder",
  "designer",
  "architect",
]);

export const dev21stRoleAllowed = (role: string): boolean => ALLOWED_ROLES.has(role);

export function dev21stUrl(): string {
  return process.env.TASKFLOW_21ST_MCP_URL ?? DEFAULT_URL;
}

function brokerUrl(): string {
  return process.env.TASKFLOW_SECRET_BROKER_URL || "http://127.0.0.1:28443";
}

function brokerToken(): string | null {
  const file =
    process.env.TASKFLOW_SECRET_BROKER_TOKEN_PATH ||
    path.join(os.homedir(), ".config", "taskflow", "secret-broker-owner.token");
  try {
    const token = fs.readFileSync(file, "utf8").trim();
    return token || null;
  } catch {
    return null;
  }
}

/** Ключ 21st из брокера. Кеш на процесс: ключ меняется редко, а каждый
 *  поход в брокер — сетевой вызов. */
let cachedKey: string | undefined;

export async function dev21stToken(): Promise<string> {
  const direct = process.env.TASKFLOW_21ST_DEV_TOKEN;
  if (direct) return direct;
  if (cachedKey) return cachedKey;
  const token = brokerToken();
  if (!token) throw new Error("Agent Secret Broker: нет owner-токена");
  const response = await fetch(
    `${brokerUrl()}/owner-api/secrets/${encodeURIComponent(SECRET_ID)}/reveal`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    },
  );
  if (!response.ok) {
    throw new Error(`брокер не отдал ${SECRET_ID} (${response.status})`);
  }
  const body = (await response.json()) as { value?: unknown };
  const value = typeof body.value === "string" ? body.value.trim() : "";
  if (!value) throw new Error(`брокер вернул пустой ${SECRET_ID}`);
  cachedKey = value;
  return value;
}

/** Подключение к MCP 21st. Сбой не должен лишать роль остальных серверов. */
export async function connectDev21st(role: string): Promise<McpConnection> {
  if (!dev21stRoleAllowed(role)) return emptyMcpConnection();
  const url = dev21stUrl();
  const token = await dev21stToken();
  return connectHttpMcpTools({
    url,
    token,
    clientName: "taskflow-21st-mcp",
    toolPrefix: DEV21ST_PREFIX,
    labelPrefix: "21st · ",
    source: "21st",
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    callTimeoutMs: CALL_TIMEOUT_MS,
    timeoutMessage: `21st MCP: время подключения истекло (${url})`,
  });
}

export type Dev21stStatus = {
  connected: boolean;
  url: string;
  toolCount: number;
  error?: string;
};

export const dev21stStatus = createMcpStatusProbe<Dev21stStatus>({
  target: dev21stUrl,
  probe: () => connectDev21st("secretary"),
  build: (url, fields) => ({ ...fields, url }),
});
