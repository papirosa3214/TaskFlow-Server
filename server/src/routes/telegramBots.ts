import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { authOrApiToken } from "../auth.js";
import db from "../db.js";
import {
  botById,
  botByBotId,
  botView,
  defaultBot,
  forgetBotSecrets,
  insertBot,
  listTelegramBots,
  markBotDeleted,
  refreshMissingBotUsernames,
  scrubSecrets,
  seedLegacyBotFromEnv,
  setBotEnabled,
  setBotState,
  storeBotSecrets,
  telegramBotHealth,
  vaultAvailable,
  type TelegramBot,
} from "../lib/telegramBots.js";
import { controlGateway, gatewayState, waitGatewayReady } from "../runtime/telegramGateways.js";
import { telegramGetMe } from "../lib/telegramBotApi.js";

/**
 * Раздел «Интеграции» → Telegram-боты (схема:
 * docs/2026-11-12-telegram-multi-bot-scheme.md).
 *
 * Правила, которые здесь держатся:
 *  • в ответах нет ни токена, ни секрета, ни имён ключей хранилища;
 *  • токен живёт только в хранилище .110, в базу попадает лишь имя ключа;
 *  • добавление бота = getMe → хранилище → строка реестра → запуск шлюза;
 *  • удаление = стоп шлюза → удаление ключей → отметка `deleted_at`; привязки,
 *    история и комнаты остаются.
 */

/** Факт запуска шлюза попадает в состояние бота, а не теряется в ответе. */
async function applyGatewayState(bot: TelegramBot): Promise<{ bot: TelegramBot; gateway: string }> {
  const started = await controlGateway(bot.bot_id, "start");
  if (started.error) {
    setBotState(bot.id, "failed", scrubSecrets(started.error, []));
    return { bot: botById(bot.id)!, gateway: "failed" };
  }
  const ready = await waitGatewayReady(bot.bot_id);
  if (ready.state === "active") {
    setBotState(bot.id, "active", null);
    return { bot: botById(bot.id)!, gateway: "active" };
  }
  if (ready.state === "disabled") {
    // Управление шлюзами выключено на этом стенде: бот заведён, шлюз не наш.
    setBotState(bot.id, "starting", null);
    return { bot: botById(bot.id)!, gateway: "disabled" };
  }
  setBotState(bot.id, "failed", ready.error ?? "gateway_not_started");
  return { bot: botById(bot.id)!, gateway: "failed" };
}

function ownerIds(): { userId: string | null; chatId: string | null } {
  return {
    userId: String(process.env.TASKFLOW_TELEGRAM_OWNER_USER_ID ?? "").trim() || null,
    chatId: String(process.env.TASKFLOW_TELEGRAM_OWNER_CHAT_ID ?? "").trim() || null,
  };
}

