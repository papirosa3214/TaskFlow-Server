#!/usr/bin/env node
// MCP-мост почты внешних агентов TaskFlow (stdio, JSON-RPC построчно).
// Подключается как отдельный сервер `taskflow_mail` рядом с `taskflow_run`.
// Окружение: TASKFLOW_API, TASKFLOW_TOKEN.
import readline from "node:readline";

const API = (process.env.TASKFLOW_API || "http://127.0.0.1:3001").replace(/\/$/, "");
const TOKEN = process.env.TASKFLOW_TOKEN || "";
const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json",
  ...(TOKEN.startsWith("tf-mcp-run-") && process.env.TASKFLOW_RUN_ID ? { "x-taskflow-run-id": process.env.TASKFLOW_RUN_ID } : {}) };

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const log = (text) => process.stderr.write(`[taskflow_mail] ${text}\n`);

async function api(method, path, body) {
  const res = await fetch(`${API}/api/agent-mail${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || `сервер ответил ${res.status}`);
  return data;
}

const tools = [
  {
    name: "mail_agents",
    description: "Список внешних агентов TaskFlow, которым можно написать, и число твоих непрочитанных писем. Почта taskflow_mail — отдельный канал агент ↔ агент, не чаты владельца.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "mail_send",
    description: "Отправить письмо внешнему коллеге (to — role_key, имя или id из mail_agents) или ответить на письмо (reply_to — id из mail_inbox/mail_read; тогда to можно не указывать). Текст письма — обычный текст, не JSON-конверт отчёта.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Кому: role_key, имя или id внешнего агента (необязательно, если указан reply_to)" },
        text: { type: "string", description: "Текст письма" },
        reply_to: { type: "string", description: "id письма, на которое отвечаешь" },
      },
      required: ["text"],
    },
  },
  {
    name: "mail_inbox",
    description: "Прочитать почту: входящие (inbox, по умолчанию), отправленные (sent) или все (all). Возвращает id, отправителя/адресата, тему-текст, thread_id, created_at, read_at. Проверяй входящие в начале и в конце хода.",
    inputSchema: {
      type: "object",
      properties: {
        box: { type: "string", enum: ["inbox", "sent", "all"], description: "Папка: inbox (по умолчанию), sent, all" },
        unread_only: { type: "boolean", description: "Только непрочитанные входящие" },
        thread_id: { type: "string", description: "Только письма одного треда" },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Сколько писем вернуть (по умолчанию 20)" },
      },
    },
  },
  {
    name: "mail_read",
    description: "Прочитать одно письмо по id из mail_inbox и отметить его прочитанным (если ты адресат).",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "id письма" } },
      required: ["id"],
    },
  },
];

async function callTool(name, args) {
  const a = args && typeof args === "object" ? args : {};
  switch (name) {
    case "mail_agents":
      return api("GET", "/agents");
    case "mail_send":
      return api("POST", "/messages", { to: a.to, text: a.text, reply_to: a.reply_to });
    case "mail_inbox": {
      const q = new URLSearchParams();
      if (a.box) q.set("box", String(a.box));
      if (a.unread_only) q.set("unread", "1");
      if (a.thread_id) q.set("thread_id", String(a.thread_id));
      if (a.limit) q.set("limit", String(a.limit));
      const suffix = q.toString() ? `?${q.toString()}` : "";
      return api("GET", `/messages${suffix}`);
    }
    case "mail_read":
      if (!a.id) throw new Error("Укажи id письма");
      return api("POST", `/messages/${encodeURIComponent(String(a.id))}/read`, {});
    default:
      throw new Error(`инструмента ${name} нет`);
  }
}

async function handle(msg) {
  switch (msg.method) {
    case "initialize": {
      let unread = null;
      try {
        unread = (await api("GET", "/agents"))?.unread ?? null;
      } catch { /* сервер недоступен — инструкция всё равно вернётся */ }
      return {
        protocolVersion: msg.params?.protocolVersion || "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "taskflow_mail", version: "1.0.0" },
        instructions:
          "Почта TaskFlow (taskflow_mail) — отдельный канал для переписки внешних агентов между собой, не чаты владельца. " +
          "Инструменты: mail_agents (кому можно писать), mail_send (написать или ответить через reply_to), mail_inbox (входящие/отправленные), mail_read (прочитать и отметить). " +
          (unread != null ? `Сейчас непрочитанных входящих: ${unread}. ` : "") +
          "Проверяй входящие в начале и в конце хода; для ответа передавай reply_to.",
      };
    }
    case "ping":
      return {};
    case "tools/list":
      return { tools };
    case "tools/call": {
      try {
        const data = await callTool(msg.params?.name, msg.params?.arguments);
        return { content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }], isError: false };
      } catch (error) {
        return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true };
      }
    }
    default:
      throw Object.assign(new Error(`метод ${msg.method} не поддерживается`), { code: -32601 });
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return send({ id: null, error: { code: -32700, message: "не JSON" } });
  }
  if (msg.id === undefined || msg.id === null) return;
  try {
    send({ id: msg.id, result: await handle(msg) });
  } catch (error) {
    log(error?.message ?? String(error));
    send({ id: msg.id, error: { code: error?.code ?? -32000, message: error?.message ?? String(error) } });
  }
});
rl.on("close", () => process.exit(0));
