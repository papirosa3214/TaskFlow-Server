// Чистка контекста роли перед отправкой модели (владелец 19.11.2026).
// Пункт 1: старые выводы инструментов — голова и хвост до 3000 символов.
// Пункт 2: старые размышления не отправляются — блок thinking целиком с подписью.
// Пункт 3: аргументы старых вызовов длиннее 400 символов — голова и хвост.
// Ходами считаются только настоящие сообщения владельца: steer помечается и не
// сдвигает границу. Граница двигается ступенями по три хода, поэтому между
// соседними итерациями начало запроса одинаково и кэш провайдера не ломается.
// Пары вызов↔результат целы.
import { describe, expect, it } from "vitest";
import {
  HYGIENE_KEEP_TURNS,
  HYGIENE_KEEP_TOOL_RESULTS,
  HYGIENE_TOOL_RESULT_STEP,
  STEER_MARK,
  TOOL_ARGS_LIMIT,
  TOOL_RESULT_RETAIN_CHARS,
  hygieneBoundary,
  hygienicMessages,
  isSteerText,
  markSteerText,
  wholeToolResultsStart,
} from "../src/runtime/contextHygiene.js";

const longOutput = "строка вывода инструмента\n".repeat(60); // ~1.4 КБ
const longArgs = { command: "x".repeat(2_000) };

function round(n: number) {
  return [
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: `размышление ${n}`, thinkingSignature: `sig-${n}` },
        { type: "text", text: `ответ ${n}` },
        { type: "toolCall", id: `call-${n}`, name: "bash", arguments: longArgs },
      ],
      timestamp: n,
    },
    {
      role: "toolResult",
      toolCallId: `call-${n}`,
      toolName: "bash",
      content: [{ type: "text", text: longOutput }],
      isError: false,
      timestamp: n,
    },
  ];
}

function turn(n: number) {
  return [{ role: "user", content: `вопрос ${n}`, timestamp: n }, ...round(n)];
}

// Восемь ходов: сверх трёх последних набралась полная ступень — граница 3.
const TURNS = 8;
const messages = Array.from({ length: TURNS }, (_, index) => index + 1).flatMap(turn);

const textOf = (message: any): string =>
  typeof message?.content === "string"
    ? message.content
    : (message?.content ?? [])
        .filter((b: any) => b.type === "text")
        .map((b: any) => b.text)
        .join("\n");

const toolResults = (list: any[]) => list.filter((m: any) => m.role === "toolResult");
const assistants = (list: any[]) => list.filter((m: any) => m.role === "assistant");

describe("hygienicMessages: старые выводы инструментов", () => {
  it("сохраняет начало и конец старого вывода с честной подписью", () => {
    const { messages: out } = hygienicMessages(messages);
    const old = toolResults(out).slice(0, 3);
    expect(old).toHaveLength(3);
    for (const result of old) {
      const text = textOf(result);
      if (longOutput.length <= TOOL_RESULT_RETAIN_CHARS) {
        expect(text).toContain(longOutput);
        expect(text).not.toContain("сохранены начало и конец");
      } else {
        expect(text).toContain(longOutput.trimEnd().slice(0, 100));
        expect(text).toContain(longOutput.trimEnd().slice(-100));
        expect(text).toContain(`сохранены начало и конец, до ${TOOL_RESULT_RETAIN_CHARS} символов`);
        expect(text).not.toContain("повтори вызов");
      }
      expect(text).toContain(`${longOutput.length} символов`);
      expect(text.length).toBeLessThanOrEqual(TOOL_RESULT_RETAIN_CHARS + 150);
    }
    // Пары не разорваны: результатов столько же, сколько вызовов.
    expect(toolResults(out)).toHaveLength(TURNS);
  });

  it("последние три хода остаются целиком", () => {
    const { messages: out } = hygienicMessages(messages);
    const results = toolResults(out);
    for (const result of results.slice(-HYGIENE_KEEP_TURNS)) {
      expect(textOf(result)).toBe(longOutput);
    }
  });

  it("меньше трёх ходов — ничего не трогает", () => {
    const small = [1, 2].flatMap(turn);
    const { messages: out, stats } = hygienicMessages(small);
    expect(out).toEqual(small);
    expect(stats.charsAfter).toBe(stats.charsBefore);
  });

  it("граница двигается ступенями: два хода сверх трёх ещё не режут", () => {
    const five = [1, 2, 3, 4, 5].flatMap(turn);
    expect(hygieneBoundary(five)).toBe(0);
    expect(hygienicMessages(five).messages).toEqual(five);
    // Ступень в три хода: восемь ходов сдвигают границу на три хода вперёд.
    expect(hygieneBoundary(messages)).toBe(hygieneBoundary([1, 2, 3, 4, 5, 6, 7, 8].flatMap(turn)));
  });

  it("убирает старое размышление целиком вместе с подписью", () => {
    const { messages: out, stats } = hygienicMessages(messages);
    for (const assistant of assistants(out).slice(0, 3)) {
      expect(assistant.content.some((b: any) => b.type === "thinking")).toBe(false);
      // Остальное содержимое того же сообщения на месте.
      expect(assistant.content.some((b: any) => b.type === "toolCall")).toBe(true);
    }
    expect(stats.thinkingRemoved).toBe(3);
  });

  it("размышления последних трёх ходов остаются с подписью", () => {
    const { messages: out } = hygienicMessages(messages);
    for (const assistant of assistants(out).slice(-HYGIENE_KEEP_TURNS)) {
      const thinking = assistant.content.find((b: any) => b.type === "thinking");
      expect(thinking?.thinking).toMatch(/^размышление/);
      expect(thinking?.thinkingSignature).toMatch(/^sig-/);
    }
  });

  it("аргументы старых вызовов длиннее 400 символов режет на голову и хвост", () => {
    const { messages: out, stats } = hygienicMessages(messages);
    const calls = assistants(out).flatMap((m: any) => m.content.filter((b: any) => b.type === "toolCall"));
    for (const call of calls.slice(0, 3)) {
      const serialized = JSON.stringify(call.arguments);
      expect(serialized.length).toBeLessThanOrEqual(TOOL_ARGS_LIMIT + 120);
      expect(call.arguments.command).toContain("сокращён");
      expect(call.name).toBe("bash");
      expect(call.id).toMatch(/^call-/);
    }
    // Свежие вызовы не тронуты.
    expect(calls.at(-1).arguments).toEqual(longArgs);
    expect(stats.toolArgsTrimmed).toBe(3);
  });

  it("не трогает системные сообщения и короткие реплики", () => {
    const list = [
      { role: "system", content: "инструкция", timestamp: 0 },
      { role: "user", content: "привет" },
      { role: "assistant", content: [{ type: "text", text: "ответ" }] },
    ];
    const { messages: out } = hygienicMessages(list);
    expect(out).toEqual(list);
  });
});

