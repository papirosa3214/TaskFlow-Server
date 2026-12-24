import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Type } from "typebox";
import { chatGitStatusTool, routeLegacyGitStatus } from "./chatGitStatus.js";
import type { ChatWorkCycle } from "./chatWorkCycle.js";
import type { Tool } from "./universalTaskflow.js";

export const CODE_SEARCH = "taskflow_code_search";
const serverRoot = fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/, "");
const scriptPath = join(homedir(), "taskflow", "shared", "scripts", "code-find.sh");
const runFile = promisify(execFile);
const tsGlob = "*.{cts,mts,ts,tsx}";

export type Search = {
  pattern: string;
  scope: "src" | "test";
  files_only?: boolean;
  typescript_only?: boolean;
  limit?: number;
};

function validPattern(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 &&
    value.length <= 400 && !value.startsWith("-") && !/[\x00-\x1f\x7f]/.test(value);
}

// Recognize only the old, read-only shape. Never execute or reinterpret its shell text.
// No globbed paths, command expansions, further pipes or arbitrary flags.
export function legacyCodeSearch(command: unknown, root = serverRoot): Search | null {
  if (typeof command !== "string" || command.length > 1200) return null;
  const m = /^cd (?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s]+))(?: 2>\/dev\/null)? && rg -n (['"])([^'"\x00-\x1f]+)\4 (src|test)( --type ts)?( -l)? \| head -(\d{1,2})$/.exec(command.trim());
  if (!m || (m[1] ?? m[2] ?? m[3]) !== root || !validPattern(m[5]) || /[$`\\]/.test(m[5])) return null;
  const limit = Number(m[9]);
  if (limit < 1 || limit > 40) return null;
  return { pattern: m[5], scope: m[6] as Search["scope"], typescript_only: !!m[7], files_only: !!m[8], limit };
}

export function codeSearchArgs(p: Search, root = serverRoot): string[] {
  if (!validPattern(p?.pattern) || !["src", "test"].includes(p?.scope) ||
      (p.files_only !== undefined && typeof p.files_only !== "boolean") ||
      (p.typescript_only !== undefined && typeof p.typescript_only !== "boolean") ||
      (p.limit !== undefined && (!Number.isInteger(p.limit) || p.limit < 1 || p.limit > 40))) {
    throw new Error("Поиск по коду: укажи шаблон, src или test и лимит 1–40.");
  }
  const scope = join(realpathSync(root), p.scope);
  if (realpathSync(scope) !== scope) throw new Error("Папка поиска вне разрешённой области.");
  return [p.pattern, scope, "-n", String(p.limit ?? 40),
    ...(p.files_only ? ["--files"] : []),
    ...(p.typescript_only ? ["--include", tsGlob] : [])];
}

const searchSchema = Type.Object({
  pattern: Type.String({ minLength: 1, maxLength: 400 }),
  scope: Type.Union([Type.Literal("src"), Type.Literal("test")]),
  files_only: Type.Optional(Type.Boolean({ description: "Только имена файлов (до 20, даже если limit больше)." })),
  typescript_only: Type.Optional(Type.Boolean()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 40 })),
});

export function chatCodeSearchTool(root = serverRoot, script = scriptPath): Tool {
  return {
    name: CODE_SEARCH,
    description: "Поиск по исходникам (src) или тестам (test) сервера TaskFlow через готовый code-find.sh. Только чтение, до 40 строк; план не нужен. Для такого поиска используй этот инструмент, не bash.",
    parameters: searchSchema,
    execute: async (_id, p: Search, signal) => {
      const args = codeSearchArgs(p, root);
      const env = { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8", HOME: homedir() };
      const { stdout } = await runFile("/bin/bash", [script, ...args], {
        cwd: root, env, signal, timeout: 8000, maxBuffer: 128 * 1024, encoding: "utf8",
      });
      // code-find.sh emits a bounded but fixed 20-file list; enforce a smaller requested cap.
      const output = p.files_only && p.limit && p.limit < 20
        ? stdout.trimEnd().split("\n").slice(0, p.limit + 2).join("\n")
        : stdout.trim();
      // The helper also exits zero on empty output or a malformed regexp.
      // Only actual source lines, not its headers or file names, can back a submission.
      const sourceMatches = !p.files_only && output.split("\n").some(line => line.startsWith(args[1] + "/") && /:\d+:/.test(line));
      return { content: [{ type: "text", text: output }], details: { searchedWith: CODE_SEARCH, sourceMatches } };
    },
  };
}

export function routeLegacyCodeSearch(bash: Tool, search: Tool, root = serverRoot): Tool {
  return {
    ...bash,
    description: bash.description + " Для поиска по серверному коду без плана используй taskflow_code_search.",
    execute: (id, args, ...rest) => {
      const query = legacyCodeSearch(args?.command, root);
      return query ? search.execute(id, query, ...rest) : bash.execute(id, args, ...rest);
    },
  };
}

interface ChatCodeReadScope {
  privateRoom: boolean;
  workspaceUnavailable?: boolean;
  workspace?: {name: string; cwd: string; branch: string | null} | null;
}

// Scope follows the chat, never the role's name. Do not silently use the live
// tree when the owner chose another project, a subfolder or an unavailable copy.
export function chatCodeReadRoot(scope: ChatCodeReadScope, defaultRoot = serverRoot): string | null {
  if (!scope.privateRoom || scope.workspaceUnavailable) return null;
  const workspace = scope.workspace;
  if (!workspace) return defaultRoot;
  if (!workspace.branch) return null;
  const parts = workspace.name.split("/");
  let candidate: string;
  if (parts.length === 1) candidate = join(workspace.cwd, "server");
  else if (parts.length === 2 && parts[1] === "server" && basename(workspace.cwd) === "server") candidate = workspace.cwd;
  else return null;
  try {
    return realpathSync(candidate) === candidate ? candidate : null;
  } catch {
    return null;
  }
}

// Wrap BOTH entry points with the same work-cycle guard.
export function installChatCodeSearch(tools: Tool[], cycle: ChatWorkCycle, root = serverRoot): Tool[] {
  const search = cycle.wrap(chatCodeSearchTool(root));
  const status = cycle.wrap(chatGitStatusTool(root));
  return [...tools.map(tool => tool.name === "bash"
    ? routeLegacyGitStatus(routeLegacyCodeSearch(tool, search, root), status, root)
    : tool), search, status];
}

export function chatCodeReadTools(
  tools: Tool[], cycle: ChatWorkCycle | undefined, scope: ChatCodeReadScope, defaultRoot = serverRoot,
): Tool[] {
  if (!cycle) return tools;
  const root = chatCodeReadRoot(scope, defaultRoot);
  return root ? installChatCodeSearch(tools, cycle, root) : tools;
}
