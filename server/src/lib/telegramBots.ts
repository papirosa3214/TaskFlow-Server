import crypto from "crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import db from "../db.js";
import { SECRETARY_CHAT_ID } from "./secretaryReply.js";
import { topicBindingOfRoom } from "./telegramTopics.js";
import { telegramGetMe } from "./telegramBotApi.js";

/**
 * Реестр Telegram-ботов (схема: docs/2026-11-12-telegram-multi-bot-scheme.md).
 *
 * Владелец данных — сервер и его база. Шлюз бота знает только свой `bot_id`
 * и имена своих ключей в хранилище; токен и секрет живут только в vault
 * (`~/.claude/vault-*.py`), в базу и в ответы API попадают лишь ИМЕНА ключей.
 *
 * Исторический бот из env (`TASKFLOW_TELEGRAM_BOT_ID`) заводится в реестр
 * строкой `source='legacy_env'` и `is_default=1` — привязки топиков, ledger и
 * outbox остаются нетронутыми: их ключ — тот же `bot_id`.
 */
export type TelegramBotState = "active" | "starting" | "failed" | "disabled";

export type TelegramBot = {
  id: string;
  bot_id: string;
  username: string | null;
  title: string | null;
  owner_user_id: string | null;
  owner_chat_id: string | null;
  enabled: number;
  is_default: number;
  token_key: string;
  secret_key: string;
  state: TelegramBotState;
  last_error: string | null;
  last_update_id: number | null;
  last_seen_at: string | null;
  source: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
};

export const TELEGRAM_BOT_COLUMNS =
  "id,bot_id,username,title,owner_user_id,owner_chat_id,enabled,is_default,token_key,secret_key,state,last_error,last_update_id,last_seen_at,source,created_at,updated_at,deleted_at";

/** Имена ключей в хранилище — часть контракта, их читает и шлюз. */
export function telegramTokenKey(botId: unknown): string {
  return `TASKFLOW_TG_BOT_${String(botId ?? "").trim()}_TOKEN`;
}

export function telegramSecretKey(botId: unknown): string {
  return `TASKFLOW_TG_BOT_${String(botId ?? "").trim()}_SECRET`;
}

export function legacyEnvBotId(): string | null {
  const value = String(process.env.TASKFLOW_TELEGRAM_BOT_ID ?? "").trim();
  return value || null;
}

// ── Хранилище секретов ──────────────────────────────────────────────────────
// Читаем и пишем тем же инструментом, что и остальные интеграции
// (`vault-get.py` / `vault-add.py`), а не своим форматом файла.

const vaultCache = new Map<string, string>();

function vaultScript(name: string): string {
  return path.join(os.homedir(), ".claude", name);
}

export function vaultAvailable(): boolean {
  return fs.existsSync(vaultScript("vault-get.py"));
}

export async function vaultGet(key: string): Promise<string | null> {
  const cached = vaultCache.get(key);
  if (cached) return cached;
  if (!vaultAvailable()) return null;
  const value = await new Promise<string>((resolve, reject) => {
    const child = spawn("python3", [vaultScript("vault-get.py"), "--raw", key], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      const text = out.trim();
      if (code === 0 && text) resolve(text);
      else reject(new Error(`хранилище не отдало ключ ${key} (код ${code})${err ? ": " + err.trim().slice(0, 160) : ""}`));
    });
  });
  vaultCache.set(key, value);
  return value;
}

// Контракт `vault-add.py KEY "описание" [--update]`: значение подаётся ТОЛЬКО
// через stdin. Аргументы процесса видит любой пользователь машины (`ps`),
// поэтому ни токен, ни секрет туда не попадают — только имя ключа и описание.
async function runVaultAdd(key: string, value: string, description: string): Promise<void> {
  const script = vaultScript("vault-add.py");
  await new Promise<void>((resolve, reject) => {
    const child = spawn("python3", [script, key, description, "--update"], { stdio: ["pipe", "pipe", "pipe"] });
    let err = "";
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`хранилище не приняло ключ ${key} (код ${code})${err ? ": " + err.trim().slice(0, 160) : ""}`));
    });
    child.stdin.end(value);
  });
  vaultCache.set(key, value);
}

/** Положить токен и секрет бота в хранилище. Возвращает имена ключей. */
export async function storeBotSecrets(botId: string, token: string, secret: string): Promise<{ tokenKey: string; secretKey: string }> {
  const tokenKey = telegramTokenKey(botId);
  const secretKey = telegramSecretKey(botId);
  await runVaultAdd(tokenKey, token, `Telegram bot ${botId} token`);
  await runVaultAdd(secretKey, secret, `Telegram bot ${botId} integration secret`);
  return { tokenKey, secretKey };
}

