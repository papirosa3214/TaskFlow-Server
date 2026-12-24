// Исполнители узлов фабрики (MAK-408, этап 1).
//
// Детерминированные виды context и script работают здесь и сейчас:
//   • context — собирает узкий контекст (nodeContext.buildNodeContext);
//   • script  — встроенный скрипт (реестр FACTORY_SCRIPTS, например noop)
//               либо allowlisted argv-команда (git только для чтения).
// skill и worker в этапе 1 только получают контракт и становятся в очередь;
// их исполнители регистрируются на этапе 2 через registerFactoryExecutor.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import db from "../db.js";
import { buildNodeContext, factoryNodeWorkspace, factoryRunWorkspace } from "./nodeContext.js";
import { FACTORY_NODE_KINDS, type FactoryArtifactKind, type FactoryNodeEnvelope, type FactoryNodeKind, type FactoryNodeResult } from "../lib/factoryTypes.js";
import { loadFactorySkill, type FactorySkillPackage } from "./factorySkills.js";
import { runFactoryAgentWorker } from "./factoryPiWorker.js";
import { runFactoryAcpAgentWorker } from "./factoryAcpWorker.js";

const execFileAsync = promisify(execFile);

export type FactoryNodeExecutor = (
  envelope: FactoryNodeEnvelope,
) => Promise<FactoryNodeResult> | FactoryNodeResult;

export type FactoryScript = (
  envelope: FactoryNodeEnvelope,
) => Promise<FactoryNodeResult> | FactoryNodeResult;

const executors = new Map<FactoryNodeKind, FactoryNodeExecutor>();
const scripts = new Map<string, FactoryScript>();

export function registerFactoryExecutor(kind: FactoryNodeKind, executor: FactoryNodeExecutor): void {
  if (!FACTORY_NODE_KINDS.includes(kind)) throw new Error(`неизвестный вид узла: ${kind}`);
  executors.set(kind, executor);
}

export function unregisterFactoryExecutor(kind: FactoryNodeKind): void {
  executors.delete(kind);
}

export function factoryExecutorKinds(): FactoryNodeKind[] {
  return [...executors.keys()];
}

export function resolveFactoryNodeExecutor(kind: FactoryNodeKind): FactoryNodeExecutor | null {
  return executors.get(kind) ?? null;
}

/** Зарегистрировать встроенный скрипт (например, для тестового шаблона). */
export function registerFactoryScript(name: string, script: FactoryScript): void {
  scripts.set(name.trim(), script);
}

export function unregisterFactoryScript(name: string): void {
  scripts.delete(name.trim());
}

const contractArtifactKey = (env: FactoryNodeEnvelope, fallback: string): string => {
  const contract = env.output_contract ?? {};
  if (typeof contract.artifact_key === "string" && contract.artifact_key.trim()) return contract.artifact_key.trim();
  if (typeof env.config.artifact_key === "string" && env.config.artifact_key.trim()) return env.config.artifact_key.trim();
  return fallback;
};

const contractArtifactKind = (env: FactoryNodeEnvelope, fallback: FactoryArtifactKind): FactoryArtifactKind => {
  const contract = env.output_contract ?? {};
  return typeof contract.kind === "string" && contract.kind.trim()
    ? (contract.kind.trim() as FactoryArtifactKind)
    : fallback;
};

/** Детерминированный узел context. */
export const contextNodeExecutor: FactoryNodeExecutor = (env) => {
  const built = buildNodeContext({
    runId: env.run_id,
    taskId: env.task_id,
    nodeKey: env.node_key,
    input: env.input,
    config: env.config,
  });
  if (!built.context) {
    return { status: "failed", summary: "контекст не собран", error: built.reason };
  }
  const key = contractArtifactKey(env, "context");
  const summary = `Контекст: ${built.context.text.length} символов, ссылок ${built.context.refs.length}`;
  return {
    status: "succeeded",
    summary,
    artifacts: [
      {
        key,
        kind: contractArtifactKind(env, "context"),
        payload: built.context.payload,
        summary,
      },
    ],
    output: { text: built.context.text, refs: built.context.refs },
  };
};

