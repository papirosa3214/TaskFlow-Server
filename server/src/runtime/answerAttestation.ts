// Факты хода для детерминированной проверки итогового ответа.
//
// Модуль чистый: не ходит в базу, на диск или в сеть, не зовёт модель и
// ничего не ждёт. На вход приходит то, что уже лежит в памяти к моменту
// сохранения ответа (шаги живого хода, квитанции оболочки, журнал операций,
// ссылки на артефакты/заметки/задачи). На выходе — короткий набор фактов,
// по которому проверяющий сверяет утверждения ответа с тем, что роль
// действительно сделала.
//
// Любая ошибка разбора здесь не роняет ход: испорченный факт просто не
// попадает в набор, а ответ сохраняется как обычно.

import type {SessionReadEvidence} from "./sessionReadEvidence.js";

export type ReceiptKind = "read" | "write" | "bash" | "other";

/** Один шаг живого хода в том виде, в каком он лежит в SavedSteps.items. */
export interface AttestationStep {
  tool: string;
  /** Аргументы вызова: объект или JSON-строка (как их хранит LiveItem). */
  args?: unknown;
  /** Ответ инструмента: строка, конверт с content[] или готовый объект. */
  output?: unknown;
  status?: string;
}

/** Квитанция оболочки (chatToolReceipts.ChatToolReceipt). */
export interface AttestationShellReceipt {
  tool: string;
  command?: string;
  exitCode?: number;
  changedFiles?: number;
}

export interface AttestationArtifactRef {
  id: string;
  title?: string;
  /** Без действия ссылка считается созданным артефактом. */
  action?: "created" | "updated";
}

/** Всё, что уже есть в памяти при сохранении ответа. Поля необязательны:
 *  чат-ход может не иметь квитанций, а ход задачи — шагов в LiveItem-виде. */
export interface AnswerAttestationInput {
  steps?: readonly AttestationStep[];
  toolReceipts?: readonly AttestationShellReceipt[];
  /** Хронологический журнал операций (ChatWorkCycle.operationLog). */
  operations?: readonly string[];
  artifacts?: readonly AttestationArtifactRef[];
  notes?: readonly (string | { id: string })[];
  tasks?: readonly (string | { id: string })[];
  readEvidence?:SessionReadEvidence;
}

export interface AttestationReceipt {
  kind: ReceiptKind;
  tool: string;
  /** Пути из аргументов вызова (файлы, папки, цели поиска). */
  paths: string[];
  command?: string;
  exitCode?: number;
  changedFiles?: number;
}

export interface AnswerAttestation {
  receipts: Record<ReceiptKind, AttestationReceipt[]>;
  /** Документы-артефакты: созданные и обновлённые (по id заметки). */
  artifacts: { created: string[]; updated: string[] };
  /** Заметки (документы), которых касался ход. */
  notes: string[];
  /** Задачи, которых касался ход. */
  tasks: string[];
  /** Файлы, которые роль действительно открывала на чтение. */
  filesRead: string[];
  /** Active SDK branch evidence, when available. Not based on masked display steps. */
  readEvidence?:SessionReadEvidence;
}

const MAX_PATHS = 40;
const MAX_IDS = 40;
const MAX_RECEIPTS = 80;
const MAX_JSON_TEXT = 100_000;

const READ_TOOLS = new Set([
  "read", "read_file", "ls", "grep", "find", "glob",
  "taskflow_read_file", "taskflow_host_read", "taskflow_host_ls", "taskflow_host_grep", "taskflow_host_find",
  "taskflow_code_search", "taskflow_kb_search", "taskflow_rag_search", "taskflow_recall", "taskflow_memory",
  "taskflow_docs", "taskflow_doc_read", "taskflow_session_artifact", "taskflow_chat_history", "taskflow_chat_read",
  "taskflow_task", "taskflow_tasks", "taskflow_my_tasks", "taskflow_project_tasks", "taskflow_plan_read", "taskflow_plans",
  "taskflow_dependencies", "taskflow_children", "taskflow_labels", "taskflow_projects", "taskflow_library", "taskflow_inspect",
  "taskflow_review", "taskflow_slot", "taskflow_slot_status", "taskflow_slot_snapshot", "taskflow_git_status", "taskflow_file_changes",
  "taskflow_hosts", "taskflow_agents", "taskflow_current_key", "taskflow_diagnose", "taskflow_logs",
]);