export function registerTelegramBotRoutes(app: FastifyInstance) {
  app.get("/api/integrations/telegram/bots", { preHandler: authOrApiToken }, async () => {
    seedLegacyBotFromEnv();
    // Имя бота (`@name`) для списка чатов: у исторического бота его не было
    // (D3 ревью), теперь оно подтягивается из Bot API и живёт в реестре.
    await refreshMissingBotUsernames();
    const bots = await Promise.all(
      listTelegramBots().map(async (bot) => ({
        ...botView(bot),
        gateway: await gatewayState(bot.bot_id),
        health: telegramBotHealth(bot.bot_id),
      })),
    );
    return { bots };
  });

  app.post("/api/integrations/telegram/bots", { preHandler: authOrApiToken }, async (req: any, reply) => {
    const token = String(req.body?.token ?? "").trim();
    const title = String(req.body?.title ?? "").trim() || null;
    if (!token) return reply.code(400).send({ error: "invalid_token" });
    const checked = await telegramGetMe(token);
    if (!checked.ok) return reply.code(checked.error === "invalid_token" ? 400 : 504).send({ error: checked.error });
    const botId = String(checked.me.id);
    const username = checked.me.username ? `@${checked.me.username}` : null;
    const existing = botByBotId(botId);
    if (existing && !existing.deleted_at) {
      // Повтор с тем же токеном — дозапуск, а не вторая строка: привязки
      // топиков и история живут на bot_id, дубликат их бы раздвоил.
      const { bot, gateway } = await applyGatewayState(existing);
      return reply.code(200).send({ bot: botView(bot), gateway, existed: true });
    }
    if (!vaultAvailable()) return reply.code(503).send({ error: "vault_unavailable" });
    const secret = crypto.randomBytes(32).toString("hex");
    let keys: { tokenKey: string; secretKey: string };
    try {
      keys = await storeBotSecrets(botId, token, secret);
    } catch (error) {
      return reply.code(503).send({ error: "vault_unavailable", detail: scrubSecrets(error instanceof Error ? error.message : error, [token]) });
    }
    const owners = ownerIds();
    let bot: TelegramBot;
    if (existing && existing.deleted_at) {
      // Бот вернулся после удаления: та же строка — привязки и история целы.
      db.prepare(`UPDATE telegram_bots SET deleted_at=NULL,enabled=1,username=?,title=?,token_key=?,secret_key=?,state='starting',last_error=NULL,updated_at=datetime('now') WHERE id=?`)
        .run(username, title ?? username, keys.tokenKey, keys.secretKey, existing.id);
      bot = botById(existing.id)!;
    } else {
      bot = insertBot({
        botId,
        username,
        title: title ?? username,
        ownerUserId: owners.userId,
        ownerChatId: owners.chatId,
        tokenKey: keys.tokenKey,
        secretKey: keys.secretKey,
        state: "starting",
        source: "api",
      });
    }
    const applied = await applyGatewayState(bot);
    return reply.code(201).send({ bot: botView(applied.bot), gateway: applied.gateway });
  });

  app.post<{ Params: { id: string } }>("/api/integrations/telegram/bots/:id/enable", { preHandler: authOrApiToken }, async (req, reply) => {
    const bot = botById(req.params.id);
    if (!bot || bot.deleted_at) return reply.code(404).send({ error: "unknown_bot" });
    setBotEnabled(bot.id, true);
    const applied = await applyGatewayState(botById(bot.id)!);
    return { bot: botView(applied.bot), gateway: applied.gateway };
  });

  app.post<{ Params: { id: string } }>("/api/integrations/telegram/bots/:id/disable", { preHandler: authOrApiToken }, async (req, reply) => {
    const bot = botById(req.params.id);
    if (!bot || bot.deleted_at) return reply.code(404).send({ error: "unknown_bot" });
    setBotEnabled(bot.id, false);
    await controlGateway(bot.bot_id, "stop");
    return { bot: botView(botById(bot.id)!), gateway: "inactive" };
  });

  app.post<{ Params: { id: string } }>("/api/integrations/telegram/bots/:id/restart", { preHandler: authOrApiToken }, async (req, reply) => {
    const bot = botById(req.params.id);
    if (!bot || bot.deleted_at) return reply.code(404).send({ error: "unknown_bot" });
    const restarted = await controlGateway(bot.bot_id, "restart");
    if (restarted.error) {
      setBotState(bot.id, "failed", scrubSecrets(restarted.error, []));
      return reply.code(502).send({ error: "gateway_not_started", bot: botView(botById(bot.id)!) });
    }
    const ready = await waitGatewayReady(bot.bot_id);
    setBotState(bot.id, ready.state === "active" ? "active" : "failed", ready.error);
    return { bot: botView(botById(bot.id)!), gateway: ready.state };
  });

  app.delete<{ Params: { id: string } }>("/api/integrations/telegram/bots/:id", { preHandler: authOrApiToken }, async (req, reply) => {
    const bot = botById(req.params.id);
    if (!bot || bot.deleted_at) return reply.code(404).send({ error: "unknown_bot" });
    // Главного бота удалять можно: `markBotDeleted` сразу передаёт это звание
    // следующему живому — инвариант «бот по умолчанию один и он есть».
    const fallback = defaultBot();
    await controlGateway(bot.bot_id, "stop");
    try { await forgetBotSecrets(bot.bot_id); } catch (error) { console.warn("[telegram] ключи бота не удалены из хранилища:", error); }
    markBotDeleted(bot.id);
    return { deleted: true, history_kept: true, default_bot: fallback && fallback.id !== bot.id ? fallback.bot_id : null };
  });
}
