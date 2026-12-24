// Разбор хода роли после ответа в чате (владелец 19.11.2026).
//
// Владелец видит в чате, как шла работа: где роль спотыкалась и сколько это
// стоило, — и кнопку «Записать как навык», если ход похож на удачный
// повторяемый рецепт. Разбор делает сервер (телефон только рисует), считает
// детерминированно, без модели, и хранит результат в chat_messages.turn_review,
// чтобы история чатов не пересчитывала его на каждый запрос.
//
// Источники — audit роль-инструментов (role_tool_audit, по run_id хода) и
// шаги сообщения. Наружу уходит только человеческий текст по-русски: ни
// сырого лога, ни JSON в поле.
import fs from "node:fs";
import path from "node:path";
import db from "../db.js";
import { roleHome } from "../runtime/roleHome.js";

/** Одна трудность хода: короткий заголовок и пояснение по-русски. */
export interface TurnReviewDifficulty {
  title: string;
  detail: string;
  count: number;
}

/** То, что читает телефон под ответом роли. Контракт с iOS не менять. */
export interface TurnReview {
  actions: number;
  errors: number;
  duration_ms: number | null;
  difficulties: TurnReviewDifficulty[];
  requests?: string[];
  skill_candidate: boolean;
  skill_saved: string | null;
}

/** Строка role_tool_audit, нужная разбору. */
export interface TurnReviewAudit {
  outcome?: string | null;
  action?: string | null;
  tool?: string | null;
  operation?: string | null;
  skillName?: string;
  error_code?: string | null;
  error_message?: string | null;
  duration_ms?: number | null;
}

/** Шаги хода (SavedSteps) — берём только то, что нужно разбору. */
export interface TurnReviewSteps {
  duration_ms?: number;
  items?: Array<{ kind?: string; tool?: string; status?: string; output?: string }>;
}

const MAX_DIFFICULTIES = 5;
/** Сколько одинаковых вызовов подряд считаем «кругами». */
const CIRCLE_MIN = 3;
/**
 * Встроенные инструменты с 30.11.2026 тоже пишутся в учёт, и удачные серии
 * (три `bash` подряд, три `read`) — это обычная работа, а не круги. Кругами у
 * них считаем только отказы: там повтор действительно означает тупик.
 * Вызовы TaskFlow-инструментов считаются как прежде — целиком.
 */
const BUILTIN_TOOLS = new Set(["bash", "read", "edit", "write", "grep", "find", "ls"]);
/** Порог удачного рецепта: короткий ход в три шага навыком не бывает. */
const SKILL_MIN_ACTIONS = 5;
const SKILL_MAX_ERRORS = 2;

function plural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

// Порядок проверок важен: 404 — «не найдено», а не «сбой внешнего сервиса».
const ACCESS_RE = /(auth|unauthor|forbidden|permission|denied|token|credential|api[ _-]?key|login|scope|access)/i;
const TIMEOUT_RE = /(timeout|timed[ _-]?out|etimedout|deadline|time limit|таймаут)/i;
const NOTFOUND_RE = /(not[ _-]?found|enoent|no such file|\b404\b|not exist|no matches|не найден)/i;
const HTTP_STATUS = /(?:^\s*|\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?: code)?|ошибка)[:= ]+)([45]\d\d)\b/i;
const EXTERNAL_RE = /(http[ _-]?[45]\d\d|upstream|bad[ _-]?gateway|service[ _-]?unavailable|rate[ _-]?limit|external|provider)/i;
// Правило или лимит остановили вызов: роль не сломалась, но шаг не сработал.
const REFUSED_RE = /(поступило уточнение|служебная подсказка|разрешены только инструменты чтения|steering_refusal|rejected|blocked|guard|refus|лимит|отказ сервера|не выполнялся)/i;
const ARGUMENTS_RE = /(invalid_argument|bad_?args|validation|must be|not a valid|неверн)/i;

type DifficultyKind = "access" | "timeout" | "notfound" | "external" | "refused" | "arguments" | "other";

const KIND_TITLE: Record<DifficultyKind, string> = {
  access: "Нет доступа",
  timeout: "Долгие ответы и таймауты",
  notfound: "Объект не найден",
  external: "Сбои внешнего сервиса",
  refused: "Вызов не выполнялся",
  arguments: "Неверные аргументы",
  other: "Отказы инструментов",
};

