import {ReadEvidenceCollector} from "./sessionReadEvidence.js";
import {ASSISTANT_SCRIPT, scriptLabel, scriptOperation} from "./assistantScriptBrief.js";
import { extractQuickReplies } from "../lib/quickReplies.js";
import { projectHermesGenUI } from "../lib/hermesGenUI.js";
import { hermesPilotEnabled } from "./hermesNativeChat.js";
import { noteProviderAuthFailure } from "./providerAuthFailures.js";
import { chatGuidanceHits } from "./guardJournal.js";
import { TOOL_INTENT_FIELD, TOOL_INTENT_MARK, toolIntent } from "./toolIntent.js";
import { recordModelUsage, recordTurnUsage } from "../lib/modelUsage.js";
import { attachRunReply, finishRun, resumeRun, startRun } from "../lib/runRegistry.js";
import { translateThinkingRu } from "../lib/thinkingTranslation.js";
import { extractPreview } from "./thinkingCompression.js";
import {coordinationActivity,markLiveSubagentCard,traceCoordination} from "./chatCoordination.js";
// Живой ход роли в чате (владелец 27.09.2026): пока роль отвечает, окно
// чата показывает то же, что окно сессии Claude Code, — текст ответа
// растёт по словам, над ним лента шагов (что читает, что выполняет, что
// ищет). После ответа шаги остаются в истории свёрнутой строкой.
//
// Источник — события рантайма роли внутри startChatRun (onEvent). Здесь
// они сводятся в снимок хода и рассылаются участникам чата событием
// `chats:live` (не чаще раза в LIVE_BROADCAST_MS — токенов в секунду
// много, а глазу хватает). Тот же снимок отдаёт GET /api/threads/:id/live —
// для того, кто открыл чат посреди хода или переподключился.
//
// Снимок хранится только в памяти процесса: после рестарта сервера
// незаконченный ход и так оборван, восстанавливать нечего.
//
// Размышления (владелец 30.09.2026) — тоже элемент хода, `kind: "thinking"`,
// с полным текстом: в чате их можно раскрыть окошком, пока роль думает, и
// открыть целиком после хода. `id`/`tool`/`status` у него есть нарочно —
// клиент, который про размышления ещё не знает, разбирает его как шаг и не
// роняет весь снимок.
import crypto from "node:crypto";
import { sourcedChatBlocks, type ChatBlock } from "../lib/chatBlocks.js";
import { liveDeltaOps, type LiveView } from "./chatLiveDelta.js";
import {isT3ActionTool,t3ActionLink,type T3ActionLink} from "../lib/chatV1/t3ActionLink.js";
import { broadcastToUsers } from "../ws.js";
import { ChatV1LivePublisher } from "./chatV1Live.js";
import {
  isJsonParseFailure,
  salvageMarkdownFromJsonParseFailure,
  unwrapRoleEnvelopeText,
} from "../lib/roleContractV1.js";
import { TurnFileTracker, type TurnCodeChanges } from "../lib/turnFileChanges.js";
import { emptyAssistantAnswer } from "./providerFailover.js";
import { LIVE_DRAFT_MS, beginLiveDraft, finishLiveDraft, saveLiveDraft } from "./chatLiveDraft.js";
import { ThrashGuard, stepDigest } from "./thrashGuard.js";
import { thrashGuardEnabled } from "./secretaryChatPrompt.js";

export const LIVE_BROADCAST_MS = 150;

/** Полный снимок хода (`chats:live`) — тот, что несёт ВЕСЬ текст и разметку
 *  всех шагов. Дельты (`chats:live:patch`) уходят каждые LIVE_BROADCAST_MS,
 *  а снимок нужен только как опора: первому кадру и тем, кто открыл чат
 *  посреди хода. Раньше он уходил на КАЖДОМ flush — телефон разбирал весь
 *  выросший текст ~7 раз в секунду, и профиль CPU на iPhone (29.10.2026)
 *  показывал 62% в декодере JSON. Теперь снимок — раз в 10 секунд. */
export const LIVE_SNAPSHOT_MS = 10_000;
const DETAIL_MAX = 140;
const TEXT_MAX = 20_000;
const ITEMS_MAX = 200;
const IO_MAX = 4000;

/** Сколько ответа инструмента отдаём клиенту в v1-шаге. Хватает на сводку с
 *  идентификатором артефакта (она в первых строках), а событие не раздувает:
 *  4000 символов на каждый шаг в истории — это мегабайты за длинный ход. */
const V1_STEP_OUTPUT_MAX = 1200;