const WRITE_TOOLS = new Set([
  "write", "edit", "apply_patch", "taskflow_host_write", "taskflow_host_edit", "taskflow_host_attach",
  "taskflow_host_push", "taskflow_host_git_push", "taskflow_doc_write", "taskflow_remember",
  "taskflow_create_task", "taskflow_comment", "taskflow_chat_attach_file", "taskflow_chat_share_material",
  "taskflow_set_task_labels", "taskflow_claim", "taskflow_heartbeat", "taskflow_plan_create",
  "taskflow_plan_edit", "taskflow_plan_propose", "taskflow_plan_approve", "taskflow_plan_proposal_decide",
  "taskflow_plan_ops", "taskflow_plan_request", "taskflow_plan_from_subtasks", "taskflow_subtask_add",
  "taskflow_subtask_work", "taskflow_subtask_done", "taskflow_work_plan", "taskflow_restart_own_slot",
  "taskflow_chat_send", "taskflow_chat_reply", "taskflow_chat_open_branch", "taskflow_chat_close",
  "taskflow_notify", "taskflow_notify_owner", "taskflow_notify_owner_urgent", "taskflow_ask_owner",
  "taskflow_ask_user_question", "taskflow_call_role", "taskflow_consult", "taskflow_review_result",
  "taskflow_review_code", "taskflow_integration_call", "taskflow_project_run", "taskflow_archive",
  "taskflow_chat_archive", "taskflow_slot_restart", "taskflow_slot_reset", "taskflow_slot_cancel",
  "taskflow_node_run",
]);

const BASH_TOOLS = new Set([
  "bash", "shell", "run", "taskflow_bash", "taskflow_host_bash", "execute", "execute_code",
]);

/** Инструменты, которые открывают содержимое файла (а не ищут по папке). */
const FILE_READ_TOOLS = new Set([
  "read", "read_file", "taskflow_read_file", "taskflow_host_read",
  "taskflow_doc_read", "taskflow_session_artifact", "taskflow_chat_read", "taskflow_chat_history",
]);

/** Инструменты, у которых `id` — это id заметки-документа. */
const NOTE_TOOLS = new Set(["taskflow_doc_write", "taskflow_doc_read", "taskflow_chat_share_material"]);

/** Инструменты, у которых `id` в ответе — это id задачи. */
const TASK_ID_TOOLS = new Set([
  "taskflow_task", "taskflow_comment", "taskflow_claim", "taskflow_heartbeat",
  "taskflow_review_result", "taskflow_review_code", "taskflow_set_task_labels", "taskflow_create_task",
]);

const PATH_KEYS = new Set([
  "path", "paths", "file", "files", "file_path", "filePath",
  "source", "destination", "target", "dir", "directory",
]);
const WRAPPER_KEYS = new Set(["arguments", "args", "input", "params"]);

function normalizeTool(name: unknown): string {
  if (typeof name !== "string") return "";
  const text = name.trim();
  if (!text) return "";
  const mcp = /^mcp__.*?__(.+)$/.exec(text);
  return (mcp ? mcp[1] : text).toLowerCase();
}

function kindOf(tool: string): ReceiptKind {
  if (BASH_TOOLS.has(tool)) return "bash";
  if (WRITE_TOOLS.has(tool)) return "write";
  if (READ_TOOLS.has(tool)) return "read";
  return "other";
}

function normalizePath(raw: string): string | null {
  const text = raw.trim().replace(/^file:\/\//, "");
  if (!text || text.length > 400 || /[\r\n\0]/.test(text)) return null;
  return text;
}

function pushPath(list: string[], value: unknown): void {
  if (typeof value !== "string") return;
  const path = normalizePath(value);
  if (!path || list.length >= MAX_PATHS || list.includes(path)) return;
  list.push(path);
}

function pushId(list: string[], value: unknown): void {
  if (typeof value !== "string") return;
  const id = value.trim();
  if (!id || id.length > 200 || list.length >= MAX_IDS || list.includes(id)) return;
  list.push(id);
}

function addPathValue(value: unknown, into: string[], depth = 0): void {
  if (depth > 3) return;
  if (typeof value === "string") {
    pushPath(into, value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) addPathValue(item, into, depth + 1);
    return;
  }
  if (!value || typeof value !== "object") return;
  const obj = value as Record<string, unknown>;
  for (const key of ["path", "file", "file_path", "name"]) addPathValue(obj[key], into, depth + 1);
}

/** Достаёт пути только из полей-путей, не угадывая их в тексте команды. */
function harvestPaths(value: unknown, into: string[], depth = 0): void {
  if (!value || typeof value !== "object" || depth > 3) return;
  if (Array.isArray(value)) {
    for (const item of value) harvestPaths(item, into, depth + 1);
    return;
  }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (PATH_KEYS.has(key)) addPathValue(item, into);
    else if (WRAPPER_KEYS.has(key)) harvestPaths(item, into, depth + 1);
  }
}