describe("hygienicMessages: steer — не ход владельца", () => {
  const steer = (text: string) => ({ role: "user", content: markSteerText(text) });

  it("метка steer ставится один раз и распознаётся", () => {
    const marked = markSteerText("проверь очередь");
    expect(marked.endsWith(STEER_MARK)).toBe(true);
    expect(markSteerText(marked)).toBe(marked);
    expect(isSteerText(marked)).toBe(true);
    expect(isSteerText("обычный вопрос")).toBe(false);
  });

  it("steer не сдвигает границу и не считается ходом", () => {
    const withSteers = [
      ...turn(1),
      steer("подсказка сторожа 1"),
      steer("подсказка сторожа 2"),
      ...turn(2),
      steer("подсказка сторожа 3"),
      ...turn(3),
      ...turn(4),
      ...turn(5),
    ];
    // Два настоящих хода + три steer: ходов меньше трёх — не режем ничего.
    expect(hygieneBoundary(withSteers)).toBe(0);
    const { messages: out } = hygienicMessages(withSteers);
    expect(toolResults(out).every((m: any) => textOf(m) === longOutput)).toBe(true);
    // Сам steer-текст не выбрасывается: модель видит подсказку.
    expect(out.filter((m: any) => isSteerText(textOf(m)))).toHaveLength(3);
  });

  it("граница с steer и без steer одинаковая", () => {
    const withSteers = messages.flatMap((message: any) =>
      message.role === "user" ? [steer("вставка на ходу"), message] : [message],
    );
    // Индекс границы сдвигается вставками, поэтому сверяем сам ход: граница
    // указывает на тот же вопрос владельца.
    const boundaryTurn = (list: any[]) => {
      for (let index = hygieneBoundary(list); index < list.length; index += 1) {
        if (list[index].role === "user" && !isSteerText(textOf(list[index]))) return textOf(list[index]);
      }
      return "";
    };
    expect(boundaryTurn(withSteers)).toBe(boundaryTurn(messages));
    const a = hygienicMessages(messages).messages.filter((m: any) => !isSteerText(textOf(m)));
    const b = hygienicMessages(withSteers).messages.filter((m: any) => !isSteerText(textOf(m)));
    expect(b).toEqual(a);
  });
});

