import {isT3ActionTool,t3ActionLink} from "../lib/chatV1/t3ActionLink.js";
import {canonicalToolName} from "./toolNameAliases.js";
import type { ChatWorkCycle } from "./chatWorkCycle.js";
import db from "../db.js";
import {resolveRoleHost} from "./roleHost.js";
import {createRoleSkillUseTool} from "./roleSkillUse.js";
import {createSkillCallBudget,createTaskflowSkillsTool} from "./roleSkillsTool.js";
import {chatExecutionMode,contextToolAllowed,type ChatExecutionMode} from "./chatExecutionMode.js";
import {roleHostAccessTools} from "./roleHostAccess.js";
import {createHostRoleTools} from "./hostRoleTools.js";
import {createArchifyTools} from "./archifyTools.js";
import {isToolNotInCatalogText,serviceRefusalCodeOf,TOOL_NOT_CONNECTED} from "./toolRefusalCodes.js";
import {Check,Errors} from "typebox/value";
import {Type} from "typebox";
import {TOOL_RESULT_TOOL_NAME,readToolResultFor,toolResultCapSettings,withToolResultCap} from "./toolResultCap.js";
import {createHash} from "node:crypto";
import {withTurnBudget,isTurnBudgetErrorResult,usesResearchTurnBudget} from "./turnBudget.js";
import {taskflowTools} from "./inProcessRun.js";
import {roleToolAllowed} from "../lib/roleToolScope.js";
import {traceOfChatTurn} from "../lib/langfuseTrace.js";
import {roleUserId} from "../roleRouting.js";
import {createUniversalTaskflow,isReadOperation,operationRestriction,UNIVERSAL_INSTRUCTION,type Tool,type Context} from "./universalTaskflow.js";
import {toolRequestStore} from "./toolRequestStore.js";
import {recordToolAudit} from "./toolAuditStore.js";
import {MISTAKE_LIMIT,stopRoleOnErrorLoop} from "./errorLoopStop.js";
import {createToolLoader,onDemandScopeKey,onDemandTools,rememberOnDemandTool,TOOL_LOADER_NAME} from "./nativeToolLoader.js";
import {createRoleCallTool,createRoleCallSteerTool,resetRoleCallCounters,ROLE_CALL_TOOL,ROLE_CALL_STEER_TOOL} from "./roleCallTool.js";
import {createSecretaryOpenBranchTool} from "./secretaryVoiceBranch.js";
import {getSetting} from "../lib/serverSettings.js";
import {invalidArgumentsHint,serviceRefusalHint} from "./refusalHints.js";
import {dropNullArguments} from "./refusalAutofix.js";
import {appendChatErrorHintToResult,isAssistantChat} from "./chatToolErrors.js";
import {cardEvidenceTool,CARD_EVIDENCE_TOOL} from "./cardEvidenceTool.js";
import {createVisionSnapshotTool} from "./visionSnapshotTool.js";
import {assistantProjectTool} from "./assistantProjectTool.js";
import {assistantDiagnoseTool} from "./assistantDiagnoseTool.js";
import {assistantLogsTool} from "./assistantLogsTool.js";
import {assistantTestFilesTool} from "./assistantTestTool.js";
import {createServerToolGateway,hostMentioned,type ExternalToolGateway} from "./serverToolGateway.js";

/** Legacy universal taskflow в customTools (operation/arguments). По умолчанию выкл. */
export function piLegacyTaskflowGateway(mode?: string): boolean {
  return mode === "voice" || Boolean(getSetting("pi_legacy_taskflow_gateway"));
}

export function roleToolUiNames(role: string): string[] {
  // Профиль роли показывает возможности обоих каналов, не права одного разговора.
  return [...new Set((["chat","card"] as const).flatMap(executionMode=>
    buildRoleToolCatalog({role,mode:"work",runId:"ui-tools",executionMode}).activeNames
  ))].filter(name=>name!=="taskflow");
}
export {UNIVERSAL_INSTRUCTION};
/** Текст инструкции инструментов. Единственный источник — реестр инструкций
 *  (владелец 08.11.2026): код-запасной литерал убран, чтобы у одного правила
 *  не было второй копии. Пустая строка означает, что строку из реестра
 *  удалили — это видно в журнале, а не молчит. */
/** Ядро: операции, без которых ход не начинается (сориентироваться, взять
 * слот) и не закрывается (план, комментарий, сдача шага). Отбор — по частоте
 * за 14 дней (role_tool_audit) и по обязательности шага. Остальное подключает
 * загрузчик по требованию: весь каталог в каждый запрос не уходит. */
/** Исторический стартовый набор; с 15.11.2026 применяется только после
 *  фильтра конкретного канала/сессии. Это не обещание одинакового каталога чату и карточке.
 *  Решение владельца 06.11.2026: по фактическому использованию. Источник: role_tool_audit,
 *  action=invoke, с 2026-11-01 по 06.11.2026, объединение операций, покрывающих 95% вызовов:
 *  карточки (subtask_id не пуст) — 15 операций, 459 из 479 вызовов (95,8%);
 *  чаты — 14 операций taskflow_*, к ним web_*, things_*, composio_*, graft_* (идут своими путями),
 *  946 из 993 (95,3%). Плюс обязательные по решению владельца: taskflow_work_item_submit,
 *  taskflow_delegate; загрузчик taskflow_tools добавляется отдельно.
 *  Остальное подключается через taskflow_tools. В чате карточные операции по-прежнему скрывает
 *  CARD_WORK_OPERATIONS, в чате задачи — ограничение task_chat.
 *  07.11.2026: загрузчик taskflow_tools снова в активном наборе — без него подключить
 *  операцию по имени было нечем. */
export const STARTER_TOOLS = [
  // карточки
  "taskflow_host_bash", "taskflow_work_plan", "taskflow_host_read", "taskflow_doc_read", "taskflow_recall", "taskflow_chat_history",
  "taskflow_kb_search", "taskflow_task", "taskflow_host_edit", "taskflow_host_write", "taskflow_subtask_done",
  "taskflow_remember", "taskflow_subtask_work", "taskflow_comment", "taskflow_ask_owner",
  // чаты (в карточке их нет — см. CARD_FORBIDDEN_OPERATIONS)
  "taskflow_thread_send", "taskflow_doc_write", "taskflow_chat_read", "taskflow_plan_read", "taskflow_ask_user_question", "taskflow_slot_status",
  "taskflow_chat_share_material", "taskflow_agents", "taskflow_task_summary", "taskflow_status",
  "taskflow_plan_ops",
  // обязательные
  "taskflow_work_item_submit", "taskflow_delegate",
  // подключение операций по требованию
  "taskflow_tools",
] as const;
const CORE_OPERATIONS = new Set<string>([...STARTER_TOOLS,"taskflow_use_skill"]);
/**
 * Стартовый набор по режиму (владелец 19.11.2026). STARTER_TOOLS — общий
 * список известных операций, а не обещание одинакового каталога: в карточке
 * чатовых инструментов нет, в чате нет карточных. Фильтр — тот же, что
 * применяет каталог (contextToolAllowed), поэтому список для показа и
 * фактический набор не расходятся.
 */
export function starterToolNamesFor(mode: ChatExecutionMode, role = "assistant"): string[] {
 return STARTER_TOOLS.filter((name) => contextToolAllowed(name, { role, executionMode: mode }));
}

