import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createMcpExtension, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { StreamableHttpTransport } from "@earendil-works/pi-mcp";

/**
 * MCP хостинга сайтов DoAny (владелец 06.12.2026: «подключи MCP doany.ai»).
 *
 * Тот же путь, что у NAS-брокера (`secretBrokerMcp.ts`): фабрика расширений
 * Pi, потоковый HTTP-транспорт, сервер отдаётся модели под своим именем.
 * Ключ DoAny (`dny_op_…`, создаётся на doany.ai/company/api/keys) сервер
 * читает из файла 0600 или из окружения и в конфиг не кладёт.
 */
export const DOANY_MCP_NAME = "doany";
/** Контур доступа: рабочая роль, не read-only обсуждение. */
export const DOANY_MCP_ROLE = "secretary";

export function doanyMcpUrl(raw = process.env.TASKFLOW_DOANY_MCP_URL): string {
  const value = (raw ?? "").trim() || "https://api.doany.ai/mcp";
  const url = new URL(value);
  if (url.protocol !== "https:") throw new Error("DoAny MCP: открытая сеть требует HTTPS");
  if (url.username || url.password) throw new Error("DoAny MCP URL не должен содержать credentials");
  return url.toString();
}

/** Ключ API: файл 0600 важнее окружения — секрет не попадает в /proc. */
export function doanyApiKey(
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
): string | undefined {
  const file =
    (env.TASKFLOW_DOANY_API_KEY_PATH ?? "").trim() ||
    path.join(home, ".config", "taskflow", "doany-api-key");
  try {
    const value = fs.readFileSync(file, "utf8").trim();
    if (value) return value;
  } catch {
    // файла нет — смотрим окружение
  }
  const value = (env.TASKFLOW_DOANY_API_KEY ?? "").trim();
  return value || undefined;
}

function doanyAccess(role: string, readOnly: boolean): boolean {
  return !readOnly && role === DOANY_MCP_ROLE;
}

export function doanyMcpExtensionFactories(role: string, readOnly: boolean): ExtensionFactory[] {
  if (!doanyAccess(role, readOnly)) return [];
  const key = doanyApiKey();
  if (!key) return [];
  const url = doanyMcpUrl();
  const serverUrl = new URL(url);
  const secureFetch: typeof fetch = (input, init = {}) => {
    const target = new URL(input instanceof Request ? input.url : String(input));
    if (target.origin !== serverUrl.origin) throw new Error("DoAny MCP redirect на другой origin заблокирован");
    return fetch(input, { ...init, redirect: "error" });
  };
  const mcp = createMcpExtension({
    createTransport: (entry) => new StreamableHttpTransport({
      url: entry.config.type === "http" ? entry.config.url : url,
      headers: { Authorization: `Bearer ${key}` },
      fetch: secureFetch,
    }),
  });
  return [(pi) => {
    pi.registerMcpServer(DOANY_MCP_NAME, {
      type: "http",
      url,
      exposure: "direct",
      description: "Сайты DoAny: компании, сборка и публикация страниц, задачи после запуска.",
      timeout: 120,
    });
    return mcp(pi);
  }];
}

/**
 * Имена инструментов MCP для списка `tools` хода. DoAny отдаёт свой набор на
 * каждое подключение, поэтому берём всё пространство сервера шаблоном, а не
 * перечисляем операции: список меняется по scopes ключа.
 */
export function doanyMcpToolPatterns(role: string, readOnly: boolean): string[] {
  if (!doanyAccess(role, readOnly) || !doanyApiKey()) return [];
  return [`mcp__${DOANY_MCP_NAME}__*`];
}

export function isDoanyMcpToolName(name: string): boolean {
  return name.startsWith(`mcp__${DOANY_MCP_NAME}__`);
}