function textOf(row: TurnReviewAudit): string {
  return [row.error_code, row.error_message, row.operation, row.tool]
    .filter((v): v is string => typeof v === "string" && v.length > 0)
    .join(" ");
}

function classify(row: TurnReviewAudit): DifficultyKind {
  const text = textOf(row);
  if (["401","403"].includes(text.match(HTTP_STATUS)?.[1] ?? "")) return "access";
  if (ACCESS_RE.test(text)) return "access";
  if (TIMEOUT_RE.test(text)) return "timeout";
  if (NOTFOUND_RE.test(text)) return "notfound";
  if (EXTERNAL_RE.test(text) || HTTP_STATUS.test(text)) return "external";
  if (REFUSED_RE.test(text)) return "refused";
  if (ARGUMENTS_RE.test(text)) return "arguments";
  return "other";
}

/** Имя инструмента по-русски — так, как это читает владелец. */
function humanTool(tool: string | null | undefined, operation?: string | null): string {
  const name = (tool ?? "").toLowerCase();
  const op = (operation ?? "").trim();
  // Порядок важен: у одного инструмента имя часто содержит и «read», и «find».
  const known: Array<[RegExp, string]> = [
    [/host_read|read_file|^read/, "чтение файла"],
    [/host_grep|^grep|rg$/, "поиск файла"],
    [/host_find|find_code|glob/, "обход файлов"],
    [/write|edit|apply_patch/, "правка файла"],
    [/bash|exec|shell/, "команда в терминале"],
    [/thread_send|chat_/, "сообщение в чат"],
    [/recall|remember/, "память"],
    [/work_item|subtask/, "шаги карточки"],
    [/fetch|http|curl|request/, "запрос в сеть"],
    [/inspect/, "проверка состояния"],
    [/^composio/, "внешний сервис"],
  ];
  for (const [re, label] of known) if (re.test(name)) return label;
  if (name.startsWith("taskflow_")) return op ? `TaskFlow: ${op}` : `TaskFlow: ${name.slice(9)}`;
  if (op) return op;
  return tool ?? "инструмент";
}

interface Run {
  key: string;
  label: string;
  length: number;
}

/** Повторы одного и того же вызова подряд: «круги на одном шаге».
 *
 * Исход входит в ключ: «отказ → повтор → успех» — это движение, а не круги;
 * круги — когда роль гоняет ровно тот же вызов снова и снова без нового
 * результата (владелец видит это как «поиск файла 4 раза подряд»).
 */
function findCircles(audits: TurnReviewAudit[]): Run[] {
  const circles = new Map<string, Run>();
  let prevKey = "";
  let prevLen = 0;
  for (const row of audits) {
    const key = `${row.tool ?? ""}|${row.operation ?? ""}|${row.outcome ?? ""}`;
    // Удачные встроенные вызовы (bash/read/edit) — обычная работа: длинная
    // серия команд подряд не тупик. В учёт они пишутся с 30.11.2026, и без
    // этого правила любой ход с десятью bash показывал владельцу «круги».
    // Признак записи обёртки — операция совпадает с именем инструмента.
    const toolName = String(row.tool ?? "");
    if (BUILTIN_TOOLS.has(toolName) && String(row.operation ?? "") === toolName && row.outcome !== "error") {
      prevKey = "";
      prevLen = 0;
      continue;
    }
    if (key === prevKey) prevLen += 1;
    else {
      prevKey = key;
      prevLen = 1;
    }
    if (prevLen >= CIRCLE_MIN) {
      const label = humanTool(identifier(row.tool), identifier(row.operation));
      const seen = circles.get(key);
      if (seen) {
        seen.length = Math.max(seen.length, prevLen);
        seen.label = label;
      } else {
        circles.set(key, { key, label, length: prevLen });
      }
    }
  }
  return [...circles.values()].sort((a, b) => b.length - a.length);
}

const resources: [string, RegExp][] = [
  ["Навыки", /^(?:taskflow_(?:use_skill|skills|skill(?:_.*)?)|skill_read)$/],
  ["Память", /^taskflow_(?:recall|remember|memory)$/],
  ["MCP", /^(?:mcp$|mcp__|graft_|composio_)/],
  ["Интернет", /^(?:web_|websearch$|webfetch$|youtube$)/],
  ["База знаний", /^taskflow_(?:kb_|rag_|knowledge$|docs$|doc_read$|doc_write$|library$)/],
];

