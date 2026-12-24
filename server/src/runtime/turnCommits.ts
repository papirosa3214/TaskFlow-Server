// Коммиты, сделанные ролью за ход (владелец 19.11.2026).
//
// Зачем: владелец хочет видеть, какие коммиты оставил ход роли, и позже —
// предлагать откат этих коммитов при удалении сообщения (`git revert`, без
// переписывания истории). Здесь только память: список SHA, появившихся за ход
// в репозиториях, где роль работала.
//
// Почему так, а не по выводу bash: роль может `cd` в любой проект и работать с
// несколькими репозиториями за ход, а аудит инструментов аргументы команд не
// хранит. Поэтому снимок берётся у самих репозиториев: перед каждой командой
// роль-терминала запоминаем HEAD и верхушку reflog затронутых папок, после
// команды смотрим, что появилось. Ошибки git молча пропускаются: память о
// коммитах не должна ломать ход роли.
//
// Какие коммиты считать «своими» (ревью 19.11.2026). `git rev-list old..new`
// врал: pull, merge чужой ветки, rebase и checkout приносили в список чужие
// коммиты. Достоверный источник — reflog HEAD: запись `commit:` (и
// `commit (amend):`) появляется только там, где коммит создал сам ход, и
// отсутствует у pull/merge/rebase/checkout. Если reflog недоступен
// (`core.logAllRefUpdates=false`) или переписан, откатываемся к rev-list с
// отсечением merge и коммитов, сделанных до начала команды.
//
// Все вызовы git асинхронные (`execFile`): bash роли ждёт снимок в событии
// node, и синхронный git останавливал весь сервер на время работы с диском.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import db from "../db.js";

export interface TurnCommitRow {
  turn_id: string;
  message_id: string | null;
  chat_id: string | null;
  task_id: string | null;
  repo: string;
  sha: string;
}

export interface TurnCommitScope {
  chatId?: string | null;
  taskId?: string | null;
}

/** Снимок репозитория на момент последней проверки. */
interface RepoSnapshot {
  /** HEAD на момент снимка. */
  head: string;
  /** Верхняя запись reflog HEAD (`<sha> <тема>`), null — reflog недоступен. */
  reflogTop: string | null;
  /** Когда снят снимок (мс): отсекает чужие коммиты при откате к rev-list. */
  startedAt: number;
}

interface TurnState {
  scope: TurnCommitScope;
  /** Репозиторий (корень рабочей копии) → снимок на момент последней проверки. */
  snapshots: Map<string, RepoSnapshot>;
  commits: Array<{ repo: string; sha: string }>;
}

const turns = new Map<string, TurnState>();

/** Сколько верхних записей reflog запоминаем, чтобы найти границу команды. */
const REFLOG_LIMIT = 100;

/** Буфер на вывод git: rev-list длинной истории не должен падать по ENOBUFS. */
const GIT_MAX_BUFFER = 32 * 1024 * 1024;

const execFileAsync = promisify(execFile);

async function git(repo: string, args: string[]): Promise<string | null> {
  try {
    const result = await execFileAsync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: GIT_MAX_BUFFER,
    });
    return String(result.stdout ?? "").trim();
  } catch {
    return null;
  }
}

/** Корень рабочей копии для папки или null, если это не git-репозиторий. */
export async function repoRoot(dir: string | null | undefined): Promise<string | null> {
  if (!dir) return null;
  const abs = path.resolve(dir);
  try {
    if (!fs.statSync(abs).isDirectory()) return null;
  } catch {
    return null;
  }
  // `.git` может быть файлом (worktree, подмодуль) — проверять его не нужно:
  // папка внутри репозитория поднимается к корню силами самого git.
  const root = await git(abs, ["rev-parse", "--show-toplevel"]);
  return root ? root : null;
}

async function headOf(root: string): Promise<string | null> {
  const head = await git(root, ["rev-parse", "HEAD"]);
  return head ? head : null;
}

/** Верхние записи reflog HEAD (`<sha> <тема>`), свежие первыми. */
async function reflogEntries(root: string): Promise<string[] | null> {
  const out = await git(root, [
    "reflog",
    "show",
    "HEAD",
    "--format=%H %gs",
    "-n",
    String(REFLOG_LIMIT),
  ]);
  if (out === null) return null;
  return out ? out.split("\n").filter(Boolean) : [];
}

/**
 * Папки, которых может коснуться команда: рабочая папка роли, `cd …` внутри
 * команды и `git -C …`. Лишние просто не окажутся репозиториями.
 */