describe("hygienicMessages: длинный ход внутри", () => {
  const longTurn = (rounds: number) => [
    { role: "user", content: "вопрос" },
    ...Array.from({ length: rounds }, (_, index) => index + 1).flatMap(round),
  ];

  it("один вопрос и двадцать кругов инструментов: старые урезаны, окно целых ступенчатое", () => {
    const { messages: out } = hygienicMessages(longTurn(20));
    const results = toolResults(out);
    expect(results).toHaveLength(20);
    // Окно ступенчатое: при 20 выводах целыми остаются последние восемь.
    const start = wholeToolResultsStart(20);
    expect(start).toBe(HYGIENE_KEEP_TOOL_RESULTS * 2);
    for (const result of results.slice(0, start)) {
      const text = textOf(result);
      if (longOutput.length <= TOOL_RESULT_RETAIN_CHARS) {
        expect(text).toContain(longOutput);
      } else {
        expect(text).toContain("сохранены начало и конец");
      }
    }
    for (const result of results.slice(start)) {
      expect(textOf(result)).toBe(longOutput);
    }
  });

  it("сохраняет начало и конец большого текста и полезные блоки результата", () => {
    const big = `НАЧАЛО:${"a".repeat(5_000)}:КОНЕЦ`;
    const oversized = longTurn(12);
    const firstResult = toolResults(oversized)[0];
    firstResult.content = [
      { type: "text", text: big },
      { type: "image", data: "image-data", mimeType: "image/png" },
      { type: "text", text: "ВАЖНЫЙ ХВОСТ" },
    ];
    const result = toolResults(hygienicMessages(oversized).messages)[0];
    const text = textOf(result);
    expect(text).toContain("НАЧАЛО");
    expect(text).toContain("КОНЕЦ");
    expect(text).toContain("ВАЖНЫЙ ХВОСТ");
    expect(text).toContain("image/png");
    expect(text).toContain("сокращён");
    expect(text.length).toBeLessThanOrEqual(TOOL_RESULT_RETAIN_CHARS + 150);
    expect(result.content.some((block: any) => block.type === "image")).toBe(false);
  });

  it("соседние круги одного хода: отправленный целиком вывод не становится пометкой до ступени", () => {
    // В пределах окна (6) и его ступени (11) всё целое — набор не меняется.
    for (let rounds = HYGIENE_KEEP_TOOL_RESULTS; rounds < HYGIENE_KEEP_TOOL_RESULTS + HYGIENE_TOOL_RESULT_STEP; rounds += 1) {
      const results = toolResults(hygienicMessages(longTurn(rounds)).messages);
      expect(wholeToolResultsStart(rounds)).toBe(0);
      expect(results.every((result: any) => textOf(result) === longOutput)).toBe(true);
    }
    // Двенадцатый результат набрал полную ступень сверх окна — окно сдвинулось
    // разом на шесть: первые шесть стали сокращёнными выводами, остальные целы.
    const stepped = toolResults(hygienicMessages(longTurn(12)).messages);
    const start = wholeToolResultsStart(12);
    expect(start).toBe(HYGIENE_TOOL_RESULT_STEP);
    for (const result of stepped.slice(0, start)) {
      const text = textOf(result);
      if (longOutput.length <= TOOL_RESULT_RETAIN_CHARS) {
        expect(text).toContain(longOutput);
      } else {
        expect(text).toContain("сохранены начало и конец");
      }
    }
    for (const result of stepped.slice(start)) {
      expect(textOf(result)).toBe(longOutput);
    }
    // Следующий, тринадцатый круг окно не двигает: он ещё внутри ступени.
    const next = toolResults(hygienicMessages(longTurn(13)).messages);
    expect(wholeToolResultsStart(13)).toBe(HYGIENE_TOOL_RESULT_STEP);
    expect(textOf(next[HYGIENE_TOOL_RESULT_STEP])).toBe(longOutput);
  });

  it("граница не меняется между соседними итерациями одного хода", () => {
    const base = [1, 2, 3, 4, 5, 6, 7, 8].flatMap(turn);
    const lastRound = round(9);
    const nextIteration = [...base, ...lastRound];
    expect(hygieneBoundary(nextIteration)).toBe(hygieneBoundary(base));
    // И после ещё одного круга — та же граница.
    const laterIteration = [...nextIteration, ...round(10)];
    expect(hygieneBoundary(laterIteration)).toBe(hygieneBoundary(base));
  });
});

describe("hygienicMessages: подписи провайдеров", () => {
  it("openai-responses: thinking с подписью и вызов идут парой — сообщение целое", () => {
    const { messages: out } = hygienicMessages(messages, { provider: "openai-responses" });
    for (const assistant of assistants(out)) {
      expect(assistant.content.some((b: any) => b.type === "thinking")).toBe(true);
      const call = assistant.content.find((b: any) => b.type === "toolCall");
      expect(call.arguments).toEqual(longArgs);
    }
  });

  it("google: reasoning тоже идёт парой с вызовом — сообщение целое", () => {
    const { messages: out } = hygienicMessages(messages, { provider: "google" });
    expect(assistants(out).every((m: any) => m.content.some((b: any) => b.type === "thinking"))).toBe(true);
  });

  it("anthropic: старое размышление снимается, как раньше", () => {
    const { messages: out, stats } = hygienicMessages(messages, { provider: "anthropic" });
    expect(assistants(out).slice(0, 3).every((m: any) => !m.content.some((b: any) => b.type === "thinking"))).toBe(true);
    expect(stats.thinkingRemoved).toBe(3);
  });

  it("вызов с thoughtSignature не урезается ни у какого провайдера", () => {
    const signed = {
      role: "assistant",
      content: [{ type: "toolCall", id: "call-s", name: "bash", arguments: longArgs, thoughtSignature: "sig-arg" }],
    };
    const list = [...[1, 2, 3, 4, 5, 6, 7, 8].flatMap(turn), signed];
    const { messages: out } = hygienicMessages(list, { provider: "anthropic" });
    const call = assistants(out)
      .flatMap((m: any) => m.content.filter((b: any) => b.type === "toolCall"))
      .find((b: any) => b.id === "call-s");
    expect(call.arguments).toEqual(longArgs);
  });
});
