import { externalCommandLabel } from "./externalActionLabels.js";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import db from "../db.js";

type Json = Record<string, any>;
const exec = promisify(execFile);
/**
 * A configured native Hermes installation serves every open private
 * owner↔Hermes room. The configured ID still locates the main room in
 * /chats/with-role; it is not an allowlist for ordinary personal forks.
 */
let privateHermesRoom: ReturnType<typeof db.prepare> | undefined;
export function hermesPilotEnabled(chat: string, role: string, configured = process.env.TASKFLOW_HERMES_NATIVE_CHAT): boolean {
  if (role !== "hermes" || !configured?.trim() || !chat) return false;
  privateHermesRoom ??= db.prepare(`
    SELECT 1 FROM chats c
    WHERE c.id=? AND c.closed_at IS NULL AND c.archived_at IS NULL
      AND c.task_id IS NULL AND c.call_role_id IS NULL
      AND (c.room_kind IS NULL OR c.room_kind IN ('personal','dm'))
      AND (SELECT COUNT(*) FROM chat_members WHERE chat_id=c.id)=2
      AND EXISTS (
        SELECT 1 FROM chat_members m JOIN users u ON u.id=m.member_id
        WHERE m.chat_id=c.id AND u.id='role_hermes' AND u.type='ai' AND COALESCE(u.archived,0)=0
      )
      AND EXISTS (
        SELECT 1 FROM chat_members m JOIN users u ON u.id=m.member_id
        WHERE m.chat_id=c.id AND u.role='owner' AND u.type='human' AND COALESCE(u.archived,0)=0
      )
  `);
  return Boolean(privateHermesRoom.get(chat));
}
export const hermesPilotKey = (chat: string, thread: string) =>
  "taskflow:" + createHash("sha256").update(JSON.stringify([chat, thread])).digest("hex");

