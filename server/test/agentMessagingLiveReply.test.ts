// taskflow_thread_send во время живого хода роли (правило R132, решение
// владельца 19.11.2026): комментарий не создаёт строку chat_messages, а идёт
// текстовым пунктом внутрь хода. Без живого хода поведение прежнее — строка с
// reply_to_message_id. Инструмент по-прежнему отвечает «отправлено».
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import { agentMessagingTools } from "../src/runtime/agentMessaging.js";
import { _resetLiveTurnsForTests, liveTurnsOfChat, startLiveTurn } from "../src/runtime/chatLiveTurn.js";
import { roleUserId } from "../src/roleRouting.js";
import { seedRoleAccounts } from "./helpers/seedOwner.js";

let app: FastifyInstance;
/** Владелец заводит чат с ролью; вопрос кладётся в БД, чтобы тест не поднимал
 *  ход роли доставкой. */
const auth = () => ({ authorization: `Bearer ${app.jwt.sign({ id: "u1" })}` });
const rows = (chatId: string) =>
  db.prepare("SELECT * FROM chat_messages WHERE chat_id=? ORDER BY rowid").all(chatId) as any[];
const call = async (role: string, name: string, params: any) => {
  const tools = agentMessagingTools(role) as any[];
  const tool = tools.find((t) => t.name === name)!;
  const result = await tool.execute("t", params);
  return JSON.parse((result as any).content[0].text);
};

beforeAll(async () => {
  app = await buildApp();
  seedRoleAccounts(db);
});
afterAll(async () => {
  _resetLiveTurnsForTests();
  await app.close();
});

/** Чат роли с вопросом владельца; вопрос кладём прямо в БД — без доставки,
 *  чтобы тест не поднимал ход роли. */
async function chatWithQuestion(suffix: string) {
  const chat = (
    await app.inject({
      method: "POST",
      url: "/api/threads",
      headers: auth(),
      payload: { kind: "direct", member_ids: [roleUserId("qa")] },
    })
  ).json().chat;
  const messageId = `question-${suffix}`;
  db.prepare("INSERT INTO chat_messages (id,from_user_id,text,channel,chat_id) VALUES (?,?,?,?,?)").run(
    messageId,
    roleUserId("architect"),
    "Проверь формат ответа",
    "chat",
    chat.id,
  );
  return { chatId: chat.id as string, messageId };
}

describe("комментарий роли по ходу не становится строкой ленты", () => {
  it("во время живого хода thread_send кладёт текст пунктом хода и строки не создаёт", async () => {
    const { chatId, messageId } = await chatWithQuestion("live");
    const before = rows(chatId).length;
    const turn = startLiveTurn({
      chatId,
      userId: roleUserId("qa"),
      name: "QA",
      messageId: "reply-live",
      audience: () => [roleUserId("architect"), roleUserId("qa")],
    });

    const sent = await call("qa", "taskflow_thread_send", {
      message_id: messageId,
      text: "Сейчас проверю формат",
    });

    expect(sent.отправлено).toBe("Сейчас проверю формат");
    expect(rows(chatId)).toHaveLength(before);
    expect(liveTurnsOfChat(chatId)[0].items).toContainEqual(
      expect.objectContaining({ kind: "text", text: "Сейчас проверю формат", aside: true }),
    );

    const steps = turn.finish({ deferAnnounce: true })!;
    expect(
      steps.items.some((it) => it.kind === "text" && (it as any).aside === true && it.text === "Сейчас проверю формат"),
    ).toBe(true);
    expect(rows(chatId)).toHaveLength(before);
    turn.announceEnd(null);
  });

  it("без живого хода thread_send по-прежнему создаёт строку с ответом на вопрос", async () => {
    const { chatId, messageId } = await chatWithQuestion("plain");
    const reply = await call("qa", "taskflow_thread_send", {
      message_id: messageId,
      text: "Проверяй схему JSON",
    });
    expect(
      db.prepare("SELECT chat_id,reply_to_message_id,text FROM chat_messages WHERE id=?").get(reply.id),
    ).toMatchObject({ chat_id: chatId, reply_to_message_id: messageId, text: "Проверяй схему JSON" });
  });
});
