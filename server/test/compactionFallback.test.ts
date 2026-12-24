// Юнит-тесты безопасной компакции Pi (25.10.2026).
//
// Запрос выжимки уходил одним большим текстом и ронялся по таймауту
// провайдера («Request timed out.»), а мы шли дальше на сырой истории — и ход
// роли умирал уже на запросе к модели. Теперь запрос ужимается, а если выжимка
// не вышла — пишем локальную выжимку и продолжаем ход.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import db, { migrate } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import {
  COMPACTION_INSTRUCTIONS,
  DEFAULT_COMPACTION_LIMITS,
  buildLocalSummary,
  compactByMessageCount,
  compactSessionSafely,
  measureMessages,
  planHistoryTrim,
  repairToolPairs,
  trimMessage,
  truncateText,
  compactWithModel,
  renderHistoryForSummary,
} from "../src/runtime/compactionFallback.js";

// Модель выжимки дёргается через runtimeAi; в тестах подменяем, чтобы не ходить в сеть.
const callRuntimeModel = vi.fn();
vi.mock("../src/lib/runtimeAi.js", () => ({
  callRuntimeModel: (...args: any[]) => callRuntimeModel(...args),
}));

beforeAll(() => {
  migrate();
  runMigrations();
});

beforeEach(() => {
  try { db.prepare("DELETE FROM compaction_log").run(); } catch { /* миграции не подняты */ }
});

const LIMITS = {
  ...DEFAULT_COMPACTION_LIMITS,
  targetContextChars: 2_000,
  minMessageChars: 50,
  maxMessageChars: 200,
  goalChars: 120,
  recentMessages: 3,
  recentChars: 200,
  roleChars: { user: 120, assistant: 200, toolResult: 80 },
  thinkingChars: 40,
  toolCallArgsChars: 60,
  localKeepMessages: 3,
};

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const toolResult = (text: string) => ({ role: "toolResult", content: [{ type: "text", text }] });

/** Менеджер сессии: повторяет контракт Pi (ветка, правки контекста, compaction-запись, контекст). */
class FakeManager {
  entries: any[];
  edits = new Map<string, any>();
  constructor(messages: any[]) {
    this.entries = messages.map((message, index) => ({
      type: "message",
      id: `e${index}`,
      parentId: index ? `e${index - 1}` : null,
      timestamp: "2026-10-25T12:00:00.000Z",
      message,
    }));
  }
  getBranch() {
    return this.entries;
  }
  appendCompaction(summary: string, firstKeptEntryId: string, tokensBefore: number, details?: any, fromHook?: boolean) {
    this.entries.push({
      type: "compaction",
      id: `c${this.entries.length}`,
      parentId: this.entries.at(-1)?.id ?? null,
      timestamp: "2026-10-25T12:30:00.000Z",
      summary,
      firstKeptEntryId,
      tokensBefore,
      details,
      fromHook,
    });
  }
  /** appendContextEdit: файл истории не меняется, меняется проекция для модели. */
  appendContextEdit(targetId: string, replacement: any) {
    this.edits.set(targetId, replacement);
  }
  messageOf(entry: any) {
    const replacement = this.edits.get(entry.id);
    if (replacement === undefined) return entry.message;
    if (replacement === null) return null;
    return { ...entry.message, content: replacement.content };
  }
  buildSessionContext() {
    const compaction = [...this.entries].reverse().find((entry) => entry.type === "compaction");
    if (!compaction) {
      return {
        messages: this.entries
          .filter((entry) => entry.type === "message")
          .map((entry) => this.messageOf(entry))
          .filter(Boolean),
      };
    }
    const index = this.entries.findIndex((entry) => entry.id === compaction.id);
    const kept = this.entries
      .slice(0, index)
      .filter((entry) => entry.type === "message" && entry.id >= compaction.firstKeptEntryId)
      .map((entry) => this.messageOf(entry))
      .filter(Boolean);
    const after = this.entries
      .slice(index + 1)
      .filter((entry) => entry.type === "message")
      .map((entry) => this.messageOf(entry))
      .filter(Boolean);
    return {
      messages: [
        { role: "compactionSummary", summary: compaction.summary, tokensBefore: compaction.tokensBefore },
        ...kept,
        ...after,
      ],
    };
  }
}