export async function forgetBotSecrets(botId: string): Promise<void> {
  const keys = [telegramTokenKey(botId), telegramSecretKey(botId)];
  for (const key of keys) vaultCache.delete(key);
  if (!fs.existsSync(vaultScript("vault-rm.py"))) return;
  for (const key of keys) {
    await new Promise<void>((resolve) => {
      const child = spawn("python3", [vaultScript("vault-rm.py"), key], { stdio: ["ignore", "ignore", "ignore"] });
      child.on("error", () => resolve());
      child.on("close", () => resolve());
    });
  }
}

/** Секрет интеграции бота: из хранилища, а для исторического бота — из env. */
export async function telegramBotSecret(bot: TelegramBot | null): Promise<string | null> {
  if (!bot) return null;
  try {
    const fromVault = await vaultGet(bot.secret_key);
    if (fromVault) return fromVault;
  } catch { /* нет ключа — ниже откат на env */ }
  if (bot.source === "legacy_env") return String(process.env.TASKFLOW_TELEGRAM_INTEGRATION_SECRET ?? "").trim() || null;
  return null;
}

export async function telegramBotToken(bot: TelegramBot | null): Promise<string | null> {
  if (!bot) return null;
  try {
    const fromVault = await vaultGet(bot.token_key);
    if (fromVault) return fromVault;
  } catch { /* нет ключа — ниже откат на env */ }
  if (bot.source === "legacy_env") return String(process.env.TELEGRAM_BOT_TOKEN ?? "").trim() || null;
  return null;
}

// ── Чтение реестра ──────────────────────────────────────────────────────────

export function listTelegramBots(includeDeleted = false): TelegramBot[] {
  const where = includeDeleted ? "" : "WHERE deleted_at IS NULL";
  try {
    return db.prepare(`SELECT ${TELEGRAM_BOT_COLUMNS} FROM telegram_bots ${where} ORDER BY is_default DESC, created_at, bot_id`).all() as TelegramBot[];
  } catch {
    // Таблицы ещё нет (база не мигрирована) — реестр пуст, работа идёт на
    // историческом боте из env. Это не повод ронять доставку сообщений.
    return [];
  }
}

export function botByBotId(botId: unknown): TelegramBot | null {
  const value = String(botId ?? "").trim();
  if (!value) return null;
  try {
    const row = db.prepare(`SELECT ${TELEGRAM_BOT_COLUMNS} FROM telegram_bots WHERE bot_id=?`).get(value) as TelegramBot | undefined;
    return row ?? null;
  } catch {
    return null;
  }
}

export function botById(id: unknown): TelegramBot | null {
  const value = String(id ?? "").trim();
  if (!value) return null;
  const row = db.prepare(`SELECT ${TELEGRAM_BOT_COLUMNS} FROM telegram_bots WHERE id=?`).get(value) as TelegramBot | undefined;
  return row ?? null;
}

export function defaultBot(): TelegramBot | null {
  try {
    const row = db
      .prepare(`SELECT ${TELEGRAM_BOT_COLUMNS} FROM telegram_bots WHERE is_default=1 AND deleted_at IS NULL ORDER BY created_at LIMIT 1`)
      .get() as TelegramBot | undefined;
    return row ?? null;
  } catch {
    return null;
  }
}

/** Бот, который принимает входящие и отдаёт доставки: включён и не удалён. */
export function activeBot(botId: unknown): TelegramBot | null {
  const bot = botByBotId(botId);
  if (!bot || bot.deleted_at || !bot.enabled) return null;
  return bot;
}

/**
 * Бот, которому принадлежит комната: топик знает своего бота, общая комната
 * Секретаря — бот по умолчанию. Пусто — исторический бот из env.
 */
export function telegramBotForRoom(chatId: string): string | null {
  const binding = chatId === SECRETARY_CHAT_ID ? null : topicBindingOfRoom(chatId);
  if (binding) return binding.bot_id;
  return defaultBot()?.bot_id ?? legacyEnvBotId();
}

/** Бот для адреса доставки: явный bot_id главнее привязки комнаты. */
export function telegramBotIdForDelivery(args: { botId?: string | null; chatId: string }): string {
  const explicit = String(args.botId ?? "").trim();
  if (explicit) return explicit;
  return telegramBotForRoom(args.chatId) ?? legacyEnvBotId() ?? "";
}

// ── Запись реестра ──────────────────────────────────────────────────────────