export function commandDirs(command: unknown, baseCwd: string): string[] {
  const out = new Set<string>([baseCwd]);
  if (typeof command === "string" && command) {
    const cd = /(?:^|[\s;&|(])cd\s+("[^"]+"|'[^']+'|[^\s;&|)]+)/g;
    for (const m of command.matchAll(cd)) {
      const raw = m[1].replace(/^["']|["']$/g, "");
      if (raw.startsWith("-")) continue;
      out.add(path.resolve(baseCwd, raw.replace(/^~(?=\/|$)/, process.env.HOME ?? "~")));
    }
    const dashC = /\bgit\s+(?:-C|-c\s+\S+\s+-C)\s+("[^"]+"|'[^']+'|\S+)/g;
    for (const m of command.matchAll(dashC)) {
      const raw = m[1].replace(/^["']|["']$/g, "");
      out.add(path.resolve(baseCwd, raw));
    }
  }
  return [...out];
}

function stateOf(turnId: string, scope: TurnCommitScope = {}): TurnState {
  let state = turns.get(turnId);
  if (!state) {
    // Ход, который не дошёл до финала (сбой процесса, обрыв), не должен
    // растить карту бесконечно: держим в памяти только последние ходы.
    if (turns.size > 500) {
      const oldest = turns.keys().next().value;
      if (oldest !== undefined) turns.delete(oldest);
    }
    state = { scope, snapshots: new Map(), commits: [] };
    turns.set(turnId, state);
  }
  if (scope.chatId !== undefined) state.scope.chatId = scope.chatId;
  if (scope.taskId !== undefined) state.scope.taskId = scope.taskId;
  return state;
}

/** Начало хода: помним, к чему привязать найденные коммиты. */
export function beginTurnCommits(turnId: string, scope: TurnCommitScope = {}): void {
  stateOf(turnId, scope);
}

async function snapshotOf(root: string): Promise<RepoSnapshot | null> {
  const head = await headOf(root);
  if (!head) return null;
  const entries = await reflogEntries(root);
  return {
    head,
    reflogTop: entries && entries.length ? entries[0] : null,
    startedAt: Date.now(),
  };
}

async function observe(turnId: string, dirs: string[]): Promise<string[]> {
  const state = stateOf(turnId);
  const roots: string[] = [];
  for (const dir of dirs) {
    const root = await repoRoot(dir);
    if (!root) continue;
    roots.push(root);
    if (!state.snapshots.has(root)) {
      const snapshot = await snapshotOf(root);
      if (snapshot) state.snapshots.set(root, snapshot);
    }
  }
  return roots;
}

/** Запись reflog о коммите, созданном самим ходом (не pull/merge/rebase). */
function isTurnCommitEntry(entry: string): boolean {
  const subject = entry.slice(entry.indexOf(" ") + 1);
  return subject.startsWith("commit:") || subject.startsWith("commit (amend):");
}

function shaOfEntry(entry: string): string {
  return entry.slice(0, entry.indexOf(" "));
}

/**
 * Коммиты, созданные ходом в репозитории: по reflog HEAD — только записи
 * `commit:`/`commit (amend):`, появившиеся за команду. null — прочитать не
 * удалось (git подвёл), тогда снимок не обновляется и следующий compare догонит.
 */
async function commitsCreatedByTurn(root: string, before: RepoSnapshot): Promise<string[] | null> {
  const entries = await reflogEntries(root);
  if (entries && before.reflogTop) {
    const idx = entries.indexOf(before.reflogTop);
    // Верхушка прежнего снимка на месте — всё выше неё создано командой.
    if (idx >= 0) return entries.slice(0, idx).filter(isTurnCommitEntry).map(shaOfEntry);
  }
  return revListSince(root, before);
}

/**
 * Откат, когда reflog недоступен или переписан: `old..HEAD` без merge и без
 * коммитов, сделанных раньше начала команды (`--not --remotes` отсекает то,
 * что уже лежит в удалённых ветках).
 */
async function revListSince(root: string, before: RepoSnapshot): Promise<string[] | null> {
  const sinceIso = new Date(before.startedAt - 2_000).toISOString();
  const out = await git(root, [
    "rev-list",
    "--reverse",
    "--no-merges",
    `${before.head}..HEAD`,
    "--not",
    "--remotes",
    `--since=${sinceIso}`,
  ]);
  if (out === null) return null;
  return out.split("\n").filter(Boolean);
}

/** Новые коммиты в репозитории с момента последнего снимка. */
async function compare(turnId: string, root: string): Promise<void> {
  const state = stateOf(turnId);
  const before = state.snapshots.get(root);
  if (!before) return;
  const after = await headOf(root);
  if (!after) return;
  if (before.head === after) return;
  const shas = await commitsCreatedByTurn(root, before);
  // git подвёл — снимок остаётся прежним, следующий compare догонит.
  if (shas === null) return;
  for (const sha of shas) {
    const seen = state.commits.some((c) => c.repo === root && c.sha === sha);
    if (!seen) state.commits.push({ repo: root, sha });
  }
  const snapshot = await snapshotOf(root);
  if (snapshot) state.snapshots.set(root, snapshot);
}

type BashToolLike = { name: string; execute: (...args: any[]) => Promise<any> };

/**
 * Обёртка bash роли: до команды — снимок HEAD и reflog затронутых
 * репозиториев, после — сравнение. Имя инструмента не bash — возвращаем как есть.
 */
export function withTurnCommitCapture<T extends BashToolLike>(
  turnId: string,
  baseCwd: string,
  tool: T,
): T {
  if (tool.name !== "bash") return tool;
  const original = tool.execute.bind(tool);
  return {
    ...tool,
    execute: async (toolCallId: string, params: any, ...rest: any[]) => {
      let roots: string[] = [];
      try {
        roots = await observe(turnId, commandDirs(params?.command, baseCwd));
      } catch {
        roots = [];
      }
      try {
        return await original(toolCallId, params, ...rest);
      } finally {
        for (const root of roots) {
          try {
            await compare(turnId, root);
          } catch {
            // git подвёл — коммиты этого репозитория просто не запомнятся
          }
        }
      }
    },
  } as T;
}

/** Запись в БД: одна строка на коммит, повторы игнорируются. */
function persist(turnId: string, messageId: string | null, state: TurnState): TurnCommitRow[] {
  const rows: TurnCommitRow[] = state.commits.map((c) => ({
    turn_id: turnId,
    message_id: messageId,
    chat_id: state.scope.chatId ?? null,
    task_id: state.scope.taskId ?? null,
    repo: c.repo,
    sha: c.sha,
  }));
  if (!rows.length) return rows;
  // Одним пакетом: половина списка в БД без второй половины не остаётся.
  const write = db.transaction((list: TurnCommitRow[]) => {
    const stmt = db.prepare(
      "INSERT OR IGNORE INTO turn_commits(id,turn_id,message_id,chat_id,task_id,repo,sha) VALUES(?,?,?,?,?,?,?)",
    );
    for (const row of list) {
      stmt.run(crypto.randomUUID(), row.turn_id, row.message_id, row.chat_id, row.task_id, row.repo, row.sha);
    }
  });
  write(rows);
  return rows;
}

/**
 * Конец хода: досматриваем репозитории, которые роль трогала, и пишем коммиты
 * в `turn_commits`. `messageId` — сообщение чата (у карточки его нет).
 * Вызывается и при сбое хода: коммиты, сделанные до сбоя, — тоже коммиты хода.
 */
export async function finishTurnCommits(
  turnId: string,
  messageId: string | null = null,
  scope: TurnCommitScope = {},
): Promise<TurnCommitRow[]> {
  const state = turns.get(turnId);
  if (!state) return [];
  if (scope.chatId !== undefined) state.scope.chatId = scope.chatId;
  if (scope.taskId !== undefined) state.scope.taskId = scope.taskId;
  for (const root of [...state.snapshots.keys()]) {
    try {
      await compare(turnId, root);
    } catch {
      // см. withTurnCommitCapture
    }
  }
  turns.delete(turnId);
  try {
    return persist(turnId, messageId, state);
  } catch (error) {
    console.warn("[turnCommits] коммиты хода не записались:", String(error).slice(0, 200));
    return [];
  }
}

/** Коммиты хода (карточке нужны по turn_id). */
export function commitsForTurn(turnId: string): Array<{ repo: string; sha: string }> {
  return db
    .prepare("SELECT repo, sha FROM turn_commits WHERE turn_id = ? ORDER BY created_at, sha")
    .all(turnId) as Array<{ repo: string; sha: string }>;
}

/** Коммиты, привязанные к сообщению чата: только чтение, для ответа клиенту. */
export function commitsForMessage(messageId: string): Array<{ repo: string; sha: string }> {
  if (!messageId) return [];
  try {
    return db
      .prepare("SELECT repo, sha FROM turn_commits WHERE message_id = ? ORDER BY created_at, sha")
      .all(messageId) as Array<{ repo: string; sha: string }>;
  } catch {
    // миграция ещё не прошла — сообщение отдаём без коммитов
    return [];
  }
}

/**
 * Коммиты для страницы сообщений: одна выборка на всю ленту, а не по запросу
 * на сообщение (N+1 в истории чата).
 */
export function commitsForMessages(
  messageIds: Array<string | null | undefined>,
): Map<string, Array<{ repo: string; sha: string }>> {
  const out = new Map<string, Array<{ repo: string; sha: string }>>();
  const ids = [...new Set(messageIds.filter((id): id is string => typeof id === "string" && id !== ""))];
  if (!ids.length) return out;
  try {
    // Пачками: SQLite ограничивает число параметров в одном запросе.
    for (let at = 0; at < ids.length; at += 500) {
      const chunk = ids.slice(at, at + 500);
      const rows = db
        .prepare(
          `SELECT message_id, repo, sha FROM turn_commits
            WHERE message_id IN (${chunk.map(() => "?").join(",")})
            ORDER BY created_at, sha`,
        )
        .all(...chunk) as Array<{ message_id: string; repo: string; sha: string }>;
      for (const row of rows) {
        const list = out.get(row.message_id);
        const entry = { repo: row.repo, sha: row.sha };
        if (list) list.push(entry);
        else out.set(row.message_id, [entry]);
      }
    }
  } catch {
    // миграция ещё не прошла — сообщения отдаём без коммитов
  }
  return out;
}

/** Только для тестов: сбросить незавершённые ходы. */
export function _resetTurnCommitsForTests(): void {
  turns.clear();
}