function operation(row: TurnReviewAudit) {
  return row.tool === "taskflow" ? row.operation || row.tool : row.tool || row.operation || "инструмент";
}

// Только идентификаторы. Не переносим текст поручения, путь или вывод в сводку.
function identifier(value?: string | null) {
  return value && /^[\p{L}\d][\p{L}\d._-]{0,127}$/u.test(value)
    && !/(?:^|[_.-])(?:sk-|gh[pousr]_|github_pat_)|[a-f0-9]{32}/i.test(value) ? value : undefined;
}

function requestName(row: TurnReviewAudit, category: string) {
  const tool = operation(row);
  if (category === "Навыки") {
    if (tool === "taskflow_skills" && !row.skillName) return "Каталог навыков";
    const action = tool === "taskflow_use_skill" ? "применение" : "чтение";
    return (identifier(row.skillName) ?? "Имя недоступно") + " — " + action;
  }
  if (category !== "MCP") return;
  const name = identifier(tool === "mcp" ? row.operation : tool);
  if (!name || name === "mcp") return "Операция неизвестна";
  const parts = name.match(/^mcp__(.+?)__(.+)$/) ?? name.match(/^(graft|composio)_(.+)$/);
  if (!parts) return name;
  return identifier(parts[1]) && identifier(parts[2]) ? parts[1] + " — " + parts[2] : "Операция неизвестна";
}

function requestsFor(rows: TurnReviewAudit[]): string[] {
  return resources.flatMap(([label, pattern]) => {
    const calls = rows.filter(row => (!row.action || ["tool","invoke"].includes(row.action)) && pattern.test(operation(row)));
    if (!calls.length) return [];
    const groups = new Map<string,{done:number; total:number}>();
    let done = 0;
    for (const row of calls) {
      const success = row.outcome === "ok" || row.outcome === "repaired";
      if (success) done++;
      const name = requestName(row,label);
      if (!name) continue;
      const group = groups.get(name) ?? {done:0,total:0};
      group.total++;
      if (success) group.done++;
      groups.set(name,group);
    }
    const lines = [label + " · " + done + " из " + calls.length];
    for (const [name, count] of groups) {
      lines.push("  • " + name + " · " + count.done + " из " + count.total);
    }
    return [lines.join("\n")];
  });
}

// В выводе команды могут быть содержимое файлов, ключи и текст переписки.
// Извлекаем только признаки сбоя, не публикуем stdout или тело ответа.
function failureFields(output?: string) {
  if (!output) return {};
  try {
    const body = JSON.parse(output);
    const error = body?.error ?? body;
    return {
      error_code: String(error?.code ?? body?.error_code ?? body?.status ?? ""),
      error_message: typeof error === "string" ? error : String(error?.message ?? body?.message ?? body?.error_message ?? ""),
    };
  } catch { return {error_message:output}; }
}

