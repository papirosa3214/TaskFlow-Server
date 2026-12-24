import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { Type } from "typebox";
import type { Tool } from "./universalTaskflow.js";

export const GIT_STATUS = "taskflow_git_status";
const runFile = promisify(execFile);
const maxPaths = 12;
const validPath = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 240 &&
  /^(?:src|test)\/(?:[A-Za-z0-9_][\w.-]*\/)*[A-Za-z0-9_][\w.-]*$/.test(value);

type Status = { paths?: string[]; diff_stat?: boolean };

function splitPaths(value: string): string[] | null {
  const paths = value.split(" ");
  return paths.length <= maxPaths && paths.every(validPath) ? paths : null;
}

// Translate only recognized spellings; never execute the shell string.
export function legacyGitStatus(args: any, root: string): Status | null {
  const command = args?.command;
  if (typeof command !== "string" || command.length > 2000 ||
      (args.background != null && args.background !== false) || args.action != null || args.job_id != null) return null;
  const prefixes = [`cd ${root} && `, `cd "${root}" && `, `cd '${root}' && `];
  const prefix = prefixes.find(p => command.startsWith(p));
  if (!prefix) return null;
  const tail = command.slice(prefix.length);
  const old = /^\/usr\/bin\/git --no-pager status --porcelain -- ([^;]+); echo "STATUS_LINES_ABOVE"; \/usr\/bin\/git --no-pager diff --stat -- ([^;]+); echo "DIFF_DONE"$/.exec(tail);
  if (old && old[1] === old[2]) {
    const paths = splitPaths(old[1]);
    return paths ? {paths, diff_stat:true} : null;
  }
  const single = /^(?:\/usr\/bin\/)?git (?:--no-pager )?status (?:--porcelain(?:=v1)?|--short)(?: -- (.+))?$/.exec(tail);
  if (!single) return null;
  if (!single[1]) return {};
  const paths = splitPaths(single[1]);
  return paths ? {paths} : null;
}

export function chatGitStatusTool(root: string): Tool {
  return {
    name: GIT_STATUS,
    description: "Проверить изменения в исходниках и тестах сервера через Git, только чтение. paths: относительные пути src/ или test/; без списка проверяются обе папки. diff_stat добавляет сводку незакоммиченных изменений. Не используй Bash для этого. Статус Git не заменяет чтение результата.",
    parameters: Type.Object({
      paths: Type.Optional(Type.Array(Type.String({maxLength:240}), { minItems:1, maxItems:maxPaths })),
      diff_stat: Type.Optional(Type.Boolean()),
    }),
    execute: async (_id, p: Status, signal) => {
      if (!p || (p.paths !== undefined && (!Array.isArray(p.paths) || !p.paths.length ||
          p.paths.length > maxPaths || !p.paths.every(validPath))) ||
          (p.diff_stat !== undefined && typeof p.diff_stat !== "boolean")) {
        throw new Error("Укажи до 12 относительных путей в src/ или test/.");
      }
      const cwd = realpathSync(root);
      const env = {
        PATH: "/usr/bin:/bin", HOME: homedir(), LANG: "C.UTF-8",
        GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1",
      };
      const paths = p.paths ?? ["src", "test"];
      const git = async (args: string[]) => (await runFile("/usr/bin/git", [
        "--no-optional-locks", "--no-pager", "--literal-pathspecs",
        "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args,
      ], {cwd, env, signal, timeout:5000, maxBuffer:64*1024, encoding:"utf8"})).stdout.trimEnd();
      if (await git(["rev-parse", "--show-toplevel"]) !== dirname(cwd)) {
        throw new Error("Не найден рабочий репозиторий сервера TaskFlow.");
      }
      // Status/diff may refresh file metadata in memory, which can run a
      // configured clean filter. This fixed tool doesn't run repository filters.
      if ((await git(["config", "--name-only", "--list"])).split("\n").some(key =>
          /^filter\..*\.(?:clean|process)$/i.test(key))) {
        throw new Error("Статус Git недоступен: в репозитории настроены внешние фильтры.");
      }
      const pathspec = ["--", ...paths];
      const status = await git(["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=all", ...pathspec]);
      const stat = p.diff_stat ? await git(["diff", "--stat", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", ...pathspec]) : undefined;
      const text = `Git status (${paths.join(", ")}): ${status ? "\n" + status : "без изменений"}` +
        (stat !== undefined ? `\nGit diff --stat (без индекса): ${stat ? "\n" + stat : "пусто"}` : "");
      return {content:[{type:"text",text}],details:{gitStatus:true}};
    },
  };
}

export function routeLegacyGitStatus(bash: Tool, status: Tool, root: string): Tool {
  return {
    ...bash,
    description: bash.description + " Для чтения статуса Git сервера используй taskflow_git_status.",
    execute: (id, args, ...rest) => {
      const query = legacyGitStatus(args, root);
      return query ? status.execute(id, query, ...rest) : bash.execute(id, args, ...rest);
    },
  };
}
