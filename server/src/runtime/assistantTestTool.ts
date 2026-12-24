import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, realpath, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import type { Tool } from "./universalTaskflow.js";

const MAX_FILES = 20;
const MAX_WORKERS = 4;
const DEFAULT_TIMEOUT_SECONDS = 30;
const MAX_TIMEOUT_SECONDS = 120;
const MAX_OUTPUT_CHARS = 6000;
const MAX_LOG_CHARS = 200_000;
const LOG_DIR = path.join(os.homedir(), ".local", "state", "taskflow-test-logs");

const FILE_RE = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9_./@\-]+$/;

type RunResult = {
  exit_code: number | null;
  passed: number | null;
  failed: number | null;
  skipped: number | null;
  timed_out: boolean;
  short_output: string;
  log_id: string;
  log_path: string;
  command: string[];
};

function cleanPath(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`Укажи ${label}.`);
  const trimmed = value.trim();
  if (trimmed.includes("\0") || trimmed.includes("\n") || trimmed.includes("\r")) {
    throw new Error(`Недопустимый ${label}.`);
  }
  return trimmed;
}

async function resolveProjectPath(input: unknown): Promise<string> {
  const raw = cleanPath(input, "project_path");
  if (!path.isAbsolute(raw)) throw new Error("project_path должен быть абсолютным путём.");
  const resolved = await realpath(raw).catch(() => {
    throw new Error("project_path не найден: " + raw);
  });
  const st = await stat(resolved).catch(() => null);
  if (!st?.isDirectory()) throw new Error("project_path должен быть существующей директорией: " + raw);
  return resolved;
}

function normalizeTestFile(input: unknown, index: number): string {
  const raw = cleanPath(input, `files[${index}]`);
  if (path.isAbsolute(raw)) throw new Error(`files[${index}] должен быть относительным путём.`);
  if (raw.startsWith("-")) throw new Error(`files[${index}] не должен начинаться с '-'.`);
  if (raw.includes("\\") || !FILE_RE.test(raw)) {
    throw new Error(`Недопустимый путь тестового файла: ${raw}`);
  }
  if (!/\.(?:[cm]?[jt]sx?)(?:$)/u.test(raw)) {
    throw new Error(`files[${index}] должен быть тестовым файлом (.ts/.tsx/.js/.mjs/.cjs/.mts/.cts): ${raw}`);
  }
  return raw.replace(/\/+/g, "/");
}

async function resolveVitestBin(projectPath: string): Promise<{ file: string; prefixArgs: string[] }> {
  const bin = path.join(projectPath, "node_modules", ".bin", "vitest");
  const binSt = await stat(bin).catch(() => null);
  if (binSt?.isFile()) return { file: bin, prefixArgs: [] };
  const mjs = path.join(projectPath, "node_modules", "vitest", "vitest.mjs");
  const mjsSt = await stat(mjs).catch(() => null);
  if (mjsSt?.isFile()) return { file: process.execPath, prefixArgs: [mjs] };
  throw new Error("В project_path не найден vitest (node_modules/.bin/vitest). Точечный запуск доступен только для проектов с vitest.");
}