/** Аргументы шага: JSON-строка или объект; конверт шлюза раскрывается. */
function argsObject(value: unknown): Record<string, unknown> | null {
  let current = value;
  if (typeof current === "string") {
    if (current.length > MAX_JSON_TEXT) return null;
    try { current = JSON.parse(current); } catch { return null; }
  }
  if (!current || typeof current !== "object" || Array.isArray(current)) return null;
  const obj = current as Record<string, unknown>;
  const inner = obj.arguments ?? obj.args;
  if (inner && typeof inner === "object" && !Array.isArray(inner)) return inner as Record<string, unknown>;
  return obj;
}

/** Верхний содержательный объект ответа: конверты content/data/result снимаются. */
function rootObject(value: unknown): Record<string, unknown> | null {
  let current = value;
  if (current && typeof current === "object" && !Array.isArray(current)) {
    const content = (current as { content?: unknown }).content;
    if (Array.isArray(content)) {
      const text = content
        .filter((part): part is { type?: unknown; text?: string } => Boolean(part) && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string")
        .map((part) => part.text ?? "")
        .join("\n");
      if (text) current = text;
    }
  }
  for (let depth = 0; depth < 4; depth++) {
    if (typeof current === "string") {
      if (current.length > MAX_JSON_TEXT) return null;
      try { current = JSON.parse(current); } catch { return null; }
    }
    if (!current || typeof current !== "object" || Array.isArray(current)) return null;
    const obj = current as Record<string, unknown>;
    const wrapped = obj.data ?? obj.result ?? obj.structuredContent;
    if (wrapped && typeof wrapped === "object" && !Array.isArray(wrapped)) {
      current = wrapped;
      continue;
    }
    return obj;
  }
  return null;
}

function collectIds(tool: string, obj: Record<string, unknown> | null, notes: string[], tasks: string[]): void {
  if (!obj) return;
  if (NOTE_TOOLS.has(tool)) {
    pushId(notes, obj.note_id);
    pushId(notes, obj.id);
  }
  pushId(tasks, obj.task_id);
  if (TASK_ID_TOOLS.has(tool)) pushId(tasks, obj.id);
}

function receiptKey(receipt: AttestationReceipt): string {
  if (receipt.kind === "bash") return [receipt.kind, receipt.tool, receipt.command ?? ""].join("\u0000");
  return [receipt.kind, receipt.tool, receipt.paths.join("\u0000")].join("\u0001");
}

function addReceipt(
  facts: AnswerAttestation,
  seen: Set<string>,
  receipt: AttestationReceipt,
): void {
  const key = receiptKey(receipt);
  if (seen.has(key)) {
    if (receipt.kind !== "bash") return;
    const index = facts.receipts.bash.findIndex(
      (item) => item.tool === receipt.tool && (item.command ?? "") === (receipt.command ?? ""),
    );
    if (index < 0) return;
    const old = facts.receipts.bash[index];
    facts.receipts.bash[index] = {
      ...old,
      ...(old.exitCode === undefined && receipt.exitCode !== undefined ? { exitCode: receipt.exitCode } : {}),
      ...(old.changedFiles === undefined && receipt.changedFiles !== undefined ? { changedFiles: receipt.changedFiles } : {}),
    };
    return;
  }
  if (facts.receipts[receipt.kind].length >= MAX_RECEIPTS) return;
  seen.add(key);
  facts.receipts[receipt.kind].push(receipt);
}

/** Строка журнала операций: `имя {аргументы} → вывод`. */
function parseOperationLine(line: string): { tool: string; args: Record<string, unknown> | null } {
  const match = /^([^\s{]+)/.exec(line);
  if (!match) return { tool: "", args: null };
  const tool = normalizeTool(match[1]);
  const start = line.indexOf("{");
  if (start < 0) return { tool, args: null };
  const separator = line.indexOf(" → ", start);
  const jsonText = (separator >= 0 ? line.slice(start, separator) : line.slice(start)).trim();
  try {
    const parsed = JSON.parse(jsonText);
    return {
      tool,
      args: parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null,
    };
  } catch {
    return { tool, args: null };
  }
}

function collectArtifact(
  tool: string,
  args: Record<string, unknown> | null,
  result: Record<string, unknown> | null,
  facts: AnswerAttestation,
): void {
  if (tool !== "taskflow_doc_write") return;
  const argId = typeof args?.id === "string" ? args.id : "";
  const resultId = typeof result?.id === "string" ? result.id : "";
  const id = argId || resultId;
  if (!id) return;
  pushId(argId ? facts.artifacts.updated : facts.artifacts.created, id);
}

function emptyFacts(): AnswerAttestation {
  return {
    receipts: { read: [], write: [], bash: [], other: [] },
    artifacts: { created: [], updated: [] },
    notes: [],
    tasks: [],
    filesRead: [],
  };
}

/**
 * Собирает компактный набор фактов хода. Функция не бросает исключений и
 * всегда возвращает набор: при испорченном входе он просто пустее.
 */
export function collectAnswerFacts(input: AnswerAttestationInput = {}): AnswerAttestation {
  const facts = emptyFacts();
  facts.readEvidence=input.readEvidence;
  const seen = new Set<string>();
  const steps = Array.isArray(input.steps) ? input.steps : [];

  for (const raw of steps) {
    try {
      if (!raw || typeof raw !== "object") continue;
      if (["error","failed","cancelled","running"].includes(String(raw.status)) || (raw.output as any)?.isError===true)continue;
      const tool = normalizeTool(raw.tool);
      if (!tool) continue;
      const args = argsObject(raw.args);
      const paths: string[] = [];
      if (args) harvestPaths(args, paths);
      const kind = kindOf(tool);
      if (kind === "bash") {
        const command = typeof args?.command === "string" ? args.command.trim() : "";
        addReceipt(facts, seen, { kind, tool, paths, ...(command ? { command } : {}) });
      } else {
        addReceipt(facts, seen, { kind, tool, paths });
        if (kind === "read" && FILE_READ_TOOLS.has(tool)) {
          for (const path of paths) pushPath(facts.filesRead, path);
        }
      }
      collectIds(tool, args, facts.notes, facts.tasks);
      collectIds(tool, rootObject(raw.output), facts.notes, facts.tasks);
      collectArtifact(tool, args, rootObject(raw.output), facts);
    } catch { /* факт шага не собрался — ход не останавливаем */ }
  }

  for (const raw of Array.isArray(input.toolReceipts) ? input.toolReceipts : []) {
    try {
      if (!raw || typeof raw !== "object") continue;
      const tool = normalizeTool(raw.tool);
      if (!tool) continue;
      const command = typeof raw.command === "string" ? raw.command.trim() : "";
      addReceipt(facts, seen, {
        kind: "bash",
        tool,
        paths: [],
        ...(command ? { command } : {}),
        ...(typeof raw.exitCode === "number" ? { exitCode: raw.exitCode } : {}),
        ...(typeof raw.changedFiles === "number" ? { changedFiles: raw.changedFiles } : {}),
      });
    } catch { /* квитанция не разобралась */ }
  }

  for (const line of Array.isArray(input.operations) ? input.operations : []) {
    try {
      if (typeof line !== "string" || !line.trim()) continue;
      const { tool, args } = parseOperationLine(line.trim());
      if (!tool || BASH_TOOLS.has(tool)) continue;
      const paths: string[] = [];
      if (args) harvestPaths(args, paths);
      addReceipt(facts, seen, { kind: kindOf(tool), tool, paths });
      collectIds(tool, args, facts.notes, facts.tasks);
      collectArtifact(tool, args, null, facts);
    } catch { /* строка журнала не разобралась */ }
  }

  for (const ref of Array.isArray(input.artifacts) ? input.artifacts : []) {
    try {
      if (typeof ref === "string") pushId(facts.artifacts.created, ref);
      else if (ref && typeof ref === "object") {
        pushId(ref.action === "updated" ? facts.artifacts.updated : facts.artifacts.created, ref.id);
      }
    } catch { /* ссылка не разобралась */ }
  }
  for (const ref of Array.isArray(input.notes) ? input.notes : []) {
    try { pushId(facts.notes, typeof ref === "string" ? ref : ref?.id); } catch { /* ссылка не разобралась */ }
  }
  for (const ref of Array.isArray(input.tasks) ? input.tasks : []) {
    try { pushId(facts.tasks, typeof ref === "string" ? ref : ref?.id); } catch { /* ссылка не разобралась */ }
  }

  return facts;
}

// ─────────────────────── Зона 2: узкие правила ───────────────────────
//
// Проверка итогового ответа по уже собранным фактам хода. Правил ровно три,
// и они нарочно узкие: лучше пропустить сомнительное, чем придраться к
// честному ответу. Ничего не блокирует и не переписывает: находки только
// показываются рядом с ответом, а сам ответ сохраняется как обычно.

export type AttestationRule =
  | "note-reference"
  | "task-reference"
  | "edit-claim"
  | "read-source"
  | "file-metadata"
  | "plan-procedure";

export interface AttestationFinding {
  rule: AttestationRule;
  /** Короткое человеческое обоснование по-русски. */
  reason: string;
  /** Missing evidence is not a demonstrated contradiction. */
  unverified?:boolean;
}

/** Что из ссылок ответа реально есть в базе. Набор вида не передан или
 *  равен undefined — этот вид не проверяется (база не спрашивалась или
 *  запрос не удался): молчание лучше ложного обвинения. */
export interface KnownAnswerReferences {
  notes?: ReadonlySet<string> | readonly string[];
  tasks?: ReadonlySet<string> | readonly string[];
}

const MAX_FINDINGS = 8;
const MAX_LOOKUP_IDS = 100;

const NOTE_REF = /note:\/\/([A-Za-z0-9_-]+)/gi;
const TASK_REF = /task:\/\/([A-Za-z0-9_-]+)/gi;

/** Ссылки note://<id> и task://<id> из текста ответа, без повторов. */
export function findAnswerReferences(answer: string): { notes: string[]; tasks: string[] } {
  const notes: string[] = [];
  const tasks: string[] = [];
  if (typeof answer !== "string" || !answer) return { notes, tasks };
  for (const match of answer.matchAll(NOTE_REF)) pushId(notes, match[1]);
  for (const match of answer.matchAll(TASK_REF)) pushId(tasks, match[1]);
  return { notes, tasks };
}

/** Глаголы, которыми ответ заявляет сделанную правку. Только прошедшее
 *  время: «исправить» в плане или «исправлено» в чужой цитате не считаются. */
const EDIT_CLAIM =
  /(?<![а-яёa-z0-9])(исправил[аи]?|поправил[аи]?|изменил[аи]?|переписал[аи]?|создал[аи]?\s+файл|записал[аи]?\s+файл|обновил[аи]?\s+файл)(?![а-яёa-z0-9])/giu;

/** Первая заявленная правка, если она не отрицается и не сослагательная. */
function claimedEdit(answer: string): string | null {
  for (const match of answer.matchAll(EDIT_CLAIM)) {
    const index = match.index ?? 0;
    const before = answer.slice(Math.max(0, index - 24), index).toLowerCase();
    // «не исправил», «ничего не изменил» — не заявка.
    if (/(?:^|[^а-яё])не\s+$/.test(before)) continue;
    // «я бы исправил», «если бы поправил» — не заявка.
    if (/(?:^|[^а-яё])бы(?:[^а-яё]|$)/.test(before)) continue;
    const after = answer.slice(index + match[0].length, index + match[0].length + 6).toLowerCase();
    if (/^\s+бы(?:[^а-яё]|$)/.test(after)) continue;
    return match[0].replace(/\s+/g, " ");
  }
  return null;
}

/** Что в ответе размечено как схема, а не путь: URL и note/task-ссылки. */
const SCHEME_REF = /\b(?:https?|note|task|file):\/\/\S+/gi;
/** Кусок текста, похожий на путь: берём целиком и проверяем ниже. */
const PATH_TOKEN = /(?:^|[\s("'`«„\[])((?:~|\.{1,2})?\/?[^\s()\[\]{}"'`«»„“]+)/g;

/** Mentioning a file is not a source claim. Git inventory is a different
 * kind of evidence from the contents of a file. Ambiguous mentions are not
 * adjudicated; we do not present this as a semantic reviewer. */
function fileClaims(answer:string):{path:string;kind:"read"|"metadata"|"untracked"|"changed"}[]{
  const claims:{path:string;kind:"read"|"metadata"|"untracked"|"changed"}[]=[];
  for(const line of answer.split(/\r?\n/)){
    const text=line.replace(SCHEME_REF," ");
    for(const match of text.matchAll(PATH_TOKEN)){
      const token=match[1].replace(/[.,;:!?]+$/,"");
      const sourceLine=/:\d+(?::\d+)?$/.test(token);
      const path=token.replace(/:\d+(?::\d+)?$/,"");
      if(!path.includes("/")||path.startsWith("//")||!/\.[a-z][a-z0-9]{0,7}$/i.test(path.slice(path.lastIndexOf("/")+1)))continue;
      const before=text.slice(0,match.index??0),after=text.slice((match.index??0)+match[0].length);
      const context=before.slice(-100)+" "+after.slice(0,120);
      const read=sourceLine||/(?:источник\s*:|прочитал|открыл|в файле|содержим(?:ое|ом)|написано|строк[аеуи]|видно причин|according to|source\s*:)/iu.test(context);
      const metadata=/(?:незакоммичен|незакоммиченн|неотслеживаем|измен[её]нн?|git status|git diff\s*--(?:stat|numstat)|untracked|modified|не сохран[её]н|добавленн?)/iu.test(context);
      const kind=read?"read":/(?:неотслеживаем|untracked)/iu.test(context)?"untracked":metadata?"metadata":null;
      if(kind&&!claims.some(c=>c.kind===kind&&c.path===path)&&claims.length<MAX_PATHS)claims.push({kind,path});
    }
  }
  return claims;
}

/** Путь к сравнимому виду: без схемы, номера строки, хвостовой пунктуации. */
function normalizeFilePath(raw: string): string {
  return raw
    .trim()
    .replace(/^file:\/\//i, "")
    .replace(/\\/g, "/")
    .replace(/:\d+(?::\d+)?$/, "")
    .replace(/[.,;:!?]+$/, "")
    .replace(/\/{2,}/g, "/")
    .replace(/\/$/, "");
}

/** Один путь покрывает другой, если совпадает целиком или с конца по
 *  границе сегмента: `server/src/a.ts` и `/repo/server/src/a.ts`. */
function pathMatches(receipt: string, cited: string): boolean {
  const a = normalizeFilePath(receipt);
  const b = normalizeFilePath(cited);
  if (!a || !b) return false;
  if (a === b) return true;
  if(a.startsWith("/")&&b.startsWith("/"))return false;
  return a.endsWith("/" + b) || b.endsWith("/" + a);
}

/** Всё, что ход действительно открывал на чтение. */
function readPaths(facts: AnswerAttestation): string[] {
  if(facts.readEvidence)return facts.readEvidence.paths;
  const paths = new Set<string>();
  for (const path of facts.filesRead ?? []) paths.add(path);
  return [...paths];
}

function hasPath(paths:readonly string[],path:string):boolean{
  const matches=[...new Set(paths.filter(p=>pathMatches(p,path)).map(normalizeFilePath))];
  if(!normalizeFilePath(path).startsWith("/")&&matches.filter(p=>p.startsWith("/")).length>1)return false;
  return matches.includes(normalizeFilePath(path))||matches.length===1;
}

function knownIds(source: ReadonlySet<string> | readonly string[] | undefined): ReadonlySet<string> | null {
  if (!source) return null;
  return source instanceof Set ? source : new Set(source);
}

/**
 * Проверяет итоговый ответ по фактам хода. Пустой список находок — ответ
 * чист. Функция не бросает исключений: при испорченном входе она просто
 * вернёт меньше находок, но никогда не остановит сохранение ответа.
 *
 * `known` — id заметок и задач, выбранные из базы пакетно (см.
 * lookupAnswerReferences). Если вид не передан, ссылки этого вида не
 * проверяются.
 */
export function evaluateAnswer(
  facts: AnswerAttestation,
  answer: string,
  known?: KnownAnswerReferences,
): {findings:AttestationFinding[];verified:number;status:"PASS"|"REWORK"|"incomplete"|"not_applicable"} {
  const findings:AttestationFinding[]=[];
  let verified=0;
  if(typeof answer!=="string"||!answer.trim())return {findings,verified,status:"not_applicable"};
  const add = (finding: AttestationFinding): void => {
    if (findings.length < MAX_FINDINGS) findings.push(finding);
  };

  try {
    // 1. Ссылки ответа должны существовать.
    const refs = findAnswerReferences(answer);
    const notes = knownIds(known?.notes);
    if (notes) {
      for (const id of refs.notes) {
        if (!notes.has(id)) add({ rule: "note-reference", reason: `ссылка на заметку note://${id} не найдена` }); else verified++;
      }
    }
    const tasks = knownIds(known?.tasks);
    if (tasks) {
      for (const id of refs.tasks) {
        if (!tasks.has(id)) add({ rule: "task-reference", reason: `ссылка на задачу task://${id} не найдена` }); else verified++;
      }
    }
  } catch { /* ссылки не разобрались — ход не останавливаем */ }

  try {
    // 2. Заявленная правка должна иметь запись файла или созданный артефакт.
    const claim = claimedEdit(answer);
    if (claim) {
      const wrote = facts.readEvidence?.writes || (!facts.readEvidence&&(facts.receipts?.write?.length ?? 0)>0) || (facts.artifacts?.created?.length ?? 0)>0;
      const unknown=(facts.receipts?.bash?.length??0)>0||facts.readEvidence?.complete===false;
      if(wrote)verified++;
      else if(unknown)add({rule:"edit-claim",unverified:true,reason:`заявлена правка («${claim}»), но имеющиеся результаты не подтверждают её`});
      else add({rule:"edit-claim",reason:`заявлена правка («${claim}»), но ни один файл не записан`});
    }
  } catch { /* заявка не разобралась */ }

  try {
    // 3. Content and repository state are distinct. A missing receipt is
    // uncertainty, even when the visible tool list happens to be empty.
    const read=readPaths(facts),metadata=facts.readEvidence?.metadataPaths??[];
    for(const claim of fileClaims(answer)){
      const paths=claim.kind==="read"?read:claim.kind==="untracked"?facts.readEvidence?.untrackedPaths??[]:claim.kind==="changed"?facts.readEvidence?.changedPaths??[]:metadata;
      if(hasPath(paths,claim.path)){verified++;continue;}
      add({rule:claim.kind==="read"?"read-source":"file-metadata",unverified:true,
        reason:claim.kind==="read"
          ? `нет подтверждённого чтения файла ${claim.path}, названного источником`
          : `нет подтверждённого результата Git о состоянии файла ${claim.path}`});
    }
  } catch { /* пути не разобрались — ход не останавливаем */ }
  return {findings,verified,status:findings.some(f=>!f.unverified)?"REWORK":findings.length?"incomplete":verified?"PASS":"not_applicable"};
}
export function attestAnswer(facts:AnswerAttestation,answer:string,known?:KnownAnswerReferences):AttestationFinding[]{
  return evaluateAnswer(facts,answer,known).findings;
}

/** Минимум от базы: синхронный запрос better-sqlite3. */
export interface AttestationDatabase {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
}

/**
 * Пакетно выбирает из базы id заметок и задач, на которые ссылается ответ:
 * ровно один запрос на вид (`user_notes`, затем `tasks`). Ошибка базы не
 * превращается в «ссылки нет»: вид просто не попадает в набор, и правило 1
 * его пропускает.
 */
export function lookupAnswerReferences(
  database: AttestationDatabase,
  answer: string,
): KnownAnswerReferences {
  const refs = findAnswerReferences(answer);
  if (!database || typeof database.prepare !== "function") return {};
  return {
    notes: idsInDatabase(database, "user_notes", refs.notes),
    tasks: idsInDatabase(database, "tasks", refs.tasks),
  };
}

function idsInDatabase(
  database: AttestationDatabase,
  table: "user_notes" | "tasks",
  ids: readonly string[],
): Set<string> | undefined {
  if (!ids.length) return new Set();
  try {
    const limited = ids.slice(0, MAX_LOOKUP_IDS);
    const placeholders = limited.map(() => "?").join(",");
    const rows = database.prepare(`SELECT id FROM ${table} WHERE id IN (${placeholders})`).all(...limited);
    const found = new Set<string>();
    for (const row of rows) {
      if (typeof row === "string") found.add(row);
      else if (row && typeof row === "object" && typeof (row as { id?: unknown }).id === "string") {
        found.add((row as { id: string }).id);
      }
    }
    return found;
  } catch {
    return undefined;
  }
}