export function hermesGatewayAddress(address: string): string {
  const url = new URL(address);
  if (url.protocol !== "ws:" || !["127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.pathname !== "/api/ws" || url.search || url.hash || url.username || url.password)
    throw new Error("Hermes: ожидался локальный адрес штатного шлюза");
  return url.href;
}
export function hermesText(message: Json): string {
  if (typeof message.text === "string" && message.text) return message.text;
  if (typeof message.content === "string") return message.content;
  return Array.isArray(message.content)
    ? message.content.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("")
    : "";
}

export async function openHermesGateway(signal?: AbortSignal): Promise<WebSocket> {
  signal?.throwIfAborted();
  const { stdout } = await exec(join(homedir(), ".local/bin/hermes"), ["gateway", "attach", "--json"],
    { timeout:8000, maxBuffer:128 * 1024, signal });
  const connection = JSON.parse(stdout);
  return new WebSocket(hermesGatewayAddress(connection.url),connection.protocols);
}

const NATIVE_ACTION_LABELS: ReadonlyMap<string,string> = new Map([
  ["terminal","Выполняет команду в терминале"],
  ["execute_code","Выполняет скрипт"],
  ["process_manage","Управляет запущенным процессом"],
  ["read_file","Читает файл"],
  ["write_file","Записывает файл"],
  ["patch","Вносит правки в файл"],
  ["search_files","Ищет файлы или совпадения"],
  ["web_search","Ищет информацию в интернете"],
  ["web_extract","Читает содержимое веб-страницы"],
  ["browser_navigate","Открывает страницу в браузере"],
  ["browser_click","Нажимает элемент на странице"],
  ["browser_type","Вводит текст в браузере"],
  ["browser_exec","Работает со страницей в браузере"],
  ["skill_view","Читает инструкцию навыка"],
  ["skills_list","Смотрит список навыков"],
  ["skill_manage","Обновляет навыки"],
  ["memory","Работает с памятью"],
  ["session_search","Ищет в предыдущих разговорах"],
  ["delegate_task","Передаёт часть работы помощнику"],
  ["todo_list","Работает со списком шагов"],
  ["cronjob_manage","Управляет расписанием задач"],
  ["tool_search","Подбирает подходящий инструмент"],
  ["tool_describe","Уточняет возможности инструмента"],
  ["tool_call","Запускает выбранный инструмент"],
  ["send_message","Отправляет сообщение"],
  ["vision_analyze","Рассматривает изображение"],
  ["image_generate","Создаёт изображение"],
  ["text_to_speech","Озвучивает текст"],
]);
const PUBLIC_NATIVE_APPS: ReadonlyMap<string,string> = new Map([
  ["github","GitHub"], ["linear","Linear"], ["gmail","Gmail"],
  ["googlecalendar","Google Calendar"], ["googledocs","Google Docs"],
  ["googledrive","Google Drive"], ["todoist","Todoist"], ["notion","Notion"],
  ["slack","Slack"], ["discord","Discord"], ["figma","Figma"], ["jira","Jira"],
]);

/** The native label's text, action and preview can contain private arguments.
 * Select only static display names from a finite allowlist; never copy those
 * fields or treat the mechanical label as a sentence authored by the model. */
function nativeActionLabel(name: string, labels: unknown): string {
  const appOf = (toolName: unknown) => {
    if (typeof toolName !== "string") return undefined;
    const match = /^(?:connectors|mcp)__([a-z0-9]+)__[a-z0-9_]+$/i.exec(toolName);
    return match ? PUBLIC_NATIVE_APPS.get(match[1].toLowerCase()) : undefined;
  };
  const apps = new Set<string>();
  const directApp = appOf(name);
  if (directApp) apps.add(directApp);
  if (name === "tool_call" && Array.isArray(labels)) {
    for (const label of labels.slice(0, 20)) {
      if (label?.kind !== "connector" && label?.kind !== "mcp") continue;
      const app = appOf(label.name);
      if (app) apps.add(app);
    }
  }
  if (apps.size) {
    const names = [...apps].slice(0,3).join(", ");
    return "Работает через " + names + (apps.size > 3 ? " и другие интеграции" : "");
  }
  return NATIVE_ACTION_LABELS.get(name) ?? "Выполняет действие инструментом";
}

export type HermesToolProgress = { id:string; name:string; state:"running"|"done"|"error"; label:string; specific?:true };

/** Project just the public lifecycle. Never forward a command's args, stdout, or hidden reasoning. */
export function hermesToolProgress(event: unknown, data: Json): HermesToolProgress | null {
  const started = event === "tool.start" || event === "tool.started";
  const finished = event === "tool.complete" || event === "tool.completed" || event === "tool.failed";
  if (!started && !finished) return null;
  const id = data.tool_id ?? data.tool_call_id;
  const name = data.name ?? data.tool_name;
  if (typeof id !== "string" || !id || id.length > 200 ||
      typeof name !== "string" || !/^[\w.:-]{1,160}$/.test(name)) return null;
  const state = started ? "running" : (data.is_error === true || event === "tool.failed") ? "error" : "done";
  const commandLabel=name==="terminal"?externalCommandLabel(data.args):undefined;
  return {id,name,state,label:commandLabel??nativeActionLabel(name,data.labels),...(commandLabel?{specific:true}:{})};
}

/** Hermes' status-bar usage, not cumulative billing/turn counters. */
export type HermesContextUsage = { tokens:number; contextWindow:number; model:string|null; isEstimate:boolean };

export function hermesContextUsage(value: unknown): HermesContextUsage | null {
  if (!value || typeof value !== "object") return null;
  const usage = value as Record<string, unknown>;
  const tokens = usage.context_used, window = usage.context_max;
  if (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens <= 0 ||
      typeof window !== "number" || !Number.isSafeInteger(window) || window <= 0 || tokens > window) return null;
  return { tokens,contextWindow:window,
    model: typeof usage.model === "string" ? usage.model.trim().slice(0,160) || null : null,
    isEstimate: usage.context_estimated !== false,
  };
}

const HERMES_TURN_IDLE_MS = 120_000;
const HERMES_APPROVAL_MAX_WAIT_MS = 30 * 60_000;
export type HermesApprovalChoice = "once" | "deny" | "session" | "always";
export type HermesApproval = {
  promptId:string; generation:number; command:string; description:string;
  choices:HermesApprovalChoice[]; deadlineAt?:number; requiresDesktop:boolean;
};
export type HermesApprovalResponder = (choice:HermesApprovalChoice)=>Promise<"resolved"|"already_resolved">;
function nativeApproval(data:Json):HermesApproval|null {
  if(data.kind!=="approval" || typeof data.prompt_id!=="string" || !data.prompt_id ||
     data.prompt_id.length>200 || !Number.isSafeInteger(data.execution_generation))return null;
  const choices=(["once","deny","session","always"] as const).filter(c=>Array.isArray(data.choices)&&data.choices.includes(c));
  if(!choices.includes("once")||!choices.includes("deny"))return null;
  const command=typeof data.command==="string"?data.command:"";
  const description=typeof data.description==="string"?data.description:"";
  // A diff or oversized preview cannot be faithfully represented by a simple pill.
  const requiresDesktop=data.edit!==undefined || command.length+description.length>1200 || (!command&&!description);
  const deadlineAt=typeof data.deadline_at==="number"&&Number.isFinite(data.deadline_at)?data.deadline_at*1000:undefined;
  return {promptId:data.prompt_id,generation:data.execution_generation,command,description,choices,deadlineAt,requiresDesktop};
}


export async function nativeHermesTurn(options: {
  key: string; messageId: string; text: string; signal: AbortSignal;
  modelOverride?: {model:string;provider:string};
  onDelta: (delta: string) => void;
  onTool: (progress: HermesToolProgress) => void;
  onInterim: (text: string) => void;
  onApproval?: (request:HermesApproval, respond:HermesApprovalResponder) => (()=>void);
}, connect = openHermesGateway): Promise<{ sessionId: string; text: string; context?: HermesContextUsage }> {
  const ws = await connect(options.signal);
  let sessionId = "";
  let generation: number | undefined;
  let admitted = false;
  let stopReason: Error | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const toolStates = new Map<string,HermesToolProgress["state"]>();
  let admissionId: string | undefined;
  const approvals=new Map<string,{generation:number;close:()=>void;timer:ReturnType<typeof setTimeout>}>();
  const seenApprovals=new Set<string>();
  const earlyApprovals:Json[]=[];
  function settleApproval(id:string,gen:number) {
    const pending=approvals.get(id);
    if(!pending||pending.generation!==gen)return;
    approvals.delete(id);
    clearTimeout(pending.timer);
    pending.close();
    refreshIdleTimer();
  }
  function showApproval(data:Json) {
    const request=nativeApproval(data);
    if(!request || request.generation!==generation || seenApprovals.has(request.promptId) || !options.onApproval)return;
    const wait=Math.min(HERMES_APPROVAL_MAX_WAIT_MS,(request.deadlineAt??Date.now()+HERMES_APPROVAL_MAX_WAIT_MS)-Date.now());
    if(wait<=0)return;
    const {promptId,generation:gen}=request;
    seenApprovals.add(promptId);
    clearTimeout(idleTimer);
    const close=options.onApproval(request,async(choice)=>{
      if(stopReason||!approvals.has(promptId)||gen!==generation||!request.choices.includes(choice)||
         (request.requiresDesktop&&choice!=="deny"))throw new Error("Запрос Гермеса уже закрыт или требует Desktop");
      const result=await rpc("approval.respond",{session_id:sessionId,execution_generation:gen,prompt_id:promptId,choice});
      if(result.prompt_id!==promptId || !["resolved","already_resolved"].includes(result.status))throw new Error("Гермес не подтвердил решение");
      settleApproval(promptId,gen);
      return result.status;
    });
    const timer=setTimeout(()=>settleApproval(promptId,gen),wait);
    approvals.set(promptId,{generation:gen,close,timer});
  }
  let complete: Json | undefined;
  let seq = 0;
  let fail: (error: Error) => void = () => {};
  const waiters = new Map<number, (msg: Json) => void>();
  const rpc = (method: string, params: Json) => new Promise<Json>((resolve, reject) => {
    const id = ++seq;
    const timeout = setTimeout(() => { waiters.delete(id); reject(new Error("Hermes: шлюз не подтвердил " + method)); }, 12000);
    waiters.set(id, msg => {
      clearTimeout(timeout);
      if (msg.error) reject(new Error("Hermes: " + (msg.error.message ?? method)));
      else resolve(msg.result ?? {});
    });
    try { ws.send(JSON.stringify({ jsonrpc:"2.0", id, method, params })); }
    catch { clearTimeout(timeout); waiters.delete(id); reject(new Error("Hermes: шлюз отключён")); }
  });
  const settled = new Promise<Json>((resolve, reject) => {
    fail = reject;
    ws.addEventListener("error", () => fail(stopReason ?? new Error("Hermes: не удалось подключиться к штатному шлюзу")));
    ws.addEventListener("close", () => fail(stopReason ?? new Error("Hermes: связь со шлюзом потеряна; ход может ещё выполняться в Гермесе")));
    ws.addEventListener("message", wire => {
      let m: Json;
      try { m = JSON.parse(String(wire.data)); } catch { return; }
      if (typeof m.id === "number" && (m.result !== undefined || m.error)) {
        const done = waiters.get(m.id); waiters.delete(m.id); done?.(m); return;
      }
      const p = m.params;
      if (m.method !== "event" || !p || p.session_id !== sessionId) return;
      const data = p.payload ?? {};
      if (p.type === "session.info" && Number.isInteger(data.execution_generation)) generation = data.execution_generation;
      const eventAdmission=p.admission_id??data.admission_id;
      if (!admitted || stopReason || (admissionId && eventAdmission && eventAdmission !== admissionId)) return;
      if(p.type==="approval.request"){
        if(admissionId){try{showApproval(data);}catch{fail(new Error("Гермес: не удалось показать запрос разрешения"));}}
        else if(earlyApprovals.length<32)earlyApprovals.push({...data,admission_id:eventAdmission});
        return;
      }
      if(p.type==="approval.settled"){
        if(!admissionId){
          for(let i=earlyApprovals.length-1;i>=0;i--)if(earlyApprovals[i].prompt_id===data.prompt_id&&earlyApprovals[i].execution_generation===data.execution_generation)earlyApprovals.splice(i,1);
        }
        settleApproval(data.prompt_id,data.execution_generation);
        return;
      }
      if (p.type === "message.delta" && typeof data.text === "string" && data.text) {
        if (data.text.trim()) refreshIdleTimer();
        options.onDelta(data.text);
      }
      const tool = hermesToolProgress(p.type,data);
      if (tool) {
        if (toolStates.get(tool.id) !== tool.state) {
          toolStates.set(tool.id,tool.state);
          refreshIdleTimer();
        }
        options.onTool(tool);
      }
      if (p.type === "message.interim" && data.already_streamed === false && typeof data.text === "string" && data.text.trim()) {
        refreshIdleTimer();
        options.onInterim(data.text.slice(0,2000));
      }
      if (p.type === "message.complete") {
        complete = data;
        if (admissionId && (!data.admission_id || data.admission_id === admissionId)) resolve(data);
      }
    });
    ws.addEventListener("open", () => resolveOpen(), { once:true });
  });
  const handshake = setTimeout(() => fail(new Error("Hermes: шлюз не открыл соединение")), 5000);
  let resolveOpen!: () => void;
  const opened = new Promise<void>(resolve => { resolveOpen = resolve; });
  void settled.catch(() => {});
  function stop(reason: Error) {
    if (stopReason) return;
    stopReason = reason;
    clearTimeout(idleTimer);
    if (sessionId && Number.isInteger(generation) && ws.readyState === WebSocket.OPEN) {
      // Do not release the local turn before trying to interrupt the matching
      // gateway execution. The RPC has its own 12 s ceiling if the gateway is silent.
      void rpc("session.interrupt", { session_id: sessionId, execution_generation: generation })
        .catch(() => {}).finally(() => fail(reason));
    } else fail(reason);
  }
  function refreshIdleTimer() {
    if (!admissionId || stopReason || approvals.size) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => stop(Object.assign(
      new Error("Гермес не присылал прогресс 2 минуты. Ход закрыт по тайм-ауту."),
      { code: "HERMES_IDLE_TIMEOUT" },
    )), HERMES_TURN_IDLE_MS);
  }
  const onAbort = () => stop(new Error(sessionId ? "Ход Гермеса остановлен" : "Подключение к Гермесу отменено"));
  options.signal.addEventListener("abort", onAbort, { once:true });
  try {
    if (options.signal.aborted) onAbort();
    await Promise.race([opened, settled]);
    clearTimeout(handshake);
    const ollama = process.env.TASKFLOW_HERMES_PILOT_OLLAMA_MODEL;
    const create = await Promise.race([rpc("session.create", {
      request_id:options.key, source:"gui", title:"TaskFlow · Гермес " + options.key.slice(-12),
      ...(ollama ? { provider:"custom", base_url:"http://127.0.0.1:11434/v1", api_key:"ollama", model:ollama } : {}),
    }), settled]);
    if (typeof create.session_id !== "string" || !create.session_id) throw new Error("Hermes не вернул ID сессии");
    sessionId = create.session_id;
    const snapshot = await Promise.race([rpc("session.resume", { session_id:sessionId, ...(ollama ? { api_key:"ollama" } : {}) }), settled]);
    generation = snapshot.execution_generation;
    admitted = true;
    const receipt = await Promise.race([rpc("prompt.submit", {
      session_id:sessionId, submission_id:options.messageId, text:options.text,
      ...(options.modelOverride ? {model_override:options.modelOverride} : {}),
    }), settled]);
    admissionId = receipt.admission_id;
    if (!admissionId) throw new Error("Hermes не подтвердил приём сообщения");
    if (Number.isInteger(receipt.execution_generation)) generation = receipt.execution_generation;
    for(const data of earlyApprovals)if(!data.admission_id||data.admission_id===admissionId)showApproval(data);
    earlyApprovals.length=0;
    if (complete?.admission_id === admissionId) return finish(complete);
    if (receipt.status === "completed" || receipt.status === "complete") {
      const current = await rpc("session.resume", { session_id:sessionId });
      const messages = Array.isArray(current.messages) ? current.messages : [];
      const last = messages.at(-1);
      if (last?.role === "assistant") return finish(last);
      throw new Error("Hermes уже обработал это сообщение; результат не удалось восстановить");
    }
    refreshIdleTimer();
    return finish(await settled);
  } finally {
    clearTimeout(handshake);
    clearTimeout(idleTimer);
    for(const [id,pending] of approvals){clearTimeout(pending.timer);pending.close();approvals.delete(id);}
    options.signal.removeEventListener("abort", onAbort);
    ws.close();
    for (const [id, done] of waiters) { waiters.delete(id); done({ error:{ message:"соединение закрыто" } }); }
  }
  function finish(data: Json) {
    if (data.status && !["ok", "complete", "completed"].includes(data.status))
      throw new Error("Hermes завершил ход: " + data.status);
    const context = hermesContextUsage(data.usage);
    return { sessionId, text:hermesText(data), ...(context ? {context} : {}) };
  }
}