function makeSession(messages: any[]) {
  const sessionManager = new FakeManager(messages);
  const session: any = { sessionManager, agent: { state: { messages: [...messages] } }, compactCalls: 0 };
  session.refreshContext = () => { session.agent.state.messages = sessionManager.buildSessionContext().messages; };
  session.compact = async (instructions?: string) => {
    session.compactCalls += 1;
    session.lastInstructions = instructions;
    // Что получит модель выжимки: сырые сообщения или уже почищенные.
    session.compactInput = sessionManager.buildSessionContext().messages;
    if (session.compactError) throw session.compactError;
    sessionManager.appendCompaction("выжимка от модели", "e0", 100);
    session.agent.state.messages = sessionManager.buildSessionContext().messages;
  };
  return session;
}

describe("урез запроса", () => {
  it("обрезает текст и помечает, сколько выкинули", () => {
    const cut = truncateText("а".repeat(500), 100);
    expect(cut.length).toBeLessThanOrEqual(140);
    expect(cut).toContain("обрезано 400 симв.");
    expect(truncateText("коротко", 100)).toBe("коротко");
  });

  it("держит цель и последние ходы, режет старые нагрузки инструментов", () => {
    const messages = [
      user("ЦЕЛЬ: починить компакцию"),
      assistant("а".repeat(4_000)),
      toolResult("вывод ls: ".concat("b".repeat(8_000))),
      assistant("последний ответ роли: сделано"),
    ];
    const plan = planHistoryTrim(messages, LIMITS);
    expect(plan.truncatedMessages).toBeGreaterThan(0);
    expect(plan.charsAfter).toBeLessThan(plan.charsBefore);
    expect(JSON.stringify(plan.messages[0])).toContain("ЦЕЛЬ: починить компакцию");
    expect(JSON.stringify(plan.messages.at(-1))).toContain("последний ответ роли: сделано");
    expect(JSON.stringify(plan.messages[2]).length).toBeLessThan(1_000);
  });

  it("размышления выкидывает целиком, аргументы вызова режет, JSON остаётся валидным", () => {
    const message = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "c".repeat(500), thinkingSignature: "sig" },
        { type: "text", text: "ответ" },
        { type: "toolCall", id: "t1", name: "taskflow", arguments: { operation: "doc_write", markdown: "x".repeat(5_000) } },
      ],
    };
    const trimmed = trimMessage(message, { cap: 100, thinking: 40, toolCallArgs: 60 });
    expect(trimmed.truncated).toBe(true);
    expect(trimmed.message.content.some((block: any) => block.type === "thinking")).toBe(false);
    expect(trimmed.message.content.some((block: any) => block.text === "ответ")).toBe(true);
    const args = trimmed.message.content.find((block: any) => block.type === "toolCall").arguments;
    expect(args.operation).toBe("doc_write");
    expect(JSON.parse(JSON.stringify(args)).markdown.length).toBeLessThan(120);
  });
});

