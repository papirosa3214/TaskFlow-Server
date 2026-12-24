import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { McpConnection } from "./mcpAdapter.js";
import {
  connectMcpTools,
  createMcpStatusProbe,
  emptyMcpConnection,
} from "./mcpAdapter.js";

/**
 * REA — Reverse Engineer Anything (владелец 12.11.2026).
 *
 * Зачем обёртка, а не расширение Pi: роли с 23.09.2026 исполняются внутри
 * процесса сервера, расширения Pi там не загружаются вовсе
 * (`inProcessRun.ts`, комментарий про `resourceLoader.getExtensions()`).
 * Единственный живой путь внешнего MCP к роли — такая обёртка плюс строка в
 * `connectRoleMcp`.
 *
 * Почему через мак: REA требует macOS и Hopper Disassembler — на .110
 * (Linux) он не запускается. Поэтому stdio-процесс поднимается по ssh на
 * маке: `npx -y @morluto/rea mcp`. Пути к бинарям REA понимает относительно
 * своего cwd, поэтому рабочая папка задаётся локально на маке.
 *
 * Без Hopper сервер поднимается, но анализ не идёт (`rea doctor` →
 * healthy:false). Это не повод молча выключать доступ: инструменты видны,
 * а роль на ошибке Hopper честно скажет владельцу.
 */

export const REA_PREFIX = "rea_";

/** Кому доступно: разбор чужих бинарников — исследовательская работа, поэтому
 *  researcher и infra_engineer; остальным не нужен и только тратит контекст. */
export const REA_ROLES = ["researcher", "infra_engineer"] as const;

const DEFAULT_MAC_HOST = "mac";
const CONNECT_TIMEOUT_MS = 60_000;
const CALL_TIMEOUT_MS = 180_000;

/** Имя инструмента в наборе роли. Префикс нужен загрузчику по требованию
 *  (ON_DEMAND_PREFIXES): 42 схем REA иначе уезжали бы в каждый запрос. */
export const reaToolName = (name: string): string => REA_PREFIX + name;

export const reaRoleAllowed = (role: string): boolean =>
  (REA_ROLES as readonly string[]).includes(role);

/** Хост мака: env перекрывает, по умолчанию — тот же, что у XcodeBuildMCP. */
export function reaMacHost(): string {
  return process.env.TASKFLOW_REA_SSH_HOST ?? DEFAULT_MAC_HOST;
}

/** Рабочая папка на маке: REA открывает бинарники по относительным путям. */
export function reaRemoteWorkdir(): string {
  return process.env.TASKFLOW_REA_WORKDIR ?? "~";
}

export async function connectRea(role: string): Promise<McpConnection> {
  if (!reaRoleAllowed(role)) return emptyMcpConnection();

  const host = reaMacHost();
  // stdio-процесс — ssh; REA живёт на другой стороне канала и говорит
  // обычным MCP по stdio, так что транспорт тот же.
  const transport = new StdioClientTransport({
    command: "ssh",
    args: [
      "-o", "BatchMode=yes",
      "-o", "ConnectTimeout=10",
      "-o", "StrictHostKeyChecking=accept-new",
      host,
      `zsh -lc 'cd ${reaRemoteWorkdir()} && exec npx -y @morluto/rea mcp'`,
    ],
    stderr: "ignore",
  });

  return connectMcpTools(transport, {
    clientName: "taskflow-role-rea",
    toolPrefix: REA_PREFIX,
    labelPrefix: "REA · ",
    source: "rea",
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    callTimeoutMs: CALL_TIMEOUT_MS,
    timeoutMessage: `REA MCP на ${host}: время подключения истекло`,
  });
}

export type ReaStatus = {
  connected: boolean;
  host: string;
  toolCount: number;
  error?: string;
};

/** Снимок для «Интеграций»: состояние держим 60 с, чтобы экран не поднимал
 *  ssh при каждом открытии. */
export const reaStatus = createMcpStatusProbe<ReaStatus>({
  target: reaMacHost,
  probe: () => connectRea(REA_ROLES[0]),
  build: (host, fields) => ({ ...fields, host }),
});