function parseCounts(text: string): { passed: number | null; failed: number | null; skipped: number | null } {
  const clean = text.replace(/\x1B\[[0-9;]*m/g, "");
  // Предпочитаем строку "Tests ..." (счётчик тестов), а не "Test Files ...".
  const testsLine = clean.split("\n").find((line) => /^\s*Tests\s+\d/i.test(line)) ?? clean;
  const pick = (source: string, re: RegExp): number | null => {
    const m = source.match(re);
    return m ? Number(m[1]) : null;
  };
  const passed = pick(testsLine, /\b(\d+)\s+passed\b/i) ?? pick(clean, /\b(\d+)\s+passed\b/i);
  const failed = pick(testsLine, /\b(\d+)\s+failed\b/i) ?? pick(clean, /\b(\d+)\s+failed\b/i);
  const skipped = pick(testsLine, /\b(\d+)\s+skipped\b/i) ?? pick(clean, /\b(\d+)\s+skipped\b/i);
  return { passed, failed, skipped };
}

function shortOutput(text: string): string {
  const clean = text.replace(/\x1B\[[0-9;]*m/g, "").trim();
  if (clean.length <= MAX_OUTPUT_CHARS) return clean;
  return clean.slice(0, 1200) + "\n...\n" + clean.slice(-MAX_OUTPUT_CHARS + 1206);
}

async function runVitest(opts: {
  projectPath: string;
  files: string[];
  maxWorkers: number;
  timeoutSeconds: number;
  signal?: AbortSignal;
}): Promise<RunResult> {
  const { file, prefixArgs } = await resolveVitestBin(opts.projectPath);
  const args = [
    ...prefixArgs,
    "run",
    "--reporter=verbose",
    `--maxWorkers=${opts.maxWorkers}`,
    ...opts.files,
  ];
  const command = [file, ...args];
  const started = Date.now();
  const logId = randomUUID();
  await mkdir(LOG_DIR, { recursive: true });
  const logPath = path.join(LOG_DIR, `${logId}.log`);

  let output = "";
  let timedOut = false;
  let exitCode: number | null = null;

  await new Promise<void>((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: opts.projectPath,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      env: { ...process.env, FORCE_COLOR: "0", CI: "1" },
    });
    const append = (chunk: Buffer | string) => {
      if (output.length >= MAX_LOG_CHARS) return;
      output += String(chunk);
      if (output.length > MAX_LOG_CHARS) output = output.slice(0, MAX_LOG_CHARS) + "\n...[output truncated]...";
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("error", reject);

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
      setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } }, 2000).unref();
    }, opts.timeoutSeconds * 1000);
    timer.unref?.();

    const onAbort = () => {
      timedOut = timedOut; // keep flag as-is; abort is external
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
    };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.on("close", (code) => {
      clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
      exitCode = code;
      resolve();
    });
  });

  const durationMs = Date.now() - started;
  const counts = parseCounts(output);
  const header = `# taskflow_test_files\n# project_path: ${opts.projectPath}\n# files: ${opts.files.join(", ")}\n# max_workers: ${opts.maxWorkers}\n# timeout_seconds: ${opts.timeoutSeconds}\n# duration_ms: ${durationMs}\n# exit_code: ${exitCode}\n# timed_out: ${timedOut}\n\n`;
  await writeFile(logPath, header + output, "utf8").catch(() => {});

  return {
    exit_code: exitCode,
    passed: counts.passed,
    failed: counts.failed,
    skipped: counts.skipped,
    timed_out: timedOut,
    short_output: shortOutput(output) || (timedOut ? "Тест остановлен по таймауту." : "(нет вывода)"),
    log_id: logId,
    log_path: logPath,
    command: command.map((c) => (c === file ? path.basename(c) : c)),
  };
}

export function assistantTestFilesTool(): Tool {
  return {
    name: "taskflow_test_files",
    description:
      "Управляемый запуск точечных тестов без shell: только явные тестовые файлы в указанном проекте (vitest). " +
      "Без полного прогона, без сборки, без перезапуска. " +
      "Возвращает exit_code, passed/failed/skipped, короткий вывод и log_id/log_path полного лога.",
    parameters: Type.Object({
      project_path: Type.String({ description: "Абсолютный путь проекта (каталог с node_modules/vitest)." }),
      files: Type.Array(Type.String({ description: "Относительный путь тестового файла." }), { minItems: 1, maxItems: MAX_FILES, description: "Явный список тестовых файлов." }),
      max_workers: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_WORKERS, description: "Число воркеров vitest, максимум 4." })),
      timeout_seconds: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_TIMEOUT_SECONDS, description: "Таймаут запуска в секундах, по умолчанию 30." })),
    }, { additionalProperties: false }),
    async execute(_id: string, raw: any, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const projectPath = await resolveProjectPath(raw?.project_path);
      const filesRaw = raw?.files;
      if (!Array.isArray(filesRaw) || filesRaw.length === 0) throw new Error("Укажи files — явный список тестовых файлов.");
      if (filesRaw.length > MAX_FILES) throw new Error(`Слишком много файлов: максимум ${MAX_FILES}.`);
      const files = filesRaw.map((f: unknown, i: number) => normalizeTestFile(f, i));
      const maxWorkers = raw?.max_workers === undefined ? 1 : raw.max_workers;
      if (!Number.isInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > MAX_WORKERS) {
        throw new Error(`max_workers должен быть целым числом от 1 до ${MAX_WORKERS}.`);
      }
      const timeoutSeconds = raw?.timeout_seconds === undefined ? DEFAULT_TIMEOUT_SECONDS : raw.timeout_seconds;
      if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > MAX_TIMEOUT_SECONDS) {
        throw new Error(`timeout_seconds должен быть целым числом от 1 до ${MAX_TIMEOUT_SECONDS}.`);
      }
      const result = await runVitest({ projectPath, files, maxWorkers, timeoutSeconds, signal });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
        details: { tool: "taskflow_test_files", log_id: result.log_id, exit_code: result.exit_code },
      };
    },
  };
}
