import { secretBrokerService, secretBrokerConnectionToken } from "./secretBrokerRuntime.js";
import type { McpConnection } from "./mcpAdapter.js";
import {
  connectHttpMcpTools,
  createMcpStatusProbe,
  createVaultTokenReader,
  emptyMcpConnection,
} from "./mcpAdapter.js";

/**
 * Финансовый трекер владельца (Wealthfolio) для Помощника владельца
 * (владелец 08.11.2026).
 *
 * Почему напрямую, а не через шлюз мака: MCP стоит на том же .110, что и
 * сервер TaskFlow, — звено в виде мака добавило бы отказ на ровном месте.
 *
 * Почему не HTTPS: по loopback TLS не нужен, а сертификат finance.lan Node на
 * .110 не знает (проверено 08.11.2026: fetch падает с "fetch failed").
 *
 * Кому: только secretary. Это личный помощник владельца — тот же принцип, что
 * у почты (secretaryMailTools) и Things 3: личные финансы не дело всей команды.
 */

export const WEALTHFOLIO_ROLE = "secretary";
export const WEALTHFOLIO_PREFIX = "wealthfolio_";

const DEFAULT_URL = "http://127.0.0.1:8095/mcp";
const CONNECT_TIMEOUT_MS = 20_000;
const CALL_TIMEOUT_MS = 120_000;

/** Имя инструмента в наборе роли. Префикс — не косметика: по нему загрузчик
 *  по требованию (ON_DEMAND_PREFIXES) решает, что в каждый запрос не уходит. */
export const wealthfolioToolName = (name: string): string => WEALTHFOLIO_PREFIX + name;

export const wealthfolioRoleAllowed = (role: string): boolean => role === WEALTHFOLIO_ROLE;

export function wealthfolioUrl(): string {
  const b = secretBrokerService("wealthfolio");
  if (b) return new URL("/proxy/" + encodeURIComponent(b.alias) + "/", b.brokerUrl).toString();
  return process.env.TASKFLOW_WEALTHFOLIO_MCP_URL ?? DEFAULT_URL;
}

const readVaultToken = createVaultTokenReader({
  envToken: "TASKFLOW_WEALTHFOLIO_TOKEN",
  envVaultKey: "TASKFLOW_WEALTHFOLIO_VAULT_KEY",
  defaultVaultKey: "wealthfolio_mcp_token",
});

/** Токен лежит в хранилище .110, не в коде и не в env. Читается один раз за
 *  жизнь процесса: разблокировка хранилища ключом age не бесплатна. */
export async function wealthfolioToken(): Promise<string> {
  const b = secretBrokerService("wealthfolio");
  if (b) return secretBrokerConnectionToken(b.tokenPath);
  return readVaultToken();
}

/** Подключение к MCP трекера. Сбой не должен лишать роль остальных серверов:
 *  вызывающий ловит ошибку так же, как для инфрапанели и графа. */
export async function connectWealthfolio(role: string): Promise<McpConnection> {
  if (!wealthfolioRoleAllowed(role)) return emptyMcpConnection();

  const url = wealthfolioUrl();
  const token = await wealthfolioToken();
  return connectHttpMcpTools({
    url,
    token,
    clientName: "taskflow-secretary-wealthfolio",
    toolPrefix: WEALTHFOLIO_PREFIX,
    labelPrefix: "Финансы · ",
    source: "wealthfolio",
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    callTimeoutMs: CALL_TIMEOUT_MS,
    timeoutMessage: `Wealthfolio MCP: время подключения истекло (${url})`,
  });
}

/** Снимок состояния для «Интеграций». Живёт 60 с: экран не должен поднимать
 *  соединение при каждом открытии. Ключ кеша — адрес: сменили адрес, кеш не врёт. */
export type WealthfolioStatus = {
  connected: boolean;
  url: string;
  toolCount: number;
  error?: string;
};

export const wealthfolioStatus = createMcpStatusProbe<WealthfolioStatus>({
  target: wealthfolioUrl,
  probe: () => connectWealthfolio(WEALTHFOLIO_ROLE),
  build: (url, fields) => ({ ...fields, url }),
});
