// ACP-сервер TaskFlow (stdio, JSON-RPC). Любой клиент ACP запускает процесс.
// Чат роли — через HTTP API (не LAN-owner: auth.ts).
import { Readable, Writable } from "node:stream";
import crypto from "node:crypto";
import { agent, methods, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";

export type TaskflowAcpModel = {
  id: string;
  title: string;
  provider: string;
  modelID: string;
  contextWindow?: number;
  thinkingLevels?: string[];
};

export type TaskflowAcpBridge = {
  openSession(): Promise<string>;
  prompt(sessionId: string, text: string, signal: AbortSignal): Promise<string>;
  cancel(sessionId: string): Promise<void>;
  models(): Promise<{ current: string | null; models: TaskflowAcpModel[] }>;
  setModel(model: string): Promise<void>;
};

export function createTaskflowAcpApp(bridge: TaskflowAcpBridge) {
  const cancels = new Map<string, () => void>();
  const parseParams = <T>(params: unknown): T => (params && typeof params === "object" ? params : {}) as T;

  return agent({ name: "taskflow" })
    .onRequest(methods.agent.initialize, async () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: { loadSession: false },
      agentInfo: { name: "taskflow", version: "0.2.0" },
      authMethods: [],
    }))
    .onRequest("model/list", parseParams, async () => {
      const catalog = await bridge.models();
      return {
        data: catalog.models.map((model) => ({
          model: model.id,
          displayName: `${model.provider}/${model.title}`,
          description: `TaskFlow · ${model.provider}`,
          reasoningEffortConfigurable: false,
        })),
      };
    })
    .onRequest("session/set_model", parseParams<{ sessionId?: unknown; modelId?: unknown }>, async ({ params }) => {
      if (params.sessionId !== "chat-secretary" || typeof params.modelId !== "string" || !params.modelId.trim()) {
        throw new Error("Неизвестная модель TaskFlow");
      }
      const catalog = await bridge.models();
      const wanted = params.modelId.trim();
      if (!catalog.models.some((model) => model.id === wanted)) throw new Error("Модель TaskFlow не найдена");
      await bridge.setModel(wanted);
      const updated = await bridge.models();
      return { models: {
        currentModelId: updated.current ?? wanted,
        availableModels: updated.models.map((model) => ({
          modelId: model.id,
          name: `${model.provider}/${model.title}`,
          description: `TaskFlow · ${model.provider}`,
          _meta: { supportsReasoningEffort: false },
        })),
      } };
    })
    .onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
      if (params.configId !== "model" || typeof params.value !== "string") {
        throw new Error("Неизвестная настройка сессии TaskFlow");
      }
      await bridge.setModel(params.value);
      const catalog = await bridge.models();
      return { configOptions: [{
        id: "model", name: "Модель", category: "model", type: "select",
        currentValue: catalog.current ?? params.value,
        options: catalog.models.map((model) => ({ value: model.id, name: `${model.provider}/${model.title}` })),
      }] };
    })
    .onRequest(methods.agent.session.new, async () => {
      const sessionId = await bridge.openSession();
      const catalog = await bridge.models();
      return {
        sessionId,
        configOptions: [],
        models: {
          currentModelId: catalog.current ?? catalog.models[0]?.id ?? "default",
          availableModels: catalog.models.map((model) => ({
            modelId: model.id,
            name: `${model.provider}/${model.title}`,
            description: `TaskFlow · ${model.provider}`,
            _meta: { supportsReasoningEffort: false },
          })),
        },
      };
    })
    .onNotification(methods.agent.session.cancel, async ({ params }) => {
      // Abort the local reader immediately. A slow/failed DELETE must not keep
      // the ACP prompt alive; the server-side DELETE still runs independently.
      cancels.get(params.sessionId)?.();
      try {
        await bridge.cancel(params.sessionId);
      } catch (error) {
        console.warn("[taskflow-acp] отмена turn не подтверждена:", error instanceof Error ? error.message : error);
      }
    })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const text = params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("").trim();
      const sessionId = params.sessionId;
      const update = (u: object) =>
        client.notify(methods.client.session.update, { sessionId, update: u });
      const ac = new AbortController();
      cancels.set(sessionId, () => ac.abort());
      try {
        const answer = await bridge.prompt(sessionId, text, ac.signal);
        await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } });
        return { stopReason: ac.signal.aborted ? "cancelled" : "end_turn" };
      } catch (error) {
        if (ac.signal.aborted) return { stopReason: "cancelled" };
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[taskflow-acp] prompt failed: ${message}`);
        return { stopReason: "refusal" };
      } finally {
        cancels.delete(sessionId);
      }
    });
}

export function connectTaskflowAcpStdio(bridge: TaskflowAcpBridge): void {
  createTaskflowAcpApp(bridge).connect(
    ndJsonStream(
      Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
      Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
    ),
  );
}

function authHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

async function readJson(res: Response): Promise<any> {
  const raw = await res.text();
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`TaskFlow ${res.status}: ${raw.slice(0, 200)}`);
  }
}

function isRoleAuthor(fromUserId: string | undefined): boolean {
  return fromUserId === "u-secretary" || Boolean(fromUserId?.startsWith("role_"));
}

type AcpTurnEvent = {
  seq?: number;
  type?: string;
  event?: string;
  text?: string;
  status?: string;
  error?: string;
};

function eventName(event: AcpTurnEvent): string {
  return String(event.event ?? event.type ?? "");
}

function parseSseBlock(block: string): AcpTurnEvent | null {
  const data = block.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
  if (!data || data === "[DONE]") return null;
  try { return JSON.parse(data) as AcpTurnEvent; } catch { return null; }
}

/** One ACP turn is one server-owned delivery. SSE keeps the existing live seq contract. */
async function consumeTurnEvents(res: Response, opts: {
  signal: AbortSignal;
  since: number;
  onText(text: string): void;
  timeoutMs: number;
  sleep(ms: number): Promise<void>;
}): Promise<{ text: string; status: string; seq: number }> {
  if (!res.ok || !res.body) {
    const raw = await res.text();
    throw Object.assign(new Error(`TaskFlow ${res.status}: ${raw.slice(0, 200)}`), {
      code: "TASKFLOW_HTTP",
      status: res.status,
    });
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let seq = opts.since;
  let text = "";
  let terminal: { text: string; status: string; seq: number } | null = null;
  let pendingRead: ReturnType<typeof reader.read> | undefined;
  let readerDone = false;
  let lastActivity = Date.now();
  while (!terminal && !opts.signal.aborted) {
    if (Date.now() - lastActivity > opts.timeoutMs) break;
    if (readerDone) break;
    const read = pendingRead ?? reader.read();
    pendingRead = read;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const idle = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), 250);
      timer.unref?.();
    });
    let next: Awaited<ReturnType<typeof reader.read>> | null;
    try {
      next = await Promise.race([read, idle]);
    } catch (error) {
      if (opts.signal.aborted) throw Object.assign(new Error("cancelled"), { code: "ABORT_ERR" });
      console.warn("[taskflow-acp] SSE read interrupted:", error instanceof Error ? error.message : error);
      break;
    } finally {
      if (timer) clearTimeout(timer);
    }
    // Keep the same pending read across idle polls; otherwise later chunks are
    // consumed by promises whose Promise.race has already settled.
    if (!next) continue;
    pendingRead = undefined;
    readerDone = next.done;
    if (next.done) break;
    lastActivity = Date.now();
    buffer += decoder.decode(next.value, { stream: true });
    let boundary = buffer.search(/\r?\n\r?\n/);
    while (boundary >= 0) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, "");
      const event = parseSseBlock(block);
      const eventSeq = Number(event?.seq ?? seq + 1);
      const name = eventName(event ?? {});
      const isTerminal = ["end", "cancelled", "failed", "done"].includes(name);
      if (event && (eventSeq > seq || (isTerminal && eventSeq === seq))) {
        seq = Math.max(seq, eventSeq);
        if (typeof event.text === "string" && (name === "live_text" || name === "patch")) {
          text += event.text;
          opts.onText(event.text);
        }
        if (isTerminal) {
          terminal = { text: typeof event.text === "string" ? event.text : text, status: String(event.status ?? name), seq };
        }
      }
      boundary = buffer.search(/\r?\n\r?\n/);
    }
  }
  if (opts.signal.aborted) throw Object.assign(new Error("cancelled"), { code: "ABORT_ERR" });
  if (!terminal) return { text, status: "interrupted", seq };
  return terminal;
}

export function createHttpBridge(opts: {
  baseUrl: string;
  token: string;
  roleId: string;
  runtimeToken?: string;
  chatId?: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}): TaskflowAcpBridge {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const base = opts.baseUrl.replace(/\/$/, "");
  const activeTurns = new Map<string, string>();
  const pendingTurns = new Map<string, { cancelled: boolean }>();

  const ok = async (res: Response) => {
    const body = await readJson(res);
    if (!res.ok) {
      throw Object.assign(new Error(body.error || `TaskFlow ${res.status}`), { status: res.status });
    }
    return body;
  };
  const runtimeToken = opts.runtimeToken?.trim() || undefined;
  const call = async (path: string, init: RequestInit, token = opts.token) =>
    ok(await fetchImpl(`${base}${path}`, {
      ...init,
      headers: { ...authHeaders(token), ...(init.headers ?? {}) },
    }));

  return {
    async openSession() {
      // Owner turns have one fixed server-side room. Never let environment or
      // client input redirect the ACP session to another chat.
      return "chat-secretary";
    },
    async models() {
      const body = await call("/api/roles/secretary/models", { method: "GET" });
      return {
        current: typeof body.current === "string" ? body.current : null,
        models: Array.isArray(body.models) ? body.models.filter((model: any) =>
          typeof model?.id === "string" && typeof model?.title === "string" && typeof model?.provider === "string"
        ) : [],
      };
    },
    async setModel(model) {
      if (!runtimeToken) throw new Error("Для TaskFlow нужен токен со scope runtime:auth");
      const value = String(model ?? "").trim();
      if (!value) throw new Error("Модель TaskFlow не указана");
      await call("/api/runtime/routing/secretary", {
        method: "PUT",
        body: JSON.stringify({ primary: value }),
      }, runtimeToken);
    },
    async prompt(sessionId, text, signal) {
      if (sessionId !== "chat-secretary") throw new Error("Чат не найден");
      if (!text.trim()) throw new Error("Пустое сообщение TaskFlow");
      if (!runtimeToken) throw new Error("Для TaskFlow нужен токен со scope runtime:auth");
      const clientMessageId = crypto.randomUUID();
      const pending = { cancelled: false };
      pendingTurns.set(sessionId, pending);
      let created: any;
      try {
        created = await call("/api/acp/taskflow/turns", {
          method: "POST",
          body: JSON.stringify({ prompt: text, client_message_id: clientMessageId }),
        }, runtimeToken);
      } finally {
        pendingTurns.delete(sessionId);
      }
      const turnId = String(created.id ?? "");
      if (!turnId) throw new Error("TaskFlow не создал turn");
      const turnChatId = String(created.chat_id ?? "");
      if (!turnChatId || turnChatId !== sessionId) {
        throw new Error("TaskFlow вернул turn другого чата");
      }
      activeTurns.set(sessionId, turnId);
      if (signal.aborted || pending.cancelled) {
        await call(`/api/acp/taskflow/turns/${encodeURIComponent(turnId)}`, { method: "DELETE" }, runtimeToken);
        activeTurns.delete(sessionId);
        throw Object.assign(new Error("cancelled"), { code: "ABORT_ERR" });
      }
      let seq = Number(created.seq) || 0;
      const eventsPath = typeof created.events_url === "string" && created.events_url.startsWith("/api/acp/taskflow/turns/")
        ? created.events_url
        : `/api/acp/taskflow/turns/${encodeURIComponent(turnId)}/events`;
      try {
        for (;;) {
          const query = seq > 0 ? `?since=${seq}` : "";
          const res = await fetchImpl(`${base}${eventsPath}${query}`, {
            headers: {
              ...authHeaders(runtimeToken),
              Accept: "text/event-stream",
              ...(seq > 0 ? { "Last-Event-ID": String(seq) } : {}),
            },
            signal,
          });
          const terminal = await consumeTurnEvents(res, {
            signal, since: seq, onText: () => {}, timeoutMs, sleep,
          });
          if (terminal.status === "interrupted") {
            seq = terminal.seq;
            continue;
          }
          const status = terminal.status === "completed" ? "end_turn" : terminal.status;
          if (status === "end_turn") return terminal.text;
          if (["failed", "error"].includes(status)) throw new Error(terminal.text || "TaskFlow: ход завершился ошибкой");
          if (["cancelled", "superseded"].includes(status))
            throw Object.assign(new Error("cancelled"), { code: "ABORT_ERR" });
          throw new Error(`TaskFlow: неизвестный статус хода ${status}`);
        }
      } finally {
        activeTurns.delete(sessionId);
      }
    },
    async cancel(sessionId) {
      const turnId = activeTurns.get(sessionId);
      if (turnId) {
        await call(`/api/acp/taskflow/turns/${encodeURIComponent(turnId)}`, { method: "DELETE" }, runtimeToken);
        return;
      }
      // The cancel notification can arrive while POST is still in flight.
      // prompt() checks this marker after it learns the durable turn id.
      if (pendingTurns.has(sessionId)) pendingTurns.get(sessionId)!.cancelled = true;
    },
  };
}

export function bridgeFromEnv(env: NodeJS.ProcessEnv = process.env): TaskflowAcpBridge {
  const token = (env.TASKFLOW_TOKEN || env.TASKFLOW_AGENT_TOKEN || "").trim();
  const baseUrl = (env.TASKFLOW_URL || "http://127.0.0.1:3001").trim();
  const roleId = (env.TASKFLOW_ROLE_ID || "u-secretary").trim();
  const chatId = (env.TASKFLOW_CHAT_ID || "").trim();
  if (!token) {
    return {
      async openSession() {
        return "taskflow-unconfigured";
      },
      async prompt() {
        return "Нет TASKFLOW_TOKEN. Задай api_token в TASKFLOW_TOKEN (не LAN-вход владельца). Для ACP prompt также нужен TASKFLOW_RUNTIME_TOKEN со scope runtime:auth. Сервер: TASKFLOW_URL, роль: TASKFLOW_ROLE_ID.";
      },
      async cancel() {},
      async models() { return { current: null, models: [] }; },
      async setModel() { throw new Error("Нет TASKFLOW_TOKEN: модель TaskFlow не выбрана"); },
    };
  }
  const runtimeToken = (env.TASKFLOW_RUNTIME_TOKEN || env.TASKFLOW_RUNTIME_AUTH_TOKEN || "").trim();
  return createHttpBridge({ baseUrl, token, runtimeToken: runtimeToken || undefined, roleId, chatId: chatId || undefined });
}
