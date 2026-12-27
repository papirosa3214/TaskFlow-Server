// Планготатор (Plannotator Inbox): треды планготатора, которые ждут ответа
// владельца. Читаются из локального HTTP-API планготатора (тот же хост).
// Список входящих содержит превью; полный текст и ручной ответ идут через отдельный API владельца.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { OwnerInboxTicket } from "./ownerInbox.js";
import { clipByWord } from "./ownerInbox.js";

// Inbox сам пишет свой текущий порт в inbox.json и предупреждает: порт может
// смениться после перезапуска Inbox — читать файл заново. Поэтому порт не
// зашит в константу: без файла остаётся прежний 45703 для совместимости.
const DEFAULT_PORT = 45703;
const TIMEOUT_MS = 1500;
const CACHE_TTL_MS = 60_000;

interface InboxState {
    port?: unknown;
    tailscale?: { url?: unknown } | null;
}

/** Файл состояния Inbox: явный env → каталог данных Plannotator → прежний путь systemd-юнита. */
function inboxStateFile(): string | null {
    const explicit = process.env.PLANNOTATOR_INBOX_STATE_FILE?.trim();
    if (explicit) return explicit;
    const home = homedir();
    const dirs = [
        process.env.PLANNOTATOR_DATA_DIR?.trim(),
        join(home, ".plannotator"),
        join(home, ".local", "share", "plannotator"),
    ].filter((d): d is string => Boolean(d && d.trim()));
    for (const dir of dirs) {
        const file = join(dir, "inbox", "inbox.json");
        try {
            readFileSync(file);
            return file;
        } catch { /* следующий кандидат */ }
    }
    return null;
}

function readInboxState(): InboxState | null {
    const file = inboxStateFile();
    if (!file) return null;
    try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
        return parsed && typeof parsed === "object" ? parsed as InboxState : null;
    } catch { return null; }
}

/** Порт Inbox из его файла состояния; при отсутствии/мусоре — прежний 45703. */
function inboxPort(): number {
    const port = Number(readInboxState()?.port);
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_PORT;
}

function inboxThreadsUrl(): string {
    return `http://127.0.0.1:${inboxPort()}/api/inbox/threads`;
}

function httpsBase(value: unknown): URL | null {
    if (typeof value !== "string") return null;
    const raw = value.trim();
    if (!raw) return null;
    try {
        const candidate = new URL(raw);
        if (candidate.protocol === "https:" && !candidate.username && !candidate.password) return candidate;
    } catch { /* невалидный адрес — берём следующий источник */ }
    return null;
}

let cache: { at: number; tickets: OwnerInboxTicket[] } | null = null;
let lastWarn = 0;

interface PlannotatorThread {
    thread_id: string;
    project_id?: string;
    project?: { id?: string; name?: string } | null;
    subject?: string | null;
    thread_name?: string | null;
    author?: { kind?: string; host?: string; name?: string } | null;
    created_at?: string | null;
    last_at?: string | null;
    waiting_since?: string | null;
    latest_preview?: string | null;
    questions?: { prompt?: string | null } | null;
}

interface PlannotatorSection {
    id: string;
    threads?: PlannotatorThread[];
}

interface PlannotatorResponse {
    sections?: PlannotatorSection[];
}

/** The owner can open Plannotator even when its pending-message list is empty. */
export function plannotatorWebURL(): string | null {
    const configured = process.env.PLANNOTATOR_INBOX_WEB_URL?.trim();
    let base = httpsBase(configured) ?? httpsBase(readInboxState()?.tailscale?.url);
    if (!base) {
        try {
            const legacy = new URL(process.env.PLANNOTATOR_LEGACY_WEB_BASE || "http://127.0.0.1:45704/");
            if (!["http:", "https:"].includes(legacy.protocol) || legacy.username || legacy.password ||
                ["localhost", "127.0.0.1", "[::1]"].includes(legacy.hostname)) return null;
            base = legacy;
        } catch { return null; }
    }
    base.hash = "";
    return base.toString();
}