/** Встроенный noop: успех и артефакт под контракт узла. */
const noopScript: FactoryScript = (env) => {
  const summary = "Шаг выполнен (noop)";
  return {
    status: "succeeded",
    summary,
    artifacts: [
      {
        key: contractArtifactKey(env, "result"),
        kind: contractArtifactKind(env, "json"),
        payload: { ok: true, node_key: env.node_key },
        summary,
      },
    ],
    output: { ok: true, node_key: env.node_key },
  };
};

scripts.set("noop", noopScript);

/** Команды, разрешённые script-узлу на этапе 1: git только чтение. */
const GIT_READ_SUBCOMMANDS = new Set(["status", "diff", "log", "rev-parse", "show", "ls-files"]);

function scriptCommandFailure(message: string): FactoryNodeResult {
  return { status: "failed", summary: "Скрипт не выполнен", error: message };
}

/** Детерминированный узел script: builtin или allowlisted argv. */
export const scriptNodeExecutor: FactoryNodeExecutor = async (env) => {
  const builtin = typeof env.config.builtin === "string" ? env.config.builtin.trim() : "";
  if (builtin) {
    const script = scripts.get(builtin);
    if (!script) return scriptCommandFailure(`неизвестный встроенный скрипт: ${builtin}`);
    const result = await script(env);
    return result;
  }
  const rawCommand = Array.isArray(env.config.command) ? env.config.command : [];
  const command = rawCommand.filter((part): part is string => typeof part === "string");
  if (!command.length) {
    return scriptCommandFailure("script-узел: нужен builtin или command");
  }
  const program = command[0].split("/").pop() ?? command[0];
  if (program !== "git") {
    return scriptCommandFailure(`команда «${command[0]}» не в allowlist этапа 1 (разрешён только git для чтения)`);
  }
  const sub = command[1] ?? "";
  if (!GIT_READ_SUBCOMMANDS.has(sub)) {
    return scriptCommandFailure(`git ${sub}: подкоманда не в allowlist этапа 1 (${[...GIT_READ_SUBCOMMANDS].join(", ")})`);
  }
  const timeoutMs =
    typeof env.config.timeout_sec === "number" && Number.isFinite(env.config.timeout_sec) && env.config.timeout_sec > 0
      ? Math.min(300, Math.floor(env.config.timeout_sec)) * 1000
      : 60_000;
  const cwd =
    typeof env.config.cwd === "string" && env.config.cwd && env.config.cwd !== "$workspace"
      ? env.config.cwd
      : factoryRunWorkspace(env.run_id);
  const extraEnv: Record<string, string> = {};
  if (env.config.env && typeof env.config.env === "object" && !Array.isArray(env.config.env)) {
    for (const [k, v] of Object.entries(env.config.env as Record<string, unknown>)) {
      if (typeof v === "string") extraEnv[k] = v;
    }
  }
  const allowFailure = env.config.allow_failure === true;
  try {
    const { stdout, stderr } = await execFileAsync(command[0], command.slice(1), {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, ...extraEnv },
    });
    const payload = { stdout: String(stdout).slice(0, 200_000), stderr: String(stderr).slice(0, 20_000), exit_code: 0 };
    const summary = `git ${sub}: код 0`;
    return {
      status: "succeeded",
      summary,
      artifacts: [{ key: contractArtifactKey(env, "script"), kind: contractArtifactKind(env, "json"), payload, summary }],
      output: payload,
    };
  } catch (error: any) {
    const code = typeof error?.code === "number" ? error.code : 1;
    const payload = {
      stdout: String(error?.stdout ?? "").slice(0, 200_000),
      stderr: String(error?.stderr ?? error?.message ?? error).slice(0, 20_000),
      exit_code: code,
    };
    const summary = `git ${sub}: код ${code}`;
    return {
      status: code === 0 || allowFailure ? "succeeded" : "failed",
      summary,
      ...(code === 0 || allowFailure ? {} : { error: `git ${sub} завершился с кодом ${code}` }),
      artifacts: [{ key: contractArtifactKey(env, "script"), kind: contractArtifactKind(env, "json"), payload, summary }],
      output: payload,
    };
  }
};