describe("локальная выжимка без модели", () => {
  it("сохраняет цель и последний ответ роли", () => {
    const summary = buildLocalSummary(
      [user("ЦЕЛЬ: починить компакцию сессии"), assistant("сделал часть работы"), toolResult("вывод")],
      LIMITS,
    );
    expect(summary).toContain("ЦЕЛЬ: починить компакцию сессии");
    expect(summary).toContain("сделал часть работы");
  });

  it("в выжимку попадают хвост диалога и перечень инструментов", () => {
    const summary = buildLocalSummary(
      [
        user("ЦЕЛЬ: разобрать выжимку"),
        { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash", arguments: {} }] },
        { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [{ type: "text", text: "вывод" }] },
        assistant("проверил лог, нашёл причину"),
        user("дальше что"),
      ],
      LIMITS,
    );
    expect(summary).toContain("Хвост диалога");
    expect(summary).toContain("проверил лог, нашёл причину");
    expect(summary).toContain("bash×1");
    expect(summary).toContain("вызовов инструментов: 1");
  });
});

describe("гигиена перед выжимкой знает провайдера (ревью 19.11.2026)", () => {
  // Шесть ходов: граница гигиены ступенчатая (по три хода сверх keep=3), при
  // шести ходах старыми становятся первые три — там раньше thinking снималось
  // навсегда, даже у провайдеров, где подпись идёт парой с вызовом.
  const turn = (index: number) => [
    user(`вопрос ${index}`),
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: `размышление ${index}`, thinkingSignature: `sig-${index}` },
        { type: "text", text: `ответ ${index}` },
        // Подпись идёт парой с вызовом — именно так у openai-responses/google.
        { type: "toolCall", id: `t${index}`, name: "bash", arguments: { command: "ls" } },
      ],
    },
  ];
  const messages = [1, 2, 3, 4, 5, 6].flatMap(turn);
  const thinkingBlocks = (list: any[]) =>
    list.flatMap((message: any) => message?.content ?? []).filter((block: any) => block?.type === "thinking");

  it("openai-responses: размышление с подписью остаётся", async () => {
    const session = makeSession(messages);
    await compactSessionSafely(session, {
      label: "тест",
      // Порог входа маленький: гигиена запускается только на тяжёлом контексте.
      limits: { ...LIMITS, maxCompactInputChars: 100 },
      provider: "openai-responses",
    });
    expect(thinkingBlocks(session.compactInput)).toHaveLength(6);
  });

  it("без провайдера старые размышления по-прежнему снимаются", async () => {
    const session = makeSession(messages);
    await compactSessionSafely(session, {
      label: "тест",
      limits: { ...LIMITS, maxCompactInputChars: 100 },
    });
    // Три старых хода почищены, три свежих — целы.
    expect(thinkingBlocks(session.compactInput)).toHaveLength(3);
  });
});