function clipIO(text: string): string {
  const safe = redactSecrets(text);
  return safe.length > IO_MAX ? safe.slice(0, IO_MAX) + "…" : safe;
}
function ioArgs(args: unknown): string | undefined {
  if (args === undefined) return undefined;
  try { return clipIO(JSON.stringify(args, null, 2)); } catch { return undefined; }
}
function ioOutput(result: unknown): string | undefined {
  if (result === undefined || result === null) return undefined;
  const content = (result as { content?: Array<{ type?: string; text?: string }> }).content;
  if (Array.isArray(content)) {
    const text = content.filter((c) => c.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n");
    if (text) {
      try { return clipIO(JSON.stringify(JSON.parse(text), null, 2)); } catch { return clipIO(text); }
    }
  }
  if (typeof result === "string") return clipIO(result);
  try { return clipIO(JSON.stringify(result, null, 2)); } catch { return undefined; }
}

export type LiveItem =
  /** `aside` — комментарий роли по ходу (правило R132, владелец 19.11.2026):
   *  текст между действиями. Это не текст ответа модели: итог его не
   *  затирает и `finish` не выкидывает. */
  | { kind: "text"; id?: string; text: string; blocks?: ChatBlock[]; aside?: boolean }
  | {
      kind: "step";
      id: string;
      tool: string;
      detail: string | null;
      /** Точные аргументы вызова и ответ инструмента — владелец разбирает
       *  сбой по шагу роли сам (19.10.2026). Обрезаются до IO_MAX. */
      args?: string;
      output?: string;
      t3_link?:T3ActionLink;
      status: "running" | "done" | "error";
      started_at: string;
      ended_at?: string;
    }
  | {
      kind: "thinking";
      id: string;
      tool: "thinking";
      text: string;
      preview?: string;
      /// Исходный текст модели, если показан перевод (владелец 08.11.2026:
      /// «хочу видеть раздумья по-русски»). Оригинал не теряем: перевод
      /// бывает грубым, а по исходнику видно, что модель поняла.
      original?: string;
      translated?: string;
      status: "running" | "done";
      started_at: string;
      ended_at?: string;
    };

export interface LiveTurnSnapshot {
  chat_id: string;
  user_id: string;
  name: string;
  started_at: string;
  trigger_message_id?: string;
  /** Ход дельтами (27.10.2026): id хода, номер ответа, выданный заранее
   *  (null — не выдан), и последний разосланный номер дельты. Для
   *  GET /api/threads/:id/live — с них клиент продолжает после обрыва. */
  turn_id?: string;
  message_id?: string | null;
  seq?: number;
  items: LiveItem[];
  /** Роль сейчас думает (28.09.2026): последняя законченная фраза её
   *  размышлений, "" — думает, но фразы ещё нет; null — не думает. */
  thinking: string | null;
}

/** Расход хода (владелец 19.10.2026): строка под ответом в чате —
 *  скорость, входные/выходные токены, попадание в кэш, ориентировочная
 *  цена. `input` — без кэша; цена null — модель её не сообщает. */
export interface TurnUsage {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  cost_usd: number | null;
  /** Время генерации (от первого токена до конца ответа) — для скорости. */
  generation_ms: number | null;
  model: string | null;
  /** Размер беседы на последнем обращении к модели (вход + кэш) — сколько
   *  модель перечитывает за шаг; сумма input за ход растёт с числом шагов. */
  context: number;
  /** Обращений к модели за ход. */
  calls: number;
}

/** То, что ложится в chat_messages.steps вместе с ответом. */
export interface TurnResourceUsage {
  /** Навыки, открытые ролью вызовом taskflow_use_skill — факт применения. */
  skills_used: number;
  /** Навыки, поднятые к ходу загрузчиком — факт подготовки (05.12.2026). */
  skills_loaded: number;
  loaded_skill_names?: string[];
  memory_calls: number;
  kb_calls: number;
  /** Скрипты и оболочка: bash/execute/execute_code. */
  scripts_calls?: number;
  /** Сколько служебных подсказок сервера пришло в ходе. */
  server_hints?: number;
  /** Чем подсказки были вызваны (guard-триггеры, по одному разу). */
  hint_triggers?: string[];
}

export interface SavedSteps {
  duration_ms: number;
  items: LiveItem[];
  resource_usage?: TurnResourceUsage;
  usage?: TurnUsage;
  /** Файлы, которые роль поменяла за ход (владелец 27.10.2026). */
  code_changes?: TurnCodeChanges;
  /** Навыки, подключённые к ходу: имя папки и русский заголовок для владельца. */
  skills?: Array<{ name: string; title: string }>;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

const liveTurns = new Map<string, LiveTurn>();

const turnEndListeners = new Set<(chatId: string) => void>();
/** Подписка на конец хода (отложенные сообщения владельца ждут именно его). */
export function onLiveTurnEnd(listener: (chatId: string) => void): () => void {
  turnEndListeners.add(listener);
  return () => { turnEndListeners.delete(listener); };
}
const keyOf = (chatId: string, userId: string) => `${chatId}\u0000${userId}`;

/** Идущие сейчас ходы в чате — для GET /api/threads/:id/live. */
export function liveTurnsOfChat(chatId: string): LiveTurnSnapshot[] {
  return [...liveTurns.values()]
    .filter((t) => t.chatId === chatId)
    .map((t) => { t.syncSent(); return t.snapshot(); });
}

/** Active v1 snapshots, never legacy text concatenation or another chat's turn. */
export function liveV1MessagesOfChat(chatId: string) {
  return [...liveTurns.values()].filter(turn => turn.chatId === chatId)
    .flatMap(turn => { const snapshot = turn.v1Snapshot(); return snapshot?.status === "streaming" ? [snapshot] : []; });
}

/** Return at most one action for the authenticated chat and preassigned reply ID. */
export function liveStepOfChat(chatId: string, messageId: string, stepId: string): LiveItem | undefined {
  for (const turn of liveTurns.values()) {
    if (turn.chatId !== chatId || turn.messageId !== messageId) continue;
    return turn.snapshot().items.find(item => item.kind === "step" && item.id === stepId);
  }
  return undefined;
}

/** Read liveness without refreshing snapshots or sending updates. */
export function hasLiveChatTurn(chatId: string, userId: string): boolean {
  return liveTurns.has(keyOf(chatId, userId));
}

/** Тестовая утилита. */
export function _resetLiveTurnsForTests(): void {
  for (const t of liveTurns.values()) t.dispose();
  liveTurns.clear();
}

// ── Подпись шага ────────────────────────────────────────────────────────

// Порядок важен: заголовок авторизации — вместе со схемой («Bearer …»),
// иначе затиралось бы слово «Bearer», а сам ключ оставался.
const SECRET_PATTERNS: RegExp[] = [
  /(authorization["']?\s*[:=]\s*["']?(?:(?:Bearer|Basic|Token)\s+)?)[^\s"'&]+/gi,
  /((?:token|secret|password|passwd|api[_-]?key)["']?\s*[:=]\s*["']?)[^\s"'&]+/gi,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]+/g,
  /\b(sk|pk|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{8,}/g,
];

/** Затереть то, что похоже на ключ, — подпись шага видна в чате. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (_m, prefix?: string) =>
      typeof prefix === "string" && prefix.length < 40 && /[:=\s]$/.test(prefix)
        ? `${prefix}•••`
        : "•••",
    );
  }
  // Длинные «сплошные» строки (hex/base64 от 40 символов) — почти наверняка
  // ключ или хэш, человеку в подписи они ничего не говорят.
  return out.replace(/[A-Za-z0-9+/=_-]{40,}/g, "•••");
}

function shortPath(p: string): string {
  return p.replace(/^\/home\/[^/]+\//, "~/").replace(/^\/Users\/[^/]+\//, "~/");
}

function clip(text: string): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > DETAIL_MAX ? `${one.slice(0, DETAIL_MAX - 1)}…` : one;
}

/** The gateway is transport; display the operation it actually invokes.
 * Keep the outer toolCallId so completion still closes this exact step. */
export function presentedToolCall(tool:string,args:unknown):{tool:string;args:unknown}{
 if(tool===ASSISTANT_SCRIPT)return {tool,args:{operation:scriptOperation(args),...(toolIntent(args)?{[TOOL_INTENT_FIELD]:toolIntent(args)}:{})}};
 if(!args || typeof args!=="object")return {tool,args};
 const a=args as Record<string,unknown>;
 // Фраза роли лежит снаружи вызова шлюза — переносим её во внутренние аргументы.
 const withIntent=(inner:unknown):unknown=>{
  const phrase=a[TOOL_INTENT_FIELD];
  if(typeof phrase!=="string"||!phrase.trim())return inner;
  return {...(inner&&typeof inner==="object"?inner as Record<string,unknown>:{}),[TOOL_INTENT_FIELD]:phrase};
 };
 if(tool==="taskflow"){
  if(a.action==="invoke" && typeof a.operation==="string" && a.operation.trim()){
   return {tool:a.operation,args:withIntent(a.arguments && typeof a.arguments==="object"?a.arguments:{})};
  }
  if(a.action==="discover")return {tool:"taskflow_discover",args:withIntent({query:a.query})};
  if(a.action==="describe")return {tool:"taskflow_describe",args:withIntent({name:a.operation})};
 }
 if(tool==="mcp" && typeof a.tool==="string")return {tool:a.tool,args:withIntent(a.args)};
 if(tool==="taskflow_skill" && (a.action==="use" || a.action==="list")){
  const {action,args:inner,...fields}=a;
  return {tool:action==="use"?"taskflow_use_skill":"taskflow_skills",
   args:withIntent({...fields,...(inner && typeof inner==="object" ? inner : {})})};
 }
 // Grouped memory calls carry their actual operation in action, not the tool name.
 if(tool==="taskflow_memory" && (a.action==="recall" || a.action==="remember")){
  return {tool:`taskflow_${a.action}`,args:withIntent(a.args && typeof a.args==="object"?a.args:{})};
 }
 return {tool,args};
}
function gatewayResult(result:unknown):{ok?:boolean;data?:{state?:string}}|null{
 if(!result || typeof result!=="object")return null;
 const text=(result as {content?:Array<{type?:string;text?:string}>}).content?.find(c=>c.type==="text")?.text;
 if(!text)return null;
 try{
  const value=JSON.parse(text);
  return typeof value?.ok==="boolean"?value:null;
 }catch{return null;}
}

/** Короткая подпись шага из аргументов инструмента: путь, команда,
 *  шаблон поиска. Сервер интерпретирует только аргументы — подпись
 *  действия («Читает», «Выполняет») выбирает клиент по имени инструмента. */
export function stepDetail(tool: string, args: unknown): string | null {
  if(tool===ASSISTANT_SCRIPT) {const intent=toolIntent(args);return intent?TOOL_INTENT_MARK+clip(redactSecrets(intent)):scriptLabel(args);}
  if (!args || typeof args !== "object") return null;
  // Фраза от самой роли (`intent`) — главная подпись шага; разделитель в начале
  // говорит клиенту, что это живая фраза, а не путь или команда.
  const intent = toolIntent(args);
  if (intent) return TOOL_INTENT_MARK + clip(redactSecrets(intent));
  const a = args as Record<string, unknown>;
  const str = (k: string) => (typeof a[k] === "string" ? (a[k] as string) : null);
  let raw: string | null = null;
  switch (tool) {
    case "read":
    case "edit":
    case "write":
    case "ls":
      raw = str("path") ?? str("file_path");
      // A filesystem path is not one base64 token. Redact each component,
      // otherwise /roles/.../skills/.../SKILL.md disappears as one long secret.
      if (raw) return clip(shortPath(raw).split("/").map(part=>redactSecrets(part)).join("/"));
      break;
    case "bash":
      // Если роль описала команду своими словами — показываем описание
      // (как в Claude Code), иначе саму команду.
      const description = toolIntent({intent: str("description")});
      if (description) return TOOL_INTENT_MARK + clip(redactSecrets(description));
      raw = str("command");
      break;
    case "grep":
    case "find":
    case "glob": {
      const pattern = str("pattern") ?? str("query");
      const where = str("path");
      raw = pattern
        ? where
          ? `${pattern} — ${shortPath(where)}`
          : pattern
        : where && shortPath(where);
      break;
    }
    case "mcp": {
      // Инструменты трекера роль зовёт через общий `mcp`: настоящее
      // действие — в args.tool («taskflow_taskflow_status»), его аргументы —
      // в args.args. Живой ход 27.09.2026 показал голое «Действие» без
      // подписи — называем по-человечески.
      const inner = str("tool");
      if (!inner) break;
      const what = mcpToolTitle(inner);
      const nested = a.args && typeof a.args === "object" ? stepDetail("", a.args) : null;
      raw = nested ? `${what} — ${nested}` : what;
      break;
    }
    default: {
      // Инструменты трекера и прочие: первая осмысленная строка из
      // аргументов (название задачи, запрос поиска и т.п.).
      let arg: string | null = null;
      for (const k of ["title", "query", "text", "url", "name", "id"]) {
        if (str(k)) {
          arg = str(k);
          break;
        }
      }
      // Инструмент трекера, вызванный напрямую (`taskflow_taskflow_agents`),
      // без подписи был голым «Действием» (владелец 01.10.2026: «про
      // инструмент ничего не написано») — называем его по-человечески.
      raw = tool.startsWith("taskflow_")
        ? arg
          ? `${mcpToolTitle(tool)} — ${arg}`
          : mcpToolTitle(tool)
        : arg;
    }
  }
  return raw ? clip(redactSecrets(raw)) : null;
}

const MCP_TOOL_TITLES: Record<string, string> = {
  discover: "поиск доступной операции",
  describe: "параметры операции",
  my_tasks: "мои задачи",
  task: "карточка задачи",
  status: "сводка доски",
  agents: "кто на связи",
  projects: "проекты",
  project_tasks: "задачи проекта",
  create_task: "новая задача",
  create_project: "новый проект",
  comment: "комментарий к задаче",
  state: "состояние задачи",
  subtask_add: "новый шаг задачи",
  subtask_done: "шаг задачи закрыт",
  subtask_work: "шаг задачи в работе",
  rules: "правила трекера",
  runtime: "рантайм",
  docs: "документы",
  doc_read: "чтение документа",
  doc_write: "запись документа",
  kb_search: "поиск в базе знаний",
  chat_read: "чтение чата",
  thread_send: "сообщение в чат",
  chat_send: "сообщение в чат",   // старые стенограммы: действие группы taskflow_chats
  suggest_subtasks: "разбивка на шаги",
  structure_dictation: "разбор надиктовки",
  my_stats: "статистика",
  // Владелец 20.11.2026: «все на русском, никаких recall и call role» —
  // англоязычные имена инструментов в подписях шагов называем по-русски.
  host_bash: "команда на MacBook",
  host_read: "чтение файла на MacBook",
  host_grep: "поиск по файлам на MacBook",
  host_find: "поиск файлов на MacBook",
  host_ls: "список файлов на MacBook",
  host_edit: "правка файла на MacBook",
  host_write: "запись файла на MacBook",
  host_attach: "вложение с MacBook",
  host: "работа с MacBook",
  hosts: "список хостов",
  work_item_submit: "сдача результата этапа",
  work_plan: "чек-лист работы",
  chats: "чаты",
  tools: "подключение инструментов",
  knowledge: "база знаний",
  batch: "пакет действий",
  script: "запуск скрипта",
  recall: "поиск в памяти",
  remember: "запись в память",
  memory: "память",
  inspect: "осмотр состояния",
  call_role: "вызов роли",
  delegate: "вызов роли",
  ask_user_question: "вопрос владельцу",
  plans: "планы",
  plan_read: "чтение плана",
  tasks: "задачи",
  team: "команда",
  chat_attach_file: "файл в чат",
  chat_share_material: "материал в чат",
  chat_open_branch: "ответвление чата",
  library: "библиотека",
  slot: "этап задачи",
  step: "шаг",
  skills: "навыки",
};

/** «taskflow_taskflow_status» → «сводка доски»; незнакомое — словами без
 *  служебных приставок сервера. */
export function mcpToolTitle(name: string): string {
  const bare = name.replace(/^(?:taskflow_)+/, "");
  return MCP_TOOL_TITLES[bare] ?? bare.replace(/_/g, " ");
}

const THINKING_BUF_MAX = 2_000;
/** Одно размышление целиком — до этого предела, дальше не копим. */
const THINKING_TEXT_MAX = 16_000;

/** Последняя законченная фраза размышлений — её видно в чате, пока роль
 *  думает. Недописанную не берём: она дёргалась бы на каждом слове. */
export function lastThinkingPhrase(buf: string): string {
  const text = buf.replace(/[*_`#>]+/g, "");
  const parts = text.split(/(?<=[.!?…:])\s+|\n+/);
  const complete = /[.!?…:]\s*$|\n\s*$/.test(text) ? parts : parts.slice(0, -1);
  for (let i = complete.length - 1; i >= 0; i--) {
    const phrase = complete[i].trim();
    if (phrase.length >= 3) return clip(redactSecrets(phrase));
  }
  return "";
}

/** Строка быстрых ответов Помощника владельца («БЫСТРО: …») — служебная, её
 *  разбирает secretaryReply.ts. В живом тексте её не показываем, в том
 *  числе недописанную («БЫС…»), чтобы она не мигала в пузыре. */
export function stripQuickRepliesLine(text: string): string {
  const lines = text.split("\n");
  const kept = lines.filter((line) => !/^\s*БЫСТРО:/i.test(line));
  const last = kept[kept.length - 1];
  if (last !== undefined) {
    const t = last.trim().toUpperCase();
    if (t.length > 0 && "БЫСТРО:".startsWith(t)) kept.pop();
  }
  return kept.join("\n");
}

/** Подпись для шага, сохранённого до 01.10.2026 без неё: инструмент трекера
 *  называем по имени, остальное оставляем как было. */
export function stepDetailFallback(tool: string, detail: string | null): string | null {
  if (detail || !tool.startsWith("taskflow_")) return detail;
  return mcpToolTitle(tool);
}

// ── Конверт ответа роли ───────────────────────────────────────────────
//
// Разбор конверта (JSON-контракт роли v1 и старый YAML-подобный вид) живёт в
// одном месте — src/lib/roleContractV1.ts, чтобы чат, живой ход, сдача этапа
// и предпросмотр списка чатов понимали ответ одинаково. Здесь остаётся тонкая
// обёртка: прежнее имя и прежнее поведение (снять конверт, оставить текст).

/** Снять конверт `ok/output/...` с ответа роли, оставив текст `output`. */
export function unwrapRoleEnvelope(text: string): string {
  return unwrapRoleEnvelopeText(text);
}

/** Более полное заключение из двух источников (21.11.2026): Pi отдаёт только
 *  последнее сообщение модели, а ход мог собрать итог из нескольких. Живой ход
 *  расширяет ответ только когда содержит его целиком — иначе остаётся ответ Pi. */
export function fullerConclusion(answer: string, conclusion: string): string {
  const fromPi = answer.trim();
  const fromTurn = conclusion.trim();
  if (!fromTurn) return fromPi;
  if (!fromPi) return fromTurn;
  if (fromTurn.length > fromPi.length && fromTurn.includes(fromPi)) return fromTurn;
  return fromPi;
}

export function selectChatReply(streamed: string, final: string, status?: string) {
  const prior = streamed.trim();
  return status
    ? { answer: status, precedingText: prior }
    : { answer: prior || final.trim(), precedingText: "" };
}

// ── Сам ход ─────────────────────────────────────────────────────────────

let usagePersistenceWarning = false;
/** Снимок для клиента: у текста — готовые блоки (lib/chatBlocks.ts), чтобы
 *  клиент не раскладывал текст сам. В сохраняемый снимок блоки не входят. */
export function liveTurnForClient(turn: LiveTurnSnapshot): LiveTurnSnapshot {
  return {
    ...turn,
    items: turn.items.map((it) =>
      it.kind === "text" || it.kind === "thinking" ? { ...it, blocks: sourcedChatBlocks(it.text, true) } : it,
    ),
  };
}

export class LiveTurn {
  readonly chatId: string;
  readonly userId: string;
  readonly name: string;
  private readonly triggerMessageId?: string;
  /** Ход дельтами: id хода, заранее выданный номер ответа, номер дельты и
   *  последний разосланный клиенту вид хода. */
  readonly turnId = crypto.randomUUID();
  readonly messageId: string | null;
  /** Живой поток v1 того же ответа (chatV1Live.ts). Старые `chats:live*`
   *  он не меняет: это отдельный провод, текущая сборка живёт на прежнем. */
  private v1: ChatV1LivePublisher | null = null;
  /** Причина сбоя хода для v1: терминальное событие уходит при закрытии. */
  private v1FailureReason: string | null = null;
  private seq = 0;
  private sentView: LiveView | null = null;
  private lastSnapshotAt = 0;
  private readonly audience: () => string[];
  private readonly publish?: (turn: LiveTurnSnapshot | null) => void;
  private readonly usageTaskId: string | null;
  private readonly startedAt = new Date();
  /** Последнее событие рантайма — сколько молчала модель перед сбоем. */
  private lastEventAt = Date.now();
  private items: LiveItem[] = [];
  private readonly answerEvidence=new ReadEvidenceCollector();
  readEvidence(){return this.answerEvidence.snapshot();}
  /** Вердикты пунктов: последний вердикт плана показывается плашкой, промежуточные
   *  копятся без показа — владелец хочет один итог, а не четыре плашки подряд
   *  (13.12.2026). */
  /** Идущее размышление; null — роль сейчас не думает. */
  private thinkingItem: Extract<LiveItem, { kind: "thinking" }> | null = null;
  /**
   * Состояние того же размышления в проводе v1: id блока, уже отправленный
   * очищенный текст и признак «дельты больше не шлём» (если вырезание секрета
   * изменило уже показанный префикс).
   */
  private readonly v1Thinking = new Map<string, { blockId: string; sent: string; frozen: boolean }>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private usage: TurnUsage | null = null;
  private memoryCalls=0;
  private kbCalls=0;
  private scriptsCalls=0;
  /** Триггеры серверных подсказок за ход — по одному разу, в порядке появления. */
  private hintTriggers=new Set<string>();
  /** Подсказки сервера за ход — считаются один раз при сборке steps. */
  private serverHints=0;
  private resourceCallIDs = new Map<string, {tool:string; outcome:string; operation?:string; skillName?:string}>();
  get requestCalls() { return Array.from(this.resourceCallIDs.values()); }
  private availableSkillTitles=new Map<string,string>();
  /** Первый токен идущего ответа модели — начало генерации. */
  private genStartedAt: number | null = null;
  /** finish({ deferAnnounce }) отработал, «ход закончен» ещё не разослан. */
  private endPending = false;
  /** Ход-двойник: для этой пары уже идёт живой ход, этот ничего не
   *  рассылает и не трогает чужой снимок. */
  private readonly detached: boolean;
  /** Модель ответила пустотой (21.10.2026): ни текста, ни вызова
   *  инструмента. Ход молчал — в чате это видно как сбой. */
  private emptyReason: string | null = null;
  /** Исходный вид файлов до правок роли — для «Изменений кода» хода. */
  private readonly files = new TurnFileTracker();
  /** Тот же сторож топтания, что в рантайме: живой ход не должен молчать после 12 чтений. */
  private readonly thrash = new ThrashGuard();
  /** Когда последний раз обновляли живой черновик в БД (владелец 31.10.2026). */
  private lastDraftAt = 0;
  /** Отложенная запись черновика: события кончились, а троттлинг ещё не
   *  отпустил — текст не должен ждать следующего события. */
  private draftTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly draftStartedAt: string;
  /** Строка единого реестра исполнения — тот же ход, видимый базе (§8). */
  readonly runId: string | null = null;
  /** Запуск оказался дублем: такой ход не должен ничего исполнять. */
  readonly duplicateRun: boolean = false;

  constructor(args: {
    chatId: string;
    userId: string;
    name: string;
    triggerMessageId?: string;
    messageId?: string | null;
    audience: () => string[];
    detached?: boolean;
    publish?: (turn: LiveTurnSnapshot | null) => void;
    /** К какой карточке относить расход токенов. */
    usageTaskId?: string | null;
  }) {
    this.chatId = args.chatId;
    this.userId = args.userId;
    this.name = args.name;
    this.triggerMessageId = args.triggerMessageId;
    this.messageId = args.messageId ?? null;
    this.audience = args.audience;
    this.publish = args.publish;
    this.usageTaskId = args.usageTaskId ?? null;
    this.detached = args.detached ?? false;
    this.draftStartedAt = this.startedAt.toISOString();
    if (this.detached) this.closed = true;
    // Живой черновик в базе: остановка или падение сервера не должны
    // стирать уже написанное и размышления (владелец 31.10.2026).
    if (!this.detached) {
      beginLiveDraft({
        turnId: this.turnId,
        chatId: this.chatId,
        roleId: this.userId,
        roleName: this.name,
        triggerMessageId: this.triggerMessageId ?? null,
        replyMessageId: this.messageId,
        startedAt: this.draftStartedAt,
      });
    }
    // Единый реестр: чат и ход задачи пишутся одинаково. Второй запуск на
    // тот же триггер не начинается — реестр отдаёт уже идущий (§8).
    if (!this.detached) {
      const started = startRun({
        kind: this.publish ? "subagent" : "chat",
        chatId: this.chatId,
        roleId: this.userId,
        triggerMessageId: this.triggerMessageId ?? null,
        taskId: this.usageTaskId,
      });
      // Запись могла быть в ожидании (RoleCall ждал ответа) — теперь ход
      // действительно пошёл, и статус это отражает.
      if (started.run.status === "waiting") resumeRun(started.run.id);
      (this as { runId: string | null }).runId = started.run.id;
      (this as { duplicateRun: boolean }).duplicateRun = started.duplicate;
    }
    if (!this.closed && !this.publish) {
      broadcastToUsers(this.audience(), {
        type: "chats:live:start",
        chat_id: this.chatId,
        user_id: this.userId,
        turn_id: this.turnId,
        message_id: this.messageId,
        name: this.name,
        started_at: this.startedAt.toISOString(),
        ...(this.triggerMessageId ? { trigger_message_id: this.triggerMessageId } : {}),
        seq: 0,
      });
    }
    // Поток v1 для того же сообщения: идентификатор ответа выдан заранее и
    // совпадёт с номером сохраняемой строки. У немого двойника и у хода
    // задачи (publish) своего провода нет.
    if (!this.closed && !this.publish && this.messageId) {
      this.v1 = new ChatV1LivePublisher({
        conversation_id: this.chatId,
        message_id: this.messageId,
        role: "assistant",
        origin: {
          kind: "assistant",
          run_id: this.turnId,
          input_message_id: this.triggerMessageId ?? null,
        },
        audience: () => this.audience(),
      });
      this.v1.start();
    }
  }

  /** Событие рантайма роли. Всё незнакомое молча пропускаем. */
  readonly onEvent = (event: unknown): void => {
    if (this.closed || !event || typeof event !== "object") return;
    this.lastEventAt = Date.now();
    try {this.answerEvidence.observe(event);} catch {this.answerEvidence.incomplete();}
    try { this.files.observe(event); } catch { /* украшение — ход не роняем */ }
    traceCoordination(()=>coordinationActivity(this.triggerMessageId,this.userId,event));
    const e = event as {
      type?: string;
      toolCallId?: string;
      toolName?: string;
      publicToolDescription?: string;
      args?: unknown;
      isError?: boolean;
      result?: unknown;
      partialResult?: unknown;
      assistantMessageEvent?: { type?: string; delta?: string; id?: string; toolName?: string; publicToolDescription?: string; contentIndex?: number; partial?: any };
    };
    const sub = e.type === "message_update" ? e.assistantMessageEvent?.type : undefined;
    if (sub && this.genStartedAt === null) this.genStartedAt = Date.now();
    if (e.type === "message_end" || e.type === "turn_usage") this.addUsage(event);
    if (e.type === "message_end") {
      try { recordModelUsage((event as any).message, this.publish ? "task" : "chat", this.usageTaskId); }
      catch { if(!usagePersistenceWarning){usagePersistenceWarning=true;console.warn("[model-usage] could not save response counters");} }
    }
    // Ответ модели без текста — молчание (21.10.2026). Помечаем последний
    // такой ответ: пустой ответ виден как сбой, а не как «роль молчит».
    if (e.type === "message_end") {
      const answer = (event as { message?: { role?: string } }).message;
      if (answer && answer.role === "assistant") {
        this.emptyReason = emptyAssistantAnswer(answer);
      }
    }
    if (sub === "thinking_start") {
      this.endThinking();
      this.startThinking();
      this.schedule(true);
    } else if (sub === "thinking_delta") {
      const item = this.thinkingItem ?? this.startThinking();
      if (item && item.text.length < THINKING_TEXT_MAX) {
        item.text += e.assistantMessageEvent?.delta ?? "";
        this.publishThinkingDelta(item);
      }
      this.schedule(false);
    } else if (sub === "thinking_end") {
      this.endThinking();
      this.schedule(true);
    } else if (sub === "text_delta") {
      this.endThinking();
      this.appendText(e.assistantMessageEvent?.delta ?? "");
    } else if (sub === "toolcall_start") {
      // Вызов инструмента — один поток, как TOOL_CALL_START/END в AG-UI
      // (27.10.2026): шаг появляется, как только модель начала писать
      // вызов, а tool_execution_start/end ведут тот же шаг дальше. Статус
      // «running» — старые клиенты знают только running/done/error.
      const ame = e.assistantMessageEvent ?? {};
      const call = ame.partial?.content?.[ame.contentIndex ?? -1];
      const id = ame.id ?? call?.id;
      const toolName = ame.toolName ?? call?.name;
      if (!id || !toolName || this.items.some((it) => it.kind === "step" && it.id === id)) return;
      this.endThinking();
      if (this.items.length >= ITEMS_MAX) return;
      const presented = presentedToolCall(toolName, call?.arguments);
      this.items.push({
        kind: "step",
        id,
        tool: presented.tool,
        detail: presented.tool!==ASSISTANT_SCRIPT && ame.publicToolDescription
          ? TOOL_INTENT_MARK + clip(redactSecrets(ame.publicToolDescription))
          : stepDetail(presented.tool, presented.args),
        args: presented.tool===ASSISTANT_SCRIPT ? undefined : ioArgs(presented.args),
        status: "running",
        started_at: new Date().toISOString(),
      });
      const step = this.items[this.items.length - 1] as Extract<LiveItem, {kind: "step"}>;
      // Обычный SDK сначала показывает заготовку вызова без аргументов.
      // У v1 нет обновления подписи идущего блока: отдадим её в первом кадре
      // начала исполнения, а не только при получении результата.
      if (!call || step.detail?.startsWith(TOOL_INTENT_MARK)) this.startV1Step(step);
      this.schedule(true);
    } else if (e.type === "tool_execution_start" && e.toolName) {
      // Сторож топтания выключен владельцем 03.12.2026: подсказки в ленте
      // мешали, ускорения не дали.
      if (thrashGuardEnabled(this.userId)) {
        const thrashNudge = this.thrash.observe({
          tool: String(e.toolName),
          args: e.args,
          argsDigest: stepDigest(e.args),
        });
        if (thrashNudge) this.injectStatus(thrashNudge);
      }
      this.endThinking();
      const presented=presentedToolCall(e.toolName,e.args);
      const publicDescription=presented.tool!==ASSISTANT_SCRIPT && typeof e.publicToolDescription==="string"
        ? TOOL_INTENT_MARK+clip(redactSecrets(e.publicToolDescription)) : null;
      if(e.toolCallId) {
        const args = presented.args as {path?:unknown; name?:unknown} | null;
        const folder = presented.tool === "read" && typeof args?.path === "string"
          ? args.path.match(/(?:^|\/)skills\/([^/]+)\/SKILL\.md$/)?.[1] : undefined;
        const tool = e.toolName === "mcp" ? "mcp" : folder ? "skill_read" : presented.tool;
        const skill = folder ?? (["taskflow_use_skill","taskflow_skills"].includes(tool) ? args?.name : undefined);
        this.recordResourceCall(e.toolCallId, tool, skill, tool === "mcp" ? presented.tool : undefined);
      }
      const opened = e.toolCallId ? this.items.find((it) => it.kind === "step" && it.id === e.toolCallId) : undefined;
      if (opened && opened.kind === "step") {
        opened.tool = presented.tool;
        opened.detail = publicDescription ?? stepDetail(presented.tool, presented.args) ?? opened.detail;
        opened.args = publicDescription || presented.tool===ASSISTANT_SCRIPT ? undefined : ioArgs(presented.args);
        this.startV1Step(opened);
        this.schedule(true);
        return;
      }
      if (this.items.length >= ITEMS_MAX) return;
      this.items.push({
        kind: "step",
        id: e.toolCallId || `step-${this.items.length}`,
        tool: presented.tool,
        detail: publicDescription ?? stepDetail(presented.tool, presented.args),
        args: publicDescription || presented.tool===ASSISTANT_SCRIPT ? undefined : ioArgs(presented.args),
        status: "running",
        started_at: new Date().toISOString(),
      });
      this.startV1Step(this.items[this.items.length - 1] as Extract<LiveItem, { kind: "step" }>);
      this.schedule(true);
    } else if (e.type === "public_tool_description") {
      const step=this.items.find(it=>it.kind==="step" && it.id===e.toolCallId);
      if(step?.kind==="step" && step.tool!==ASSISTANT_SCRIPT && step.status==="running" && typeof e.publicToolDescription==="string"){
        step.detail=TOOL_INTENT_MARK+clip(redactSecrets(e.publicToolDescription));
        this.schedule(true);
      }
    } else if (e.type === "tool_execution_update") {
      this.captureBatchCalls(e.partialResult);
      const step=this.items.find(it=>it.kind==="step"&&it.id===e.toolCallId);
      if(step?.kind==="step"&&step.status==="running"&&isT3ActionTool(step.tool)){
        const link=t3ActionLink((e.partialResult as {details?:unknown}|undefined)?.details);
        if(link&&JSON.stringify(step.t3_link)!==JSON.stringify(link)){
          step.t3_link=link;
          this.v1?.updateStep(step.id, this.v1StepData(step));
          this.schedule(true);
        }
      }
    } else if (e.type === "tool_execution_end" && e.toolCallId) {
      this.captureBatchCalls(e.result);
      const result=e.toolName==="taskflow"?gatewayResult(e.result):null;
      const state=result?.data?.state;
      const status=e.isError || result?.ok===false || state==="unknown_outcome" ? "error"
          : state==="running" || state==="pending" ? "running" : "done";
      const call = this.resourceCallIDs.get(e.toolCallId);
      if (call) call.outcome = status === "done" ? "ok" : status;
      const step = this.items.find(
        (it) => it.kind === "step" && it.id === e.toolCallId,
      );
      if (step && step.kind === "step") {
        step.status=status;
        if(step.status!=="running")step.ended_at=new Date().toISOString();
        if(step.tool===ASSISTANT_SCRIPT) {
          const result=e.result as {content?:Array<{type?:string;text?:string}>}|undefined;
          const output=result?.content?.find(part=>part.type==="text")?.text;
          // The script's compact JSON already fits the v1 transport. On error
          // show a short real reason (not raw args/code) so the owner and role
          // can see why the script failed.
          step.output=status==="error"
            ? JSON.stringify({status:"error",message:clip(redactSecrets(output || "Скрипт не выполнен"))})
            : output ? redactSecrets(output) : undefined;
        } else step.output=ioOutput(e.result);
        if(isT3ActionTool(step.tool)){
          const link=t3ActionLink((e.result as {details?:unknown}|undefined)?.details);
          if(link)step.t3_link=link;
        }
        if(step.tool==="taskflow_use_skill" && step.status==="done"){
          try{
            const content=(e.result as {content?:Array<{type?:string;text?:string}>}|undefined)?.content?.find(part=>part.type==="text")?.text;
            let response=content?JSON.parse(content):null;
            if(Array.isArray(response?.data?.content)){
              const nested=response.data.content.find((part:any)=>part.type==="text")?.text;
              response=nested?JSON.parse(nested):null;
            }
            const skill=response?.skill;
            if(typeof skill?.name==="string"){
              if (call) call.skillName = skill.name;
              const title=typeof skill.title==="string"?skill.title:this.availableSkillTitles.get(skill.name)??skill.name;
              step.detail=title;
              if(!this.skillsOfTurn.some(item=>item.name===skill.name))this.skillsOfTurn.push({name:skill.name,title});
            }
          }catch{ /* Never infer skill usage from catalog availability or prose. */ }
        }
        this.completeV1Step(step);
        this.schedule(true);
      }
    }
  };

  /** Шаг для v1: title несёт имя инструмента, как в сохранённых steps.items —
   *  телефон по нему рисует ту же подпись и значок (RoleActionPresentation). */
  private v1StepData(step: Extract<LiveItem, { kind: "step" }>): { [key: string]: unknown } {
    const description = step.detail ?? "";
    const data: { [key: string]: unknown } = {
      name: step.tool,
      description,
      state: step.status,
    };
    if (step.status !== "running") data.detail = description;
    if(step.t3_link)data.t3_link=step.t3_link;
    // Ответ инструмента в v1-шаге (MAK-160). Без него владелец не может открыть
    // полный вывод: сервер кладёт в шаг сводку со ссылкой на артефакт, а
    // клиент видел только название и подпись — кнопке неоткуда взяться.
    if (step.status !== "running" && step.output) {
      data.output = step.output.length > V1_STEP_OUTPUT_MAX ? step.output.slice(0, V1_STEP_OUTPUT_MAX) : step.output;
    }
    return data;
  }

  private startV1Step(step: Extract<LiveItem, { kind: "step" }>): void {
    this.v1?.startStep(step.id, this.v1StepData(step));
  }

  private completeV1Step(step: Extract<LiveItem, { kind: "step" }>): void {
    if (step.status === "running") return;
    // Если исполнение завершилось без события начала, старт v1 идемпотентен.
    this.startV1Step({...step, status: "running"});
    this.v1?.completeStep(step.id, this.v1StepData(step));
  }

  private recordResourceCall(id:string,tool:string,skill?:unknown,operation?:string):void {
    if(this.resourceCallIDs.has(id))return;
    this.resourceCallIDs.set(id,{
      tool, outcome:"pending",
      ...(typeof skill === "string" && skill.trim() ? {skillName:skill.trim()} : {}),
      ...(operation ? {operation} : {}),
    });
    if(["taskflow_recall","taskflow_remember","taskflow_memory"].includes(tool))this.memoryCalls++;
    if(tool.startsWith("taskflow_kb_") || tool==="taskflow_rag_search")this.kbCalls++;
    if(["bash","execute","execute_code"].includes(tool))this.scriptsCalls++;
  }

  /** Typed evidence emitted by the trusted batch runner, not parsed assistant prose. */
  private captureBatchCalls(result:any):void {
    const calls=result?.details?.operation_calls;
    if(!Array.isArray(calls))return;
    for(const call of calls){
      if(typeof call.id!=="string" || typeof call.tool!=="string" || this.resourceCallIDs.has(call.id))continue;
      this.recordResourceCall(call.id,call.tool,call.skill?.name ?? call.skillName);
      this.resourceCallIDs.get(call.id)!.outcome = call.isError ? "error" : "ok";
      if(call.tool==="taskflow_use_skill" && !call.isError && typeof call.skill?.name==="string"){
        const name=call.skill.name,title=typeof call.skill.title==="string"?call.skill.title:name;
        if(!this.skillsOfTurn.some(item=>item.name===name))this.skillsOfTurn.push({name,title});
        if(this.items.length<ITEMS_MAX)this.items.push({kind:"step",id:call.id,tool:call.tool,detail:title,status:"done",started_at:new Date().toISOString(),ended_at:new Date().toISOString()});
      }
    }
    this.schedule(true);
  }

  /** Pi: message_end ответа модели несёт usage; внешний агент шлёт
   *  turn_usage итогом своего хода. Ходов модели за один ход чата
   *  бывает несколько (шаги с инструментами) — складываем. */
  private addUsage(event: unknown): void {
    const e = event as { type?: string; usage?: any; message?: any };
    let add: TurnUsage | null = null;
    if (e.type === "turn_usage" && e.usage) {
      const u = e.usage;
      // Факт провайдера кладём в отчёт о расходах сразу: сообщений модели в
      // этом ходе нет, и без этой записи расход терялся (§8).
      try {
        recordTurnUsage({
          input: Number(u.input) || 0, output: Number(u.output) || 0,
          cache_read: Number(u.cacheRead) || 0, cache_write: Number(u.cacheWrite) || 0,
          cost_usd: typeof u.cost?.total === "number" ? u.cost.total : null,
          provider: typeof u.provider === "string" ? u.provider : null,
          model: typeof u.model === "string" ? u.model : null,
          source: this.publish ? "task" : "chat",
          taskId: this.usageTaskId, chatId: this.chatId, roleId: this.userId, turnId: this.turnId,
        });
      } catch { /* отчётность не должна срывать ход */ }
      add = {
        input: num(u.input), output: num(u.output),
        cache_read: num(u.cacheRead), cache_write: num(u.cacheWrite),
        cost_usd: typeof u.costUsd === "number" ? u.costUsd : null,
        generation_ms: typeof u.generationMs === "number" ? u.generationMs : null,
        model: typeof u.model === "string" ? u.model : null,
        context: num(u.contextTokens) || num(u.input) + num(u.cacheRead) + num(u.cacheWrite),
        calls: num(u.calls) || 1,
      };
    } else if (e.message?.role === "assistant" && e.message.usage) {
      const u = e.message.usage;
      const cost = u.cost && typeof u.cost.total === "number" ? u.cost.total : null;
      add = {
        input: num(u.input), output: num(u.output),
        cache_read: num(u.cacheRead), cache_write: num(u.cacheWrite),
        cost_usd: cost,
        generation_ms: this.genStartedAt === null ? null : Date.now() - this.genStartedAt,
        model: typeof e.message.model === "string" ? e.message.model : null,
        context: num(u.input) + num(u.cacheRead) + num(u.cacheWrite),
        calls: 1,
      };
    }
    this.genStartedAt = null;
    if (!add) return;
    const prev = this.usage;
    this.usage = prev
      ? {
          input: prev.input + add.input,
          output: prev.output + add.output,
          cache_read: prev.cache_read + add.cache_read,
          cache_write: prev.cache_write + add.cache_write,
          cost_usd: prev.cost_usd === null && add.cost_usd === null ? null : (prev.cost_usd ?? 0) + (add.cost_usd ?? 0),
          generation_ms: prev.generation_ms === null && add.generation_ms === null ? null : (prev.generation_ms ?? 0) + (add.generation_ms ?? 0),
          model: add.model ?? prev.model,
          context: add.context,
          calls: prev.calls + add.calls,
        }
      : add;
  }

  private startThinking(): Extract<LiveItem, { kind: "thinking" }> | null {
    if (this.items.length >= ITEMS_MAX) return null;
    const item: Extract<LiveItem, { kind: "thinking" }> = {
      kind: "thinking",
      id: `thinking-${this.items.length}`,
      tool: "thinking",
      text: "",
      status: "running",
      started_at: new Date().toISOString(),
    };
    this.items.push(item);
    this.thinkingItem = item;
    if (this.v1) {
      this.v1Thinking.set(item.id, { blockId: item.id, sent: "", frozen: false });
      this.v1.startThinking(item.id);
    }
    return item;
  }

  private endThinking(): void {
    const item = this.thinkingItem;
    if (!item) return;
    item.status = "done";
    item.ended_at = new Date().toISOString();
    item.preview = extractPreview(item.text);
    this.thinkingItem = null;
    if (this.v1) {
      const state = this.v1Thinking.get(item.id);
      if (state && !state.frozen) this.v1.completeThinking(state.blockId, redactSecrets(item.text));
    }
    this.translateThinking(item);
  }

  /**
   * Живое размышление в проводе v1. В снимок `chats:live` текст уходит через
   * `redactSecrets`; здесь очистка та же, но дельта — только приращение.
   * Если очистка изменила уже показанный префикс, блок закрывается полным
   * текстом, а новые дельты не шлются: так секрет не просочится по кускам.
   */
  private publishThinkingDelta(item: Extract<LiveItem, { kind: "thinking" }>): void {
    if (!this.v1) return;
    const state = this.v1Thinking.get(item.id);
    if (!state || state.frozen) return;
    const safe = redactSecrets(item.text);
    if (!safe.startsWith(state.sent)) {
      this.v1.completeThinking(state.blockId, safe);
      state.frozen = true;
      return;
    }
    const delta = safe.slice(state.sent.length);
    if (delta) this.v1.appendThinking(state.blockId, delta);
    state.sent = safe;
  }

  /**
   * Перевести блок размышлений на русский (владелец 08.11.2026). Модель
   * думает по-английски, а читать это владельцу приходится каждый ход.
   *
   * Перевод идёт фоном и не держит ход: пока он считается, в ленте лежит
   * исходник. Сбой перевода ничего не меняет — остаётся оригинал. Кэш живёт
   * в `thinkingTranslation.ts`, повторные куски не переводятся заново.
   */
  private translateThinking(item: Extract<LiveItem, { kind: "thinking" }>): void {
    if (this.closed || item.text.length < 30) return;
    const text = item.text;
    void translateThinkingRu(text)
      .then((ru) => {
        if (!ru || this.closed || item.text !== text) return;
        item.original = text;
        item.translated = ru;
        item.text = ru;
        const state = this.v1Thinking.get(item.id);
        if (state && this.v1) this.v1.replaceThinking(state.blockId, redactSecrets(ru));
        this.schedule(true);
      })
      .catch(() => {
        // Перевод — удобство, а не условие. Молчим и оставляем исходник.
      });
  }

  private appendText(delta: string): void {
    if (!delta) return;
    this.v1?.appendText(delta);
    const last = this.items[this.items.length - 1];
    if (last && last.kind === "text" && !last.aside) {
      if (last.text.length < TEXT_MAX) last.text += delta;
    } else if (this.items.length < ITEMS_MAX) {
      this.items.push({ kind: "text", id: `text-${this.items.length}`, text: delta });
    }
    this.schedule(false);
  }

  /** Комментарий роли по ходу (правило R132, владелец 19.11.2026): короткая
   *  реплика между действиями. Кладётся отдельным пунктом `aside`, а не
   *  допиской к тексту модели: иначе итоговый ответ затрёт её или сам
   *  окажется склеен с комментарием. */
  injectStatus(text: string): boolean {
    if (this.closed) return false;
    const clean = String(text ?? "").trim();
    if (!clean) return false;
    this.v1?.injectStatus(clean);
    if (this.items.length < ITEMS_MAX) {
      this.items.push({ kind: "text", id: `text-${this.items.length}`, text: clean, aside: true });
    }
    this.schedule(true);
    return true;
  }

  v1Snapshot() { return this.v1?.snapshot(); }

  snapshot(): LiveTurnSnapshot {
    const items: LiveItem[] = [];
    for (const it of this.items) {
      if (it.kind === "text") {
        const text = unwrapRoleEnvelope(stripQuickRepliesLine(it.text));
        // id куска нужен дельтам: без него второй кусок затирал первый.
        if (text.trim()) items.push({ kind: "text", ...(it.id ? { id: it.id } : {}), ...(it.aside ? { aside: true } : {}), text });
      } else if (it.kind === "thinking") {
        // Законченное пустое размышление (модель скрыла текст) — не
        // показываем; идущее пустое — это «Думает…» без текста.
        if (it.status === "running" || it.text.trim()) {
          items.push({ ...it, text: redactSecrets(it.text), preview: extractPreview(it.text) });
        }
      } else {
        items.push({ ...it });
      }
    }
    return {
      chat_id: this.chatId,
      user_id: this.userId,
      name: this.name,
      started_at: this.startedAt.toISOString(),
      ...(this.triggerMessageId ? { trigger_message_id: this.triggerMessageId } : {}),
      ...(this.publish ? {} : { turn_id: this.turnId, message_id: this.messageId, seq: this.seq }),
      items,
      thinking: this.thinkingItem
        ? (() => {
            const preview = extractPreview(this.thinkingItem.text);
            return preview.length >= 5 ? preview : lastThinkingPhrase(this.thinkingItem.text.slice(-THINKING_BUF_MAX));
          })()
        : null,
    };
  }

  /** Шаг — сразу (их мало, и важно увидеть начало), текст — пачкой. */
  private schedule(immediate: boolean): void {
    if (immediate) {
      this.flush();
      return;
    }
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), LIVE_BROADCAST_MS);
  }

  /** Черновик для БД: все текстовые куски и все размышления хода.
   *  Размышления чистятся от ключей, но не обрезаются — это архив. */
  private draftPayload(items?: LiveItem[]) {
    const source = (items ?? this.items).map((it) =>
      it.kind === "thinking" ? { ...it, text: redactSecrets(it.text) } : { ...it },
    );
    const texts = source
      // Комментарии по ходу — не ответ: в текст черновика и в answerText
      // идёт только то, что модель написала сама.
      .filter((it): it is Extract<LiveItem, { kind: "text" }> => it.kind === "text" && !it.aside)
      .map((it) => {
        const raw = stripQuickRepliesLine(it.text).trim();
        // Конверт роли (JSON v1) раскрывается по мере стриминга; пока он
        // невалиден, unwrap отдаёт пусто. Тогда сохраняем сырой кусок —
        // при аварийном восстановлении лучше некрасивый текст, чем ничего.
        return unwrapRoleEnvelope(raw).trim() || raw;
      })
      .filter(Boolean);
    const answer = this.conclusionOf(source) || this.partialText() || texts[texts.length - 1] || "";
    return {
      turnId: this.turnId,
      chatId: this.chatId,
      roleId: this.userId,
      roleName: this.name,
      triggerMessageId: this.triggerMessageId ?? null,
      replyMessageId: this.messageId,
      text: texts.join("\n\n"),
      answerText: answer,
      items: source,
    };
  }

  /** Не чаще LIVE_DRAFT_MS, но обязательно перед закрытием хода. */
  private persistDraft(force: boolean, items?: LiveItem[]): void {
    if (this.detached || this.closed) return;
    const now = Date.now();
    const wait = LIVE_DRAFT_MS - (now - this.lastDraftAt);
    if (!force && wait > 0) {
      // Не теряем последний кусок: после троттлинга черновик допишется сам.
      if (!this.draftTimer) {
        this.draftTimer = setTimeout(() => {
          this.draftTimer = null;
          this.persistDraft(true);
        }, wait);
        this.draftTimer.unref?.();
      }
      return;
    }
    if (this.draftTimer) {
      clearTimeout(this.draftTimer);
      this.draftTimer = null;
    }
    this.lastDraftAt = now;
    saveLiveDraft(this.draftPayload(items));
  }

  private flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.closed) return;
    this.persistDraft(false);
    if (this.publish) { this.publish(this.snapshot()); return; }
    const turn = liveTurnForClient(this.snapshot());
    const audience = this.audience();
    // Полный снимок — редко: он несёт весь текст и разметку, и телефон
    // платит за него разбором всего хода. Дельты ниже несут то же самое
    // приращением, поэтому снимок нужен только как опора для тех, кто
    // открыл чат посреди хода или не знает про дельты.
    const now = Date.now();
    if (!this.lastSnapshotAt || now - this.lastSnapshotAt >= LIVE_SNAPSHOT_MS) {
      this.lastSnapshotAt = now;
      broadcastToUsers(audience, { type: "chats:live", chat_id: this.chatId, user_id: this.userId, turn });
    }
    const view: LiveView = { items: turn.items.map((it) => ({ ...it, id: (it as { id?: string }).id ?? "" })), thinking: turn.thinking };
    const ops = liveDeltaOps(this.sentView, view);
    if (!ops.length) return;
    this.sentView = view;
    this.seq += 1;
    broadcastToUsers(audience, {
      type: "chats:live:patch",
      chat_id: this.chatId,
      user_id: this.userId,
      turn_id: this.turnId,
      seq: this.seq,
      ops,
    });
  }

  /** Replace the final live draft with the validated text that will be saved. */
  replaceFinalText(text: string): void {
    if (this.closed) return;
    if (text.includes("::blocks") && this.triggerMessageId && this.userId === "role_hermes" &&
        hermesPilotEnabled(this.chatId,"hermes")) {
      text = projectHermesGenUI(text,this.triggerMessageId);
    }
    this.v1?.replaceText(text);
    for (let index = this.items.length - 1; index >= 0; index -= 1) {
      const item = this.items[index];
      // Реплика до шага — не итог: за шагом итога нет, значит он новый пункт.
      if (item.kind === "step") break;
      if (item.kind === "text" && !item.aside) {
        item.text = text;
        this.schedule(true);
        return;
      }
    }
    this.appendText(text);
    this.schedule(true);
  }

  /** Ход закончен (успешно или нет): убрать живой снимок у всех и отдать
   *  то, что сохранится в истории. Последний текстовый кусок — это сам
   *  ответ, он ляжет пузырём, поэтому в шаги не идёт. Ни шагов, ни
   *  размышлений — null: обычный короткий ответ без свёрнутой строки.
   *
   *  `deferAnnounce` — не рассылать «ход закончен» сразу: вызывающая
   *  сторона сначала сохранит ответ и разошлёт `chat:new`, а потом позовёт
   *  announceEnd(id). Так клиент меняет живой пузырь на готовый одним
   *  кадром, без мгновения пустоты между ними (то самое «дёрганье» в конце
   *  ответа). */
  /** Навыки, фактически вызванные операцией taskflow_use_skill. */
  private skillsOfTurn: Array<{ name: string; title: string }> = [];

  /** Навыки, поднятые к ходу загрузчиком ресурсов (могли не открываться). */
  private skillsLoadedOfTurn: Array<{ name: string; title: string }> = [];

  /** Навыки этого хода — для строки в ответе (см. lib/skillCatalog). */
  usedSkills(): Array<{ name: string; title: string }> {
    return this.skillsOfTurn;
  }

  /** Каталог доступных названий и навыки, поднятые к этому ходу.
   *  Поднятые (по описанию/триггерам, не вызовом роли) — факт подготовки хода,
   *  а не факт применения: считаем их отдельно в `skills_loaded`, чтобы метрика
   *  «навык был под рукой» отличалась от «навык открыли» (05.12.2026). */
  setSkills(list: Array<{ name: string; title: string }> | null | undefined): void {
    const items=Array.isArray(list)?list:[];
    this.availableSkillTitles=new Map(items.map(skill=>[skill.name,skill.title]));
    this.skillsLoadedOfTurn=items.map(skill=>({name:skill.name,title:skill.title}));
  }

  /** Закрыть строку реестра этим исходом (повторный вызов ничего не меняет).
   *  Номер ответа здесь НЕ передаётся: он выдан заранее и попадает в
   *  `chat_messages` позже, а FK `runs.reply_message_id → chat_messages(id)`
   *  сорвал бы закрытие хода (30.11.2026 — пилюля «работает» висела, ход
   *  оставался живым в памяти, все следующие сообщения получали немого
   *  двойника). Связь ставит announceEnd, когда строка уже существует.
   *  Реестр — наблюдаемость, поэтому его сбой не имеет права оставить ход
   *  незакрытым. */
  settleRun(status: "completed" | "failed" | "cancelled", stopReason?: string | null): void {
    if (!this.runId) return;
    try {
      finishRun(this.runId, { status, stopReason: stopReason ?? null, replyMessageId: null });
    } catch (error) {
      console.warn("[runs] закрытие хода не записалось:", error instanceof Error ? error.message : error);
    }
  }

  finish(opts: { deferAnnounce?: boolean; textMovedToMessage?: boolean } = {}): SavedSteps | null {
    if (this.closed) {
      this.settleRun(this.v1FailureReason ? "failed" : "completed", this.v1FailureReason);
      return null;
    }
    this.endThinking();
    this.closed = true;
    this.dispose();
    if (!this.publish) liveTurns.delete(keyOf(this.chatId, this.userId));
    this.settleRun(this.v1FailureReason ? "failed" : "completed", this.v1FailureReason);
    for (const listener of turnEndListeners) { try { listener(this.chatId); } catch { /* слушатель не должен ронять ход */ } }
    if (!opts.deferAnnounce) this.broadcastEnd(null);
    else this.endPending = true;
    const items = this.snapshot().items;
    const tail = items[items.length - 1];
    // Хвост — текст ответа, он ляжет пузырём. Комментарий по ходу (`aside`)
    // ответом не является: он остаётся в шагах.
    //
    // Ответ — весь текст после последнего шага, а не только последняя
    // реплика: модель вправе разбить заключение на несколько сообщений, и
    // всё сказанное после работы — это ответ (владелец 29.11.2026:
    // «печатается длинный ответ, а в конце остаётся огрызок»).
    if (tail && tail.kind === "text" && !tail.aside) {
      items.pop();
      let from = 0;
      for (let i = items.length - 1; i >= 0; i -= 1) {
        if (items[i].kind === "step") {
          from = i + 1;
          break;
        }
      }
      const earlier: string[] = [];
      for (let i = from; i < items.length; i += 1) {
        const it = items[i];
        if (it.kind !== "text" || it.aside) continue;
        const text = it.text.trim();
        if (text) earlier.push(text);
      }
      const joined = [...earlier, tail.text.trim()].filter(Boolean).join("\n\n");
      // Прочие реплики после работы поглощены пузырём: отдельными шагами
      // они больше не нужны.
      for (let i = items.length - 1; i >= from; i -= 1) {
        const it = items[i];
        if (it.kind === "text" && !it.aside) items.splice(i, 1);
      }
      if (joined) {
        tail.text = joined;
        items.push(tail);
      }
    }
    const now = new Date().toISOString();
    for (const it of items) {
      if (it.kind === "step" && it.status === "running") {
        it.status = "error";
        it.ended_at = now;
      }
    }
    // Последний снимок в черновик — до того, как ход закроется для событий:
    // даже если ответ не успеет лечь в chat_messages, база уже знает текст.
    if (!this.detached) finishLiveDraft(this.draftPayload(items));
    if (opts.textMovedToMessage) {
      // The final message contains these public items. Keep tools, thoughts
      // and aside comments in the turn details without another copy of the answer.
      for (let i=items.length-1;i>=0;i--) {
        const item=items[i];
        if (item.kind==="text" && !item.aside) items.splice(i,1);
      }
    }
    const usage = this.usage && this.usage.input + this.usage.output > 0 ? this.usage : null;
    // Комментарий по ходу — не ответ: даже в ходе без шагов он должен
    // сохраниться в steps, иначе владелец потеряет сказанное между действиями.
    if (!usage && !items.some((it) => it.kind !== "text" || it.aside === true)) return null;
    let codeChanges: TurnCodeChanges | null = null;
    try { codeChanges = this.files.result(); } catch { codeChanges = null; }
    const savedSkills = this.skillsOfTurn.length ? this.skillsOfTurn : undefined;
    // Подсказки сервера живут в журнале сторожей: забираем те, что пришли
    // этому чату за время хода (владелец 08.12.2026 — видеть их под ответом).
    const guidance = chatGuidanceHits(this.chatId, this.startedAt.toISOString());
    this.serverHints = guidance.count;
    for (const trigger of guidance.triggers) this.hintTriggers.add(trigger);
    return {
      duration_ms: Date.now() - this.startedAt.getTime(),
      resource_usage:{skills_used:this.skillsOfTurn.length,skills_loaded:this.skillsLoadedOfTurn.length,loaded_skill_names:this.skillsLoadedOfTurn.map(skill=>skill.name),memory_calls:this.memoryCalls,kb_calls:this.kbCalls,scripts_calls:this.scriptsCalls,server_hints:this.serverHints,hint_triggers:[...this.hintTriggers]},
      items,
      ...(savedSkills ? { skills: savedSkills } : {}),
      ...(usage ? { usage } : {}),
      ...(codeChanges ? { code_changes: codeChanges } : {}),
    };
  }

  /** Разослать «ход закончен» после finish({ deferAnnounce: true }).
   *  messageId — сообщение, которым лёг ответ (null — ответа нет): клиент
   *  по нему понимает, что готовый пузырь уже у него и живой можно убрать. */
  announceEnd(messageId: string | null): void {
    if (this.runId) attachRunReply(this.runId, messageId);
    if (!this.endPending) return;
    this.endPending = false;
    this.broadcastEnd(messageId);
  }

  private broadcastEnd(messageId: string | null): void {
    this.closeV1(messageId !== null);
    if (this.publish) { this.publish(null); return; }
    this.seq += 1;
    broadcastToUsers(this.audience(), {
      type: "chats:live:end",
      chat_id: this.chatId,
      user_id: this.userId,
      turn_id: this.turnId,
      seq: this.seq,
      message_id: messageId,
    });
    broadcastToUsers(this.audience(), {
      type: "chats:live",
      chat_id: this.chatId,
      user_id: this.userId,
      turn: null,
      message_id: messageId,
    });
  }

  /** Идентификатор сообщения v1 — он же номер сохраняемого ответа.
   *  null — у хода нет своего провода (немой двойник, ход задачи). */
  v1MessageId(): string | null {
    return this.messageId;
  }

  /** Сбой хода для провода v1: ответ сохранится, но сообщение закрывается
   *  ошибкой с этой причиной, а не «готовым» кадром. */
  markV1Failure(reason: string): void {
    if (this.v1FailureReason === null) this.v1FailureReason = reason;
  }

  /** Терминальный кадр v1: сохранённый ответ закрывает сообщение, а его
   *  отсутствие или сбой хода — ошибкой. Повтор ничего не рассылает. */
  private closeV1(saved: boolean): void {
    const v1 = this.v1;
    if (!v1) return;
    this.v1 = null;
    if (this.v1FailureReason === null && saved) {
      v1.complete();
      return;
    }
    v1.fail(this.v1FailureReason ?? "reply_not_saved");
  }

  /** Причина молчания: модель ответила пустым content (null — ответ был). */
  emptyAnswerReason(): string | null {
    return this.emptyReason;
  }

  /** Перед снимком для клиента — разослать накопленное: снимок и номер
   *  seq должны совпадать с тем, что ушло дельтами, иначе следующий
   *  text_append задвоит уже показанный кусок. */
  syncSent(): void {
    if (this.timer) this.flush();
  }

  /** Замер сорванного хода (владелец 27.10.2026, «Request timed out»):
   *  сколько шёл ход, сколько модель молчала, размер последнего запроса
   *  к модели (null — ни одного ответа) и число обращений. */
  diagnostics(): { elapsed_ms: number; silent_ms: number; last_context: number | null; calls: number } {
    const now = Date.now();
    return {
      elapsed_ms: now - this.startedAt.getTime(),
      silent_ms: now - this.lastEventAt,
      last_context: this.usage ? this.usage.context : null,
      calls: this.usage ? this.usage.calls : 0,
    };
  }

  /** Текст ответа, который роль успела написать, — для хода, остановленного
   *  владельцем: написанное не пропадает вместе с остановкой. */
  partialText(): string {
    const texts = this.items.filter((it) => it.kind === "text" && !it.aside);
    const last = texts[texts.length - 1];
    return last && last.kind === "text"
      ? unwrapRoleEnvelope(stripQuickRepliesLine(last.text)).trim()
      : "";
  }

  matchesTrigger(triggerId:string):boolean {
    return this.triggerMessageId===triggerId;
  }

  /** Плашка детерминированной проверки ответа. Тот же вид, что у прежней
   *  плашки вердикта (слово, невидимый шеврон, строки под ним по тапу), но
   *  проверка ничего не блокирует: ответ сохраняется как обычно. Строк не
   *  больше трёх — по одной находке на строку. */
  static attestationStampProgram(findings: readonly string[],status:"PASS"|"REWORK"|"incomplete"="REWORK"): string {
    const lines=findings
      .map(finding=>finding.replace(/\s+/g," ").trim())
      .filter(Boolean)
      .slice(0,3);
    if(!lines.length) return "";
    const title=status==="PASS"?"Проверка фактов пройдена":status==="incomplete"?"Не всё удалось подтвердить":"Проверка не пройдена";
    const color=status==="PASS"?"#288A49":"#FF7A00";
    const quote=(v:string)=>JSON.stringify(v);
    const fence=String.fromCharCode(96).repeat(3);
    return fence+"openui-swift\n"+
      'root = Col([okStamp, okBody], 0)\n'+
      '$open = false\n'+
      'okWord = Row([Text('+quote(title)+', "sm", '+quote(color)+', "normal", true), Icon("chevron-down", "sm", "#000000"), Spacer()], 2)\n'+
      'okStamp = Pressable([okWord], @Set($open, !$open), false, 0, null, "sm")\n'+
      'okLines = $open ? ['+lines.map(quote).join(", ")+'] : []\n'+
      'okBody = Col(@Each(okLines, "l", Caption(l)), 0)\n'+
      fence;
  }

  /** A work status does not replace text the user already saw before a tool. */
  visibleReplyText(): string {
    return [...new Set(this.items
      .filter((it): it is Extract<LiveItem, {kind:"text"}> => it.kind==="text" && !it.aside)
      .map(it=>unwrapRoleEnvelope(stripQuickRepliesLine(it.text)).trim())
      .filter(Boolean))].join("\n\n");
  }

  quickReplies(): string[] | null {
    for (let index = this.items.length - 1; index >= 0; index--) {
      const item = this.items[index];
      if (item.kind === "text" && !item.aside)
        return extractQuickReplies(unwrapRoleEnvelope(item.text)).replies;
    }
    return null;
  }

  /** Итоговое заключение хода: не-aside тексты после последнего действия.
   *  Модель может разбить заключение на несколько сообщений — владельцу нужен
   *  весь итог, а не его последний абзац (владелец 21.11.2026). Промежуточные
   *  комментарии (aside) в итог не попадают: это шаги, а не заключение. */
  conclusionText(): string {
    return this.conclusionOf(this.items);
  }

  /** Заключение по любому набору пунктов хода: тексты после последнего шага. */
  private conclusionOf(items: readonly LiveItem[]): string {
    let from = 0;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if (items[i].kind === "step") {
        from = i + 1;
        break;
      }
    }
    return items
      .slice(from)
      .filter((it): it is Extract<LiveItem, { kind: "text" }> => it.kind === "text" && !it.aside)
      .map((it) => unwrapRoleEnvelope(stripQuickRepliesLine(it.text)).trim())
      .filter((text) => text.length > 0)
      .join("\n\n");
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.draftTimer) clearTimeout(this.draftTimer);
    this.timer = null;
    this.draftTimer = null;
  }
}

/** Комментарий роли по ходу из инструмента чата (правило R132, владелец
 *  19.11.2026): true — текст лёг пунктом живого хода этой роли в этом чате,
 *  отдельную строку `chat_messages` создавать не нужно. */
export function injectLiveStatus(chatId: string, userId: string, text: string): boolean {
  const turn = liveTurns.get(keyOf(chatId, userId));
  return turn ? turn.injectStatus(text) : false;
}

/** Начать живой ход для пары (чат, роль). */
export function startLiveTurn(args: {
  chatId: string;
  userId: string;
  name: string;
  triggerMessageId?: string;
  /** Номер ответа роли, выданный до хода (27.10.2026). */
  messageId?: string | null;
  audience: () => string[];
}): LiveTurn {
  const key = keyOf(args.chatId, args.userId);
  // Ход этой роли в чате уже идёт (второе сообщение Помощнику владельца подряд):
  // startChatRun всё равно откажет по локу, а живую ленту первого хода
  // трогать нельзя — отдаём немой двойник.
  if (liveTurns.has(key)) return new LiveTurn({ ...args, detached: true });
  const turn = new LiveTurn(args);
  liveTurns.set(key, turn);
  traceCoordination(() => markLiveSubagentCard(args.chatId, args.userId));
  return turn;
}

/** Кончился лимит у модели-провайдера: квота, баланс, частота запросов. */
const PROVIDER_LIMIT = /rate.?limit|quota|\b429\b|insufficient.?(balance|credit|quota)|usage.?limit|лимит/i;

/**
 * Почему ответ роли прерван — пишется в chat_messages.stop_reason.
 * «limit» отдельно от «error» (владелец 27.10.2026): в списке комнат
 * кончившийся лимит — красная точка, отвалившийся ход — жёлтая.
 */
export function chatRunStopReason(cancelled: boolean, failure: unknown): string | null {
  if (cancelled) return "owner_interrupt";
  if (!failure) return null;
  const code = (failure as { code?: string } | null)?.code;
  if (code === "CHAT_RUN_CANCELLED") return "owner_interrupt";
  if (code === "CHAT_ACTION_BUDGET" || code === "CHAT_RUN_CEILING" || code === "CHAT_RUN_BUDGET") return "limit";
  const message = failure instanceof Error ? failure.message : String((failure as { message?: unknown })?.message ?? "");
  if (PROVIDER_LIMIT.test(message)) return "limit";
  return "error";
}

/** Человеческий текст о сорванном ходе — ложится в чат вместо тишины. */
export function chatRunFailureText(error: unknown): string {
  const code = (error as { code?: string } | null)?.code;
  // Ход этой роли уже идёт и ответит сам — писать нечего.
  if (code === "CHAT_RUN_BUSY") return "";
  if (code === "CHAT_RUN_CANCELLED") return "Остановлено.";
  if (code === "CHAT_ACTION_BUDGET") return "Дополнительные 50 действий исчерпаны. Пункт остановлен; история и логи сохранены в приватной карточке проекта «Разбор превышений лимита». Автоматического перезапуска не будет.";
  if (code === "CHAT_RUN_BUDGET") return "Остановил ход: исчерпан лимит вызовов инструментов за ход. Напиши «продолжай», если нужно продолжить.";
  if (code === "CHAT_RUN_IDLE") {
    const min = Math.round(((error as { limitMs?: number }).limitMs ?? 0) / 60_000);
    return `Остановил ход: ${min} мин не было никаких действий. Напишите, если продолжить.`;
  }
  if (code === "CHAT_RUN_CEILING") {
    const min = Math.round(((error as { limitMs?: number }).limitMs ?? 0) / 60_000);
    return `Остановил ход: работа шла дольше ${min} мин. Напишите, если продолжить.`;
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (isJsonParseFailure(error)) {
    const salvaged = salvageMarkdownFromJsonParseFailure(error);
    if (salvaged) return salvaged;
    return "Ответ пришёл текстом, не JSON. Сервер должен был обернуть его в text-блок.";
  }
  const firstLine = message.split("\n")[0].replace(/\s*Stderr:.*$/, "").trim();
  noteProviderAuthFailure(message);
  return `Не смог ответить: ${clip(redactSecrets(firstLine || "неизвестная ошибка"))}`;
}
