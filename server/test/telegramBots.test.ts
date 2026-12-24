// Реестр Telegram-ботов (схема: docs/2026-11-12-telegram-multi-bot-scheme.md).
//
// Главный дефект старого кода, который здесь закрывается тестом: очередь
// доставки отдавалась шлюзу без фильтра по боту, и при двух шлюзах каждый
// забирал чужие доставки. Плюс инварианты реестра: бот по умолчанию один,
// выключенный не принимает входящие, удаление не трогает привязки и историю,
// а в ответы API не попадает ни токена, ни имени ключа хранилища.
import { beforeEach, describe, expect, it } from "vitest";
import db, { migrate, withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import {
  acceptTelegramInbound,
  enqueueTelegramDelivery,
  markTelegramSending,
  settleTelegramDelivery,
  telegramOutbox,
} from "../src/integrations/telegram.js";
import {
  activeBot,
  botByBotId,
  botView,
  defaultBot,
  insertBot,
  listTelegramBots,
  markBotDeleted,
  seedLegacyBotFromEnv,
  setBotEnabled,
  telegramBotForRoom,
  telegramSecretKey,
  telegramTokenKey,
} from "../src/lib/telegramBots.js";
import { gatewayUnitName } from "../src/runtime/telegramGateways.js";

const owner = "tg-bots-owner";

function seedEnvLegacy() {
  process.env.TASKFLOW_TELEGRAM_INTEGRATION_SECRET = "integration-secret";
  process.env.TASKFLOW_TELEGRAM_BOT_ID = "42";
  process.env.TASKFLOW_TELEGRAM_OWNER_USER_ID = "100";
  process.env.TASKFLOW_TELEGRAM_OWNER_CHAT_ID = "100";
  process.env.TASKFLOW_TELEGRAM_STREAM = "edit";
  delete process.env.TASKFLOW_TELEGRAM_REACTIONS;
  delete process.env.TASKFLOW_TELEGRAM_FINAL;
}

function addBot(botId: string, username: string) {
  return insertBot({
    botId,
    username,
    title: username,
    ownerUserId: "100",
    ownerChatId: "100",
    tokenKey: telegramTokenKey(botId),
    secretKey: telegramSecretKey(botId),
    state: "active",
    source: "api",
  });
}

describe("реестр Telegram-ботов", () => {
  beforeEach(() => {
    seedEnvLegacy();
    migrate();
    runMigrations();
    db.prepare("DELETE FROM telegram_bots").run();
    db.prepare("DELETE FROM telegram_delivery_outbox").run();
    db.prepare("DELETE FROM telegram_inbound_ledger").run();
    db.prepare("DELETE FROM telegram_topic_binding").run();
    db.prepare("DELETE FROM chat_message_queue WHERE delivery_id LIKE 'tg:%'").run();
    db.prepare("INSERT OR IGNORE INTO users(id,name,email,password_hash,role,type) VALUES(?,?,?,'x','owner','human')").run(owner, "Owner", "tg-bots@test.local");
    db.prepare("INSERT OR IGNORE INTO users(id,name,email,password_hash,role,type,is_system_bot) VALUES('u-secretary','Secretary','secretary@test.local','x','agent','ai',1)").run();
    db.prepare("INSERT OR IGNORE INTO chats(id,title,kind,created_by,room_kind) VALUES('chat-secretary','Secretary','direct',?,'personal')").run(owner);
    db.prepare("INSERT OR IGNORE INTO chat_members(chat_id,member_id) VALUES('chat-secretary',?)").run(owner);
    db.prepare("INSERT OR IGNORE INTO chat_members(chat_id,member_id) VALUES('chat-secretary','u-secretary')").run();
  });

  it("заводит нынешнего бота из env ровно один раз и делает его ботом по умолчанию", () => {
    seedLegacyBotFromEnv();
    seedLegacyBotFromEnv();
    const bots = listTelegramBots();
    expect(bots).toHaveLength(1);
    expect(bots[0]).toMatchObject({ bot_id: "42", source: "legacy_env", is_default: 1, enabled: 1 });
    expect(defaultBot()?.bot_id).toBe("42");
  });

  it("держит ровно одного бота по умолчанию: второй бот им не становится", () => {
    seedLegacyBotFromEnv();
    const second = addBot("77", "@second_bot");
    expect(second.is_default).toBe(0);
    expect(listTelegramBots().filter((bot) => bot.is_default === 1)).toHaveLength(1);
  });

  it("выключенный бот не принимает входящие, а включённый — принимает", async () => {
    seedLegacyBotFromEnv();
    const bot = botByBotId("42")!;
    setBotEnabled(bot.id, false);
    expect(activeBot("42")).toBeNull();
    await expect(acceptTelegramInbound({ bot_id: "42", update_id: 9, chat_id: 100, user_id: 100, chat_type: "private", message_id: 90, text: "привет" })).rejects.toThrow("bot_not_allowed");
    setBotEnabled(bot.id, true);
    const accepted = await acceptTelegramInbound({ bot_id: "42", update_id: 9, chat_id: 100, user_id: 100, chat_type: "private", message_id: 90, text: "привет" });
    expect(accepted.duplicate).toBe(false);
  });

  it("неизвестный бот не принимает входящие", async () => {
    seedLegacyBotFromEnv();
    await expect(acceptTelegramInbound({ bot_id: "999", update_id: 3, chat_id: 100, user_id: 100, chat_type: "private", message_id: 30, text: "привет" })).rejects.toThrow("bot_not_allowed");
  });

  it("доставка бота A не уходит шлюзу бота B", () => {
    seedLegacyBotFromEnv();
    addBot("77", "@second_bot");
    const forA = enqueueTelegramDelivery({ kind: "ack", botId: "42", chatId: "100", payload: { text: "для A" } });
    const forB = enqueueTelegramDelivery({ kind: "ack", botId: "77", chatId: "100", payload: { text: "для B" } });
    const queueA = telegramOutbox(20, "42") as Array<{ delivery_id: string }>;
    const queueB = telegramOutbox(20, "77") as Array<{ delivery_id: string }>;
    expect(queueA.map((row) => row.delivery_id)).toEqual([forA]);
    expect(queueB.map((row) => row.delivery_id)).toEqual([forB]);
    // Взять чужую доставку нельзя: claim по своему боту её не берёт.
    expect(markTelegramSending(forB, "42")).toBe(false);
    expect(markTelegramSending(forB, "77")).toBe(true);
  });

  it("удаление бота гасит его и оставляет привязки топиков и историю доставок", () => {
    seedLegacyBotFromEnv();
    addBot("77", "@second_bot");
    // Привязка топика бота 77 и доставка в истории.
    withOwnerChatCreation(owner, () => {
      db.prepare("INSERT INTO chats(id,title,kind,created_by) VALUES('chat-topic-77','Работа','group',?)").run(owner);
    });
    db.prepare("INSERT INTO telegram_topic_binding(bot_id,chat_id,thread_id,chat_id_target,role_id,title) VALUES('77','100',5,'chat-topic-77','u-secretary','Работа')").run();
    enqueueTelegramDelivery({ kind: "ack", botId: "77", chatId: "100", payload: { text: "история" } });
    const bot = botByBotId("77")!;
    markBotDeleted(bot.id);
    expect(botByBotId("77")?.deleted_at).toBeTruthy();
    expect((db.prepare("SELECT COUNT(*) n FROM telegram_topic_binding WHERE bot_id='77'").get() as { n: number }).n).toBe(1);
    expect((db.prepare("SELECT COUNT(*) n FROM telegram_delivery_outbox WHERE bot_id='77'").get() as { n: number }).n).toBe(1);
  });

  it("в ответе API-вида бота нет ни токена, ни секрета, ни имени ключа хранилища", () => {
    seedLegacyBotFromEnv();
    const view = botView(botByBotId("42")!);
    const text = JSON.stringify(view);
    expect(text).not.toMatch(/TASKFLOW_TG_BOT_/);
    expect(text).not.toMatch(/token_key|secret_key|integration-secret/);
    expect(view).toMatchObject({ bot_id: "42", state: "active" });
  });

  it("бот комнаты: общая комната — бот по умолчанию", () => {
    seedLegacyBotFromEnv();
    expect(telegramBotForRoom("chat-secretary")).toBe("42");
  });

  it("бот из реестра принимает входящего без общего секрета и env-настроек", async () => {
    // Дефект D2 живой проверки: приём требовал TASKFLOW_TELEGRAM_INTEGRATION_SECRET
    // и TASKFLOW_TELEGRAM_BOT_ID из окружения, поэтому бот, добавленный через
    // «Интеграции», не принимал сообщений.
    seedLegacyBotFromEnv();
    addBot("77", "@second_bot");
    delete process.env.TASKFLOW_TELEGRAM_BOT_ID;
    delete process.env.TASKFLOW_TELEGRAM_INTEGRATION_SECRET;
    delete process.env.TASKFLOW_TELEGRAM_OWNER_CHAT_ID;
    delete process.env.TASKFLOW_TELEGRAM_OWNER_USER_ID;
    const accepted = await acceptTelegramInbound({ bot_id: "77", update_id: 21, chat_id: 100, user_id: 100, chat_type: "private", message_id: 21, text: "привет" });
    expect(accepted.duplicate).toBe(false);
    // Чужой чат по-прежнему не пройдёт: владелец берётся из строки бота.
    await expect(acceptTelegramInbound({ bot_id: "77", update_id: 22, chat_id: 555, user_id: 555, chat_type: "private", message_id: 22, text: "чужой" })).rejects.toThrow("principal_not_allowed");
  });

  it("топик создаёт бот-отправитель, а не бот по умолчанию, и сообщение идёт в сессию топика", async () => {
    // Дефект D3: `/topic` от второго бота уходил шлюзу бота по умолчанию,
    // привязка ложилась на первого бота, а сообщение второго падало в общую
    // комнату Секретаря.
    seedLegacyBotFromEnv();
    addBot("77", "@second_bot");
    process.env.TASKFLOW_TELEGRAM_TOPICS = "1";
    try {
      const created = await acceptTelegramInbound({ bot_id: "77", update_id: 31, chat_id: 100, user_id: 100, chat_type: "private", message_id: 31, text: "/topic Проекты" });
      expect(created).toMatchObject({ topic_action: "pending", topic_title: "Проекты" });
      const intent = (telegramOutbox(20, "77") as Array<{ delivery_id: string; payload_json: string }>)
        .find((row) => JSON.parse(row.payload_json).method === "createForumTopic");
      expect(intent).toBeTruthy();
      // Шлюзу бота по умолчанию создание топика не уходит.
      const defaultQueue = (telegramOutbox(20, "42") as Array<{ payload_json: string }>)
        .filter((row) => JSON.parse(row.payload_json).method === "createForumTopic");
      expect(defaultQueue).toHaveLength(0);
      settleTelegramDelivery(intent!.delivery_id, { ok: true, threadId: 41 });
      const binding = db.prepare("SELECT bot_id,chat_id_target FROM telegram_topic_binding WHERE bot_id='77' AND thread_id=41").get() as { bot_id: string; chat_id_target: string } | undefined;
      expect(binding?.bot_id).toBe("77");
      const inTopic = await acceptTelegramInbound({ bot_id: "77", update_id: 32, chat_id: 100, user_id: 100, chat_type: "private", message_id: 32, text: "в топике", thread_id: 41 });
      expect(inTopic.chat_id).toBe(binding!.chat_id_target);
    } finally {
      delete process.env.TASKFLOW_TELEGRAM_TOPICS;
    }
  });

  it("шлюз на бота — отдельный экземпляр юнита", () => {
    expect(gatewayUnitName("42")).toBe("taskflow-telegram-gateway@42.service");
  });
});