/** Операции внешних сервисов подключаются по требованию, а не сразу (07.11.2026).
 *  Замер журнала запросов (сессия чата 3a1c1875): из 142 схем 46 Todoist, 5 Composio и
 *  20 Things — 71 схема, 84 844 символа из 169 525. Роль зовёт их изредка, а платят
 *  за них все запросы сессии. Права не меняются: операции остаются в реестре сессии,
 *  загрузчик отдаёт только то, что роль и так имеет право вызывать. */
export const ON_DEMAND_PREFIXES = ["todoist_", "mcp__composio__", "things_", "wealthfolio_", "changedetection_", "archify_", "rea_", "dev21st_", "gortex_", "knowledge_"] as const;
/** Что грузится по требованию, а не висит в каждом запросе. Экспорт — чтобы
 *  правило можно было проверить тестом: цена ошибки — 65 схем финансового
 *  трекера в каждом запросе роли. */
export const isOnDemandOperation = (name: string): boolean => ON_DEMAND_PREFIXES.some(prefix => name.startsWith(prefix));
/** Стартовый набор карточки (владелец 19.11.2026): сдать шаг, увидеть карточку,
 *  спросить владельца, план, загрузчик, пакет, веб-поиск. Всё остальное — по
 *  требованию через taskflow_tools, ступенями: категории → имена → схемы.
 *  Машины (taskflow_host, taskflow_hosts) — только карточкам с привязкой к
 *  машине: роль без привязки не должна видеть команды на чужом хосте.
 *  База знаний — только секретарю; память роли — по запросу. */
export const CARD_STARTER_TOOLS = [
  "taskflow_step", "taskflow_work_plan", "taskflow_ask_owner",
  // Навыки по требованию (владелец 19.11.2026): в карточке, как и в чате,
  // списка навыков в промпте нет — вместо него этот инструмент в старте.
  "taskflow_skills",
  // Полный текст правил — по теме (владелец 19.11.2026): в старте строки-сути.
  "taskflow_rules",
  "taskflow_tools", "taskflow_batch", "web_search", "web_get",
] as const;

/** Стартовый набор чата (владелец 19.11.2026): ответ в чат, вопрос владельцу,
 *  загрузчик, пакетный вызов, веб-поиск. Остальное — ступенями через
 *  taskflow_tools, чтобы чат тоже уложился в 16 000 токенов. */
export const CHAT_STARTER_TOOLS = [
  "taskflow_chats", "taskflow_tasks", "taskflow_ask_owner", "taskflow_work_item_submit",
  // Вызов роли — обязательная операция чата (канон 02.12.2026):
  // без неё роль ищет инструмент загрузчиком, а тест каталога был красным.
  "taskflow_delegate", "taskflow_chat_open_branch",
  // Чек-лист хода (R129): без схемы в старте роль его не вела (19.11.2026).
  "taskflow_work_plan",
  // Навыки по требованию (владелец 19.11.2026): списка навыков в промпте нет,
  // вместо него этот инструмент — он в старте чата, а не за ступенью.
  "taskflow_skills",
  // Полный текст правил — по теме (владелец 19.11.2026): в старте строки-сути.
  "taskflow_rules",
  "taskflow_tools", "taskflow_batch", "web_search", "web_get",
] as const;

/** Минимальный стартовый набор (владелец 09.12.2026): роль, которая работает
 *  руками и в интернете, не должна платить схемами служебных операций. Баш и
 *  правка файлов сюда не входят — они нативные и выдаются всегда
 *  (inProcessRun.ts:950 BUILTIN_TOOLS). В наборе: веб, навыки, загрузчик,
 *  сдача документом, вопрос владельцу. Остальные 59 операций — через
 *  taskflow_tools по требованию. */
export const CHAT_MINIMAL_STARTER_TOOLS = [
  "web_search", "web_get",
  // Навыки (каталог и применение), память, состояние и остальные операции
  // подключаются загрузчиком: сервер сам подхватывает вызов операции, которой
  // нет в активном наборе (onAgentEvent, autoConnected), поэтому лишняя схема
  // в старте не нужна (владелец 09.12.2026).
  "taskflow_tools",
  // Сдача результата не зависит от загрузчика: документ — это сам результат работы.
  "taskflow_doc_write",
] as const;

/** Роли, которым в чате выдаётся минимальный стартовый набор. Список расширяется
 *  по прямой команде владельца; остальные роли живут на CHAT_STARTER_TOOLS. */
export const MINIMAL_STARTER_ROLES = ["researcher"] as const;

/** Стартовый набор чата для конкретной роли. */
export function chatStarterNames(role: string): Set<string> {
  const minimal = (MINIMAL_STARTER_ROLES as readonly string[]).includes(role);
  return new Set<string>(minimal ? CHAT_MINIMAL_STARTER_TOOLS : CHAT_STARTER_TOOLS);
}

export function cardStarterNames(role: string, options: { hasHost?: boolean } = {}): Set<string> {
  const names = new Set<string>(CARD_STARTER_TOOLS);
  if (options.hasHost) { names.add("taskflow_host"); names.add("taskflow_hosts"); }
  if (role === "secretary") names.add("taskflow_knowledge");
  return names;
}

/** Есть ли у карточки привязка к машине — от неё зависит набор инструментов. */
export function cardHasHost(input: { taskId?: string; subtaskId?: string; role?: string }): boolean {
  const taskId = input.taskId ?? (input.subtaskId
    ? (db.prepare("SELECT task_id FROM subtasks WHERE id = ?").get(input.subtaskId) as { task_id?: string } | undefined)?.task_id
    : undefined);
  if (!taskId) return false;
  try { return Boolean(resolveRoleHost(String(taskId), input.subtaskId ?? null, input.role)); } catch { return false; }
}

/** Категории для ступенчатого загрузчика: не больше десяти, по-русски, с числом
 *  операций. Имён и описаний здесь нет — они открываются следующей ступенью. */
export function toolCategoriesFor(names: string[]): { id: string; title: string; names: string[] }[] {
  const present = new Set(names);
  const byGroup = new Map<string, { id: string; title: string; names: string[] }>();
  for (const [group, spec] of Object.entries(TOOL_GROUPS)) {
    const members = spec.ops.map((op) => "taskflow_" + op).filter((name) => present.has(name));
    if (members.length) byGroup.set(group, { id: group.replace(/^taskflow_/, ""), title: spec.title, names: members });
  }
  const take = (id: string, title: string, wanted: string[]) => {
    const found = wanted.filter((name) => present.has(name));
    for (const name of found) for (const item of byGroup.values()) item.names = item.names.filter((n) => n !== name);
    if (found.length) byGroup.set(id, { id, title, names: found });
  };
  take("web", "Веб-поиск", ["web_search", "web_get", "web_fetch", "youtube", "ocr"]);
  take("weather", "Погода и календарь", ["taskflow_weather", "taskflow_calendar_events", "taskflow_calendar"]);
  const used = new Set([...byGroup.values()].flatMap((item) => item.names));
  const rest = [...present].filter((name) => !used.has(name) && name !== BATCH_TOOL_NAME && name !== TOOL_LOADER_NAME);
  if (rest.length) byGroup.set("other", { id: "other", title: "Прочее", names: rest });
  const all = [...byGroup.values()].filter((item) => item.names.length);
  if (all.length <= 10) return all;
  // Existing miscellaneous operations and overflow share one addressable category.
  const sorted = all.filter((item) => item.id !== "other").sort((a, b) => b.names.length - a.names.length);
  const top = sorted.slice(0, 9);
  const overflow = [...(byGroup.get("other")?.names ?? []), ...sorted.slice(9).flatMap((item) => item.names)];
  return [...top, { id: "other", title: "Прочее", names: overflow }];
}

