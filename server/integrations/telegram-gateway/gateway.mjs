#!/usr/bin/env node
// Telegram gateway @ckor22_bot ↔ TaskFlow. Только Bot API и loopback integration
// API: owner JWT и БД не используются (инвариант плана note://a2475482).
//
// Транспорт доставки выбирается по `payload.method` (этап 0). Неизвестный метод
// помечается `abandoned` с логом, а не роняет цикл. Живой поток идёт черновиком
// `sendMessageDraft` с безусловным откатом на правку `editMessageText` (этап 4).
import fs from "node:fs/promises";
import path from "node:path";
import { formatTelegramText, stripHtml } from "./format.mjs";

const botId = required("TASKFLOW_TELEGRAM_BOT_ID");
const api = (process.env.TASKFLOW_API_URL || "http://127.0.0.1:3001").replace(/\/+$/, "");
// Токен и секрет интеграции живут ТОЛЬКО в хранилище .110 (схема нескольких
// ботов): шлюз забирает их у сервера по loopback, держит в памяти процесса и
// никогда не пишет в журнал. Env остаётся откатом для старого режима: пока
// сервер не обновлён, оба значения берутся из окружения, как раньше.
let token = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
let secret = String(process.env.TASKFLOW_TELEGRAM_INTEGRATION_SECRET || "").trim();
let allowedUser = Number(process.env.TASKFLOW_TELEGRAM_OWNER_USER_ID || 0) || 0;
let allowedChat = Number(process.env.TASKFLOW_TELEGRAM_OWNER_CHAT_ID || 0) || 0;
// Собственный бот в заголовке: сервер по нему выбирает секрет и очередь.
const botHeader = { "x-taskflow-bot-id": botId };
const statePath = process.env.TELEGRAM_GATEWAY_STATE || path.join(process.env.HOME || process.cwd(), ".local", "state", "taskflow-telegram-gateway", String(botId), "state.json");
const statusPath = process.env.TELEGRAM_GATEWAY_STATUS || path.join(path.dirname(statePath), "status-bubbles.json");
const commandsPath = path.join(path.dirname(statePath), "commands-cache.json");
// База Bot API переопределяема только для живой проверки транспорта на .110
// (локальная заглушка); в бою значение не задано.
const tgBase = (process.env.TELEGRAM_API_BASE || "https://api.telegram.org").replace(/\/+$/, "");
const tg = () => `${tgBase}/bot${token}`;
const maxBytes = 15 * 1024 * 1024;
const STATUS_TEXT_MAX = 4096;
const ALLOWED_UPDATES = ["message", "callback_query", "inline_query"];
/** Реакции выключены по умолчанию (как `telegram.reactions` у Hermes). */
const reactionsEnabled = ["1", "on", "true", "yes"].includes(String(process.env.TASKFLOW_TELEGRAM_REACTIONS || "").trim().toLowerCase());
/** `auto` — черновик с откатом на правку; `off` — потока нет. */
const streamMode = (() => {
  const value = String(process.env.TASKFLOW_TELEGRAM_STREAM || "").trim().toLowerCase();
  return ["auto", "draft", "edit", "off"].includes(value) ? value : "auto";
})();
/** Rich-сообщения: выключатель остаётся и здесь, а не только на сервере —
 *  если метод недоступен аккаунту, доставка падает обратно в прежний текст. */
const richEnabled = !["0", "off", "false", "no"].includes(String(process.env.TASKFLOW_TELEGRAM_RICH || "").trim().toLowerCase());
/** Пауза между частями одного ответа, мс (диапазон 300–500 из плана этапа 5). */
const PART_PAUSE_MS = 400;
/** Топики как рабочие пространства (этап 7). Выключено — прежнее поведение. */
const topicsEnabled = ["1", "on", "true", "yes"].includes(String(process.env.TASKFLOW_TELEGRAM_TOPICS || "").trim().toLowerCase());
/** Параллельность между топиками: не больше 8 разных ключей беседы сразу. */
const CONVERSATION_LIMIT = 8;
let draftSupported = streamMode === "draft" ? true : streamMode === "auto" ? null : false;
let stopped = false;
let offset = 0;

function required(name) { const value = String(process.env[name] || "").trim(); if (!value) throw new Error(`${name} is required`); return value; }
// Журнал и пауза объявлены ДО первой загрузки настроек: loadCredentials()
// пишет в журнал, а `const` в TDZ — это падение шлюза на старте, а не запись.
const log = (event, data = {}) => console.log(JSON.stringify({ event, ...data, at: new Date().toISOString() }));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/**
 * Токен и секрет — из хранилища .110, а не из файла настроек (схема
 * нескольких ботов). Юнит несёт только ИМЕНА ключей; значения шлюз читает
 * `vault-get.py --raw` при старте и держит в памяти процесса. Порядок:
 * хранилище → окружение (прежний режим и откат) → сервер по loopback
 * (если есть загрузочный секрет `TASKFLOW_TELEGRAM_BOOTSTRAP_SECRET`).
 * Значения никогда не пишутся в журнал.
 */