function failureLine(row: TurnReviewAudit, kind: DifficultyKind): string {
  const name = operation(row);
  const op = identifier(row.operation);
  const label = (identifier(name) ?? "Инструмент") + (op && op !== name ? " / " + op : "");
  const text = [row.error_code, row.error_message].join(" ").trim();
  const status = text.match(HTTP_STATUS)?.[1];
  const exit = text.match(/(?:exit(?:ed)?(?: with)?(?:[ _]code)?|код выхода)[ :=_]+(-?\d+)/i)?.[1];
  const code = /^[A-Z][A-Z_0-9]{1,48}$/.test(row.error_code ?? "") ? row.error_code : "";
  const reasons: Record<string,string> = {
    "401":"требуется авторизация", "403":"недостаточно прав", "404":"объект не найден",
    "429":"превышен лимит запросов", "502":"шлюз получил ошибочный ответ", "503":"сервис недоступен",
    "504":"шлюз не дождался ответа",
  };
  const reason = status ? "HTTP " + status + " — " + (reasons[status] ?? KIND_TITLE[kind])
    : exit ? "команда завершилась с кодом " + exit
    : /PLANNING_REFUSAL|разрешены только инструменты чтения/i.test(text) ? "в режиме планирования доступно только чтение"
    : /STEERING_REFUSAL|поступило уточнение/i.test(text) ? "поступило уточнение, действие не начато"
    : /поступила служебная подсказка/i.test(text) ? "сервер прислал подсказку до начала действия"
    : /CHAT_RUN_STALE/.test(text) ? "ход уже завершён"
    : /CHAT_PLAN_CLOSED/.test(text) ? "план уже закрыт"
    : /could not find the exact text|oldText.*not found/i.test(text) ? "в файле нет указанного фрагмента"
    : /found .*occurrences|must be unique/i.test(text) ? "фрагмент встречается несколько раз"
    : /EACCES|EPERM|permission denied/i.test(text) ? "нет прав на выполнение операции"
    : /token missing|missing token|AUTH_TOKEN_MISSING/i.test(text) ? "отсутствует токен доступа"
    : /ENOENT|no such file/i.test(text) ? "файл или каталог не найден"
    : /ECONNREFUSED/i.test(text) ? "сервер отклонил соединение"
    : /ENOTFOUND|EAI_AGAIN/i.test(text) ? "не удалось определить адрес сервера"
    : /command not found/i.test(text) ? "команда не найдена"
    : /TOOL_NOT_CONNECTED/i.test(text) ? "инструмент не подключён к чату"
    : kind === "timeout" ? "истекло время ожидания"
    : kind === "other" ? "причина не распознана, откройте шаг"
    : KIND_TITLE[kind].toLowerCase();
  return label + " — " + reason + (code ? " (" + code + ")" : "");
}

/**
 * Разбор хода. `ok` — ход закончился штатно (без stop/failure/остановки).
 * Возвращает null, если ни трудностей, ни повода записать навык нет: чистый
 * короткий ход не засоряет ленту.
 */
export function analyzeTurn(input: {
  audits?: TurnReviewAudit[] | null;
  requestCalls?: TurnReviewAudit[];
  steps?: TurnReviewSteps | null;
  ok: boolean;
}): TurnReview | null {
  const audits = input.audits ?? [];
  // Аудита может не быть (старая запись, инструмент вне аудита) — тогда
  // опорой служат шаги сообщения: их видит владелец в ленте.
  const stepItems = (input.steps?.items ?? []).filter((i) => i.kind === "step");
  const primary: TurnReviewAudit[] =
    audits.length > 0
      ? audits
      : stepItems.map((i) => ({
          outcome: i.status === "error" ? "error" : i.status === "done" ? "ok" : "pending",
          tool: i.tool ?? null,
          operation: null,
          ...failureFields(i.status === "error" ? i.output : undefined),
        }));
  const actions = primary.length;
  const errorRows = primary.filter((a) => a.outcome === "error");
  const errors = errorRows.length;
  const duration = typeof input.steps?.duration_ms === "number" ? input.steps.duration_ms : null;
  const circles = stepItems.length > 0 && audits.length === 0 ? [] : findCircles(primary);

  const requests = requestsFor(input.requestCalls ?? primary);
  const groups = new Map<DifficultyKind, Map<string,number>>();
  const succeeded = new Set<string>();
  for (const row of [...primary].reverse()) {
    const key = JSON.stringify([row.tool,row.operation]);
    if (row.outcome !== "error") {
      if (row.outcome === "ok" || row.outcome === "repaired") succeeded.add(key);
      continue;
    }
    const kind = classify(row);
    const lines = groups.get(kind) ?? new Map<string,number>();
    const line = failureLine(row,kind) + (succeeded.has(key) ? ", потом прошло" : "");
    lines.set(line,(lines.get(line) ?? 0)+1);
    groups.set(kind,lines);
  }
  const difficulties: TurnReviewDifficulty[] = [...groups].reverse().map(([kind, lines]) => ({
    title: KIND_TITLE[kind],
    detail: [...lines].reverse().map(([line,n]) => line + (n > 1 ? " ×" + n : "")).join("\n"),
    count: [...lines.values()].reduce((a,b)=>a+b,0),
  }));

  // Круги одного и того же вида сливаем в один пункт: владельцу важен шаг,
  // где роль застряла, а не сколько раз она застряла на нём заново.
  const circleByLabel = new Map<string, number>();
  for (const circle of circles) {
    circleByLabel.set(circle.label, Math.max(circleByLabel.get(circle.label) ?? 0, circle.length));
  }
  for (const [label, length] of circleByLabel) {
    difficulties.push({
      title: "Круги на одном шаге",
      detail: `${label} — ${length} ${plural(length, "вызов", "вызова", "вызовов")} подряд`,
      count: length,
    });
  }

  difficulties.sort((a, b) => b.count - a.count);
  const limited = difficulties.slice(0, MAX_DIFFICULTIES);

  const skillCandidate =
    input.ok && actions >= SKILL_MIN_ACTIONS && errors <= SKILL_MAX_ERRORS && circles.length === 0;

  if (limited.length === 0 && !skillCandidate && !requests.length) return null;

  return {
    actions,
    errors,
    duration_ms: duration,
    difficulties: limited,
    ...(requests.length ? {requests} : {}),
    skill_candidate: skillCandidate,
    skill_saved: null,
  };
}