function buildLink(projectId: string | undefined, threadId: string): string | null {
    const original = plannotatorWebURL();
    if (!original) return null;
    const params = new URLSearchParams();
    if (projectId) params.set("project", projectId);
    params.set("thread", threadId);
    const base = new URL(original);
    base.hash = params.toString();
    return base.toString();
}

function threadToTicket(t: PlannotatorThread): OwnerInboxTicket | null {
    if (!t.thread_id) return null;
    const projectId = t.project_id || t.project?.id;
    const projectName = t.project?.name || null;
    const title = (t.subject || t.thread_name || "").trim() || "Письмо Plannotator";
    const bodySource = (t.latest_preview || t.questions?.prompt || "").trim();
    const body = bodySource ? clipByWord(bodySource, 250) : "";
    const created_at = t.last_at || t.waiting_since || t.created_at || new Date().toISOString();
    return {
        id: "plannotator:" + t.thread_id,
        kind: "thread",
        title,
        body,
        role: t.author?.name || null,
        role_id: null,
        task_id: null,
        chat_id: null,
        context_title: projectName,
        project: projectName,
        created_at,
        link: buildLink(projectId, t.thread_id),
    };
}

export async function plannotatorTickets(): Promise<OwnerInboxTicket[]> {
    if (!cache || Date.now() - cache.at > CACHE_TTL_MS) {
        // fetch
        let tickets: OwnerInboxTicket[] = [];
        try {
            const res = await fetch(inboxThreadsUrl(), { signal: AbortSignal.timeout(TIMEOUT_MS) });
            if (!res.ok) throw new Error("http " + res.status);
            const data = (await res.json()) as PlannotatorResponse;
            const allowed = new Set(["waiting", "holding", "new"]);
            const threads: PlannotatorThread[] = [];
            for (const s of data.sections || []) {
                if (!allowed.has(s.id)) continue;
                for (const th of s.threads || []) threads.push(th);
            }
            tickets = threads.map(threadToTicket).filter((x): x is OwnerInboxTicket => x !== null);
        } catch (e) {
            const now = Date.now();
            if (now - lastWarn > 60_000) {
                lastWarn = now;
                console.warn("[plannotator] недоступен:", (e as Error)?.message || e);
            }
            tickets = [];
        }
        cache = { at: Date.now(), tickets };
    }
    return cache.tickets;
}

// Сброс кэша для тестов: модуль держит кэш на 60 секунд.
export function resetPlannotatorCacheForTests(): void {
    cache = null;
    lastWarn = 0;
}

const inboxId = /^[A-Za-z0-9_]{1,120}$/;
const replyRequestId = /^[a-f0-9-]{36}$/i;
const detailTimeout = 5_000;
const maxWordsLength = 12_000;
type MessageWire = {
    id?: string;
    body?: string | null;
    author?: {kind?: string; name?: string | null; session?: string | null};
    created_at?: string | null;
    scheduled_change?: unknown;
    handoff?: unknown;
    took_over?: boolean;
    removed?: unknown[];
    taken_back_at?: string | null;
};
type ThreadWire = {serverSession?: string; thread?: {
    thread_id?: string; subject?: string | null; thread_name?: string | null;
    project?: {name?: string | null}; messages?: MessageWire[];
}};

export class PlannotatorMailError extends Error {
    constructor(readonly status: number, message: string) { super(message); }
}

function plainMessage(message: MessageWire) {
    if (!message?.id || !inboxId.test(message.id)) return null;
    const owner = message.author?.kind === "person";
    return {
        id: message.id,
        body: typeof message.body === "string" ? message.body : "",
        author: owner ? "Вы" : (message.author?.name?.trim() || (message.author?.kind === "agent" ? "Агент" : "Plannotator")),
        from_owner: owner,
        created_at: message.created_at ?? null,
    };
}

function requiresOriginal(message: MessageWire): boolean {
    // Official permission sessions can only be answered in the Inbox window or
    // through Plannotator's paired-device door. Never proxy a privileged action.
    return Boolean(message.author?.session?.startsWith("perm:") || message.scheduled_change);
}