/** Детерминированный узел trigger: входная точка процесса, отдаёт событие запуска. */
export const triggerNodeExecutor: FactoryNodeExecutor = (env) => {
  const config = env.config ?? {};
  const inputTrigger = typeof env.input?.trigger === "string" ? env.input.trigger.trim() : "";
  const configuredEvent = typeof config.event === "string" ? config.event.trim() : "";
  const events = Array.isArray(config.events)
    ? config.events.filter((v): v is string => typeof v === "string" && !!v.trim())
    : [];
  if (events.length && inputTrigger && !events.includes(inputTrigger)) {
    return {
      status: "skipped",
      summary: `Триггер ${inputTrigger} не входит в события узла`,
      output: { trigger: inputTrigger, events, skipped: true },
    };
  }
  if (configuredEvent && inputTrigger && configuredEvent !== inputTrigger) {
    return {
      status: "skipped",
      summary: `Триггер ${inputTrigger} не совпал с ${configuredEvent}`,
      output: { trigger: inputTrigger, event: configuredEvent, skipped: true },
    };
  }
  const trigger = inputTrigger || configuredEvent || "manual";
  const payload = { trigger, event: configuredEvent || trigger, input: env.input ?? {} };
  const summary = `Триггер: ${trigger}`;
  return {
    status: "succeeded",
    summary,
    artifacts: [
      {
        key: contractArtifactKey(env, "trigger"),
        kind: contractArtifactKind(env, "json"),
        payload,
        summary,
      },
    ],
    output: payload,
  };
};

function lookupValue(root: unknown, rawPath: string): unknown {
  const pathStr = rawPath.replace(/\[(\d+)\]/g, ".$1").trim();
  if (!pathStr) return root;
  let current: unknown = root;
  for (const part of pathStr.split(".")) {
    if (!part) continue;
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const index = Number(part);
      if (!Number.isInteger(index)) return undefined;
      current = current[index];
      continue;
    }
    if (typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function expandTextTemplate(text: string, env: FactoryNodeEnvelope): string {
  return text.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_match, rawPath: string) => {
    const p = rawPath.trim();
    let value: unknown;
    if (p.startsWith("input.")) value = lookupValue(env.input ?? {}, p.slice(6));
    else if (p.startsWith("artifacts.")) value = lookupValue(env.input?.artifacts, p.slice(10));
    else value = lookupValue(env.input ?? {}, p);
    if (value === undefined || value === null) return "";
    return typeof value === "string" ? value : JSON.stringify(value);
  });
}

/** Детерминированный узел text: текст или шаблон с подстановкой входа/артефактов. */
export const textNodeExecutor: FactoryNodeExecutor = (env) => {
  const config = env.config ?? {};
  let text = typeof config.text === "string" ? config.text : "";
  const fromInput = typeof config.from_input === "string" ? config.from_input.trim() : "";
  if (fromInput) {
    const value = fromInput.startsWith("input.")
      ? lookupValue(env.input ?? {}, fromInput.slice(6))
      : lookupValue(env.input ?? {}, fromInput);
    if (value !== undefined && value !== null) {
      text = typeof value === "string" ? value : JSON.stringify(value);
    }
  }
  text = expandTextTemplate(text, env);
  if (!text.trim()) {
    return { status: "failed", summary: "текстовый блок пуст", error: "text-узел: нужен config.text, from_input или непустой вход" };
  }
  const format = typeof config.format === "string" && config.format.trim() ? config.format.trim() : "text";
  const payload = { text, format };
  const summary = `Текст: ${text.length} символов`;
  return {
    status: "succeeded",
    summary,
    artifacts: [
      {
        key: contractArtifactKey(env, "text"),
        kind: contractArtifactKind(env, "text"),
        payload,
        summary,
      },
    ],
    output: payload,
  };
};