async function readVaultKey(key) {
  const script = String(process.env.TASKFLOW_VAULT_GET || `${process.env.HOME || ""}/.claude/vault-get.py`);
  const { spawn } = await import("node:child_process");
  try { await fs.access(script); } catch { return null; }
  return await new Promise((resolve) => {
    const child = spawn("python3", [script, "--raw", key], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code === 0 ? out.trim() || null : null));
  });
}

async function loadCredentials() {
  const tokenKey = String(process.env.TASKFLOW_TELEGRAM_TOKEN_KEY || `TASKFLOW_TG_BOT_${botId}_TOKEN`);
  const secretKey = String(process.env.TASKFLOW_TELEGRAM_SECRET_KEY || `TASKFLOW_TG_BOT_${botId}_SECRET`);
  const fromVaultToken = await readVaultKey(tokenKey);
  const fromVaultSecret = await readVaultKey(secretKey);
  if (fromVaultToken) token = fromVaultToken;
  if (fromVaultSecret) secret = fromVaultSecret;
  if (token && secret) { log("credentials_ready", { source: "vault" }); return; }
  const bootstrap = String(process.env.TASKFLOW_TELEGRAM_BOOTSTRAP_SECRET || "").trim();
  if (!bootstrap) { log("credentials_missing", { keys: [tokenKey, secretKey] }); return; }
  try {
    const response = await fetch(`${api}/api/integrations/telegram/credentials`, { headers: { "x-taskflow-bot-id": botId, "x-taskflow-integration-secret": bootstrap }, signal: AbortSignal.timeout(20_000) });
    if (!response.ok) { log("credentials_failed", { status: response.status }); return; }
    const data = await response.json();
    if (data.token) token = String(data.token);
    if (data.secret) secret = String(data.secret);
    if (Number(data.owner_user_id || 0)) allowedUser = Number(data.owner_user_id);
    if (Number(data.owner_chat_id || 0)) allowedChat = Number(data.owner_chat_id);
    log("credentials_ready", { source: "server" });
  } catch (error) { log("credentials_failed", { error: String(error.message || error) }); }
}

await loadCredentials();
/**
 * Токен обязан принадлежать ЭТОМУ боту: юнит берёт EnvironmentFile, где лежит
 * токен прежнего бота, поэтому без сверки второй бот мог бы говорить от имени
 * первого. Сверка — один `getMe` на старте, значения в журнал не попадают.
 */
