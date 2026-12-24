import { createMcpExtension, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { StreamableHttpTransport } from "@earendil-works/pi-mcp";
import { secretBrokerConnectionToken } from "./secretBrokerRuntime.js";

/** Только заявленный владельцем контур доступа; остальные роли и read-only чаты не подключаются. */
export const SECRET_BROKER_MCP_ROLE = "secretary";
export const SECRET_BROKER_MCP_NAMES = [
  "mcp__secret_broker__list_capabilities",
  "mcp__secret_broker__request_status",
  "mcp__secret_broker__invoke_service",
] as const;

/** MCP URL может указывать на весь origin либо сразу на endpoint /mcp. */
export function secretBrokerMcpUrl(raw = process.env.TASKFLOW_SECRET_BROKER_MCP_URL): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Secret broker MCP URL должен использовать HTTP(S)");
  if (url.protocol !== "https:" && !["127.0.0.1", "::1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new Error("Secret broker MCP: открытая сеть требует HTTPS");
  }
  if (url.username || url.password) throw new Error("Secret broker MCP URL не должен содержать credentials");
  if (url.pathname === "/" || url.pathname === "") url.pathname = "/mcp";
  return url.toString();
}

/** Контур доступа один и тот же у фабрики расширений и у allowlist имён. */
function secretBrokerAccess(role: string, readOnly: boolean): boolean {
  return !readOnly && role === SECRET_BROKER_MCP_ROLE;
}

/**
 * HTTP MCP самого NAS-брокера. Connection-token читается из защищённого файла
 * 0600 и не попадает ни в env дочерних процессов, ни в конфигурацию mcp.json.
 * При неполной настройке интеграция выключена, а не деградирует в owner-token.
 * Проксирование перенаправлений запрещено, чтобы Authorization не ушёл другому origin.
 */
export function secretBrokerMcpExtensionFactories(role: string, readOnly: boolean): ExtensionFactory[] {
  if (!secretBrokerAccess(role, readOnly)) return [];
  const url = secretBrokerMcpUrl();
  if (!url) return [];
  const tokenPath = process.env.TASKFLOW_SECRET_BROKER_MCP_TOKEN_PATH;
  if (!tokenPath) throw new Error("Secret broker MCP URL задан, но TASKFLOW_SECRET_BROKER_MCP_TOKEN_PATH отсутствует");
  const token = secretBrokerConnectionToken(tokenPath);
  const serverUrl = new URL(url);
  const secureFetch: typeof fetch = (input, init = {}) => {
    const target = new URL(input instanceof Request ? input.url : String(input));
    if (target.origin !== serverUrl.origin) throw new Error("Secret broker MCP redirect на другой origin заблокирован");
    return fetch(input, { ...init, redirect: "error" });
  };
  const mcp = createMcpExtension({
    createTransport: (entry) => new StreamableHttpTransport({
      url: entry.config.type === "http" ? entry.config.url : url,
      headers: { Authorization: `Bearer ${token}` },
      fetch: secureFetch,
    }),
  });
  return [(pi) => {
    pi.registerMcpServer("secret_broker", {
      type: "http",
      url,
      exposure: "direct",
      description: "Выдача разрешённых секретов и credentials в NAS-брокере (права проверяются сервером).",
      timeout: 60,
    });
    return mcp(pi);
  }];
}

/** Точные имена Pi для allowlist в рабочих Pi-сессиях (не для read-only обсуждений). */
export function secretBrokerMcpToolNames(role: string, readOnly: boolean): string[] { if (!secretBrokerAccess(role, readOnly) || !secretBrokerMcpUrl()) return [];
 return [...SECRET_BROKER_MCP_NAMES];
}

export function isSecretBrokerMcpToolName(name: string): boolean {
  return (SECRET_BROKER_MCP_NAMES as readonly string[]).includes(name);
}