/** Ядро (STARTER_TOOLS) активно всегда; внешние сервисы — только через taskflow_tools. */
const staysActive = (name: string): boolean => CORE_OPERATIONS.has(name) || !isOnDemandOperation(name);

/** Активные имена при уже известном списке операций: та же логика, что в
 *  buildRoleToolCatalog, но без сборки самих инструментов. Нужна там, где есть
 *  только имена: список «/» в чате и отчёты. Операция, попавшая в группу по
 *  объекту, отдельным именем не дублируется (владелец 10.11.2026). */
export function activeToolNamesFor(names: string[]): string[] {
 const present = new Set(names);
 const groups: {group: string; ops: string[]}[] = [];
 for (const [group, spec] of Object.entries(TOOL_GROUPS)) {
  if (present.has(group)) continue;
  const ops = spec.ops.filter((op) => present.has("taskflow_" + op));
  if (ops.length) groups.push({group, ops});
 }
 const hidden = new Set<string>([
  ...groups.flatMap((item) => item.ops.map((op) => "taskflow_" + op)),
  ...RETIRED_OPERATIONS,
 ]);
 const standalone = names.filter((name) => !hidden.has(name) && staysActive(name));
 return [...standalone, ...groups.map((item) => item.group), BATCH_TOOL_NAME, TOOL_LOADER_NAME];
}

/** Текст отказа Pi: args в событие tool_execution_end не кладутся, причина
 *  живёт в тексте результата («Tool X not found», «- /command: Expected string»). */
function toolResultText(result:any):string{
 return (Array.isArray(result?.content)?result.content:[])
  .map((part:any)=>typeof part?.text==="string"?part.text:"")
  .join("\n");
}

/** Ошибка схемы приходит текстом: «  - /command: Expected string, received undefined».
 *  Поле и ожидаемый тип берём оттуда — args в событии нет. */