async function verifyBotIdentity() {
  if (!token) return;
  try {
    const me = await telegram("getMe", {});
    if (Number(me?.id) !== Number(botId)) {
      log("credentials_mismatch", { token_bot: Number(me?.id) || null, expected_bot: Number(botId) || null });
      process.exit(1);
    }
    log("identity_ok", { bot_id: Number(me.id) });
  } catch (error) {
    // Сеть недоступна — это не повод не подниматься: первый же getUpdates
    // покажет настоящую причину, а цикл продолжит попытки.
    log("identity_unchecked", { error: String(error?.message || error).slice(0, 200) });
  }
}
await verifyBotIdentity();
offset = await loadOffset();
async function loadOffset() { try { return Number(JSON.parse(await fs.readFile(statePath, "utf8")).offset || 0); } catch { return 0; } }
async function saveOffset(value) { await fs.mkdir(path.dirname(statePath), { recursive: true }); const tmp = `${statePath}.tmp`; await fs.writeFile(tmp, JSON.stringify({ offset: value, updated_at: new Date().toISOString() })); await fs.rename(tmp, statePath); }
async function taskflow(route, options = {}) {
  const response = await fetch(`${api}${route}`, { ...options, headers: { "content-type": "application/json", "x-taskflow-integration-secret": secret, ...botHeader, ...(options.headers || {}) }, signal: AbortSignal.timeout(35_000) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || `TaskFlow HTTP ${response.status}`), { status: response.status });
  return data;
}
async function taskflowRaw(route, bytes, mime) {
  const response = await fetch(`${api}${route}`, { method: "POST", headers: { "content-type": mime, "x-taskflow-integration-secret": secret, ...botHeader }, body: bytes, signal: AbortSignal.timeout(310_000) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `TaskFlow HTTP ${response.status}`);
  return data;
}
async function telegram(method, body) {
  const response = await fetch(`${tg()}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(40_000) });
  const data = await response.json();
  if (!data.ok) throw Object.assign(new Error(data.description || `Telegram ${method} failed`), { status: response.status, parameters: data.parameters });
  return data.result;
}
/**
 * Ответ роли уходит в Telegram разметкой, а не плоским текстом: `**жирный**`,
 * `код`, блок кода и таблица «палочками» без `parse_mode` приезжают символами.
 * Markdown переводится в HTML Telegram (`parse_mode=HTML`); если Bot API
 * отверг разметку (400 «can't parse entities») — тот же текст уходит без
 * разметки, чтобы ответ не потерялся.
 */
async function sendTelegramMessage(args) {
  const formatted = formatTelegramText(args.text);
  if (!formatted.changed) return telegram("sendMessage", args);
  try {
    return await telegram("sendMessage", { ...args, text: formatted.html, parse_mode: "HTML" });
  } catch (error) {
    if (Number(error.status) === 400) {
      log("format_fallback", { method: "sendMessage", error: String(error.message || error) });
      return telegram("sendMessage", { ...args, text: stripHtml(formatted.html) });
    }
    throw error;
  }
}
/** Правка сообщения — тем же правилом, что и отправка. */
async function editTelegramMessage(args) {
  const formatted = formatTelegramText(args.text);
  if (!formatted.changed) return telegram("editMessageText", args);
  try {
    return await telegram("editMessageText", { ...args, text: formatted.html, parse_mode: "HTML" });
  } catch (error) {
    if (Number(error.status) === 400) {
      log("format_fallback", { method: "editMessageText", error: String(error.message || error) });
      return telegram("editMessageText", { ...args, text: stripHtml(formatted.html) });
    }
    throw error;
  }
}
function authorized(message) {
  if (message?.chat?.type !== "private" || message?.from?.is_bot) return false;
  if (message.from.id !== message.chat.id) return false;
  // Владельца бота знает сервер (строка в реестре). Локальная сверка — только
  // когда владелец известен юниту: у бота, добавленного через «Интеграции»,
  // env владельца нет, и отказ здесь молча съедал бы все его сообщения.
  if (!allowedUser || !allowedChat) return true;
  return message.from.id === allowedUser && message.chat.id === allowedChat;
}
function attachmentMeta(message) {
  if (message.voice) return { file_id: message.voice.file_id, size: message.voice.file_size, name: `voice-${message.message_id}.ogg`, mime: message.voice.mime_type || "audio/ogg", kind: "voice" };
  if (message.audio) return { file_id: message.audio.file_id, size: message.audio.file_size, name: message.audio.file_name || `audio-${message.message_id}`, mime: message.audio.mime_type || "audio/mpeg", kind: "audio" };
  if (message.document) return { file_id: message.document.file_id, size: message.document.file_size, name: message.document.file_name || `document-${message.message_id}`, mime: message.document.mime_type || "application/octet-stream", kind: "document" };
  if (Array.isArray(message.photo)) { const photo = [...message.photo].reverse().find((p) => Number(p.file_size || 0) <= maxBytes); return photo ? { file_id: photo.file_id, size: photo.file_size, name: `photo-${message.message_id}.jpg`, mime: "image/jpeg", kind: "photo" } : null; }
  return undefined;
}
async function downloadAttachment(meta) {
  if (!meta) return [];
  if (!Number.isFinite(meta.size) || meta.size <= 0 || meta.size > maxBytes) throw new Error("attachment_too_large");
  const file = await telegram("getFile", { file_id: meta.file_id });
  const response = await fetch(`${tgBase}/file/bot${token}/${file.file_path}`, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`download HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > maxBytes) throw new Error("attachment_too_large");
  const item = { file_name: meta.name, mime: meta.mime, kind: meta.kind, data_base64: bytes.toString("base64") };
  if (meta.kind === "voice" || meta.kind === "audio") {
    try { item.transcript = (await taskflowRaw("/api/integrations/telegram/transcribe", bytes, meta.mime)).text || ""; } catch { item.transcript = ""; }
  }
  return [item];
}

// ── Меню команд (этап 2) ─────────────────────────────────────────────────────
// Реестр живёт на сервере: gateway спрашивает его по ETag, поэтому
// `setMyCommands` уходит только при изменении списка. Недоступный реестр не
// трогает уже установленное меню.
async function syncCommands() {
  let etag = null;
  try { etag = JSON.parse(await fs.readFile(commandsPath, "utf8")).etag || null; } catch {}
  let response;
  try {
    response = await fetch(`${api}/api/integrations/telegram/commands`, { headers: { "x-taskflow-integration-secret": secret, ...botHeader, ...(etag ? { "if-none-match": etag } : {}) }, signal: AbortSignal.timeout(30_000) });
  } catch (error) {
    log("commands_unavailable", { error: String(error.message || error) });
    return;
  }
  if (response.status === 304) { log("commands_unchanged", { etag }); return; }
  if (!response.ok) { log("commands_failed", { status: response.status }); return; }
  const data = await response.json().catch(() => ({}));
  const commands = Array.isArray(data.menu) ? data.menu.filter((item) => item && item.command) : [];
  if (!commands.length) { log("commands_empty", {}); return; }
  try {
    await setCommandsWithFallback(commands);
    const next = data.version ? `"${data.version}"` : response.headers.get("etag");
    await fs.mkdir(path.dirname(commandsPath), { recursive: true });
    await fs.writeFile(commandsPath, JSON.stringify({ etag: next, count: commands.length, updated_at: new Date().toISOString() }));
    log("commands_set", { count: commands.length, version: data.version || null });
  } catch (error) {
    log("commands_set_failed", { error: String(error.message || error), status: Number(error.status || 0) });
  }
}

/**
 * `setMyCommands` с отступлением: у бота есть недокументированный потолок
 * суммарного размера меню (60 команд × 256 символов → `BOT_COMMANDS_TOO_MUCH`,
 * замер 06.11.2026). Сервер уже отдаёт короткое меню, но если Telegram всё
 * равно откажет — сокращаем ещё: меньше команд и короче описание, а не
 * оставляем бота без меню.
 */
async function setCommandsWithFallback(commands) {
  const attempts = [
    commands,
    commands.slice(0, 30).map((item) => ({ ...item, description: String(item.description || item.command).slice(0, 60) })),
    commands.slice(0, 15).map((item) => ({ ...item, description: String(item.command) })),
  ];
  let lastError = null;
  for (const [index, list] of attempts.entries()) {
    try {
      await telegram("setMyCommands", { commands: list.map(({ command, description }) => ({ command, description: String(description || command).slice(0, 256) })) });
      if (index > 0) log("commands_reduced", { attempt: index + 1, count: list.length });
      return;
    } catch (error) { lastError = error; }
  }
  throw lastError;
}

async function handleInlineQuery(query) {
  if (Number(query?.from?.id) !== allowedUser) { await telegram("answerInlineQuery", { inline_query_id: query.id, results: [], cache_time: 0 }).catch(() => {}); return; }
  // Без cap: меню ограничено 60, поиск — весь реестр (этап 2 плана).
  const data = await taskflow("/api/integrations/telegram/commands").catch((error) => { log("inline_registry_failed", { error: String(error.message || error) }); return { all: [] }; });
  const all = Array.isArray(data.all) ? data.all : [];
  const text = String(query.query || "").trim().toLowerCase();
  const matched = text ? all.filter((item) => item.command.includes(text) || String(item.description || "").toLowerCase().includes(text)) : all;
  const results = matched.slice(0, 50).map((item) => ({
    type: "article",
    id: item.command,
    title: `/${item.command}`,
    description: String(item.description || "").slice(0, 256),
    input_message_content: { message_text: `/${item.command} ` },
  }));
  await telegram("answerInlineQuery", { inline_query_id: query.id, results, cache_time: 60 }).catch((error) => log("inline_answer_failed", { error: String(error.message || error) }));
}

async function handleCallbackQuery(query) {
  // Кнопки вопроса — этап 3 (план note://a2475482). `callback_query` не несёт
  // `chat.type` — только `message.chat`, поэтому allowlist проверяется по
  // from.id (как в Bot API: callback приходит от пользователя, нажавшего кнопку).
  const callbackId = query?.id;
  const chatId = query?.message?.chat?.id;
  const messageId = query?.message?.message_id;
  const fromId = query?.from?.id;
  if (!callbackId || !chatId || !messageId || fromId !== allowedUser || chatId !== allowedChat) {
    if (callbackId) await telegram("answerCallbackQuery", { callback_query_id: callbackId, text: "Кнопка недоступна" }).catch(() => {});
    log("callback_rejected", { callback_id: callbackId, has_message: Boolean(query?.message) });
    return;
  }
  let result;
  try {
    result = await taskflow("/api/integrations/telegram/callback", {
      method: "POST",
      body: JSON.stringify({ callback_id: callbackId, callback_data: query?.data, chat_id: chatId, message_id: messageId }),
    });
  } catch (error) {
    log("callback_failed", { callback_id: callbackId, status: Number(error.status || 0), error: String(error.message || error) });
    await telegram("answerCallbackQuery", { callback_query_id: callbackId, text: "Не получилось принять ответ" }).catch(() => {});
    return;
  }
  const text = String(result?.answer_text || (result?.status === "answered" ? "Ответ принят" : "Уже отвечено")).slice(0, 200);
  await telegram("answerCallbackQuery", { callback_query_id: callbackId, text }).catch((error) => log("callback_answer_failed", { callback_id: callbackId, error: String(error.message || error) }));
  log("callback_settled", { callback_id: callbackId, status: result?.status || null, resumed: result?.resumed === true });
}

async function handleUpdate(update) {
  if (update.inline_query) { await handleInlineQuery(update.inline_query); return; }
  if (update.callback_query) { await handleCallbackQuery(update.callback_query); return; }
  const message = update.message;
  if (!message || !authorized(message)) return;
  // `/start` и `/help` — служебные для бота: отвечаем подсказкой, а не запускаем ход.
  const slash = String(message.text || "").trim().toLowerCase();
  if (slash === "/start" || slash === "/help") {
    await telegram("sendMessage", { chat_id: message.chat.id, reply_to_message_id: message.message_id, text: "Меню — кнопка «/» слева от поля ввода. Поиск команды — @ckor22_bot <слово>. Обычный вопрос — просто напишите.", disable_notification: true });
    return;
  }
  const meta = attachmentMeta(message);
  if (meta === null) { await telegram("sendMessage", { chat_id: message.chat.id, reply_to_message_id: message.message_id, text: "Файл больше 15 МБ или подходящего варианта фото нет." }); return; }
  const attachments = await downloadAttachment(meta);
  const transcript = attachments.map((item) => item.transcript).filter(Boolean).join("\n");
  // Тред входящего — часть адреса беседы (этап 7). Выключенные топики его не
  // передают: сервер не узнает про тред, поведение прежнее.
  const threadId = topicsEnabled ? (Number(message.message_thread_id || message.reply_to_message?.message_thread_id || 0) || null) : null;
  await taskflow("/api/integrations/telegram/inbound", { method: "POST", body: JSON.stringify({ bot_id: botId, update_id: update.update_id, chat_id: message.chat.id, user_id: message.from.id, chat_type: message.chat.type, message_id: message.message_id, thread_id: threadId, text: message.text || transcript || "", caption: message.caption || (meta?.kind === "voice" && !transcript ? "Голосовое не распознано" : ""), attachments }) });
  // Запрос принят — сразу показываем «печатает…», не дожидаясь 10-секундного
  // статуса и черновика. Останавливается на финале/ошибке в sendOutbox.
  startTyping(message.chat.id, threadId);
}

const statusBubbles = await loadStatusBubbles();

// «Печатает…» в Telegram (владелец 06.11.2026: без индикатора кажется, что
// бот не получил сообщение). Telegram гасит статус через ~5 с, поэтому
// держим его повтором каждые 4 с, пока ход не закончится финалом или ошибкой.
const typingTimers = new Map();
const TYPING_INTERVAL_MS = 4_000;
function typingKey(chatId, threadId) {
  return `${Number(chatId)}:${Number(threadId) > 0 ? Number(threadId) : 0}`;
}
function startTyping(chatId, threadId) {
  const key = typingKey(chatId, threadId);
  if (typingTimers.has(key)) return;
  // «Печатает…» — в тот же топик, иначе индикатор встаёт в общий.
  const tick = () => { telegram("sendChatAction", { chat_id: Number(chatId), action: "typing", ...(Number(threadId) > 0 ? { message_thread_id: Number(threadId) } : {}) }).catch(() => {}); };
  tick();
  const timer = setInterval(tick, TYPING_INTERVAL_MS);
  timer.unref?.();
  typingTimers.set(key, timer);
}
function stopTyping(chatId, threadId) {
  for (const key of [typingKey(chatId, threadId), typingKey(chatId, 0)]) {
    const timer = typingTimers.get(key);
    if (timer) { clearInterval(timer); typingTimers.delete(key); }
  }
}

// Одна обновляемая строка статуса на ход, как у Hermes: пока роль думает —
// шлём/правим «Работаю», финальный ответ заменяет её на месте.
async function loadStatusBubbles() {
  try { return JSON.parse(await fs.readFile(statusPath, "utf8")).bubbles || {}; } catch { return {}; }
}
async function saveStatusBubbles() {
  try { await fs.mkdir(path.dirname(statusPath), { recursive: true }); const tmp = `${statusPath}.tmp`; await fs.writeFile(tmp, JSON.stringify({ bubbles: statusBubbles, updated_at: new Date().toISOString() })); await fs.rename(tmp, statusPath); } catch {}
}
async function editStatus(chatId, telegramMessageId, text, disableNotification, replyMarkup) {
  try { await editTelegramMessage({ chat_id: chatId, message_id: telegramMessageId, text: String(text || "").slice(0, STATUS_TEXT_MAX), ...(replyMarkup ? { reply_markup: replyMarkup } : {}), ...(disableNotification === undefined ? {} : { disable_notification: disableNotification }) }); return true; }
  catch { return false; }
}
/** `message_thread_id` — единственная адресация топика в личном чате (живой
 *  факт 06.11.2026); `direct_messages_topic_id` там сообщение в топик не кладёт. */
function threadOf(delivery, payload) {
  if (!topicsEnabled) return null;
  const thread = Number(payload.message_thread_id ?? delivery.thread_id ?? 0);
  return Number.isSafeInteger(thread) && thread > 0 ? thread : null;
}
function sendArgs(delivery, payload, text) {
  const thread = threadOf(delivery, payload);
  return { chat_id: Number(delivery.chat_id), text, ...(thread ? { message_thread_id: thread } : {}), ...(payload.reply_to_message_id ? { reply_to_message_id: payload.reply_to_message_id } : {}), ...(payload.reply_markup ? { reply_markup: payload.reply_markup } : {}), ...(payload.disable_notification === true ? { disable_notification: true } : {}) };
}
/** Черновик живёт ~30 с и эфемерен: финал всё равно приходит отдельным sendMessage. */
async function sendDraft(delivery, payload, text) {
  if (draftSupported === false) return null;
  const draftId = Number(payload.draft?.draft_id ?? payload.draft_id ?? 0);
  if (!Number.isSafeInteger(draftId) || draftId === 0) { draftSupported = false; log("draft_fallback", { reason: "draft_id", delivery_id: delivery.delivery_id }); return null; }
  try {
    await telegram("sendMessageDraft", { chat_id: Number(delivery.chat_id), draft_id: draftId, text: String(text || "").slice(0, STATUS_TEXT_MAX) });
    if (draftSupported === null) { draftSupported = true; log("draft_enabled", {}); }
    return { message_id: null };
  } catch (error) {
    // Любая ошибка — безусловный откат на правку до конца процесса.
    draftSupported = false;
    log("draft_fallback", { delivery_id: delivery.delivery_id, error: String(error.message || error), status: Number(error.status || 0) });
    return null;
  }
}

async function sendDelivery(delivery, payload) {
  const method = String(payload.method || "sendMessage");
  // Ключ строки статуса: чат + тред + сообщение. Без треда (выключенные
  // топики) ключ прежний — старые записи status-bubbles.json продолжают
  // работать, история пузырей не рвётся.
  const threadKey = threadOf(delivery, payload);
  const key = payload.reply_to_message_id
    ? (threadKey ? `${delivery.chat_id}:${threadKey}:${payload.reply_to_message_id}` : `${delivery.chat_id}:${payload.reply_to_message_id}`)
    : null;
  const text = String(payload.text || "").slice(0, STATUS_TEXT_MAX);
  // Финал или ошибка закрывают ход — гасим «печатает…».
  if (delivery.kind === "final" || delivery.kind === "error") stopTyping(delivery.chat_id, threadKey);

  if (method === "setMessageReaction") {
    if (!reactionsEnabled) { await settle(delivery, { ok: true }); return; }
    const messageId = Number(payload.message_id ?? payload.reply_to_message_id ?? 0);
    if (!messageId) { await settle(delivery, { ok: true }); return; }
    try {
      // Одна реакция на сообщение: Bot API сам заменяет прежнюю.
      await telegram("setMessageReaction", { chat_id: Number(delivery.chat_id), message_id: messageId, reaction: payload.reaction || [], ...(payload.is_big ? { is_big: true } : {}) });
      await settle(delivery, { ok: true });
    } catch (error) {
      // Реакция — украшение: 400 (нет доступа к сообщению, служебное) не ошибка хода.
      log("reaction_failed", { delivery_id: delivery.delivery_id, status: Number(error.status || 0), error: String(error.message || error) });
      await settle(delivery, { ok: true });
    }
    return;
  }

  if (method === "editMessageText") {
    const messageId = Number(payload.message_id ?? payload.reply_to_message_id ?? 0);
    const ok = messageId ? await editStatus(Number(delivery.chat_id), messageId, text, payload.disable_notification === true ? true : undefined) : false;
    if (ok) { await settle(delivery, { ok: true, telegramMessageId: messageId }); return; }
    const sent = await sendTelegramMessage(sendArgs(delivery, payload, text));
    await settle(delivery, { ok: true, telegramMessageId: sent.message_id });
    return;
  }

  if (method === "sendMessageDraft") {    const draft = await sendDraft(delivery, payload, text);
    if (draft) { await settle(delivery, { ok: true }); return; }
    // Откат: тот же текст уходит правкой статус-пузыря или новым сообщением.
    const existing = key ? statusBubbles[key] : null;
    if (existing && await editStatus(Number(delivery.chat_id), existing, text, true)) { await settle(delivery, { ok: true, telegramMessageId: existing }); return; }
    const sent = await sendTelegramMessage(sendArgs(delivery, payload, text));
    if (key) { statusBubbles[key] = sent.message_id; await saveStatusBubbles(); }
    await settle(delivery, { ok: true, telegramMessageId: sent.message_id });
    return;
  }

  if (method === "editMessageReplyMarkup") {
    // TTL кнопок вопроса (3600 с, как у Hermes): снять клавиатуру, текст не трогать.
    const messageId = Number(payload.message_id ?? 0);
    if (!messageId) { await settle(delivery, { ok: true }); return; }
    try {
      await telegram("editMessageReplyMarkup", { chat_id: Number(delivery.chat_id), message_id: messageId, reply_markup: payload.reply_markup || { inline_keyboard: [] } });
      await settle(delivery, { ok: true, telegramMessageId: messageId });
    } catch (error) {
      // Кнопок уже нет / сообщение устарело — это не ошибка доставки.
      log("markup_release_failed", { delivery_id: delivery.delivery_id, status: Number(error.status || 0), error: String(error.message || error) });
      await settle(delivery, { ok: true });
    }
    return;
  }

  // Виджет вопроса (Bot API 10.4): html уже проверен сервером по лимитам.
  if (method === "sendWidget") {
    try {
      const sent = await telegram("sendWidget", {
        chat_id: Number(delivery.chat_id),
        html: String(payload.html || ""),
        allow_queries: payload.allow_queries === true,
        ...(Number.isSafeInteger(Number(payload.height)) && Number(payload.height) > 0 ? { height: Number(payload.height) } : {}),
        ...(Number.isSafeInteger(Number(payload.width)) && Number(payload.width) > 0 ? { width: Number(payload.width) } : {}),
      });
      await settle(delivery, { ok: true, telegramMessageId: sent.message_id });
    } catch (error) {
      // Виджет — украшение вопроса: при отказе Telegram не теряем ход и не
      // ретраим вслепую, но владелец видит, что вопрос не дошёл.
      log("widget_failed", { delivery_id: delivery.delivery_id, status: Number(error.status || 0), error: String(error.message || error).slice(0, 300) });
      await settle(delivery, { ok: false, permanent: true, error: `sendWidget:${String(error.message || error).slice(0, 200)}` });
    }
    return;
  }

  if (method === "editMessageWidgetData") {
    const messageId = Number(payload.message_id ?? payload.reply_to_message_id ?? 0);
    try {
      await telegram("editMessageWidgetData", {
        chat_id: Number(delivery.chat_id),
        message_id: messageId,
        html: String(payload.html || ""),
        ...(Number.isSafeInteger(Number(payload.height)) && Number(payload.height) > 0 ? { height: Number(payload.height) } : {}),
      });
      await settle(delivery, { ok: true, telegramMessageId: messageId });
    } catch (error) {
      // Сообщения уже нет или оно старше лимита правки — лента важнее: не
      // ретраим, но и не считаем доставку успешной.
      log("widget_edit_failed", { delivery_id: delivery.delivery_id, status: Number(error.status || 0), error: String(error.message || error).slice(0, 300) });
      await settle(delivery, { ok: false, permanent: true, error: `editMessageWidgetData:${String(error.message || error).slice(0, 200)}` });
    }
    return;
  }

  if (method === "sendRichMessage") {
    await sendRich(delivery, payload, text);
    return;
  }

  if (method === "createForumTopic" || method === "editForumTopic") {
    // Топики (этап 7). Создание возвращает `message_thread_id` — без него
    // сервер не может привязать топик к комнате, поэтому id уходит обратно
    // в результате доставки (`thread_id`).
    if (!topicsEnabled) { log("topic_skipped", { delivery_id: delivery.delivery_id, reason: "flag_off" }); await settle(delivery, { ok: true }); return; }
    try {
      if (method === "createForumTopic") {
        const created = await telegram("createForumTopic", { chat_id: Number(delivery.chat_id), name: String(payload.name || "").slice(0, 128) });
        log("topic_created", { delivery_id: delivery.delivery_id, thread_id: created?.message_thread_id ?? null });
        await settle(delivery, { ok: true, threadId: Number(created?.message_thread_id) || undefined });
        return;
      }
      const thread = Number(payload.message_thread_id || 0);
      await telegram("editForumTopic", { chat_id: Number(delivery.chat_id), message_thread_id: thread, name: String(payload.name || "").slice(0, 128) });
      await settle(delivery, { ok: true, threadId: thread || undefined });
      return;
    } catch (error) {
      // Режим топиков включается в @BotFather; отказ Bot API — не поломка
      // доставки. Сервер сам скажет владельцу, что топик не создан.
      log("topic_failed", { delivery_id: delivery.delivery_id, method, status: Number(error.status || 0), error: String(error.message || error) });
      await settle(delivery, { ok: false, permanent: Number(error.status || 0) >= 400 && Number(error.status || 0) < 500, error: String(error.message || error).slice(0, 300) });
      return;
    }
  }

  if (method !== "sendMessage") {
    // Неизвестный метод: сервер новее gateway. Не падаем и не теряем ход —
    // помечаем доставку abandoned с причиной в логе.
    log("unknown_method", { delivery_id: delivery.delivery_id, method, kind: delivery.kind });
    await settle(delivery, { ok: false, permanent: true, error: `unknown_method:${method}` });
    return;
  }

  // Части одного ответа: строго по порядку, пауза против flood-control, уже
  // отправленные не повторяются (сервер хранит отметки в payload.parts).
  if (Array.isArray(payload.parts) && payload.parts.length) {
    const messageIds = [];
    let sentAny = 0;
    for (const part of payload.parts) {
      if (part.sent) continue;
      if (sentAny > 0) await sleep(Number(payload.part_pause_ms) || PART_PAUSE_MS);
      try {
        const thread = threadOf(delivery, payload);
        const args = { chat_id: Number(delivery.chat_id), text: String(part.text || "").slice(0, STATUS_TEXT_MAX), ...(thread ? { message_thread_id: thread } : {}) };
        // Ответ на сообщение-триггер — у первой части, чтобы цитата не повторялась.
        if (sentAny === 0 && payload.reply_to_message_id) args.reply_to_message_id = payload.reply_to_message_id;
        const sent = await sendTelegramMessage(args);
        part.sent = true;
        messageIds.push(sent.message_id);
        sentAny++;
        // Отметка части сохраняется сразу: после сбоя середины повторяется только она.
        await settle(delivery, { parts: payload.parts.map((item) => ({ index: item.index, sent: item.sent === true })) });
      } catch (error) {
        error.parts = payload.parts.map((item) => ({ index: item.index, sent: item.sent === true }));
        throw error;
      }
    }
    log("parts_sent", { delivery_id: delivery.delivery_id, total: payload.parts.length });
    await settle(delivery, { ok: true, telegramMessageId: messageIds[0], parts: payload.parts.map((item) => ({ index: item.index, sent: true })) });
    return;
  }

  if (delivery.kind === "progress") {
    const existing = key ? statusBubbles[key] : null;
    const result = existing
      ? { message_id: (await editStatus(Number(delivery.chat_id), existing, text, true)) ? existing : null }
      : await sendTelegramMessage(sendArgs(delivery, payload, text));
    if (result.message_id && key) { statusBubbles[key] = result.message_id; await saveStatusBubbles(); }
    await settle(delivery, { ok: true, telegramMessageId: result.message_id || undefined });
    return;
  }
  if (delivery.kind === "final" && key && statusBubbles[key] && !payload.reply_markup) {
    const bubble = statusBubbles[key];
    delete statusBubbles[key];
    await saveStatusBubbles();
    // Финал — со звуком: disable_notification в правке не передаём.
    if (await editStatus(Number(delivery.chat_id), bubble, text)) { await settle(delivery, { ok: true, telegramMessageId: bubble }); return; }
  }
  const sent = await sendTelegramMessage(sendArgs(delivery, payload, text));
  await settle(delivery, { ok: true, telegramMessageId: sent.message_id });
}

async function settle(delivery, outcome) {
  await taskflow(`/api/integrations/telegram/outbox/${delivery.delivery_id}/result`, { method: "POST", body: JSON.stringify(outcome) }).catch(() => {});
}

/**
 * Rich-сообщение (`sendRichMessage`, Bot API 10.1; живая проба 06.11.2026 —
 * html-таблица доставляется, шапка разбирается как заголовок). Если метод
 * отключён флагом или Bot API его отверг — тот же ответ уходит прежним
 * текстом с нормализованными таблицами: один путь доставки на delivery_id.
 */
async function sendRich(delivery, payload, fallbackText) {
  const html = String(payload.rich_message?.html || "");
  const plain = String(payload.plain_text || fallbackText || "").slice(0, STATUS_TEXT_MAX);
  if (!richEnabled || !html) {
    log("rich_skipped", { delivery_id: delivery.delivery_id, reason: richEnabled ? "empty_html" : "flag_off" });
  } else {
    try {
      const richThread = threadOf(delivery, payload);
      const sent = await telegram("sendRichMessage", {
        chat_id: Number(delivery.chat_id),
        ...(richThread ? { message_thread_id: richThread } : {}),
        rich_message: payload.rich_message,
        ...(payload.link_preview_options ? { link_preview_options: payload.link_preview_options } : {}),
        ...(payload.disable_notification === true ? { disable_notification: true } : {}),
      });
      await settle(delivery, { ok: true, telegramMessageId: sent?.message_id });
      return;
    } catch (error) {
      log("rich_fallback", { delivery_id: delivery.delivery_id, status: Number(error.status || 0), error: String(error.message || error) });
    }
  }
  const sent = await telegram("sendMessage", sendArgs(delivery, payload, plain));
  await settle(delivery, { ok: true, telegramMessageId: sent.message_id });
}

/**
 * Ключ беседы для очереди: `{chat}:{thread}`. Внутри ключа доставки идут
 * строго по порядку (FIFO), разные ключи — параллельно, но не больше
 * CONVERSATION_LIMIT одновременно (как у Hermes).
 */
function conversationKey(delivery, payload) {
  if (!topicsEnabled) return String(delivery.chat_id);
  const thread = Number(payload.message_thread_id ?? delivery.thread_id ?? 0);
  return `${delivery.chat_id}:${Number.isSafeInteger(thread) && thread > 0 ? thread : 0}`;
}

async function deliverOne(delivery) {
  try {
    await taskflow(`/api/integrations/telegram/outbox/${delivery.delivery_id}/claim`, { method: "POST", body: "{}" });
    const payload = JSON.parse(delivery.payload_json || "{}");
    await sendDelivery(delivery, payload);
  } catch (error) {
    const status = Number(error.status || 0);
    const retryAfterSeconds = Number(error.parameters?.retry_after || 0) || undefined;
    await settle(delivery, { ok: false, permanent: status >= 400 && status < 500 && status !== 429, ambiguous: !status, retryAfterSeconds, error: String(error.message || error).slice(0, 500), ...(Array.isArray(error.parts) ? { parts: error.parts } : {}) });
  }
}

async function sendOutbox() {
  const { deliveries = [] } = await taskflow("/api/integrations/telegram/outbox?limit=20");
  // Группировка сохраняет порядок выдачи сервера: внутри ключа части одного
  // ответа уходят друг за другом, а не наперегонки.
  const groups = new Map();
  for (const delivery of deliveries) {
    let payload = {};
    try { payload = JSON.parse(delivery.payload_json || "{}"); } catch {}
    const key = conversationKey(delivery, payload);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(delivery);
  }
  const queues = [...groups.values()].map((items) => items.slice());
  const workers = Array.from({ length: Math.min(CONVERSATION_LIMIT, queues.length) }, async () => {
    for (;;) {
      const queue = queues.shift();
      if (!queue) return;
      for (const delivery of queue) await deliverOne(delivery);
    }
  });
  await Promise.all(workers);
}

// Меню синхронизируется при старте и дальше раз в 5 минут: сервер может быть
// ещё на старом коде (недоступный /commands) — тогда следующий заход догонит,
// а прежнее меню у бота остаётся рабочим.
const COMMANDS_RESYNC_MS = 5 * 60 * 1000;
let lastCommandsSync = 0;
async function resyncCommandsIfDue() {
  if (Date.now() - lastCommandsSync < COMMANDS_RESYNC_MS) return;
  lastCommandsSync = Date.now();
  await syncCommands().catch((error) => log("commands_sync_failed", { error: String(error.message || error) }));
}
await resyncCommandsIfDue();
process.on("SIGTERM", () => { stopped = true; });
process.on("SIGINT", () => { stopped = true; });
while (!stopped) {
  try {
    const updates = await telegram("getUpdates", { offset, timeout: 30, limit: 100, allowed_updates: ALLOWED_UPDATES });
    await resyncCommandsIfDue();
    for (const update of updates) {
      try { await handleUpdate(update); }
      catch (error) { console.error(JSON.stringify({ event: "update_failed", update_id: update.update_id, error: String(error.message || error) })); }
      offset = update.update_id + 1;
      await saveOffset(offset);
      await sendOutbox();
    }
    await sendOutbox();
  } catch (error) {
    console.error(JSON.stringify({ event: "poll_failed", error: String(error.message || error) }));
    await sleep(5000);
  }
}
