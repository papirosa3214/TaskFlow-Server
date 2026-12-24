// Живой ход действий в Telegram (владелец 15.11.2026): «действия обновлять, а
// сообщения каждый раз новое, чтобы сохранялись». Строка статуса — одна на ход,
// по шагам роли она ПРАВИТСЯ; финал уходит отдельным сообщением и остаётся в
// истории. Красный до правки: шаг не правил строку вовсе (параметр tool никто
// не передавал), финал не закрывал статус.
import { beforeEach, describe, expect, it, vi } from "vitest";
import db, { migrate } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { acceptTelegramInbound, captureTelegramFinal, captureTelegramProgress } from "../src/integrations/telegram.js";

const owner = "tg-steps-owner";
const STATUS_MESSAGE_ID = 901;

function env() {
  process.env.TASKFLOW_TELEGRAM_INTEGRATION_SECRET = "integration-secret";
  process.env.TASKFLOW_TELEGRAM_BOT_ID = "42";
  process.env.TASKFLOW_TELEGRAM_OWNER_USER_ID = "100";
  process.env.TASKFLOW_TELEGRAM_OWNER_CHAT_ID = "100";
  // Поток ответа выключен: ответ приходит отдельным сообщением, а не правкой.
  process.env.TASKFLOW_TELEGRAM_STREAM = "off";
  process.env.TASKFLOW_TELEGRAM_FINAL = "on";
  delete process.env.TASKFLOW_TELEGRAM_REACTIONS;
}

function outbox(): any[] {
  return db.prepare("SELECT kind,state,payload_json,telegram_message_id,source_message_id FROM telegram_delivery_outbox ORDER BY created_at, rowid").all();
}

function progressRows(): any[] {
  return outbox().filter((row) => row.kind === "progress");
}

/** Ход: вопрос владельца, затем строка статуса, уже доставленная в Telegram. */
async function startedTurn(updateId: number, messageId: number): Promise<string> {
  const first = await acceptTelegramInbound({ bot_id: "42", update_id: updateId, chat_id: 100, user_id: 100, chat_type: "private", message_id: messageId, text: "Сделай" });
  expect(captureTelegramProgress(first.message_id as string)).toBe(1);
  db.prepare("UPDATE telegram_delivery_outbox SET state='delivered', telegram_message_id=? WHERE kind='progress' AND state='pending'").run(STATUS_MESSAGE_ID);
  return first.message_id as string;
}

describe("строка действий хода в Telegram", () => {
  beforeEach(() => {
    env();
    migrate();
    runMigrations();
    db.prepare("DELETE FROM telegram_delivery_outbox").run();
    db.prepare("DELETE FROM telegram_inbound_ledger").run();
    db.prepare("DELETE FROM chat_messages WHERE from_user_id=?").run(owner);
    db.prepare("INSERT OR IGNORE INTO users(id,name,email,password_hash,role,type) VALUES(?,?,?,\'x\',\'owner\',\'human\')").run(owner, "Owner", "tg-steps@test.local");
    db.prepare("INSERT OR IGNORE INTO users(id,name,email,password_hash,role,type,is_system_bot) VALUES(\'u-secretary\',\'Secretary\',\'secretary@test.local\',\'x\',\'agent\',\'ai\',1)").run();
    db.prepare("INSERT OR IGNORE INTO chats(id,title,kind,created_by,room_kind) VALUES(\'chat-secretary\',\'Secretary\',\'direct\',?,\'personal\')").run(owner);
    db.prepare("INSERT OR IGNORE INTO chat_members(chat_id,member_id) VALUES(\'chat-secretary\',?)").run(owner);
    db.prepare("INSERT OR IGNORE INTO chat_members(chat_id,member_id) VALUES(\'chat-secretary\',\'u-secretary\')").run();
  });

  it("правит ту же строку статуса по шагам, а не заводит новое сообщение", async () => {
    const trigger = await startedTurn(31, 71);
    expect(captureTelegramProgress(trigger, "read_file")).toBe(1);
    const rows = progressRows();
    expect(rows.length).toBe(2);
    const edit = JSON.parse(rows[1].payload_json);
    expect(edit).toMatchObject({ method: "editMessageText", message_id: STATUS_MESSAGE_ID });
    // Шаги копятся внутри одной строки: видно весь ход, а не только последний вызов.
    expect(edit.text).toBe("Работаю…\n• read_file");
    // Тот же шаг второй раз — новой правки нет.
    expect(captureTelegramProgress(trigger, "read_file")).toBe(0);
    expect(progressRows().length).toBe(2);
  });

  it("не чаще одной правки в 2,5 секунды, но следующий шаг проходит", async () => {
    const trigger = await startedTurn(32, 72);
    const base = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(base);
    expect(captureTelegramProgress(trigger, "read_file")).toBe(1);
    now.mockReturnValue(base + 900);
    expect(captureTelegramProgress(trigger, "write_file")).toBe(0);
    now.mockReturnValue(base + 3_000);
    expect(captureTelegramProgress(trigger, "write_file")).toBe(1);
    now.mockRestore();
    const texts = progressRows().map((row) => JSON.parse(row.payload_json).text);
    expect(texts.at(-1)).toBe("Работаю…\n• read_file\n• write_file");
    expect(texts.filter((text) => text.startsWith("Работаю…\n• read_file\n")).length).toBe(1);
  });

  it("финал уходит отдельным сообщением с ответом, а строка действия закрывается", async () => {
    const trigger = await startedTurn(33, 73);
    captureTelegramProgress(trigger, "run_tests");
    const reply = "reply-" + Date.now();
    db.prepare("INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id,reply_to_message_id) VALUES(?,?,?,\'chat\',?,?)").run(reply, "u-secretary", "Готовый ответ", "chat-secretary", trigger);
    expect(captureTelegramFinal(reply)).toBe(1);
    const final = outbox().find((row) => row.kind === "final");
    expect(JSON.parse(final.payload_json)).toMatchObject({ method: "sendMessage", text: "Готовый ответ" });
    // Строка действия закрыта правкой, а не удалением: «Готово».
    const last = progressRows().at(-1);
    const closed = JSON.parse(last.payload_json);
    expect(closed).toMatchObject({ method: "editMessageText", message_id: STATUS_MESSAGE_ID });
    expect(closed.text).toBe("Готово\n• run_tests");
    // Ответ не уходил черновиком — сообщение сохраняется в истории.
    expect(outbox().some((row) => JSON.parse(row.payload_json).method === "sendMessageDraft")).toBe(false);
  });
});