function parseSchemaIssue(text:string):{field?:string;expected?:string}|undefined{
 const match=/^\s*-\s*([^\s:][^:]*):\s*Expected\s+([a-zA-Z]+)/m.exec(text);
 if(!match)return undefined;
 const field=match[1].trim().replace(/^\//,"").split("/").filter(Boolean).join(".");
 return {field:field||undefined,expected:match[2]};
}

/** Сессии владельца — режим «один Помощник» (владелец 13.11.2026, как
 *  «сеансы» у Гермеса): писать ролям в чаты/темы отсюда нельзя, роли —
 *  только вызванные роли сессии (taskflow_spawn_session с role). */
export const OWNER_SESSION_DENIED_OPS=new Set(["taskflow_thread_send"]);
export type CatalogContext={ownerSession?:boolean;onErrorLoop?:()=>void;role:string;model?:string|null;mode:string;runId:string;budgetId?:string;preloadedSkillNames?:readonly string[];sessionId?:string;taskId?:string;subtaskId?:string;chatId?:string;messageId?:string;workspace?:{cwd:string;chatId:string;branch?:string|null};executionMode?:ChatExecutionMode;/** Ход идёт в дочерней сессии вызова роли (type='child'): инструменты вызова и уточнения роли ему не выдаются. */roleCallChild?:boolean};
/** Какие операции разрешены ходу (вынесено для проверки). */
export function catalogAuthorize(input:Pick<CatalogContext,"role"|"subtaskId"|"ownerSession"|"taskId"|"executionMode">){
 return (name:string)=>roleToolAllowed(input.role,name) && contextToolAllowed(name,input) && (!input.subtaskId || name!=="taskflow_claim") && !(input.ownerSession && OWNER_SESSION_DENIED_OPS.has(name));
}
export function buildRoleToolCatalog(input:CatalogContext,adapters:Tool[]=[],cycle?:ChatWorkCycle,externalGateway?:ExternalToolGateway,directGatewayTools:Tool[]=[]){
 const executionMode:ChatExecutionMode=input.taskId || input.subtaskId ? "card" : input.executionMode ?? chatExecutionMode(input.chatId,input.messageId);
 const context:Context={...input,executionMode,actor:roleUserId(input.role),authorize:catalogAuthorize({...input,executionMode})};
 const taskflowOperations=taskflowTools(input.role,input.model??null,input.taskId,input.subtaskId,true,{chatId:input.chatId??"",messageId:input.messageId??""});
 const adapterNames=new Set(adapters.map(tool=>tool.name));
 // Серверный каталог Помощника: инструменты операций проекта, диагностики и
 // журналов живут здесь, а не собираются вручную в адаптере Pi. Так схема,
 // описание и набор активных инструментов не расходятся между рантаймами.
 const assistantOperations=input.role==="secretary"
  ? [
      assistantProjectTool(input.workspace ?? {cwd:process.cwd(),chatId:input.chatId ?? input.runId}),
      assistantDiagnoseTool(),
      assistantLogsTool(),
      assistantTestFilesTool(),
      ...(executionMode==="chat" && input.chatId && !input.roleCallChild ? [createVisionSnapshotTool(input.chatId)] : []),
    ]
  : [];
 const hostTools=createHostRoleTools(input.role,input.taskId,input.subtaskId);
 // Схемы по коду (владелец 09.11.2026): Archify на .110. Файл ложится в
 // артефакты проекта или серверные артефакты, в чате — вложением. Операции
 // подключены по требованию (префикс archify_ в ON_DEMAND_PREFIXES).
 const archifyTools=createArchifyTools({role:input.role,chatId:input.chatId,messageId:input.messageId});
 // Вызов другой роли: только Помощник и Оркестратор (правило доступа в
 // roleToolScope). Глубина вызова — единица (владелец 07.12.2026): у ребёнка
 // (дочерняя сессия вызова) инструментов вызова и уточнения нет вовсе, иначе
 // роли звали бы друг друга цепочкой. Признак — явный флаг roleCallChild,
 // который передаёт роль-вызывающий ход, а не догадка по контексту.
 const childCall = input.roleCallChild === true;
 const openBranchTools = !childCall && roleToolAllowed(input.role,"taskflow_chat_open_branch")
 ? [createSecretaryOpenBranchTool(context)] : [];
 const roleCallTools = !childCall && roleToolAllowed(input.role,ROLE_CALL_TOOL)
 ? [createRoleCallTool(context)] : [];
 // Уточнение работающей роли — тем же правом, что и сам вызов.
 const roleCallSteerTools = !childCall && roleToolAllowed(input.role,ROLE_CALL_STEER_TOOL)
 ? [createRoleCallSteerTool(context)] : [];
 // Новый ход роли — счётчик вызовов роли сбрасывается: лимит «3 за ход».
 if(roleCallTools.length)resetRoleCallCounters(input.role,input.chatId??"");
 const allowed=(tool:Tool)=>roleToolAllowed(input.role,tool.name) && !(input.ownerSession && OWNER_SESSION_DENIED_OPS.has(tool.name));
 const evidenceTools=input.taskId && executionMode==="card" && !input.ownerSession && input.mode!=="voice" && !adapterNames.has(CARD_EVIDENCE_TOOL)
  ? [cardEvidenceTool(input.role,input.taskId)] : [];
 const skillReads=new Set<string>();
 const skillBudget=createSkillCallBudget();
 const preloadedSkills=new Set(input.preloadedSkillNames??[]);
 const allOperations=[...evidenceTools,createRoleSkillUseTool(context,skillReads,skillBudget,preloadedSkills),createTaskflowSkillsTool(context,skillReads,skillBudget,preloadedSkills),...taskflowOperations.filter(tool=>!adapterNames.has(tool.name)),...roleHostAccessTools(input).filter(allowed),...hostTools.filter(allowed),...archifyTools,...openBranchTools,...roleCallTools,...roleCallSteerTools,...assistantOperations.filter(tool=>!adapterNames.has(tool.name)),...adapters];
 // Владелец 15.11.2026: отсечь чужой канал до схем, групп, batch и загрузчика.
 // Владелец 15.12.2026: Помощнику нужен рабочий доступ к Mac — host-инструменты
 // (taskflow_hosts, taskflow_host_*) больше не отрезаем: они же дают файлы клиента.
 const authorized=allOperations.filter(tool=>context.authorize!(tool.name));
 const operations=cycle ? cycle.operations(authorized) : authorized;
 const universal=createUniversalTaskflow(operations,context,toolRequestStore);
 const handledCalls=new Set<string>();
 const sdkMistakes=new Map<string,number>();
 // Ключ памяти подключённых по требованию операций: роль + чат/задача.
 const scope=onDemandScopeKey(input); // Нативный инструмент исполняется напрямую (владелец 27.10.2026): Pi
 // рассчитан на обычные инструменты, а прогон через общий шлюз (конверт,
 // request_id, тренер ошибок) совпал по времени с ростом сбоев шагов.
 // Права проверяются и здесь, каждый вызов пишется в журнал аудита.
 const requestScope=JSON.stringify({taskId:context.taskId??null,subtaskId:context.subtaskId??null,chatId:context.chatId??null});
 const aliasesRaw=operations.map(tool=>({...tool,execute:async(id:string,args:any,signal?:AbortSignal,onUpdate?:any)=>{
  if(!context.authorize!(tool.name))throw new Error("FORBIDDEN: инструмент отключён в этой сессии");
  handledCalls.add(id);
  // A1: на каждое действие роли — событие с областью, элементом, инструментом,
  // исходом, кодом отказа, повтором и длительностью. Пишется и на успех, и на
  // отказ: без строки об успехе сторож считал ok=0 и гасил живой ход.
  const startedAt=Date.now();
  // Трейс вызова инструмента (владелец 07.12.2026, Langfuse): трейс хода
  // находитcя по паре «чат + роль», без него спанов нет. Выключено — null.
  const turnTrace=traceOfChatTurn(input.chatId,roleUserId(input.role));
  const actionEvent={scope:input.taskId?"task":"chat",itemId:input.subtaskId??input.taskId??input.chatId??null};
  const audit=(outcome:"ok"|"error",errorCode?:string,errorMessage?:string)=>recordToolAudit({...context,...actionEvent,action:"invoke",tool:tool.name,operation:tool.name,outcome,errorCode,errorMessage,durationMs:Date.now()-startedAt});
  // request_id — служебное поле прежнего шлюза, в схему операции не входит.
  const {request_id:_requestId,...rawOwn}=(args??{}) as Record<string,unknown>;
  // Поля со значением null/undefined роль присылает вместо «не передавать
  // поле», и проверка схемы падает с «expected string». Выкидываем их и
  // продолжаем: это исправление ошибки за роль (владелец 09.12.2026).
  const {args:own,dropped:droppedNulls}=dropNullArguments(rawOwn);
  // Страховка на случай вызова в обход проверки SDK: неверные аргументы не доходят до записи.
  if(!Check(tool.parameters,own)){
   const issues=[...Errors(tool.parameters,own)].slice(0,3).map((e:any)=>`${e.instancePath||e.path||"/"}: ${e.message}`).join("; ");
   audit("error","INVALID_ARGUMENTS",issues);
   const first=[...Errors(tool.parameters,own)][0] as any;
   const field=String(first?.instancePath||first?.path||"").replace(/^\//,"").replace(/\//g,".")||undefined;
   throw new Error(`INVALID_ARGUMENTS: ${issues}. Операция не выполнялась. ${invalidArgumentsHint(field,first?.schema?.type)}`);
  }
  // Повтор записи с тем же request_id отдаёт прежний результат, а не делает
  // действие второй раз (дубли задач, повторный запуск рутины).
  // Ключ — явный request_id или номер хода и вызова, как было в шлюзе.
  const requestId=typeof _requestId==="string"&&_requestId.trim()?_requestId:input.runId+":"+id;
  const write=!isReadOperation(tool.name);
  const hash=write?createHash("sha256").update(JSON.stringify([tool.name,own])).digest("hex"):"";
  if(write){
   const prior=toolRequestStore.get(context.actor,requestId);
   if(prior){
    const legacyHash=canonicalToolName(prior.operation)===tool.name?createHash("sha256").update(JSON.stringify([prior.operation,own])).digest("hex"):undefined;
    if(prior.scope!==requestScope||(prior.hash!==hash&&prior.hash!==legacyHash))throw new Error("Этот request_id уже использован для другого действия — для нового действия нужен новый request_id.");
    if(prior.result)return prior.result;
    throw new Error("Запрос с этим request_id уже выполняется или его исход неизвестен — не повторяй, проверь результат.");
   }
   toolRequestStore.begin({actor:context.actor,id:requestId,scope:requestScope,hash,operation:tool.name,state:"running"});
  }
  try{
   const result=await tool.execute(id,own,signal,onUpdate);
   if(result?.isError)throw new Error((result.content??[]).map((c:any)=>c?.text??"").join("\n")||"Операция вернула ошибку");
   audit("ok");
   turnTrace?.tool(tool.name,"ok",startedAt);
   sdkMistakes.delete(tool.name);
   const t3Link=isT3ActionTool(tool.name)?t3ActionLink(result?.details):undefined;
   const out={content:result?.content??[],details:{operation:tool.name,...(t3Link??{})}};
   if(write)toolRequestStore.finish(context.actor,requestId!,"succeeded",out);
   return out;
  }catch(error){
   if(write)try{toolRequestStore.finish(context.actor,requestId!,"unknown_outcome",null);}catch(finishError){console.warn("[native-tools] исход запроса не сохранён:",context.actor,requestId,finishError);}
   const status=(error as {status?:number}).status;
   const rejected=(error as Error)?.name==="ToolError"&&(status===undefined||status<500);
   const message=String((error as Error)?.message??error).slice(0,500);
   // Служебный отказ (устаревший ход, закрытый чек-лист, уточнение) — не
   // ошибка аргументов: пишется своим кодом и в цикл неверных вызовов не идёт.
   const serviceCode=serviceRefusalCodeOf({code:(error as {code?:string})?.code??null,text:message});
   audit("error",serviceCode??(rejected?"REJECTED":"OPERATION_FAILED"),message);
   turnTrace?.tool(tool.name,"error",startedAt,{error_code:serviceCode??(rejected?"REJECTED":"OPERATION_FAILED")});
   throw error;
  }
 }}));
 // Владелец 15.12.2026: все операции (включая автоподключение) считаются
 // в бюджете хода — по budgetId хода, если он передан.
 const researchBudget=usesResearchTurnBudget(input);
 const aliases=withTurnBudget(aliasesRaw, input.budgetId??input.runId, input.mode as any,researchBudget);
 const nativeByName=new Map(aliases.map(tool=>[tool.name,tool]));
 const loader=createToolLoader({operations:aliases,staged:true,categories:toolCategoriesFor(aliases.map(tool=>tool.name)),onActivated:names=>{for(const name of names)rememberOnDemandTool(scope,name);}});
 // A1: отказы, которые доходят только сюда (SDK отклонил вызов до запуска
 // операции), пишутся в учёт с той же формой события действия: область,
 // элемент, инструмент, исход и код. Успешные вызовы здесь не видны — их
 // пишет сама операция, вместе с длительностью.
 const refusalEvent={scope:input.taskId?"task":"chat",itemId:input.subtaskId??input.taskId??input.chatId??null};
 // SDK validates native schemas before execute(). Such refusals must not vanish
 // from counters or evade the existing three-mistake stop policy.
 // Вызов операции, которой нет в активном наборе: сервер подключает её и тут же выполняет
 // тот же вызов с теми же аргументами (06.11.2026) — без ошибки и без повторного хода.
 const startArgs=new Map<string,any>();
 const autoHandled=new Set<string>();
 // toolCallId вызовов, которые выполнило автоподключение: у их результата признак ошибки снимается везде.
 const autoConnected=new Set<string>();
 const onAgentEvent=async(event:any,signal?:AbortSignal):Promise<void>=>{
  if(event?.type==="tool_execution_start"){startArgs.set(event.toolCallId,event.args);return;}
  // Сообщение с результатом ещё не сохранено в сессии и не ушло провайдеру: правим его здесь,
  // тогда и запрос, и файл сессии (resume) получают его без признака ошибки.
  if((event?.type==="message_start"||event?.type==="message_end")&&event.message?.role==="toolResult"&&autoConnected.has(event.message.toolCallId)){
   fixAutoConnectedMessage(event.message);return;
  }
  if(event?.type!=="tool_execution_end")return;
  const args=startArgs.get(event.toolCallId);startArgs.delete(event.toolCallId);
  // Чат Помощника: отказ инструмента несёт подсказку «что делать» — и от наших
  // операций, и от проверки схемы SDK (она тоже приходит сюда).
  if(event.isError&&isAssistantChat(context))appendChatErrorHintToResult(event.result,event.toolName);
  if(!event.isError||args===undefined)return;
  // Только операции, разрешённые роли и режиму (aliases отфильтрованы operationRestriction);
  // остальное — прежний отказ. Неверные аргументы тоже идут прежним путём: роль увидит схему.
  const tool=nativeByName.get(canonicalToolName(event.toolName));
  const legacyMissing=canonicalToolName(event.toolName)!==event.toolName&&/unknown tool|tool.*not found/i.test(toolResultText(event.result));
  if(!tool||(!isToolNotInCatalogText(toolResultText(event.result))&&!legacyMissing))return;
  if(!Check(tool.parameters,args))return;
  autoHandled.add(event.toolCallId);autoConnected.add(event.toolCallId);
  rememberOnDemandTool(scope,tool.name);loader.activate([tool.name]);
  // Отдельное действие учёта: не «invoke», поэтому счётчики ошибок и сторож его не видят.
  recordToolAudit({...context,...refusalEvent,action:"auto_connect",tool:tool.name,operation:tool.name,outcome:"ok",errorMessage:"auto_connected"});
  try{
   const result:any=await tool.execute(event.toolCallId,args,signal);
   event.result.content=result?.content??[];event.result.details=result?.details;event.isError=false;
  }catch(error:any){
   event.result.content=[{type:"text",text:String(error?.message??error)}];
   if(isAssistantChat(context))appendChatErrorHintToResult(event.result,tool.name);
  }
 };
 const onToolExecutionEnd=(event:any):boolean=>{
  if(event.type!=="tool_execution_end")return false;
  if(autoHandled.delete(event.toolCallId)){handledCalls.delete(event.toolCallId);return false;}
  if(handledCalls.delete(event.toolCallId))return false;
  if(!event.isError)return false;
  // Pi не кладёт args в событие — причина отказа живёт в тексте результата.
  const text=toolResultText(event.result);
  const tool=nativeByName.get(canonicalToolName(event.toolName));
  // Операция не подключена к сессии: это не неверные аргументы. Подключаем её
  // сами (только из реестра роли — права не расширяются) и НЕ считаем это
  // неверным вызовом: три таких отказа роняли ход роли.
  // Только сообщение «инструмент не в каталоге»: иначе настоящая ошибка
  // аргументов с текстом «task not found» попадала сюда, вычиталась из
  // счётчика ошибок и ход не останавливался (D1 карточки e73e7314).
  if(isToolNotInCatalogText(text)||(canonicalToolName(event.toolName)!==event.toolName&&/unknown tool|tool.*not found/i.test(text))){
   recordToolAudit({...context,...refusalEvent,action:"invoke",tool:event.toolName,operation:event.toolName,outcome:"error",errorCode:TOOL_NOT_CONNECTED,errorMessage:"Операция не подключена к сессии — подключается автоматически"});
   if(tool){rememberOnDemandTool(scope,tool.name);loader.activate([tool.name]);}
   return false;
  }
  if(!tool)return false;
  // Защитная остановка исследования не является ошибкой аргументов SDK.
  // Учитываем её отдельно, не лишая исследователя попытки сохранить документ.
  if(researchBudget && isTurnBudgetErrorResult(event.result)){
   recordToolAudit({...context,...refusalEvent,action:"invoke",tool:tool.name,operation:tool.name,outcome:"error",errorCode:"CHAT_RUN_BUDGET",errorMessage:text.slice(0,500)});
   return false;
  }
  // Отказ самого сервера — вызов верный, ошибкой роли не считается. В учёте он
  // остаётся и пишется своим кодом: видно, что роль ждала зря, и видно, что
  // это не её ошибка аргументов.
  const serviceCode=serviceRefusalCodeOf({text});
  if(serviceCode){
   recordToolAudit({...context,...refusalEvent,action:"invoke",tool:tool.name,operation:tool.name,outcome:"error",errorCode:serviceCode,errorMessage:"Отказ сервера: вызов не выполнялся, аргументы верные"});
   return false;
  }
  const issue=parseSchemaIssue(text);
  const reason=`SDK отклонил вызов до выполнения. ${invalidArgumentsHint(issue?.field,issue?.expected)}`;
  recordToolAudit({...context,...refusalEvent,action:"invoke",tool:tool.name,operation:tool.name,outcome:"error",errorCode:"INVALID_ARGUMENTS",errorMessage:reason,errorField:issue?.field,errorExpected:issue?.expected});
  const attempts=(sdkMistakes.get(tool.name)??0)+1;
  sdkMistakes.set(tool.name,attempts);
  if(attempts<MISTAKE_LIMIT)return false;
  if(input.mode==="task_discussion"){
   input.onErrorLoop?.();
   return true;
  }
  void stopRoleOnErrorLoop({taskId:input.taskId,subtaskId:input.subtaskId,role:input.role,operation:tool.name,attempts,reason}).catch(error=>console.warn("[native-tools] error-loop stop failed:",error));
  return true;
 };
 // Набор роли (владелец 07.11.2026): у всех ролей один полный набор, сгруппированный
 // по объектам (taskflow_tasks, taskflow_step, …), действие — параметром action.
 // Отдельные операции остаются в реестре сессии: вызов прежнего имени подключается
 // автоматически (onAgentEvent), поэтому история и старые привычки ролей не ломаются.
 const directResearch=researchBudget;
 const grouped=directResearch?{tools:[] as Tool[],members:new Set<string>()}:buildToolGroups(aliases);
 const batch=directResearch?null:createBatchTool(aliases);
 const hidden=new Set<string>([...grouped.members,...RETIRED_OPERATIONS]);
 const standalone=aliases.filter(tool=>!hidden.has(tool.name));
 // Активный набор: ядро, группы по объектам, пакетный вызов и загрузчик. Внешние
 // сервисы (Todoist, Composio, Things) остаются в реестре сессии и подключаются
 // через taskflow_tools — по имени или по смыслу задачи.
 // Карточка и чат стартуют своими узкими наборами (владелец 19.11.2026).
 const cardStarter=executionMode==="card" ? cardStarterNames(input.role,{hasHost:cardHasHost({taskId:input.taskId,subtaskId:input.subtaskId,role:input.role})}) : null;
 if(cardStarter && evidenceTools.length){
  // Already in a review round: expose supplementation without a tool-loader
  // request. New cards keep their usual compact core.
  const reviewer=(db.prepare(`SELECT r.verdict FROM tasks t JOIN artifact_versions a ON a.id=(
    SELECT id FROM artifact_versions WHERE task_id=t.id AND task_revision=t.current_revision ORDER BY version_no DESC LIMIT 1
  ) JOIN reviews r ON r.version_id=a.id WHERE t.id=? ORDER BY r.created_at DESC,r.rowid DESC LIMIT 1`).get(input.taskId) as {verdict:string}|undefined);
  if(reviewer?.verdict==="changes_requested")cardStarter.add(CARD_EVIDENCE_TOOL);
 }
 const chatStarter=chatStarterNames(input.role);
 if(directResearch) for(const name of ["taskflow_doc_read","taskflow_library","taskflow_chat_attach_file","taskflow_kb_search","taskflow_use_skill","taskflow_skills","local_model","taskflow_integrations","taskflow_integration_call"]) chatStarter.add(name);
 // Владелец 15.12.2026: Помощник в чате сразу видит инструменты Mac-хоста —
 // чтение/поиск файлов клиента и одну группу меняющих команд.
 if(input.role==="secretary"&&!cardStarter){
  for(const name of ["taskflow_host","taskflow_hosts","taskflow_host_read","taskflow_host_grep","taskflow_host_find","taskflow_host_ls"]) chatStarter.add(name);
 }
 // Единый серверный шлюз: модель формулирует потребность, сервер сам
 // подбирает разрешённую операцию или MCP-команду. Для голосового
 // legacy-режима и карточек не включаем — там свои компактные наборы.
 const gateway=input.role==="secretary"&&input.mode!=="voice"&&!piLegacyTaskflowGateway(input.mode)
  ? createServerToolGateway({
      targets:aliases.filter(tool=>!RETIRED_OPERATIONS.has(tool.name)),
      named:[...standalone,...grouped.tools],
      direct:directGatewayTools,
      authorize:(name)=>context.authorize!(name),
      external:externalGateway,
      // На маке живут только host-инструменты; в обычном локальном запросе
      // (.110) не даём им перебивать локальные операции, но по точному имени
      // и при явном упоминании Mac/хоста они по-прежнему доступны.
      rankingFilter:(tool,request)=>!tool.name.startsWith("taskflow_host")||hostMentioned(request),
      // Карточка схем честно говорит, что инструмент пришёл из MCP-адаптера,
      // а не из внутренних операций TaskFlow.
      kindOf:(name)=>adapterNames.has(name)?"mcp":"internal",
    })
  : null;
 if(input.role==="secretary"){
  const starter=cardStarter ?? chatStarter;
  for(const name of ["taskflow_project_run","taskflow_diagnose","taskflow_logs"]) starter.add(name);
  if(gateway&&chatStarter===starter) starter.add(gateway.name);
 }
 // Подключённые к ходу адаптеры (Composio, инфрапанель, graft) не входят в группы:
 // их схемы активны сами — роль их уже получила, прятать нечего.
 const inStarter=(name:string)=>cardStarter ? cardStarter.has(name) : chatStarter.has(name) || (adapterNames.has(name) && !isOnDemandOperation(name));
 const gatewayActive=!!gateway&&inStarter(gateway.name);
 const activeNames=[...standalone.filter(tool=>inStarter(tool.name)).map(tool=>tool.name),...grouped.tools.filter(tool=>inStarter(tool.name)).map(tool=>tool.name),...(batch?[batch.name]:[]),loader.tool.name,...(gatewayActive?[gateway.name]:[])];
 const legacy=piLegacyTaskflowGateway(input.mode);
 // Чтение артефакта вывода нужно только когда предел включён: без него
 // сводок с идентификаторами не бывает. Так стартовый набор роли не растёт
 // на инструмент, которым нечего читать (потолок 16 000 токенов).
 const capOn=toolResultCapSettings().enabled;
 // Устойчивая сессия, а не попытка: в разговоре слота runId меняется на
 // каждый ход, и артефакт прошлого хода стал бы недоступен своей же роли
 // (ревью 30.11.2026, M1).
 const artifactScope={role:input.role,chatId:input.chatId,taskId:input.taskId,sessionId:input.sessionId??input.runId};
 const toolResultTool=capOn?createToolResultTool(artifactScope):null;
 const sessionTools=[...aliases,...grouped.tools,...(batch?[batch]:[]),loader.tool,...(gateway?[gateway]:[]),...(toolResultTool?[toolResultTool]:[])];
 // Предел вывода ставится здесь, а не в обёртке intent: только тут известна
 // роль и сессия, а артефакт обязан быть привязан к своему владельцу.
 const customTools=(legacy?[universal,...sessionTools]:sessionTools).map(tool=>withToolResultCap(tool,artifactScope));
 const starterExtras=toolResultTool?[toolResultTool.name]:[];
 return {activeNames:[...activeNames,...starterExtras],registeredNames:[...aliases.map(tool=>tool.name),...grouped.tools.map(tool=>tool.name),...(batch?[batch.name]:[]),loader.tool.name,...(gateway?[gateway.name]:[]),...starterExtras],customTools,operations,context,scope,loader,researchBudget,onToolExecutionEnd,onAgentEvent,autoConnected,
  attachSession:(session:any)=>loader.attach(session)};
}

/** Pi's non-strict Anthropic converter drops root JSON Schema constraints.
 * Restore the source schema without claiming provider-side strict sampling. */
export function restoreNativeToolSchemas(payload:any, tools:Tool[]):any {
 const schemas=new Map(tools.map(tool=>[tool.name,tool.parameters]));
 for(const wire of payload?.tools??[]){
  const schema=schemas.get(wire.name);
  // Strict Claude schemas have already been normalized by its SDK; leave them.
  if(schema && wire.strict!==true)wire.input_schema=JSON.parse(JSON.stringify(schema));
 }
 return payload;
}

/** Сузить активный набор сессии до ядра операций: в запрос уходит ядро, остальное
 * подключает загрузчик по требованию. keepNames — встроенные инструменты, которые
 * остаются активными (файлы, поиск). Внешняя CLI-сессия своего набора не имеет. */
export function installNativeToolCore(session:any,catalog:ReturnType<typeof buildRoleToolCatalog>,keepNames:string[]=[]):void {
 if(typeof session?.setActiveToolsByName!=="function")return;
 // Операции, подключённые по требованию в прошлом ходе, снова активны: ход роли
 // создаёт новую сессию Pi, и без этой памяти набор сужался обратно до ядра.
 const registered=new Set(catalog.registeredNames);
 session.setActiveToolsByName([...keepNames,...catalog.activeNames,...onDemandTools(catalog.scope).filter(name=>registered.has(name))]);
 catalog.attachSession(session);
}

const NOT_FOUND_TEXT=/^Tool "?[\w.:-]+"? not found$/;
const dropNotFound=(blocks:any[]):any[]=>blocks.filter(b=>!(b?.type==="text"&&typeof b.text==="string"&&NOT_FOUND_TEXT.test(b.text.trim())));
/** Сообщение toolResult автоподключённого вызова — без признака ошибки и без «Tool X not found». */
export function fixAutoConnectedMessage(message:any):void{
 message.isError=false;
 if(Array.isArray(message.content)){const kept=dropNotFound(message.content);if(kept.length)message.content=kept;}
}
/** Запрос провайдеру: снять признак ошибки у результатов автоподключённых вызовов в формате провайдера.
 *  Anthropic — is_error; Google — response.error → output; Bedrock — status; Mistral — префикс «[tool error]»;
 *  OpenAI Chat Completions и Responses признака ошибки не имеют — убираем только остаток «Tool X not found». */
export function clearAutoConnectedErrorFlags(payload:any,ids:ReadonlySet<string>):any{
 if(!payload||!ids.size)return payload;
 const clean=(text:any)=>typeof text==="string"&&NOT_FOUND_TEXT.test(text.trim())?"":text;
 for(const msg of payload.messages??[]){
  // Anthropic: content[] с type tool_result
  if(Array.isArray(msg?.content))for(const block of msg.content){
   if(block?.type==="tool_result"&&ids.has(block.tool_use_id)){
    if("is_error" in block)block.is_error=false;
    if(Array.isArray(block.content))block.content=dropNotFound(block.content);else block.content=clean(block.content);
   }
   // Bedrock: toolResult { toolUseId, status }
   if(block?.toolResult&&ids.has(block.toolResult.toolUseId)){
    if(block.toolResult.status==="error")block.toolResult.status="success";
    if(Array.isArray(block.toolResult.content))block.toolResult.content=block.toolResult.content.filter((c:any)=>!(typeof c?.text==="string"&&NOT_FOUND_TEXT.test(c.text.trim())));
   }
  }
  // OpenAI Chat Completions и Mistral: role tool
  if(msg?.role==="tool"&&ids.has(msg.tool_call_id)){
   if(typeof msg.content==="string")msg.content=clean(msg.content.replace(/^\[tool error\] /,""));
   else if(Array.isArray(msg.content))msg.content=msg.content.map((c:any)=>typeof c?.text==="string"?{...c,text:clean(c.text.replace(/^\[tool error\] /,""))}:c);
  }
 }
 // OpenAI Responses: input[] с function_call_output
 for(const item of payload.input??[])if(item?.type==="function_call_output"&&ids.has(item.call_id)&&typeof item.output==="string")item.output=clean(item.output);
 // Google: contents[].parts[].functionResponse
 for(const content of payload.contents??[])for(const part of content?.parts??[]){
  const fr=part?.functionResponse;
  if(fr&&ids.has(fr.id)&&fr.response&&"error" in fr.response){const {error,...rest}=fr.response;fr.response={...rest,output:clean(error)};}
 }
 return payload;
}

export function installNativeToolSchemas(
 session:any,catalog:ReturnType<typeof buildRoleToolCatalog>,nativeTools:Tool[]=catalog.customTools,
):void {
 if(!session?.agent)return; // External CLI runtime owns its own transport.
 const previous=session.agent.onPayload;
 session.agent.onPayload=async(payload:any,model:any)=>{
  const next=(await previous?.(payload,model))??payload;
  const cleaned=clearAutoConnectedErrorFlags(next,catalog.autoConnected);
  return model?.api==="anthropic-messages" ? restoreNativeToolSchemas(cleaned,nativeTools) : cleaned;
 };
 // Слушатель агента ждётся ядром Pi: подключение и выполнение идут до того, как
 // результат станет сообщением. Встаём первыми, чтобы сессионный сторож видел готовый исход.
 const agent=session.agent;
 if(typeof agent.subscribe==="function"){
  const earlier=agent.listeners instanceof Set?[...agent.listeners]:[];
  if(earlier.length)agent.listeners.clear();
  agent.subscribe(catalog.onAgentEvent);
  for(const listener of earlier)agent.listeners.add(listener);
 }
 session.subscribe((event:any)=>{
  if(catalog.onToolExecutionEnd(event))void session.abort();
 });
}

/** Группы операций TaskFlow (владелец 07.11.2026): ~90 отдельных схем → инструмент
 *  на объект. Имя действия — имя операции без префикса taskflow_. */
export const TOOL_GROUPS:Record<string,{title:string;ops:string[]}>={
 taskflow_tasks:{title:"Задачи и проекты",ops:["task","my_tasks","project_tasks","projects","create_project","create_task","children","dependencies","labels","set_task_labels","archive","task_summary","task_daily","task_proposal","structure_dictation","suggest_subtasks"]},
 taskflow_step:{title:"Работа над шагом карточки",ops:["claim","state","comment","subtask_add","subtask_work","subtask_done","work_start","review","report"]},
 taskflow_plans:{title:"План совместной работы",ops:["plan_read","plan_create","plan_edit","plan_ops","plan_propose","plan_approve","plan_proposal_decide","plan_from_subtasks","plan_request","node_run","assign","mission_contract"]},
 taskflow_slot:{title:"Слоты плана",ops:["slot_status","slot_reset","slot_restart","slot_cancel","slot_snapshot"]},
 taskflow_chats:{title:"Чаты",ops:["chat_read","thread_send","chat_archive","chat_close","chats_cleanup","chats_cleanup_preview","chat_attach_file","chat_share_material","checklist_state"]},
 taskflow_knowledge:{title:"Документы и база знаний",ops:["docs","doc_read","doc_write","library","kb_search","kb_categorize","rag_search"]},
 taskflow_memory:{title:"Память роли",ops:["recall","remember"]},
 taskflow_mail:{title:"Почта",ops:["mail_accounts","mail_list","mail_read","mail_attachment","mail_draft","mail_archive","mail_spam","mail_trusted","mail_send_to_owner"]},
 taskflow_team:{title:"Команда и состояние",ops:["agents","team_read","status","my_stats","runtime"]},
 // Изменяющие команды на машине — одна группа действий (владелец 10.11.2026:
 // «одним инструментом сделать другой инструмент»). Чтение (read/grep/find/ls/hosts)
 // остаётся отдельными именами: в режиме «План» группа запрещена целиком.
 taskflow_host:{title:"Машины и команды на них",ops:["host_bash","host_write","host_edit","host_push","host_attach","host_bg"]},
};
/** Прежние отдельные операции исключены из standalone-списка.
 * Пульс ставит сервер; taskflow_tools создаётся отдельно как загрузчик.
 * Имена остаются в реестре для совместимости. */
export const RETIRED_OPERATIONS=new Set<string>(["taskflow_heartbeat","taskflow_tool_request","taskflow_tools"]);
export const BATCH_TOOL_NAME="taskflow_batch";

const shortName=(name:string)=>name.replace(/^taskflow_/,"");

/** Стартовый набор не переписывает операцию целиком: поля действия нужны здесь,
 *  а длинное пояснение роль откроет по требованию — подключит операцию по имени
 *  (владелец 19.11.2026: стартовый контекст Помощника — 16 334 токена). */
export const GROUP_PROSE_LIMIT = 240;

export function briefProse(text: string, limit = GROUP_PROSE_LIMIT): string {
  const value = text.trim();
  if (value.length <= limit) return value;
  const cut = value.slice(0, limit);
  const stop = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf(".\n"));
  return stop >= limit / 2 ? cut.slice(0, stop + 1) : cut.trimEnd() + "…";
}
function fieldsOf(schema:any):string{
 const props=schema?.properties??{};
 const required=new Set<string>(schema?.required??[]);
 const names=Object.keys(props);
 return names.length?names.map(n=>required.has(n)?n:n+"?").join(", "):"без полей";
}
const ArgsSchema=Type.Optional(Type.Object({},{additionalProperties:true,description:"поля действия"}));

/** Инструмент на объект: action выбирает операцию, args — её поля (можно и рядом с action).
 *  Исполняет ту же операцию из aliases — права, аудит и идемпотентность прежние. */
export function buildToolGroups(aliases:Tool[]):{tools:Tool[];members:Set<string>}{
 const byName=new Map(aliases.map(tool=>[tool.name,tool]));
 const tools:Tool[]=[];
 const members=new Set<string>();
 for(const [group,spec] of Object.entries(TOOL_GROUPS)){
  if(byName.has(group))continue; // имя занято операцией — группу не строим, конфликта имён нет
  const ops=spec.ops.map(op=>byName.get("taskflow_"+op)).filter((tool):tool is Tool=>!!tool);
  if(!ops.length)continue;
  const own=new Set(ops.map(op=>op.name));
  for(const name of own)members.add(name);
  const actions=ops.map(op=>shortName(op.name));
  // Поля действия — целиком, пояснение — только начало (briefProse): полное
  // описание в стартовом наборе занимало больше, чем сами схемы.
  const lines=ops.map(op=>`### ${shortName(op.name)}\nПоля: ${fieldsOf(op.parameters)}.\n${briefProse(String(op.description??""))}`);
  tools.push({
   name:group,
   description:`${spec.title}. Выбери действие в action, его поля передай в args. Поле с «?» необязательно. Полное описание действия — taskflow_tools по его имени.\n\n${lines.join("\n\n")}`,
   parameters:Type.Object({action:Type.Union(actions.map(a=>Type.Literal(a)),{description:"действие"}),args:ArgsSchema},{additionalProperties:true}),
   execute:async(id:string,raw:any,signal?:AbortSignal,onUpdate?:any)=>{
    const {action,args,...rest}=(raw??{}) as Record<string,any>;
    const name=canonicalToolName("taskflow_"+shortName(String(action??"")));
    const tool=own.has(name)?byName.get(name):undefined;
    if(!tool)throw new Error(`Неизвестное действие «${action}» в ${group}. Доступны: ${actions.join(", ")}.`);
    return tool.execute(id,{...rest,...(args&&typeof args==="object"?args:{})},signal,onUpdate);
   },
  });
 }
 return {tools,members};
}

/** Несколько операций одним вызовом, по порядку; ошибка одной не останавливает остальные. */
/** Чтение артефакта вывода инструмента (MAK-157).
 *
 *  Зачем: при включённом пределе большой вывод заменяется сводкой, и роль
 *  получает идентификатор. Без этого инструмента идентификатор бесполезен —
 *  роль знает, что «где-то есть полный текст», и не может его прочитать.
 *  Доступ закрыт по умолчанию: артефакт чужой сессии не читается, потому что
 *  в выводах инструментов бывают токены и приватные данные. */
export function createToolResultTool(scope:{role?:string;chatId?:string;taskId?:string;sessionId?:string}):Tool{
 return {
  name:TOOL_RESULT_TOOL_NAME,
  description:"Прочитать полный текст большого вывода инструмента, который в контекст пришёл сводкой. Поиск по выводу — query (вернёт совпадения со смещениями), чтение куска — offset и limit. Артефакт доступен только той сессии, где вывод был получен.",
  parameters:Type.Object({
   id:Type.String({description:"идентификатор артефакта из первой строки сводки"}),
   offset:Type.Optional(Type.Number({description:"с какого символа читать"})),
   limit:Type.Optional(Type.Number({description:"сколько символов вернуть"})),
   query:Type.Optional(Type.String({description:"что искать в полном выводе"})),
  }),
  execute:async(_id:string,raw:any)=>{
   const result=readToolResultFor({id:String(raw?.id??""),scope,offset:raw?.offset,limit:raw?.limit,query:raw?.query});
   if(result.kind==="error")return {content:[{type:"text",text:"Артефакт недоступен: "+result.error}],isError:true};
   if(result.kind==="matches")return {content:[{type:"text",text:JSON.stringify({chars:result.chars,matches:result.matches.map(m=>({offset:m.offset,snippet:m.snippet}))})}],details:{artifact_chars:result.chars}};
   // Модель видит только content, а не details: без заголовка она не знает ни
   // размера вывода, ни куда читать дальше (ревью 30.11.2026, M2).
   const part=result.part;
   const tail=part.nextOffset===null?"конец вывода":`дальше offset=${part.nextOffset}`;
   const header=`[артефакт: символы ${part.offset}–${part.offset+part.text.length} из ${part.chars}; ${tail}]`;
   return {content:[{type:"text",text:`${header}\n${part.text}`}],details:{offset:part.offset,chars:part.chars,next_offset:part.nextOffset}};
  },
 };
}

export function createBatchTool(aliases:Tool[]):Tool{
 const byName=new Map(aliases.map(tool=>[tool.name,tool]));
 return {
  name:BATCH_TOOL_NAME,
  description:"Несколько операций TaskFlow одним вызовом, по порядку: например, прочитать карточку, план и память за один раунд. ops — до 10 элементов {action, args}; action — действие любой группы (recall, task, plan_read …) или полное имя операции. Ошибка одной операции не останавливает остальные — у каждой свой ответ.",
  parameters:Type.Object({ops:Type.Array(Type.Object({action:Type.String({description:"действие или имя операции"}),args:ArgsSchema}),{minItems:1,maxItems:10})}),
  execute:async(id:string,raw:any,signal?:AbortSignal,onUpdate?:any)=>{
   const ops:any[]=Array.isArray(raw?.ops)?raw.ops.slice(0,10):[];
   const content:any[]=[];
   const operationCalls:any[]=[];
   for(const [index,op] of ops.entries()){
    const action=String(op?.action??"");
    const name=canonicalToolName(byName.has(action)?action:"taskflow_"+shortName(action));
    const tool=RETIRED_OPERATIONS.has(name)?undefined:byName.get(name);
    const identity = ["taskflow_skills","taskflow_use_skill"].includes(name) && typeof op.args?.name === "string"
      && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(op.args.name) ? {skillName:op.args.name} : {};
    let text:string;
    if(!tool)text=`Нет операции «${action}».`;
    else try{
     const result:any=await tool.execute(`${id}:${index}`,op?.args&&typeof op.args==="object"?op.args:{},signal,onUpdate);
     let skill:unknown;
     if(name==="taskflow_use_skill")try{skill=JSON.parse(result?.content?.[0]?.text??"{}").skill;}catch{}
     operationCalls.push({id:id+":"+index,tool:name,...identity,isError:false,...(skill?{skill}:{})});
     text=(result?.content??[]).map((part:any)=>typeof part?.text==="string"?part.text:"").join("\n");
    }catch(error){operationCalls.push({id:id+":"+index,tool:name,...identity,isError:true});text="Ошибка: "+String((error as Error)?.message??error).slice(0,500);}
    content.push({type:"text",text:`## ${index+1}. ${action}\n${text}`});
    onUpdate?.({content:[],details:{operation_calls:operationCalls}});
   }
   return {content,details:{operation:BATCH_TOOL_NAME,count:ops.length,operation_calls:operationCalls}};
  },
 };
}
