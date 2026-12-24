import type { McpConnection } from "./mcpAdapter.js";
import {
  connectHttpMcpTools,
  createMcpStatusProbe,
  createVaultTokenReader,
  emptyMcpConnection,
} from "./mcpAdapter.js";

/**
 * Слежение за страницами (changedetection.io) — всем ролям (владелец 09.11.2026).
 *
 * Зачем всем, а не только Помощнику: «что изменилось на странице», «когда
 * поднялась цена», «проверь конкурента» — работа любой роли, от аналитика до
 * разработчика. Поэтому, в отличие от финансов и почты, доступ не сужен.
 *
 * MCP у changedetection с 0.70.1 встроенный: POST /mcp/v1, JSON-RPC, токен
 * в заголовке Authorization. Стоит на том же .110, что и сервер, поэтому
 * ходим по loopback, без TLS и без шлюза мака.
 */

export const CHANGEDETECTION_PREFIX = "changedetection_";

const DEFAULT_URL = "http://127.0.0.1:5000/mcp/v1";
const CONNECT_TIMEOUT_MS = 20_000;
const CALL_TIMEOUT_MS = 120_000;

/** Имя инструмента в наборе роли. Префикс нужен загрузчику по требованию:
 *  без него 28 инструментов уезжали бы в каждый запрос. */
export const changedetectionToolName = (name: string): string => CHANGEDETECTION_PREFIX + name;

/** Доступно любой роли — включая внешних агентов. */
export const changedetectionRoleAllowed = (_role: string): boolean => true;

export function changedetectionUrl(): string {
  return process.env.TASKFLOW_CHANGEDETECTION_MCP_URL ?? DEFAULT_URL;
}

const readVaultToken = createVaultTokenReader({
  envToken: "TASKFLOW_CHANGEDETECTION_TOKEN",
  envVaultKey: "TASKFLOW_CHANGEDETECTION_VAULT_KEY",
  defaultVaultKey: "changedetection_mcp_token",
});

/** Токен лежит в хранилище .110, не в коде и не в env. Читается один раз за
 *  жизнь процесса: разблокировка хранилища ключом age не бесплатна. */
export async function changedetectionToken(): Promise<string> {
  return readVaultToken();
}

/** Подключение к MCP слежения. Сбой не должен лишать роль остальных серверов:
 *  вызывающий ловит ошибку так же, как для инфрапанели и графа. */
export async function connectChangedetection(role: string): Promise<McpConnection> {
  if (!changedetectionRoleAllowed(role)) return emptyMcpConnection();

  const url = changedetectionUrl();
  const token = await changedetectionToken();
  return connectHttpMcpTools({
    url,
    token,
    clientName: "taskflow-changedetection",
    toolPrefix: CHANGEDETECTION_PREFIX,
    labelPrefix: "Страницы · ",
    source: "changedetection",
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    callTimeoutMs: CALL_TIMEOUT_MS,
    timeoutMessage: `changedetection MCP: время подключения истекло (${url})`,
  });
}

/** Снимок состояния для «Интеграций». Живёт 60 с: экран не должен поднимать
 *  соединение при каждом открытии. */
export type ChangedetectionStatus = {
  connected: boolean;
  url: string;
  toolCount: number;
  error?: string;
};

export const changedetectionStatus = createMcpStatusProbe<ChangedetectionStatus>({
  target: changedetectionUrl,
  probe: () => connectChangedetection("secretary"),
  build: (url, fields) => ({ ...fields, url }),
});
