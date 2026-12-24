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
 * Gortex — code-intelligence движок с MCP (владелец 18.12.2026).
 *
 * Демон Gortex работает на .110 и отдаёт Streamable HTTP `/mcp` на
 * `127.0.0.1:7411` (запущен `gortex daemon start --http-addr 127.0.0.1:7411
 * --http-auth-token <токен>`). Токен лежит в `~/.config/gortex/mcp-token`
 * (0600) — читается с диска, в сообщения не выводится.
 *
 * Графы репозиториев строит демон; роль получает инструменты `gortex_*`
 * по требованию (ON_DEMAND_PREFIXES в roleToolCatalog.ts).
 */

export const GORTEX_PREFIX = "gortex_";
const DEFAULT_URL = "http://127.0.0.1:7411/mcp";
const CONNECT_TIMEOUT_MS = 20_000;
const CALL_TIMEOUT_MS = 120_000;

export function gortexUrl(): string {
  return process.env.TASKFLOW_GORTEX_MCP_URL ?? DEFAULT_URL;
}

export function gortexToken(): string {
  const direct = process.env.TASKFLOW_GORTEX_MCP_TOKEN;
  if (direct) return direct;
  const file =
    process.env.TASKFLOW_GORTEX_TOKEN_PATH ||
    path.join(os.homedir(), ".config", "gortex", "mcp-token");
  const value = fs.readFileSync(file, "utf8").trim();
  if (!value) throw new Error("Gortex: пустой токен в ~/.config/gortex/mcp-token");
  return value;
}

/** Подключение к MCP Gortex. Сбой не должен лишать роль остальных серверов. */
export async function connectGortex(_role: string): Promise<McpConnection> {
  const url = gortexUrl();
  const token = gortexToken();
  return connectHttpMcpTools({
    url,
    token,
    clientName: "taskflow-gortex-mcp",
    toolPrefix: GORTEX_PREFIX,
    labelPrefix: "gortex · ",
    source: "gortex",
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    callTimeoutMs: CALL_TIMEOUT_MS,
    timeoutMessage: `Gortex MCP: время подключения истекло (${url})`,
  });
}

export type GortexStatus = {
  connected: boolean;
  url: string;
  toolCount: number;
  error?: string;
};

export const gortexStatus = createMcpStatusProbe<GortexStatus>({
  target: gortexUrl,
  probe: () => connectGortex("secretary"),
  build: (url, fields) => ({ ...fields, url }),
});
