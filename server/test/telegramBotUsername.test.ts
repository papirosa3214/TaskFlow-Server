// Имя бота для списка чатов (D3 ревью 12.11.2026): у исторического бота
// `telegram_bots.username` оставалось пустым, и сессии не показывали «@бот».
// Красный до правки: строки в реестре нет имени и взять его неоткуда.
import { createServer } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import db, { migrate } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { botByBotId, refreshMissingBotUsernames, seedLegacyBotFromEnv, setBotUsername } from "../src/lib/telegramBots.js";

function seedEnvLegacy() {
  process.env.TASKFLOW_TELEGRAM_BOT_ID = "42";
  process.env.TASKFLOW_TELEGRAM_OWNER_USER_ID = "100";
  process.env.TASKFLOW_TELEGRAM_OWNER_CHAT_ID = "100";
  delete process.env.TASKFLOW_TELEGRAM_BOT_USERNAME;
  process.env.TELEGRAM_BOT_TOKEN = "42:test-token";
}

describe("имя Telegram-бота в реестре", () => {
  beforeEach(() => {
    migrate();
    runMigrations();
    db.prepare("DELETE FROM telegram_bots").run();
  });
  afterEach(() => {
    delete process.env.TELEGRAM_API_BASE;
    delete process.env.TELEGRAM_BOT_TOKEN;
  });

  it("подтягивает @имя исторического бота из Bot API и пишет его в реестр", async () => {
    seedEnvLegacy();
    seedLegacyBotFromEnv();
    expect(botByBotId("42")?.username).toBeNull();
    const server = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, result: { id: 42, username: "ckor22_bot" } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    process.env.TELEGRAM_API_BASE = `http://127.0.0.1:${port}`;
    try {
      await refreshMissingBotUsernames();
    } finally {
      server.close();
    }
    expect(botByBotId("42")?.username).toBe("@ckor22_bot");
  });

  it("не перетирает уже известное имя и не пишет мусор", () => {
    seedEnvLegacy();
    seedLegacyBotFromEnv();
    setBotUsername("42", "second_bot");
    setBotUsername("42", "другой_бот");
    expect(botByBotId("42")?.username).toBe("@second_bot");
    setBotUsername("42", "   ");
    expect(botByBotId("42")?.username).toBe("@second_bot");
  });
});
