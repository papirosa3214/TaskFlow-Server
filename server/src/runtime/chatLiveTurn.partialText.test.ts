import { describe, expect, it } from "vitest";
import { LiveTurn, fullerConclusion, selectChatReply } from "./chatLiveTurn.js";

function makeTurn(): LiveTurn {
  return new LiveTurn({
    chatId: "chat-1",
    userId: "user-1",
    name: "Разработчик",
    audience: () => ["user-1"],
  });
}

describe("LiveTurn.partialText", () => {
  it("берёт итоговый текст, если он был", () => {
    const turn = makeTurn();
    turn.injectStatus("смотрю код");
    turn.replaceFinalText("итоговый ответ");
    expect(turn.partialText()).toBe("итоговый ответ");
  });

  it("не склеивает промежуточные комментарии: это шаги, а не ответ", () => {
    // Владелец 21.11.2026: склейка сказанного по ходу не имеет смысла.
    const turn = makeTurn();
    turn.injectStatus("Смотрю, кто обрезает текст");
    turn.injectStatus("Нашёл: chatLiveTurn.ts");
    expect(turn.partialText()).toBe("");
  });

  it("на пустом ходе отдаёт пустую строку", () => {
    expect(makeTurn().partialText()).toBe("");
  });
});

describe("LiveTurn.finish", () => {
  it("оставляет в пузыре весь текст после последнего шага", () => {
    const turn = makeTurn();
    turn.onEvent({ type: "tool_execution_start", toolName: "bash", args: {}, toolCallId: "call-1" });
    turn.replaceFinalText("Первый абзац ответа.");
    turn.replaceFinalText("Первый абзац ответа.\n\nВторой абзац ответа.");
    const saved = turn.finish();
    const texts = (saved?.items ?? []).filter((it) => it.kind === "text");
    expect(texts).toHaveLength(1);
    if (texts[0].kind !== "text") throw new Error("ожидался текст");
    expect(texts[0].text).toBe("Первый абзац ответа.\n\nВторой абзац ответа.");
  });
});

describe("LiveTurn.conclusionText", () => {
  it("отдаёт заключение целиком, если модель разбила его на части", () => {
    const turn = makeTurn();
    turn.injectStatus("проверяю тесты");
    turn.replaceFinalText("Часть первая: причина.");
    turn.replaceFinalText("Часть первая: причина.\n\nЧасть вторая: правка.");
    expect(turn.conclusionText()).toBe("Часть первая: причина.\n\nЧасть вторая: правка.");
  });

  it("без заключения отдаёт пустую строку", () => {
    const turn = makeTurn();
    turn.injectStatus("только шаги");
    expect(turn.conclusionText()).toBe("");
  });
});

describe("fullerConclusion", () => {
  it("расширяет ответ Pi до полного заключения хода", () => {
    expect(fullerConclusion("Часть вторая: правка.", "Часть первая.\n\nЧасть вторая: правка.")).toBe(
      "Часть первая.\n\nЧасть вторая: правка.",
    );
  });

  it("не подменяет ответ Pi посторонним текстом", () => {
    expect(fullerConclusion("итог", "что-то другое")).toBe("итог");
  });

  it("берёт ответ Pi, если ход пуст", () => {
    expect(fullerConclusion("итог", "")).toBe("итог");
  });
});

describe("LiveTurn ThrashGuard", () => {
  const toolStarts = (turn: LiveTurn, tool: string, args: unknown, count: number) => {
    for (let i = 0; i < count; i += 1) {
      turn.onEvent({ type: "tool_execution_start", toolName: tool, args, toolCallId: `call-${i}` });
    }
  };
  const asides = (turn: LiveTurn) => turn.snapshot().items.filter((item) => item.kind === "text" && item.aside);

  it("сторожа выключены: чтения и повторы не дают aside в ленте (владелец 03.12.2026)", () => {
    const turn = makeTurn();
    for (let i = 0; i < 6; i += 1) {
      turn.onEvent({ type: "tool_execution_start", toolName: "read", args: { path: `Sources/${i}.swift` }, toolCallId: `call-${i}` });
    }
    expect(asides(turn)).toHaveLength(0);
    toolStarts(turn, "read", { path: "Sources/A.swift" }, 3);
    expect(asides(turn)).toHaveLength(0);
    expect(turn.conclusionText()).toBe("");
  });
});

it("сохраняет поток как ответ и добавляет только статус", () => {
  expect(selectChatReply("Бэкап готов.", "Резервная копия создана.")).toEqual({
    answer: "Бэкап готов.", precedingText: "",
  });
  expect(selectChatReply("Бэкап готов.", "Резервная копия создана.", "Проверка не прошла.")).toEqual({
    answer: "Проверка не прошла.", precedingText: "Бэкап готов.",
  });
  expect(selectChatReply("", "Резервная копия создана.")).toEqual({
    answer: "Резервная копия создана.", precedingText: "",
  });
});

it("сохраняет кнопки из потока отдельно от видимого ответа", () => {
  const turn = makeTurn();
  turn.replaceFinalText("**Ответ**\n\n- Первый пункт\n- Второй пункт\n\nБЫСТРО: Продолжить | Сверить");
  expect(turn.conclusionText()).toBe("**Ответ**\n\n- Первый пункт\n- Второй пункт");
  expect(turn.quickReplies()).toEqual(["Продолжить", "Сверить"]);
});

it("сохраняет показанный ответ до проверки, поздний текст и отдельный статус блокировки", () => {
  const turn=makeTurn();
  const stream=(delta:string)=>turn.onEvent({type:"message_update",assistantMessageEvent:{type:"text_delta",delta}});
  stream("Полный ответ на исходный вопрос.");
  turn.injectStatus("Сверяю проверку.");
  turn.onEvent({type:"tool_execution_start",toolName:"taskflow_work_item_submit",toolCallId:"review-1"});
  turn.onEvent({type:"tool_execution_end",toolName:"taskflow_work_item_submit",toolCallId:"review-1",isError:true});
  stream("Проверяющий вернул 400.");
  expect(turn.conclusionText()).toBe("Проверяющий вернул 400.");
  const parts=selectChatReply(turn.visibleReplyText(), "Не подставлять новый ответ", "Работа заблокирована.");
  expect(parts).toEqual({answer:"Работа заблокирована.",precedingText:"Полный ответ на исходный вопрос.\n\nПроверяющий вернул 400."});
  turn.replaceFinalText(parts.precedingText+"\n\n"+parts.answer);
  const steps=turn.finish({textMovedToMessage:true});
  expect(steps?.items.some(it=>it.kind==="step" && it.id==="review-1")).toBe(true);
  expect(steps?.items.some(it=>it.kind==="text" && it.aside && it.text==="Сверяю проверку.")).toBe(true);
  expect(steps?.items.some(it=>it.kind==="text" && it.text==="Полный ответ на исходный вопрос.")).toBe(false);
});