describe("безопасная компакция", () => {
  it("штатная выжимка проходит — инструкция передана, ход продолжается", async () => {
    const session = makeSession([user("ЦЕЛЬ"), assistant("ответ")]);
    const outcome = await compactSessionSafely(session, { label: "тест", limits: LIMITS });
    expect(outcome.mode).toBe("compacted");
    expect(session.compactCalls).toBe(1);
    expect(session.lastInstructions).toBe(COMPACTION_INSTRUCTIONS);
  });

  it("выжимка упала по таймауту — включается локальный урез, ход не падает", async () => {
    const messages = [
      user("ЦЕЛЬ: починить компакцию сессии"),
      assistant("старое рассуждение".repeat(50)),
      toolResult("вывод инструмента".repeat(200)),
      assistant("свежий ответ роли"),
    ];
    const session = makeSession(messages);
    session.compactError = new Error("Request timed out.");
    const outcome = await compactSessionSafely(session, { label: "тест", limits: LIMITS });
    expect(outcome.mode).toBe("fallback");
    expect(outcome.error).toContain("Request timed out.");
    const compaction = session.sessionManager.entries.find((entry: any) => entry.type === "compaction");
    expect(compaction).toBeTruthy();
    expect(compaction.summary).toContain("ЦЕЛЬ: починить компакцию сессии");
    // В модель уходит маленький контекст, но свежий ход и цель на месте.
    const context = session.agent.state.messages;
    expect(measureMessages(context).chars).toBeLessThan(measureMessages(messages).chars);
    expect(JSON.stringify(context)).toContain("свежий ответ роли");
    expect(JSON.stringify(context)).toContain("ЦЕЛЬ: починить компакцию сессии");
  });

  it("«нечего сжимать» — это не поломка: локальный урез не включается", async () => {
    const session = makeSession([user("коротко")]);
    session.compactError = new Error("Nothing to compact (session too small)");
    const outcome = await compactSessionSafely(session, { label: "тест", limits: LIMITS });
    expect(outcome.mode).toBe("skipped");
    expect(session.sessionManager.entries.some((entry: any) => entry.type === "compaction")).toBe(false);
  });

  // Владелец 19.11.2026: тяжёлый вход больше не повод резать историю сразу —
  // после чистки контекста (contextHygiene) она короткая, и выжимку делает
  // модель роли. Локальный урез остаётся запасным путём на ошибку модели.
  const heavyMessages = () => [
    user("ЦЕЛЬ: разобрать выжимку"),
    assistant("старое рассуждение".repeat(50)),
    toolResult("вывод инструмента".repeat(200)),
    assistant("свежий ответ роли"),
  ];

  it("тяжёлый вход: выжимку делает модель роли, а не локальный урез", async () => {
    const session = makeSession(heavyMessages());
    const outcome = await compactSessionSafely(session, {
      label: "тест",
      limits: { ...LIMITS, maxCompactInputChars: 2_000 },
    });
    expect(outcome.mode).toBe("compacted");
    expect(session.compactCalls).toBe(1); // модель дёргаем и на тяжёлом входе
    // Выжимка — от модели, а не локальный пересказ сервера.
    const compaction = session.sessionManager.entries.find((entry: any) => entry.type === "compaction");
    expect(compaction?.summary).toBe("выжимка от модели");
  });

  it("в модель выжимки не уходит сырой вывод инструмента старше границы", async () => {
    // Восемь ходов по тяжёлому выводу инструмента: `session.compact` читает
    // сырые сообщения мимо transformContext, поэтому перед выжимкой история
    // ветки проходит ту же гигиену (contextHygiene).
    const old = Array.from({ length: 8 }, (_, index) => [
      user(`вопрос ${index + 1}`),
      {
        role: "assistant",
        content: [
          { type: "text", text: `ответ ${index + 1}` },
          { type: "toolCall", id: `call-${index + 1}`, name: "bash", arguments: { command: "ls" } },
        ],
      },
      {
        role: "toolResult",
        toolCallId: `call-${index + 1}`,
        toolName: "bash",
        content: [{ type: "text", text: "сырой вывод инструмента\n".repeat(200) }],
      },
    ]).flat();
    const session = makeSession(old);
    const outcome = await compactSessionSafely(session, {
      label: "тест",
      limits: { ...LIMITS, maxCompactInputChars: 2_000 },
      log: () => {},
    });
    expect(outcome.mode).toBe("compacted");
    expect(session.compactCalls).toBe(1);
    const input: any[] = session.compactInput;
    const text = (message: any) => String(message?.content?.[0]?.text ?? "");
    // Граница гигиены та же, что у запроса: три старших вывода урезаны.
    // Форма пометки с 28.11.2026 (2d88c66e) — «сохранены начало и конец»:
    // старый тест ждал прежний текст «убран из контекста» и краснел без причины.
    // Эталон поведения — test/contextHygiene.test.ts.
    for (const id of ["call-1", "call-2", "call-3"]) {
      const result = input.find((message: any) => message.toolCallId === id);
      expect(text(result)).toContain("сохранены начало и конец");
      // Сырой вывод целиком не уходит: остаются только начало и конец.
      expect(text(result)).not.toBe("сырой вывод инструмента\n".repeat(200));
    }
    // Свежие выводы внутри границы модели выжимки тоже нужны — они на месте.
    expect(text(input.find((message: any) => message.toolCallId === "call-8"))).toContain("сырой вывод инструмента");
  });

  it("тяжёлый вход и ошибка модели: локальный урез как запасной путь", async () => {
    const messages = heavyMessages();
    const session = makeSession(messages);
    session.compactError = new Error("Request timed out.");
    const outcome = await compactSessionSafely(session, {
      label: "тест",
      limits: { ...LIMITS, maxCompactInputChars: 2_000 },
    });
    expect(outcome.mode).toBe("fallback");
    expect(session.compactCalls).toBe(1);
    expect(outcome.error).toContain("Request timed out.");
    const compaction = session.sessionManager.entries.find((entry: any) => entry.type === "compaction");
    expect(compaction).toBeTruthy();
    expect(compaction.summary).toContain("ЦЕЛЬ: разобрать выжимку");
    expect(measureMessages(session.agent.state.messages).chars).toBeLessThan(measureMessages(messages).chars);
  });
});

