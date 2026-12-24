import { describe, expect, it } from "vitest";
import { formatParticipants, type ParticipantRow } from "./participants.js";

const titles: Record<string, string> = { secretary: "Помощник владельца", builder: "Разработчик" };
const roleTitle = (key: string) => titles[key] ?? key;

const row = (over: Partial<ParticipantRow>): ParticipantRow => ({
  id: "u1",
  name: "Владелец",
  role: "owner",
  role_key: null,
  type: "human",
  ...over,
});

describe("formatParticipants — кто в чате", () => {
  it("владелец помечен, роль-агент зовётся через @имя с названием роли", () => {
    // Поведение прежнего participantsText из routes/chats.ts, байт в байт.
    const text = formatParticipants(
      [
        row({}),
        row({ id: "u-secretary", name: "Помощник владельца", role: "agent", role_key: "secretary", type: "ai" }),
      ],
      "u-secretary",
      roleTitle,
    );
    expect(text).toBe("- Владелец (владелец)\n- @Помощник владельца (Помощник владельца) — это ты");
  });

  it("обычный участник — без @ и без пометки владельца", () => {
    expect(formatParticipants([row({ id: "u2", name: "Гость", role: null })], "u1", roleTitle)).toBe("- Гость");
  });

  it("агент без ключа роли остаётся обычным участником", () => {
    expect(
      formatParticipants([row({ id: "u3", name: "Бот", role: "agent", role_key: null, type: "ai" })], "u1", roleTitle),
    ).toBe("- Бот");
  });

  it("пустой чат даёт пустую строку, а не мусор", () => {
    expect(formatParticipants([], "u1", roleTitle)).toBe("");
  });
});