/** Аудит хода из role_tool_audit по run_id. Таблицы нет (старая БД) — пусто. */
export function auditsForRun(runId: string | null | undefined): TurnReviewAudit[] {
  if (!runId) return [];
  try {
    return db
      .prepare(
        `SELECT outcome, action, tool, operation, error_code, error_message, duration_ms
           FROM role_tool_audit WHERE run_id = ?
          ORDER BY datetime(created_at), rowid`,
      )
      .all(runId) as TurnReviewAudit[];
  } catch {
    return [];
  }
}

/** Прочитать поле из строки chat_messages (текст JSON либо уже объект). */
export function readTurnReview(raw: unknown): TurnReview | null {
  if (!raw) return null;
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object") return null;
  const v = value as Partial<TurnReview>;
  if (typeof v.actions !== "number" || typeof v.errors !== "number") return null;
  return {
    actions: v.actions,
    errors: v.errors,
    duration_ms: typeof v.duration_ms === "number" ? v.duration_ms : null,
    ...(Array.isArray(v.requests) ? {requests:v.requests.filter(value => typeof value === "string")} : {}),
    difficulties: Array.isArray(v.difficulties) ? v.difficulties : [],
    skill_candidate: v.skill_candidate === true,
    skill_saved: typeof v.skill_saved === "string" ? v.skill_saved : null,
  };
}

/** Сохранить разбор рядом с ответом роли (колонка появляется миграцией 227). */
export function saveTurnReview(messageId: string, review: TurnReview | null): void {
  if (!review) return;
  try {
    db.prepare("UPDATE chat_messages SET turn_review = ? WHERE id = ?").run(
      JSON.stringify(review),
      messageId,
    );
  } catch {
    // Колонки ещё нет — разбор не критичен для доставки ответа.
  }
}

/** Отметить, что навык из этого хода сохранён, и назвать его. */
export function markTurnReviewSkillSaved(messageId: string, skill: string): boolean {
  const row = db.prepare("SELECT turn_review FROM chat_messages WHERE id = ?").get(messageId) as
    | { turn_review?: string | null }
    | undefined;
  const review = readTurnReview(row?.turn_review ?? null);
  if (!review) return false;
  review.skill_saved = skill;
  db.prepare("UPDATE chat_messages SET turn_review = ? WHERE id = ?").run(
    JSON.stringify(review),
    messageId,
  );
  return true;
}

/** Снимок навыков роли: имена папок и время правки SKILL.md. */
export function skillSnapshot(role: string): Map<string, number> {
  const snapshot = new Map<string, number>();
  try {
    const dir = roleHome(role).skills;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(dir, entry.name, "SKILL.md");
      const stat = fs.existsSync(file) ? fs.statSync(file) : null;
      snapshot.set(entry.name, stat ? stat.mtimeMs : 0);
    }
  } catch {
    // Папки навыков ещё нет — считаем, что их не было.
  }
  return snapshot;
}

/** Навык, который роль создала или обновила за ход: новая папка либо свежий SKILL.md. */
export function detectNewSkill(role: string, before: Map<string, number>): string | null {
  const after = skillSnapshot(role);
  const changed = [...after.entries()]
    .filter(([name, mtime]) => !before.has(name) || (before.get(name) ?? 0) < mtime)
    .sort((a, b) => b[1] - a[1]);
  return changed.length > 0 ? changed[0][0] : null;
}
