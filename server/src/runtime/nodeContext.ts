// Сборщик узкого контекста для узла `context` (MAK-408, этап 1).
//
// Детерминированный, без LLM: собирает из фактов запуска (карточка, вход
// запуска, уже полученные артефакты, файлы рабочей папки запуска) текстовый
// блок и список ссылок. Лимит max_tokens режет текст по грубой оценке 4
// символа = 1 токен; max_files ограничивает число файлов.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import db from "../db.js";
import { listArtifacts } from "../lib/factoryStore.js";
import { projectRepo, roleWorkspace } from "./roleWorkspace.js";

export interface NodeContextArtifact {
  text: string;
  refs: string[];
  payload: Record<string, unknown>;
}

const TASK_FIELDS = [
  "title",
  "description",
  "expected_result",
  "status",
  "priority",
  "due_date",
  "project_id",
  "created_at",
] as const;

/** Рабочая папка запуска (артефакты и файлы узлов). Окружение — как у прогонов ролей. */
export function factoryRunWorkspace(runId: string): string {
  const base = process.env.TASKFLOW_RUNS_DIR || path.join(os.homedir(), ".local", "state", "taskflow-runs");
  const dir = path.join(base, "factory", runId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Рабочая папка узла по workspace_policy: task_worktree или папка запуска. */
export function factoryNodeWorkspace(
  run: { id: string; task_id: string | null },
  policy?: unknown,
): { kind: string; path: string } {
  if (policy === "task_worktree" && run.task_id) {
    try {
      const repo = projectRepo(run.task_id);
      const dir = roleWorkspace(run.task_id, repo);
      return { kind: "task_worktree", path: dir };
    } catch (error) {
      console.warn(
        "[factory] не удалось завести worktree задачи, работаю в папке запуска:",
        error instanceof Error ? error.message : error,
      );
    }
  }
  return { kind: "factory_run", path: factoryRunWorkspace(run.id) };
}

function asStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && !!v.trim()) : [];
}

/**
 * Собрать контекст по config узла context.
 * Возвращает null, если собирать нечего (причина в reason).
 */
export function buildNodeContext(input: {
  runId: string;
  taskId: string | null;
  nodeKey: string;
  input: Record<string, unknown>;
  config: Record<string, unknown>;
}): { context: NodeContextArtifact } | { context: null; reason: string } {
  const config = input.config ?? {};
  const sources = asStringList(config.sources);
  const effectiveSources = sources.length ? sources : input.taskId ? ["task", "artifacts"] : ["artifacts"];
  const include = (config.include && typeof config.include === "object" ? config.include : {}) as Record<string, unknown>;
  const maxTokens =
    typeof config.max_tokens === "number" && Number.isFinite(config.max_tokens) && config.max_tokens > 0
      ? Math.floor(config.max_tokens)
      : 8000;
  const maxFiles =
    typeof config.max_files === "number" && Number.isFinite(config.max_files) && config.max_files >= 0
      ? Math.floor(config.max_files)
      : 20;

  const sections: string[] = [];
  const refs: string[] = [];
  const taskFields = asStringList(include.task_fields);
  const wantedTaskFields = taskFields.length ? taskFields : ["title", "description"];
  const artifactKeys = asStringList(include.artifact_keys);

  if (effectiveSources.includes("task") && input.taskId) {
    const task = db
      .prepare("SELECT * FROM tasks WHERE id = ?")
      .get(input.taskId) as Record<string, unknown> | undefined;
    if (task) {
      const lines: string[] = [];
      for (const field of wantedTaskFields) {
        if (!TASK_FIELDS.includes(field as (typeof TASK_FIELDS)[number])) continue;
        const value = task[field];
        if (value === null || value === undefined || String(value).trim() === "") continue;
        lines.push(`${field}: ${String(value)}`);
        refs.push(`task:${field}`);
      }
      if (lines.length) sections.push("## Задача\n" + lines.join("\n"));
    }
  }

  if (effectiveSources.includes("artifacts")) {
    const artifacts = listArtifacts(input.runId).filter(
      (a) => !artifactKeys.length || artifactKeys.includes(a.artifact_key) || artifactKeys.includes(a.key),
    );
    const lines: string[] = [];
    for (const artifact of artifacts) {
      if (artifact.kind === "context" && artifact.artifact_key === "context") {
        // уже собранный контекст не пересобираем в новый контекст
        continue;
      }
      const payload = artifact.payload ?? {};
      const textPart =
        typeof payload.text === "string"
          ? payload.text
          : typeof payload.summary === "string"
            ? payload.summary
            : JSON.stringify(payload);
      const clipped = textPart.length > 4000 ? textPart.slice(0, 4000) + "…[обрезано]" : textPart;
      lines.push(`### ${artifact.artifact_key} (${artifact.kind})\n${artifact.summary ? artifact.summary + "\n" : ""}${clipped}`);
      refs.push(`artifact:${artifact.id}:${artifact.artifact_key}`);
    }
    if (lines.length) sections.push("## Артефакты\n" + lines.join("\n\n"));
  }

  if (effectiveSources.includes("files")) {
    const files = asStringList(include.files).slice(0, maxFiles);
    const workspace = path.resolve(factoryRunWorkspace(input.runId));
    const lines: string[] = [];
    for (const relative of files) {
      const full = path.resolve(workspace, relative);
      if (full !== workspace && !full.startsWith(workspace + path.sep)) {
        lines.push(`### ${relative}\n(путь вне рабочей папки запуска — пропущено)`);
        continue;
      }
      try {
        const stat = fs.statSync(full);
        if (!stat.isFile()) continue;
        const body = fs.readFileSync(full, "utf8").slice(0, 8000);
        lines.push(`### ${relative}\n${body}`);
        refs.push(`file:${relative}`);
      } catch {
        lines.push(`### ${relative}\n(файл не найден)`);
      }
    }
    if (lines.length) sections.push("## Файлы\n" + lines.join("\n\n"));
  }

  const runInputText = JSON.stringify(input.input ?? {});
  if (runInputText && runInputText !== "{}") sections.push("## Вход\n" + runInputText);

  let text = sections.join("\n\n").trim();
  if (!text) {
    return { context: null, reason: `нечего собрать в контекст: источники ${effectiveSources.join(", ")} пусты` };
  }
  const maxChars = maxTokens * 4;
  if (text.length > maxChars) {
    text = text.slice(0, Math.max(0, maxChars - 24)) + "\n…[контекст обрезан]";
  }
  return {
    context: {
      text,
      refs,
      payload: { text, refs, node_key: input.nodeKey, sources: effectiveSources },
    },
  };
}