/** Детерминированный узел attachment: вложения карточки и файлы рабочей папки. */
export const attachmentNodeExecutor: FactoryNodeExecutor = (env) => {
  const config = env.config ?? {};
  const ids = Array.isArray(config.attachment_ids)
    ? config.attachment_ids.filter((v): v is string => typeof v === "string" && !!v.trim())
    : [];
  const includeTask = config.include_task_attachments !== false;
  type Row = { id: string; file_name: string; mime: string | null; size: number | null; kind: string; created_at: string };
  const rows: Row[] = [];
  if (!env.task_id && ids.length) {
    return { status: "failed", summary: "Нет карточки для вложений", error: "Вложения карточки недоступны запуску без задачи." };
  }
  if (includeTask && env.task_id) {
    const all = db
      .prepare(
        "SELECT id, file_name, mime, size, kind, created_at FROM attachments WHERE task_id = ? AND kind = 'task' ORDER BY created_at",
      )
      .all(env.task_id) as Row[];
    rows.push(...all);
  }
  for (const id of ids) {
    if (rows.some((row) => row.id === id)) continue;
    const row = db
      .prepare("SELECT id, file_name, mime, size, kind, created_at FROM attachments WHERE id = ? AND task_id = ?")
      .get(id, env.task_id) as Row | undefined;
    if (!row) return { status: "failed", summary: "вложение не найдено", error: `вложение ${id} не принадлежит карточке ${env.task_id}` };
    rows.push(row);
  }
  const attachments = rows.map((row) => ({
    id: row.id,
    file_name: row.file_name,
    mime: row.mime,
    size: row.size,
    kind: row.kind,
    created_at: row.created_at,
    uri: `/api/attachments/${row.id}`,
  }));
  const workspace = path.resolve(
    factoryNodeWorkspace({ id: env.run_id, task_id: env.task_id }, config.workspace_policy).path,
  );
  const relPaths = Array.isArray(config.paths)
    ? config.paths.filter((v): v is string => typeof v === "string" && !!v.trim())
    : [];
  const paths: Array<{ path: string; full_path: string; size: number }> = [];
  for (const relative of relPaths) {
    const full = path.resolve(workspace, relative);
    if (full !== workspace && !full.startsWith(workspace + path.sep)) {
      return { status: "failed", summary: "путь вне рабочей папки", error: `путь «${relative}» выходит за рабочую папку узла` };
    }
    if (!fs.existsSync(full)) {
      return { status: "failed", summary: "файл не найден", error: `файл «${relative}» не найден в рабочей папке` };
    }
    const stat = fs.statSync(full);
    paths.push({ path: relative, full_path: full, size: stat.size });
  }
  const payload = { attachments, paths };
  const summary = `Вложений: ${attachments.length}, файлов: ${paths.length}`;
  return {
    status: "succeeded",
    summary,
    artifacts: [
      {
        key: contractArtifactKey(env, "attachments"),
        kind: contractArtifactKind(env, "file"),
        payload,
        summary,
      },
    ],
    output: payload,
  };
};