// A single destination is sufficient for a native text box. Threads with
// explicit handoffs or several agents keep the original recipient picker.
function plainReplyTarget(messages: MessageWire[], id?: string): MessageWire | null {
    if (messages.some(m => m?.handoff || m?.took_over || m?.removed?.length)) return null;
    const agents = messages.filter(m => m?.author?.kind === "agent" && !m.taken_back_at);
    if (new Set(agents.map(m => m.author?.session).filter(Boolean)).size > 1) return null;
    const target = id ? agents.find(message => message.id === id) : agents.at(-1);
    return target?.id && inboxId.test(target.id) && target.author?.session &&
        !requiresOriginal(target) ? target : null;
}

async function plannotatorRequest(path: string, init?: RequestInit): Promise<Response> {
    try {
        return await fetch(new URL(path, inboxThreadsUrl()).toString(), {
            ...init, redirect: "error", signal: AbortSignal.timeout(detailTimeout),
        });
    } catch { throw new PlannotatorMailError(502, "Plannotator недоступен. Попробуйте ещё раз."); }
}

async function readPlannotatorThread(threadId: string) {
    if (!inboxId.test(threadId)) throw new PlannotatorMailError(400, "Неверный номер письма.");
    const response = await plannotatorRequest("/api/inbox/threads/" + threadId, {method: "GET"});
    if (response.status === 404) throw new PlannotatorMailError(404, "Письмо больше недоступно в Plannotator.");
    if (!response.ok) throw new PlannotatorMailError(502, "Не удалось открыть письмо Plannotator.");
    const payload = await response.json().catch(() => null) as ThreadWire | null;
    if (!payload?.thread || payload.thread.thread_id !== threadId || !Array.isArray(payload.thread.messages))
        throw new PlannotatorMailError(502, "Plannotator вернул неполное письмо.");
    return {thread: payload.thread, messages: payload.thread.messages, session: payload.serverSession};
}

export async function plannotatorMail(threadId: string) {
    const {thread, messages} = await readPlannotatorThread(threadId);
    const latest = plainReplyTarget(messages);
    return {
        id: threadId, title: thread.subject?.trim() || thread.thread_name?.trim() || "Письмо Plannotator",
        project: thread.project?.name ?? null,
        messages: messages.map(plainMessage).filter(message => message !== null),
        reply_to: latest?.id ?? null,
    };
}

export async function replyToPlannotatorMail(threadId: string, input: unknown) {
    const value = input as Record<string, unknown> | null;
    const {message_id: id, body, request_id: key} = value ?? {};
    if (!value || Object.keys(value).some(k => !["message_id","body","request_id"].includes(k)) ||
        typeof id !== "string" || !inboxId.test(id) || typeof body !== "string" || !body.trim() ||
        body.length > maxWordsLength || typeof key !== "string" || !replyRequestId.test(key))
        throw new PlannotatorMailError(400, "Нужен текст ответа длиной до 12 000 символов.");
    const {messages, session} = await readPlannotatorThread(threadId);
    const target = plainReplyTarget(messages, id);
    if (!target || !session)
        throw new PlannotatorMailError(409, "Ответ на это письмо доступен в оригинальном Plannotator.");
    const response = await plannotatorRequest("/api/inbox/messages/" + id + "/reply", {
        method: "POST", headers: {"content-type": "application/json"},
        body: JSON.stringify({words: body, questions: [], idempotency_key: key, serverSession: session}),
    });
    if (response.status >= 400 && response.status < 500)
        throw new PlannotatorMailError(409, "Plannotator не принял ответ. Откройте оригинал письма, чтобы проверить, что требуется.");
    if (!response.ok) throw new PlannotatorMailError(502, "Отправка не подтверждена. Можно повторить тот же ответ.");
    const result = await response.json().catch(() => null) as {reply?: MessageWire; replayed?: boolean} | null;
    const message = result?.reply && plainMessage(result.reply);
    if (!message || !message.from_owner)
        throw new PlannotatorMailError(502, "Отправка не подтверждена. Можно повторить тот же ответ.");
    cache = null;
    return {message, replayed: result?.replayed === true};
}