export function setBotState(id: string, state: TelegramBotState, lastError: string | null = null): void {
  db.prepare("UPDATE telegram_bots SET state=?,last_error=?,updated_at=datetime('now') WHERE id=?").run(state, lastError, id);
}

export function touchBot(botId: unknown, patch: { lastUpdateId?: number | null; lastSeenAt?: boolean }): void {
  const value = String(botId ?? "").trim();
  if (!value) return;
  db.prepare(`UPDATE telegram_bots SET
      last_update_id=COALESCE(?,last_update_id),
      last_seen_at=CASE WHEN ? THEN datetime('now') ELSE last_seen_at END,
      updated_at=datetime('now')
    WHERE bot_id=?`).run(patch.lastUpdateId ?? null, patch.lastSeenAt ? 1 : 0, value);
}

/** Завести бота в реестре. `is_default` — первый бот становится ботом по умолчанию. */
export function insertBot(args: {
  botId: string;
  username: string | null;
  title: string | null;
  ownerUserId: string | null;
  ownerChatId: string | null;
  tokenKey: string;
  secretKey: string;
  state: TelegramBotState;
  source: "legacy_env" | "api";
}): TelegramBot {
  const hasDefault = db.prepare("SELECT 1 FROM telegram_bots WHERE is_default=1 AND deleted_at IS NULL").get();
  const isDefault = hasDefault ? 0 : 1;
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO telegram_bots(id,bot_id,username,title,owner_user_id,owner_chat_id,enabled,is_default,token_key,secret_key,state,source,last_seen_at)
    VALUES(?,?,?,?,?,?,1,?,?,?,?,?,datetime('now'))`).run(
    id, args.botId, args.username, args.title, args.ownerUserId, args.ownerChatId, isDefault, args.tokenKey, args.secretKey, args.state, args.source,
  );
  return botById(id)!;
}

/**
 * Перенести исторического бота из env в реестр. Идемпотентно: строка по тому
 * же `bot_id` не пересоздаётся, поэтому привязки топиков и история целы.
 */
export function seedLegacyBotFromEnv(): void {
  const botId = legacyEnvBotId();
  if (!botId) return;
  try {
  const existing = botByBotId(botId);
  if (existing) {
    if (existing.deleted_at) {
      db.prepare("UPDATE telegram_bots SET deleted_at=NULL,enabled=1,state='active',updated_at=datetime('now') WHERE bot_id=?").run(botId);
    }
    return;
  }
  const chatId = String(process.env.TASKFLOW_TELEGRAM_OWNER_CHAT_ID ?? "").trim() || null;
  const userId = String(process.env.TASKFLOW_TELEGRAM_OWNER_USER_ID ?? "").trim() || null;
  insertBot({
    botId,
    username: String(process.env.TASKFLOW_TELEGRAM_BOT_USERNAME ?? "").trim() || null,
    title: null,
    ownerUserId: userId,
    ownerChatId: chatId,
    tokenKey: telegramTokenKey(botId),
    secretKey: telegramSecretKey(botId),
    // Исторический бот работает и без токена в хранилище (как раньше — токен
    // у него в env шлюза): иначе первый же рестарт сервера без выкладки
    // шлюза отрезал бы владельца от бота.
    state: "active",
    source: "legacy_env",
  });
  } catch (error) {
    console.warn("[telegram] исторический бот не заведён в реестр:", error);
  }
}

/** Включить/выключить бота. Выключенный не принимает входящие и не получает доставок. */
export function setBotEnabled(id: string, enabled: boolean): TelegramBot | null {
  const bot = botById(id);
  if (!bot) return null;
  db.prepare("UPDATE telegram_bots SET enabled=?,state=?,updated_at=datetime('now') WHERE id=?").run(
    enabled ? 1 : 0, enabled ? "starting" : "disabled", id,
  );
  return botById(id);
}

/**
 * Удаление бота: строка помечается `deleted_at`, шлюз гасится, токен уходит из
 * хранилища. Привязки топиков, ledger, outbox и комнаты НЕ трогаются — история
 * остаётся (критерий карточки), поэтому физического DELETE нет.
 */
export function markBotDeleted(id: string): TelegramBot | null {
  const bot = botById(id);
  if (!bot) return null;
  db.prepare("UPDATE telegram_bots SET deleted_at=datetime('now'),enabled=0,state='disabled',is_default=0,updated_at=datetime('now') WHERE id=?").run(id);
  // Бот по умолчанию не остаётся пустым: следующий живой становится главным.
  const hasDefault = db.prepare("SELECT 1 FROM telegram_bots WHERE is_default=1 AND deleted_at IS NULL").get();
  if (!hasDefault) {
    const next = db.prepare("SELECT id FROM telegram_bots WHERE deleted_at IS NULL ORDER BY created_at,bot_id LIMIT 1").get() as { id: string } | undefined;
    if (next) db.prepare("UPDATE telegram_bots SET is_default=1,updated_at=datetime('now') WHERE id=?").run(next.id);
  }
  return botById(id);
}

/**
 * Имя бота для приложения — `@name` из Bot API. Пустое имя не перетираем:
 * запись нужна ровно для того случая, когда его ещё нет (D3 ревью).
 */
export function setBotUsername(botId: string, username: string | null): void {
  const raw = String(username ?? "").trim();
  if (!raw) return;
  const value = raw.startsWith("@") ? raw : `@${raw}`;
  try {
    db.prepare("UPDATE telegram_bots SET username=?,title=COALESCE(NULLIF(title,''),?),updated_at=datetime('now') WHERE bot_id=? AND COALESCE(username,'')=''").run(value, value, String(botId));
  } catch { /* таблицы ещё нет — список чатов просто останется без имени */ }
}

/**
 * Дописать пропущенные имена ботов. Best-effort: нет токена, нет хранилища,
 * Telegram недоступен — имя остаётся пустым, приём и доставка не встают.
 */
export async function refreshMissingBotUsernames(): Promise<void> {
  let rows: TelegramBot[] = [];
  try {
    rows = db.prepare(`SELECT ${TELEGRAM_BOT_COLUMNS} FROM telegram_bots WHERE deleted_at IS NULL AND COALESCE(username,'')=''`).all() as TelegramBot[];
  } catch {
    return;
  }
  for (const bot of rows) {
    const token = await telegramBotToken(bot);
    if (!token) continue;
    const checked = await telegramGetMe(token);
    if (checked.ok) setBotUsername(bot.bot_id, checked.me.username ?? null);
  }
}

/** То, что уходит в приложение: ни токена, ни секрета, ни имён ключей. */
export function botView(bot: TelegramBot) {
  return {
    id: bot.id,
    bot_id: bot.bot_id,
    username: bot.username,
    title: bot.title,
    enabled: Boolean(bot.enabled),
    is_default: Boolean(bot.is_default),
    state: bot.state,
    parser: null,
    last_seen_at: bot.last_seen_at,
    last_error: bot.last_error,
    source: bot.source,
    created_at: bot.created_at,
  };
}

/**
 * Убрать из текста подстроки токена и секрета: ошибки уходят в журнал и в
 * ответ API, а секрет не должен попадать ни туда, ни туда.
 */
export function scrubSecrets(text: unknown, secrets: Array<string | null | undefined>): string {
  let value = String(text ?? "");
  for (const secret of secrets) {
    const item = String(secret ?? "");
    if (item.length >= 8) value = value.split(item).join("[скрыто]");
  }
  return value.slice(0, 400);
}

/**
 * Живость бота по базе: свежесть последнего входящего и глубина очереди.
 * Отдельного процесса-наблюдателя не заводим — это читает infra-panel.
 */
export function telegramBotHealth(botId: string): { pending: number; ambiguous: number; retry_wait: number; oldest_pending: string | null; last_update_id: number | null; last_seen_at: string | null; stale: boolean } {
  const counts = db
    .prepare(`SELECT
        SUM(CASE WHEN state='pending' THEN 1 ELSE 0 END) pending,
        SUM(CASE WHEN state='retry_wait' THEN 1 ELSE 0 END) retry_wait,
        SUM(CASE WHEN state='ambiguous' THEN 1 ELSE 0 END) ambiguous,
        MIN(CASE WHEN state IN ('pending','retry_wait','ambiguous') THEN created_at END) oldest_pending
      FROM telegram_delivery_outbox WHERE bot_id=?`)
    .get(botId) as { pending: number | null; retry_wait: number | null; ambiguous: number | null; oldest_pending: string | null };
  const bot = botByBotId(botId);
  const lastSeen = bot?.last_seen_at ?? null;
  const staleSeconds = 90;
  const seenAt = lastSeen ? Date.parse(lastSeen.replace(" ", "T") + "Z") : NaN;
  return {
    pending: counts.pending ?? 0,
    retry_wait: counts.retry_wait ?? 0,
    ambiguous: counts.ambiguous ?? 0,
    oldest_pending: counts.oldest_pending ?? null,
    last_update_id: bot?.last_update_id ?? null,
    last_seen_at: lastSeen,
    stale: Number.isFinite(seenAt) ? Date.now() - seenAt > staleSeconds * 1000 : true,
  };
}