/** Детерминированный узел condition: выбирает ветку true/false артефактом-ключом. */
export const conditionNodeExecutor: FactoryNodeExecutor = (env) => {
  const config = env.config ?? {};
  const sourceName = typeof config.source === "string" ? config.source.trim() : "";
  let root: unknown = env.input ?? {};
  if (sourceName === "artifacts") root = env.input?.artifacts ?? {};
  else if (sourceName === "input") root = env.input ?? {};
  else if (sourceName.startsWith("artifacts.")) root = lookupValue(env.input?.artifacts, sourceName.slice(10));
  else if (sourceName.startsWith("input.")) root = lookupValue(env.input, sourceName.slice(6));
  const pathName = typeof config.path === "string" ? config.path.trim() : "";
  const value = pathName ? lookupValue(root, pathName) : root;
  const op = typeof config.op === "string" && config.op.trim() ? config.op.trim() : "exists";
  const expected = config.expected !== undefined ? config.expected : config.value;
  let result = false;
  try {
    switch (op) {
      case "exists":
        result = value !== undefined && value !== null;
        break;
      case "not_exists":
        result = value === undefined || value === null;
        break;
      case "empty":
        result =
          value === undefined ||
          value === null ||
          value === "" ||
          (Array.isArray(value) && value.length === 0) ||
          (typeof value === "object" && !Array.isArray(value) && Object.keys(value as object).length === 0);
        break;
      case "non_empty":
        result = !(
          value === undefined ||
          value === null ||
          value === "" ||
          (Array.isArray(value) && value.length === 0) ||
          (typeof value === "object" && !Array.isArray(value) && Object.keys(value as object).length === 0)
        );
        break;
      case "equals":
      case "not_equals": {
        let same: boolean;
        if (value === expected) same = true;
        else if (value === null || value === undefined || expected === undefined) same = false;
        else if (typeof value === "object" || typeof expected === "object") {
          same = JSON.stringify(value) === JSON.stringify(expected);
        } else same = String(value) === String(expected);
        result = op === "equals" ? same : !same;
        break;
      }
      case "contains":
        if (typeof value === "string") result = value.includes(String(expected ?? ""));
        else if (Array.isArray(value)) result = value.some((item) => item === expected || String(item) === String(expected));
        break;
      case "gt":
      case "gte":
      case "lt":
      case "lte": {
        const left = Number(value);
        const right = Number(expected);
        if (!Number.isNaN(left) && !Number.isNaN(right)) {
          result = op === "gt" ? left > right : op === "gte" ? left >= right : op === "lt" ? left < right : left <= right;
        }
        break;
      }
      case "matches":
        result = new RegExp(String(expected ?? "")).test(String(value ?? ""));
        break;
      default:
        return { status: "failed", summary: "неизвестная операция условия", error: `condition-узел: неизвестная op «${op}»` };
    }
  } catch (error) {
    return {
      status: "failed",
      summary: "условие не вычислено",
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const trueKey = typeof config.true_key === "string" && config.true_key.trim() ? config.true_key.trim() : "true";
  const falseKey = typeof config.false_key === "string" && config.false_key.trim() ? config.false_key.trim() : "false";
  const branchKey = result ? trueKey : falseKey;
  const payload = { result, checked: value ?? null, op, path: pathName || null, branch: branchKey };
  const summary = `Условие ${op}: ${result ? "да" : "нет"} (ветка ${branchKey})`;
  return {
    status: "succeeded",
    summary,
    artifacts: [
      {
        key: branchKey,
        kind: contractArtifactKind(env, "json"),
        payload,
        summary,
      },
    ],
    output: payload,
  };
};

/** Выбор lane узла: pi (по умолчанию) или acp (внешний ACP-агент из реестра). */
export function factoryWorkerLane(
  config: Record<string, unknown>,
  skill?: { lane?: unknown } | null,
): { lane: "pi" | "acp"; agentId: string; model?: string } {
  const modelPolicy =
    config.model_policy && typeof config.model_policy === "object" && !Array.isArray(config.model_policy)
      ? (config.model_policy as Record<string, unknown>)
      : {};
  const rawLane =
    typeof config.lane === "string"
      ? config.lane.trim().toLowerCase()
      : typeof skill?.lane === "string"
        ? skill.lane.trim().toLowerCase()
        : "";
  const agentId =
    typeof config.acp_agent_id === "string" && config.acp_agent_id.trim()
      ? config.acp_agent_id.trim()
      : typeof modelPolicy.acp_agent === "string"
        ? modelPolicy.acp_agent.trim()
        : typeof modelPolicy.acp_agent_id === "string"
          ? modelPolicy.acp_agent_id.trim()
          : "";
  const lane = rawLane === "acp" || (rawLane !== "pi" && agentId) ? "acp" : "pi";
  const model =
    typeof config.acp_model === "string" && config.acp_model.trim()
      ? config.acp_model.trim()
      : typeof modelPolicy.acp_model === "string" && modelPolicy.acp_model.trim()
        ? modelPolicy.acp_model.trim()
        : undefined;
  return { lane, agentId, ...(model ? { model } : {}) };
}

/** Узел worker: назначенный исполнитель — навык и/или промпт-ТЗ, инструменты. */
export const workerNodeExecutor: FactoryNodeExecutor = async (env) => {
  const config = env.config ?? {};
  const prompt = (typeof config.prompt === "string"
    ? config.prompt
    : typeof config.instruction === "string"
      ? config.instruction
      : "").trim();
  const skillId = typeof config.skill_id === "string" ? config.skill_id.trim() : "";
  let instructions = prompt;
  let skill: FactorySkillPackage | null = null;
  let effectiveContract = env.output_contract && Object.keys(env.output_contract).length ? env.output_contract : {};
  if (skillId) {
    const version = typeof config.version === "number" && Number.isInteger(config.version) && config.version >= 1 ? config.version : 1;
    const loaded = loadFactorySkill(skillId, version);
    if (!loaded.skill) {
      return { status: "failed", summary: `навык ${skillId} v${version} не найден`, error: loaded.reason };
    }
    skill = loaded.skill;
    instructions = loaded.skill.instructions + (prompt ? "\n\n## Задание (ТЗ)\n" + prompt : "");
    if (!Object.keys(effectiveContract).length) effectiveContract = loaded.skill.output_contract ?? {};
  }
  if (!instructions) {
    return { status: "failed", summary: "worker-узел без задания", error: "нужен config.skill_id или config.instruction/prompt" };
  }
  const workspacePolicy = config.workspace_policy ?? skill?.workspace_policy;
  const effectiveEnvelope: FactoryNodeEnvelope = {
    ...env,
    output_contract: effectiveContract,
    workspace: factoryNodeWorkspace({ id: env.run_id, task_id: env.task_id }, workspacePolicy),
  };
  const lane = factoryWorkerLane(config, skill ? { lane: skill.lane } : null);
  if (lane.lane === "acp") {
    if (!lane.agentId) {
      return {
        status: "blocked",
        summary: "ACP-агент не указан",
        blocked: { kind: "capability", reason: "для lane=acp нужен acp_agent_id или model_policy.acp_agent" },
      };
    }
    return runFactoryAcpAgentWorker(effectiveEnvelope, {
      instructions,
      agentId: lane.agentId,
      workspacePolicy,
      ...(lane.model ? { model: lane.model } : {}),
      timeoutSec: typeof config.timeout_sec === "number" ? config.timeout_sec : skill?.timeout_sec,
      maxFixRounds: typeof config.max_fix_rounds === "number" ? config.max_fix_rounds : undefined,
    });
  }
  return runFactoryAgentWorker(effectiveEnvelope, {
    instructions,
    tools: config.tools ?? skill?.tools,
    toolPreset: config.tool_preset ?? skill?.tool_preset,
    modelPolicy: (config.model_policy as Record<string, unknown>) ?? skill?.model_policy ?? env.model_policy ?? {},
    maxTurns:
      typeof config.max_turns === "number"
        ? config.max_turns
        : skill?.max_turns,
    timeoutSec:
      typeof config.timeout_sec === "number"
        ? config.timeout_sec
        : skill?.timeout_sec,
    maxFixRounds: typeof config.max_fix_rounds === "number" ? config.max_fix_rounds : undefined,
  });
};

/** Узел skill: версионированный пакет из server/src/factories/skills. */
export const skillNodeExecutor: FactoryNodeExecutor = async (env) => {
  const config = env.config ?? {};
  const skillId = typeof config.skill_id === "string" ? config.skill_id.trim() : "";
  if (!skillId) return { status: "failed", summary: "skill-узел без skill_id", error: "config.skill_id обязателен" };
  const version = typeof config.version === "number" && Number.isInteger(config.version) && config.version >= 1 ? config.version : 1;
  const loaded = loadFactorySkill(skillId, version);
  if (!loaded.skill) {
    return { status: "failed", summary: `навык ${skillId} v${version} не найден`, error: loaded.reason };
  }
  const skill = loaded.skill;
  const extra = typeof config.instruction === "string" && config.instruction.trim()
    ? "\n\n## Дополнительно к навыку\n" + config.instruction.trim()
    : "";
  const nodeContract = env.output_contract && Object.keys(env.output_contract).length ? env.output_contract : {};
  const skillContract = skill.output_contract ?? {};
  const effectiveContract = Object.keys(nodeContract).length ? nodeContract : skillContract;
  const workspacePolicy = config.workspace_policy ?? skill.workspace_policy;
  const effectiveEnvelope: FactoryNodeEnvelope = {
    ...env,
    output_contract: effectiveContract,
    workspace: factoryNodeWorkspace({ id: env.run_id, task_id: env.task_id }, workspacePolicy),
  };
  const lane = factoryWorkerLane(config, { lane: (skill as { lane?: unknown }).lane });
  if (lane.lane === "acp") {
    if (!lane.agentId) {
      return {
        status: "blocked",
        summary: "ACP-агент не указан",
        blocked: { kind: "capability", reason: "для lane=acp нужен acp_agent_id или model_policy.acp_agent" },
      };
    }
    return runFactoryAcpAgentWorker(effectiveEnvelope, {
      instructions: skill.instructions + extra,
      agentId: lane.agentId,
      workspacePolicy,
      ...(lane.model ? { model: lane.model } : {}),
      timeoutSec: typeof config.timeout_sec === "number" ? config.timeout_sec : skill.timeout_sec,
      maxFixRounds: typeof config.max_fix_rounds === "number" ? config.max_fix_rounds : undefined,
    });
  }
  return runFactoryAgentWorker(effectiveEnvelope, {
    instructions: skill.instructions + extra,
    tools: config.tools ?? skill.tools,
    toolPreset: config.tool_preset ?? skill.tool_preset,
    modelPolicy: (config.model_policy as Record<string, unknown>) ?? skill.model_policy ?? env.model_policy ?? {},
    maxTurns: typeof config.max_turns === "number" ? config.max_turns : skill.max_turns,
    timeoutSec: typeof config.timeout_sec === "number" ? config.timeout_sec : skill.timeout_sec,
    maxFixRounds: typeof config.max_fix_rounds === "number" ? config.max_fix_rounds : undefined,
  });
};

/** Детерминированный узел merge: собирает артефакты всех вошедших веток в один. */
export const mergeNodeExecutor: FactoryNodeExecutor = (env) => {
  const config = env.config ?? {};
  const all = (env.input?.artifacts ?? {}) as Record<string, unknown>;
  const include = Array.isArray(config.include)
    ? config.include.filter((v): v is string => typeof v === "string" && !!v.trim())
    : [];
  const keys = include.length ? include : Object.keys(all).sort();
  const mode = config.mode === "any" ? "any" : "all";
  const merged: Record<string, unknown> = {};
  for (const key of keys) {
    if (all[key] !== undefined) merged[key] = all[key];
  }
  const present = Object.keys(merged).length;
  if (mode === "all" && include.length > 0 && present < include.length) {
    return { status: "failed", summary: "не все ветки слияния сработали", error: `merge-узел: нет артефактов ${include.filter((k) => merged[k] === undefined).join(", ")}` };
  }
  const payload = { merged, keys: Object.keys(merged), mode };
  const summary = `Слияние: ${Object.keys(merged).length} артефактов`;
  return {
    status: "succeeded",
    summary,
    artifacts: [{ key: contractArtifactKey(env, "merged"), kind: contractArtifactKind(env, "json"), payload, summary }],
    output: payload,
  };
};

/** Детерминированный узел wait (пауза): ждёт seconds или до ISO-времени until (не дольше 5 минут). */
export const waitNodeExecutor: FactoryNodeExecutor = async (env) => {
  const config = env.config ?? {};
  let seconds = typeof config.seconds === "number" && Number.isFinite(config.seconds) ? config.seconds : 0;
  if (typeof config.until === "string" && config.until.trim()) {
    const target = Date.parse(config.until);
    if (!Number.isNaN(target)) seconds = Math.max(seconds, (target - Date.now()) / 1000);
  }
  seconds = Math.min(300, Math.max(0, seconds));
  if (seconds > 0) await new Promise((resolve) => setTimeout(resolve, Math.round(seconds * 1000)));
  const payload = { waited_seconds: seconds, until: typeof config.until === "string" ? config.until : null };
  const summary = seconds > 0 ? `Пауза ${seconds} с` : "Пауза не нужна";
  return {
    status: "succeeded",
    summary,
    artifacts: [{ key: contractArtifactKey(env, "waited"), kind: contractArtifactKind(env, "json"), payload, summary }],
    output: payload,
  };
};

/** Детерминированный узел loop (цикл): повторяет встроенный скрипт до условия или лимита. */
export const loopNodeExecutor: FactoryNodeExecutor = async (env) => {
  const config = env.config ?? {};
  const rawMax = typeof config.max_iterations === "number" ? Math.floor(config.max_iterations) : 10;
  const maxIterations = Math.min(50, Math.max(1, rawMax));
  const builtin = typeof config.builtin === "string" && config.builtin.trim() ? config.builtin.trim() : "noop";
  const script = scripts.get(builtin);
  if (!script) return { status: "failed", summary: `неизвестный встроенный скрипт цикла: ${builtin}`, error: `loop-узел: нет скрипта ${builtin}` };
  const op = typeof config.op === "string" && config.op.trim() ? config.op.trim() : "";
  const pathName = typeof config.path === "string" ? config.path.trim() : "";
  const topKey = typeof config.top_key === "string" && config.top_key.trim() ? config.top_key.trim() : "loop";
  const expected = config.expected !== undefined ? config.expected : config.value;
  let lastOutput: unknown = null;
  let iterations = 0;
  let stopped = "limit";
  for (let i = 1; i <= maxIterations; i++) {
    iterations = i;
    const iterationInput = { ...(env.input ?? {}), loop: { iteration: i, previous: lastOutput } };
    const result = await script({ ...env, input: iterationInput });
    lastOutput = result.output ?? null;
    if (result.status !== "succeeded") {
      return {
        status: result.status,
        summary: result.summary ?? `цикл остановлен на шаге ${i}`,
        ...(result.error ? { error: result.error } : {}),
        ...(result.artifacts ? { artifacts: result.artifacts } : {}),
        output: { iterations, last: lastOutput },
      };
    }
    if (op) {
      const value = pathName ? lookupValue(lastOutput, pathName) : lastOutput;
      const done = (() => {
        try {
          if (op === "exists") return value !== undefined && value !== null;
          if (op === "not_exists") return value === undefined || value === null;
          if (op === "empty") return value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
          if (op === "non_empty") return !(value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0));
          if (op === "equals") return value === expected || String(value) === String(expected);
          if (op === "not_equals") return !(value === expected || String(value) === String(expected));
          if (op === "contains") return typeof value === "string" ? value.includes(String(expected ?? "")) : Array.isArray(value) && value.some((v) => v === expected || String(v) === String(expected));
          if (op === "gt") return Number(value) > Number(expected);
          if (op === "gte") return Number(value) >= Number(expected);
          if (op === "lt") return Number(value) < Number(expected);
          if (op === "lte") return Number(value) <= Number(expected);
          if (op === "matches") return new RegExp(String(expected ?? "")).test(String(value ?? ""));
        } catch { return false; }
        return false;
      })();
      if (done) { stopped = "condition"; break; }
    }
  }
  const payload = { [topKey]: { iterations, stopped, last: lastOutput } };
  const summary = `Цикл: ${iterations} итер. (${stopped === "condition" ? "условие" : "лимит"})`;
  return {
    status: "succeeded",
    summary,
    artifacts: [{ key: contractArtifactKey(env, "loop"), kind: contractArtifactKind(env, "json"), payload, summary }],
    output: { [topKey]: payload[topKey], iterations, stopped, last: lastOutput },
  };
};

// Детерминированные виды и агентские исполнители регистрируются сразу.
registerFactoryExecutor("trigger", triggerNodeExecutor);
registerFactoryExecutor("context", contextNodeExecutor);
registerFactoryExecutor("script", scriptNodeExecutor);
registerFactoryExecutor("skill", skillNodeExecutor);
registerFactoryExecutor("worker", workerNodeExecutor);
registerFactoryExecutor("condition", conditionNodeExecutor);
registerFactoryExecutor("text", textNodeExecutor);
registerFactoryExecutor("attachment", attachmentNodeExecutor);
registerFactoryExecutor("wait", waitNodeExecutor);
registerFactoryExecutor("merge", mergeNodeExecutor);
registerFactoryExecutor("loop", loopNodeExecutor);
// На случай порядка импорта — экспортируем виды явно (константа читается тестами).
export const DEFAULT_FACTORY_EXECUTOR_KINDS: readonly FactoryNodeKind[] = [
  "trigger",
  "context",
  "script",
  "skill",
  "worker",
  "condition",
  "text",
  "attachment",
  "wait",
  "merge",
  "loop",
];