describe("пары «вызов — результат» (провайдер отклоняет сиротский результат)", () => {
  it("результат без вызова уходит, вызов без результата уходит, целая пара остаётся", () => {
    const messages = [
      { role: "assistant", content: [{ type: "toolCall", id: "call_ok", name: "bash", arguments: {} }] },
      { role: "toolResult", toolCallId: "call_ok", toolName: "bash", content: [{ type: "text", text: "ok" }] },
      { role: "toolResult", toolCallId: "call_orphan", toolName: "bash", content: [{ type: "text", text: "сирота" }] },
      { role: "assistant", content: [{ type: "toolCall", id: "call_pending", name: "bash", arguments: {} }] },
    ];
    const repaired = repairToolPairs(messages);
    expect(repaired.some((m: any) => m.role === "toolResult" && m.toolCallId === "call_orphan")).toBe(false);
    expect(repaired.some((m: any) => m.role === "assistant" && m.content?.some((b: any) => b.id === "call_pending"))).toBe(false);
    expect(repaired.some((m: any) => m.role === "toolResult" && m.toolCallId === "call_ok")).toBe(true);
    expect(repaired.some((m: any) => m.role === "assistant" && m.content?.some((b: any) => b.id === "call_ok"))).toBe(true);
  });

  it("сообщение без вызовов и результатов не теряется", () => {
    const messages = [{ role: "user", content: [{ type: "text", text: "привет" }] }];
    expect(repairToolPairs(messages)).toHaveLength(1);
  });
});

describe("порог по числу сообщений (владелец 10.11.2026)", () => {
  const many = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      i % 2 === 0 ? user(`вопрос ${i}`) : assistant(`ответ ${i}`));

  it("до порога не трогает историю и не зовёт модель", async () => {
    const session = makeSession(many(50));
    const outcome = await compactByMessageCount(session, { label: "тест", log: () => {} });
    expect(outcome).toBeNull();
    expect(session.compactCalls).toBe(0);
  });

  it("больше порога — сжимает перед ходом", async () => {
    const session = makeSession(many(52));
    const outcome = await compactByMessageCount(session, { label: "тест", log: () => {} });
    expect(outcome).not.toBeNull();
    expect(outcome!.messagesBefore).toBe(52);
    expect(session.compactCalls).toBe(1);
  });

  it("порог можно задать другим числом", async () => {
    const session = makeSession(many(12));
    const outcome = await compactByMessageCount(session, {
      label: "тест",
      limits: { ...LIMITS, maxContextMessages: 10 },
      log: () => {},
    });
    expect(outcome?.messagesBefore).toBe(12);
  });

  // Владелец 02.12.2026: разбор «почему ход длился 21 с» делался grep-ом по
  // логу провайдера, потому что этот путь сжатия в журнал не писал.
  it("пишет решение в журнал сжатия: причина, роль, длительность, без текста", async () => {
    const session = makeSession(many(52));
    await compactByMessageCount(session, {
      label: "тест",
      sessionId: "sess:chat-1",
      chatId: "chat-1",
      role: "qa",
      model: "deepseek-v4.1-flash",
      provider: "modelgo",
      log: () => {},
    });

    const row = db.prepare("SELECT * FROM compaction_log ORDER BY rowid DESC LIMIT 1").get() as any;
    expect(row.reason).toBe("message_limit");
    expect(row.role).toBe("qa");
    expect(row.chat_id).toBe("chat-1");
    expect(row.model).toBe("deepseek-v4.1-flash");
    expect(typeof row.duration_ms).toBe("number");
    expect(JSON.stringify(row)).not.toContain("вопрос 1");
  });
});

