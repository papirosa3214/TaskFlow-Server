import { describe, it, expect, vi, beforeEach, beforeAll } from "vitest";
import db, { migrate, withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { roleUserId } from "../src/roleRouting.js";

vi.mock("../src/lib/embeddingClient.js", () => ({
  // «семантика» для теста: вектор по наличию слова «таблиц»
  getEmbeddings: vi.fn(async (input: string | string[]) => {
    const list = Array.isArray(input) ? input : [input];
    return { embeddings: list.map((t) => [t.toLowerCase().includes("таблиц") ? 1 : 0, 1]), dim: 2, durationMs: 1 };
  }),
}));

import { searchRoleChatHistory, openRoleChatMessage, stems } from "../src/lib/roleChatHistory.js";
import { getEmbeddings } from "../src/lib/embeddingClient.js";

const me = () => roleUserId("builder");
const other = () => roleUserId("designer");

function seed() {
  for (const u of [me(), other()]) db.prepare("INSERT OR IGNORE INTO users(id,name,role) VALUES (?,?,?)").run(u, u, "agent");
  withOwnerChatCreation("u1", () => db.prepare("INSERT OR REPLACE INTO chats(id,title,kind,created_by) VALUES ('rch-mine','Мой чат','group','u1'),('rch-foreign','Чужой чат','group','u1')").run());
  db.prepare("DELETE FROM chat_members WHERE chat_id IN ('rch-mine','rch-foreign')").run();
  db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES ('rch-mine',?),('rch-foreign',?)").run(me(), other());
  db.prepare("DELETE FROM chat_messages WHERE chat_id IN ('rch-mine','rch-foreign')").run();
  const ins = db.prepare("INSERT INTO chat_messages(id,from_user_id,text,chat_id,channel) VALUES (?,?,?,?, 'chat')");
  ins.run("rm1", me(), "Таблица в чате тормозит при прокрутке, ширины считаются на каждой строке", "rch-mine");
  ins.run("rm2", me(), "Про таблицы: кэшируем ширины колонок " + "x".repeat(2500), "rch-mine");
  ins.run("rm3", me(), "Совсем другое про иконку вкладки", "rch-mine");
  ins.run("rf1", other(), "Таблица в чужом чате не должна попасть", "rch-foreign");
}

beforeAll(() => { migrate(); runMigrations(); });

describe("поиск роли по своим перепискам", () => {
  beforeEach(() => { seed(); vi.mocked(getEmbeddings).mockClear(); });

  it("находит только в чатах роли и сводит слова к основам", async () => {
    expect(stems("Таблицы тормозят")).toEqual(["табли", "тормо"]);
    const r: any = await searchRoleChatHistory("builder", "таблицы прокрутка");
    const ids = r.совпадения.map((h: any) => h.id);
    expect(ids).toContain("rm1");
    expect(ids).not.toContain("rf1");
    expect(ids).not.toContain("rm3");
    expect(r.покрытие.complete).toBe(true);
    expect(r.совпадения[0].когда).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC$/);
    expect(r.совпадения[0].давность).toMatch(/назад$/);
    expect(r.совпадения[0].по_смыслу).not.toBeNull();
  });

  it("из двух одинаковых по смыслу решений первым идёт более позднее", async () => {
    const ins = db.prepare("INSERT INTO chat_messages(id,from_user_id,text,chat_id,channel) VALUES (?,?,?, 'rch-mine','chat')");
    ins.run("old1", me(), "Решили: таблицы считаем на каждой строке");
    ins.run("new1", me(), "Решили: таблицы считаем один раз и кэшируем");
    const r: any = await searchRoleChatHistory("builder", "решили таблицы");
    const ids = r.совпадения.map((h: any) => h.id);
    expect(ids.indexOf("new1")).toBeLessThan(ids.indexOf("old1"));
  });

  it("при сбое эмбеддингов остаётся порядок по словам и говорит об этом", async () => {
    vi.mocked(getEmbeddings).mockRejectedValueOnce(new Error("ollama down"));
    const r: any = await searchRoleChatHistory("builder", "таблицы");
    expect(r.совпадения.length).toBeGreaterThan(0);
    expect(r.смысл).toContain("недоступна");
    expect(r.совпадения[0].по_смыслу).toBeNull();
  });

  it("длинное сообщение открывается страницами, чужое — нет", () => {
    const p1: any = openRoleChatMessage("builder", "rm2", 0);
    expect(p1.next_offset).toBe(2000);
    const p2: any = openRoleChatMessage("builder", "rm2", p1.next_offset);
    expect(p2.next_offset).toBeNull();
    expect(p1.рядом.map((m: any) => m.id)).toContain("rm1");
    expect(openRoleChatMessage("builder", "rf1")).toBeNull();
  });
});