describe("своя модель выжимки (владелец 08.12.2026)", () => {
  const sessionWithHistory = () => {
    const messages = [
      user("ЦЕЛЬ: перевести выжимку на deepseek-v4.1-flash"),
      assistant("начал разбор контекста"),
      user("продолжай"),
      assistant("нашёл причину откатов"),
    ];
    return makeSession(messages);
  };

  it("выжимку пишет названная модель, а не модель роли", async () => {
    const session = sessionWithHistory();
    callRuntimeModel.mockReset();
    callRuntimeModel.mockResolvedValue("Выжимка от deepseek: цель — перевести сжатие на рабочую модель, решение принято.");
    const outcome = await compactWithModel(session, { modelRef: "opencode-go/deepseek-v4.1-flash", log: () => {} });
    expect(outcome?.mode).toBe("compacted");
    expect(callRuntimeModel).toHaveBeenCalledTimes(1);
    expect(callRuntimeModel.mock.calls[0][0].modelRef).toBe("opencode-go/deepseek-v4.1-flash");
    // Pi сжимать не просили: выжимку сделали сами.
    expect(session.compactCalls).toBe(0);
    const compaction = session.sessionManager.entries.find((entry: any) => entry.type === "compaction");
    expect(compaction?.summary).toContain("Выжимка от deepseek");
    expect(compaction?.details?.summary_model).toBe("opencode-go/deepseek-v4.1-flash");
  });

  it("не записывает первую выжимку с непарным вызовом инструмента", async () => {
    const session = makeSession([
      user("проверить историю"),
      { role: "assistant", content: [{ type: "toolCall", id: "unfinished", name: "read", arguments: {} }] },
    ]);
    const before = session.sessionManager.buildSessionContext();
    callRuntimeModel.mockResolvedValue("Достаточно длинная сводка для проверки границы: незавершённый вызов не должен попасть в контекст.");
    expect(await compactWithModel(session, { modelRef: "test/model", log: () => {} })).toBeNull();
    expect(session.sessionManager.entries.some((entry: any) => entry.type === "compaction")).toBe(false);
    expect(session.sessionManager.buildSessionContext()).toEqual(before);
  });

  it("длинную выжимку модели тоже обрезаем, а не отменяем", async () => {
    const session = sessionWithHistory();
    callRuntimeModel.mockReset();
    callRuntimeModel.mockResolvedValue("Очень длинная фраза выжимки. ".repeat(400));
    const outcome = await compactWithModel(session, { modelRef: "opencode-go/deepseek-v4.1-flash", log: () => {} });
    expect(outcome?.mode).toBe("compacted");
    expect(outcome!.summaryChars).toBeLessThanOrEqual(4_100);
  });

  it("модель не ответила — отдаём null, ход пойдёт прежним путём", async () => {
    const session = sessionWithHistory();
    callRuntimeModel.mockReset();
    callRuntimeModel.mockRejectedValue(new Error("Request timed out."));
    const outcome = await compactWithModel(session, { modelRef: "opencode-go/deepseek-v4.1-flash", log: () => {} });
    expect(outcome).toBeNull();
  });

  it("история для выжимки не тащит служебный шум и укладывается в потолок", () => {
    const text = renderHistoryForSummary(
      [user("вопрос"), { role: "assistant", content: [{ type: "thinking", thinking: "размышление" }, { type: "text", text: "ответ" }] }],
      10_000,
    );
    expect(text).toContain("вопрос");
    expect(text).toContain("ответ");
    expect(text).not.toContain("размышление");
  });
});
