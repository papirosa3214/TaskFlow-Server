// Живой ход роли в чате (владелец 27.09.2026): снимок хода из событий
// рантайма, рассылка chats:live, шаги для истории.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sent: Array<{ ids: unknown; event: any }> = [];
const patches: any[] = [];
vi.mock("../src/ws.js", () => ({
  broadcastToUsers: vi.fn((ids: unknown, event: any) => {
    // Дельты хода (chats:live:start/patch/end) проверяет chatLiveDelta.test.ts;
    // здесь — прежний полный снимок chats:live.
    if (event?.type === "chats:live:patch") patches.push(JSON.parse(JSON.stringify(event)));
    if (String(event?.type ?? "").startsWith("chats:live:")) return;
    sent.push({ ids, event: JSON.parse(JSON.stringify(event)) });
  }),
}));

import {
  LIVE_BROADCAST_MS,
  _resetLiveTurnsForTests,
  chatRunFailureText,
  lastThinkingPhrase,
  liveTurnsOfChat,
  presentedToolCall,
  redactSecrets,
  startLiveTurn,
  stepDetail,
  stepDetailFallback,
  stripQuickRepliesLine,
  unwrapRoleEnvelope,
} from "../src/runtime/chatLiveTurn.js";

describe("grouped memory presentation", () => {
  it("distinguishes recall and remember without changing other operations", () => {
    expect(presentedToolCall("taskflow_memory", { action: "recall", args: { query: "test" } })).toEqual({ tool: "taskflow_recall", args: { query: "test" } });
    expect(presentedToolCall("taskflow_memory", { action: "remember", args: { text: "test" } })).toEqual({ tool: "taskflow_remember", args: { text: "test" } });
    expect(presentedToolCall("taskflow_memory", { action: "other" })).toEqual({ tool: "taskflow_memory", args: { action: "other" } });
  });
});

const text = (delta: string) => ({
  type: "message_update",
  assistantMessageEvent: { type: "text_delta", delta },
});
const toolStart = (id: string, toolName: string, args: unknown) => ({
  type: "tool_execution_start",
  toolCallId: id,
  toolName,
  args,
});
const toolEnd = (id: string, isError = false) => ({
  type: "tool_execution_end",
  toolCallId: id,
  toolName: "x",
  isError,
});

function newTurn() {
  return startLiveTurn({
    chatId: "c1",
    userId: "role_qa",
    name: "QA",
    audience: () => ["u1", "role_qa"],
  });
}

beforeEach(() => {
  sent.length = 0;
  patches.length = 0;
  _resetLiveTurnsForTests();
});
afterEach(() => vi.useRealTimers());

describe("живой ход", () => {
  it("shows a public caption immediately and refines the same external step",()=>{
    const turn=newTurn();
    turn.onEvent({...toolStart("external","execute",{command:"PRIVATE_COMMAND"}), publicToolDescription:"Запускает команду"});
    expect(liveTurnsOfChat("c1")[0].items).toMatchObject([{id:"external",detail:"⁣Запускает команду",status:"running"}]);
    expect(JSON.stringify(liveTurnsOfChat("c1")[0].items)).not.toContain("PRIVATE_COMMAND");
    turn.onEvent({type:"public_tool_description",toolCallId:"external",publicToolDescription:"Проверяет состояние репозитория"});
    expect(liveTurnsOfChat("c1")[0].items).toMatchObject([{id:"external",detail:"⁣Проверяет состояние репозитория",status:"running"}]);
    turn.onEvent(toolEnd("external"));
    expect(liveTurnsOfChat("c1")[0].items).toMatchObject([{id:"external",detail:"⁣Проверяет состояние репозитория",status:"done"}]);
  });
  it("показывает фактическую операцию сгруппированного вызова памяти", () => {
    const turn = newTurn();
    turn.onEvent({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0,
      partial: { content: [{ type: "toolCall", id: "memory1", name: "taskflow_memory" }] } } });
    turn.onEvent(toolStart("memory1", "taskflow_memory", { action: "recall", args: { query: "время" } }));
    expect(liveTurnsOfChat("c1")[0].items).toMatchObject([{ id: "memory1", tool: "taskflow_recall", status: "running" }]);
    turn.onEvent(toolEnd("memory1"));
    expect(liveTurnsOfChat("c1")[0].items).toMatchObject([{ id: "memory1", tool: "taskflow_recall", status: "done" }]);
  });
  it("REST snapshot and live event identify the triggering message", () => {
    const turn = startLiveTurn({chatId:"c1", userId:"role_qa", name:"QA", audience:()=>["u1"], triggerMessageId:"question-1"});
    turn.onEvent(toolStart("step-1", "read", {path:"a"}));
    expect(liveTurnsOfChat("c1")[0].trigger_message_id).toBe("question-1");
    expect(sent.at(-1)?.event.turn.trigger_message_id).toBe("question-1");
  });

  it("текст идёт пачкой, шаг — немедленной дельтой без повторного полного снимка", async () => {
    vi.useFakeTimers();
    const turn = newTurn();
    turn.onEvent(text("Сейчас "));
    turn.onEvent(text("проверю."));
    expect(sent).toHaveLength(0);
    vi.advanceTimersByTime(LIVE_BROADCAST_MS);
    expect(sent).toHaveLength(1);
    expect(sent[0].event.type).toBe("chats:live");
    // Клиенту текст уходит вместе с готовыми блоками (lib/chatBlocks.ts).
    expect(sent[0].event.turn.items).toMatchObject([{ kind: "text", text: "Сейчас проверю.", blocks: [{ type: "doc" }] }]);

    turn.onEvent(toolStart("t1", "bash", { command: "ls -la /home/taskflow/x" }));
    expect(sent).toHaveLength(1);
    const step = patches.at(-1).ops.find((op: any) => op.op === "item_add").item;
    expect(step).toMatchObject({ kind: "step", tool: "bash", status: "running", detail: "ls -la /home/taskflow/x" });

    turn.onEvent(toolEnd("t1"));
    expect(sent).toHaveLength(1);
    expect(patches.at(-1).ops).toContainEqual(expect.objectContaining({op:"item_update",item_id:"t1",fields:expect.objectContaining({status:"done"})}));
  });

  it("вызов инструмента — один шаг от toolcall_start до конца исполнения", () => {
    const turn = newTurn();
    // Pi в процессе: имя и id вызова лежат в partial.content[contentIndex].
    turn.onEvent({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0,
      partial: { content: [{ type: "toolCall", id: "t1", name: "bash" }] } } });
    expect(sent.at(-1)?.event.turn.items).toMatchObject([{ kind: "step", id: "t1", tool: "bash", status: "running" }]);
    turn.onEvent(toolStart("t1", "bash", { command: "ls" }));
    expect(sent.at(-1)?.event.turn.items).toHaveLength(1);
    expect(liveTurnsOfChat("c1")[0].items[0]).toMatchObject({ id: "t1", status: "running", detail: "ls" });
    turn.onEvent(toolEnd("t1"));
    expect(liveTurnsOfChat("c1")[0].items).toMatchObject([{ id: "t1", status: "done" }]);
  });

  it("внешний агент: toolcall_start с id и toolName сверху", () => {
    const turn = newTurn();
    turn.onEvent({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", id: "t2", toolName: "read" } });
    turn.onEvent(toolStart("t2", "read", { path: "a" }));
    expect(sent.at(-1)?.event.turn.items).toHaveLength(1);
  });

  it("шаг несёт точные аргументы и ответ инструмента", () => {
    const turn = newTurn();
    turn.onEvent(toolStart("w1", "taskflow_work_plan", { items: [{ text: "a" }] }));
    turn.onEvent({ type: "tool_execution_end", toolCallId: "w1", toolName: "x", isError: true,
      result: { content: [{ type: "text", text: '{"ok":false,"error":{"message":"Нужен base_revision"}}' }] } });
    const step = liveTurnsOfChat("c1")[0].items[0] as any;
    expect(step.status).toBe("error");
    expect(JSON.parse(step.args)).toEqual({ items: [{ text: "a" }] });
    expect(step.output).toContain("Нужен base_revision");
  });

  it("обновляет черновик финальным проверенным текстом перед закрытием", () => {
    const turn = newTurn();
    turn.onEvent(text("черновик"));
    turn.replaceFinalText("Ответ после проверки.");
    expect(liveTurnsOfChat("c1")[0].items).toEqual([expect.objectContaining({ kind: "text", text: "Ответ после проверки." })]);
    expect(turn.partialText()).toBe("Ответ после проверки.");
  });

  it("finish: убирает снимок у всех, последний текст уходит в пузырь, шаги — в историю", () => {
    const turn = newTurn();
    turn.onEvent(text("Смотрю файл"));
    turn.onEvent(toolStart("t1", "read", { path: "/home/taskflow/a.txt" }));
    turn.onEvent(toolEnd("t1"));
    turn.onEvent(toolStart("t2", "bash", { command: "false" }));
    turn.onEvent(text("Готово"));
    expect(liveTurnsOfChat("c1")).toHaveLength(1);

    const saved = turn.finish();
    expect(liveTurnsOfChat("c1")).toHaveLength(0);
    expect(sent.at(-1)?.event).toMatchObject({ type: "chats:live", turn: null });
    expect(saved?.items.map((i) => i.kind)).toEqual(["text", "step", "step"]);
    expect(saved?.items[1]).toMatchObject({ tool: "read", detail: "~/a.txt", status: "done" });
    // Незакрытый шаг при обрыве хода — ошибка, а не вечный «идёт».
    expect(saved?.items[2]).toMatchObject({ tool: "bash", status: "error" });
    expect(saved?.duration_ms).toBeGreaterThanOrEqual(0);
  });

  it("ход без шагов — в историю ничего", () => {
    const turn = newTurn();
    turn.onEvent(text("Просто ответ"));
    expect(turn.finish()).toBeNull();
  });

  it("второй ход той же роли в чате не трогает ленту первого", () => {
    const first = newTurn();
    first.onEvent(toolStart("t1", "read", { path: "/a" }));
    const second = newTurn();
    second.onEvent(toolStart("t9", "bash", { command: "x" }));
    expect(second.finish()).toBeNull();
    expect(liveTurnsOfChat("c1")).toHaveLength(1);
    expect(liveTurnsOfChat("c1")[0].items).toHaveLength(1);
    expect(sent.some((s) => s.event.turn === null)).toBe(false);
  });

  it("строка «БЫСТРО:» Помощника владельца в живом тексте не видна, даже недописанная", () => {
    expect(stripQuickRepliesLine("Ответ\nБЫСТРО: да | нет")).toBe("Ответ");
    expect(stripQuickRepliesLine("Ответ\nБЫС")).toBe("Ответ");
    expect(stripQuickRepliesLine("Ответ\nБыстрый текст")).toBe("Ответ\nБыстрый текст");
  });
});

const think = (type: string, delta?: string) => ({
  type: "message_update",
  assistantMessageEvent: { type, delta },
});

describe("размышления роли (28.09.2026)", () => {
  it("пока думает — последняя законченная фраза, потом null", () => {
    vi.useFakeTimers();
    const turn = newTurn();
    turn.onEvent(think("thinking_start"));
    expect(sent).toHaveLength(1);
    expect(sent[0].event.turn.thinking).toBe("");

    turn.onEvent(think("thinking_delta", "Пользователь просит сводку. Сначала посмотрю до"));
    vi.advanceTimersByTime(LIVE_BROADCAST_MS);
    expect(liveTurnsOfChat("c1")[0].thinking).toBe("Пользователь просит сводку.");

    turn.onEvent(think("thinking_delta", "ску.\n"));
    vi.advanceTimersByTime(LIVE_BROADCAST_MS);
    expect(liveTurnsOfChat("c1")[0].thinking).toBe("Сначала посмотрю доску.");

    turn.onEvent(think("thinking_end"));
    expect(liveTurnsOfChat("c1")[0].thinking).toBeNull();
  });

  it("полный текст размышления — элементом хода (30.09.2026)", () => {
    vi.useFakeTimers();
    const turn = newTurn();
    turn.onEvent(think("thinking_start"));
    expect(sent.at(-1)!.event.turn.items).toEqual([
      expect.objectContaining({ kind: "thinking", tool: "thinking", text: "", status: "running" }),
    ]);
    turn.onEvent(think("thinking_delta", "Смотрю доску. token=abcdef123 "));
    turn.onEvent(think("thinking_delta", "и сравниваю"));
    vi.advanceTimersByTime(LIVE_BROADCAST_MS);
    const live = liveTurnsOfChat("c1")[0].items[0] as any;
    expect(live.text).toBe("Смотрю доску. token=••• и сравниваю");
    expect(live.status).toBe("running");
    turn.onEvent(think("thinking_end"));
    const done = liveTurnsOfChat("c1")[0].items[0] as any;
    expect(done.status).toBe("done");
    expect(done.ended_at).toBeTruthy();
  });

  it("текст ответа или шаг закрывают размышление, в историю оно идёт", () => {
    vi.useFakeTimers();
    const turn = newTurn();
    turn.onEvent(think("thinking_start"));
    turn.onEvent(think("thinking_delta", "Надо проверить файл."));
    turn.onEvent(toolStart("t1", "read", { path: "/tmp/a" }));
    expect(liveTurnsOfChat("c1")[0].thinking).toBeNull();
    turn.onEvent(toolEnd("t1"));
    const saved = turn.finish()!.items;
    expect(saved.map((it) => it.kind)).toEqual(["thinking", "step"]);
    expect(saved[0]).toMatchObject({ text: "Надо проверить файл.", status: "done" });
  });

  it("ход только с размышлением и ответом тоже сохраняет размышление", () => {
    const turn = newTurn();
    turn.onEvent(think("thinking_start"));
    turn.onEvent(think("thinking_delta", "Коротко ответить."));
    turn.onEvent(text("Готово."));
    expect(turn.finish()!.items).toEqual([
      expect.objectContaining({ kind: "thinking", text: "Коротко ответить.", status: "done" }),
    ]);
  });

  it("пустое законченное размышление не показывается и не сохраняется", () => {
    const turn = newTurn();
    turn.onEvent(think("thinking_start"));
    turn.onEvent(think("thinking_end"));
    turn.onEvent(text("Ответ."));
    expect(liveTurnsOfChat("c1")[0].items).toEqual([expect.objectContaining({ kind: "text", text: "Ответ." })]);
    expect(turn.finish()).toBeNull();
  });

  it("фраза: без разметки, ключи затёрты, недописанное не берётся", () => {
    expect(lastThinkingPhrase("**План:** проверить")).toBe("План:");
    expect(lastThinkingPhrase("начало без точки")).toBe("");
    expect(lastThinkingPhrase("token=abcdef123 в конфиге.")).toBe("token=••• в конфиге.");
  });
});

describe("подпись шага", () => {
  it("путь, команда, поиск, прочие инструменты", () => {
    expect(stepDetail("read", { path: "/home/taskflow/p/a.ts" })).toBe("~/p/a.ts");
    expect(stepDetail("bash", { command: "npm\n  test" })).toBe("npm test");
    expect(stepDetail("grep", { pattern: "foo", path: "/Users/taskflow/x" })).toBe("foo — ~/x");
    expect(stepDetail("taskflow_create_task", { title: "Позвонить" })).toBe("новая задача — Позвонить");
    expect(stepDetail("taskflow_taskflow_agents", {})).toBe("кто на связи");
    expect(stepDetail("web_search", { query: "погода" })).toBe("погода");
    expect(stepDetailFallback("taskflow_taskflow_project_tasks", null)).toBe("задачи проекта");
    expect(stepDetailFallback("read", null)).toBeNull();
    expect(stepDetail("mcp", { tool: "taskflow_taskflow_status" })).toBe("сводка доски");
    expect(stepDetail("mcp", { tool: "taskflow_taskflow_kb_search", args: { query: "стриминг" } })).toBe(
      "поиск в базе знаний — стриминг",
    );
    expect(stepDetail("mcp", { tool: "other_server_do_thing" })).toBe("other server do thing");
    expect(stepDetail("mcp", {})).toBeNull();
    expect(stepDetail("bash", null)).toBeNull();
    expect(stepDetail("bash", { command: "x".repeat(500) })!.length).toBeLessThanOrEqual(140);
  });

  it("ключи затираются", () => {
    expect(redactSecrets("curl -H 'Authorization: Bearer abc.def'")).not.toContain("abc.def");
    expect(redactSecrets("TOKEN=supersecret123 run")).toBe("TOKEN=••• run");
    expect(redactSecrets("key sk-ant-abcdefghijklmnop")).not.toContain("abcdefghijklmnop");
    expect(redactSecrets("a".repeat(64))).toBe("•••");
  });
});

describe("текст о сорванном ходе", () => {
  it("тишина, потолок, занятость, прочее", () => {
    expect(chatRunFailureText({ code: "CHAT_RUN_IDLE", limitMs: 180_000 })).toContain("3 мин не было никаких действий");
    expect(chatRunFailureText({ code: "CHAT_RUN_CEILING", limitMs: 1_800_000 })).toContain("дольше 30 мин");
    expect(chatRunFailureText({ code: "CHAT_RUN_BUDGET" })).toContain("исчерпан лимит вызовов инструментов за ход");
    expect(chatRunFailureText({ code: "CHAT_RUN_BUSY" })).toBe("");
    expect(chatRunFailureText(new Error("model_not_available: x\nStderr: boom"))).toBe(
      "Не смог ответить: model_not_available: x",
    );
  });
});

describe("конверт ответа роли (01.10.2026)", () => {
  const envelope = [
    "Нашёл главное.",
    "",
    "```",
    "ok: true",
    "output: |",
    "  Решение зафиксировано.",
    "",
    "  - 8 шагов: миграция → тесты.",
    "artifacts:",
    "  - задача 2b2638a2",
    "error: null",
    "next_hint: |",
    "  Дай ответ на 4 пункта.",
    "needs_human: true",
    "```",
    "",
    "Жду твой DAG.",
  ].join("\n");

  it("оставляет только output, текст вокруг не трогает", () => {
    expect(unwrapRoleEnvelope(envelope)).toBe(
      "Нашёл главное.\n\nРешение зафиксировано.\n\n- 8 шагов: миграция → тесты.\n\nЖду твой DAG.",
    );
  });

  it("недописанный конверт живого хода — уже без обёртки", () => {
    expect(unwrapRoleEnvelope("```\nok: true\noutput: |\n  Решение зафикс")).toBe("Решение зафикс");
    expect(unwrapRoleEnvelope("```\nok: true\nout")).toBe("");
  });

  it("конверт без обрамления и с полями в кавычках", () => {
    expect(
      unwrapRoleEnvelope("ok: true\n\noutput: |\n **Принято.**\n\n Дальше.\nartifacts: null\nerror: null"),
    ).toBe("**Принято.**\n\nДальше.");
    expect(
      unwrapRoleEnvelope("`ok: true`\n`output:`\nДа, так.\n\nВторой абзац.\n`artifacts: null`\n`needs_human: false`"),
    ).toBe("Да, так.\n\nВторой абзац.");
  });

  it("обычный код и текст без конверта не меняются", () => {
    const code = "Вот:\n```ts\nconst ok = true;\n```";
    expect(unwrapRoleEnvelope(code)).toBe(code);
    expect(unwrapRoleEnvelope("```yaml\nok: maybe\n```")).toBe("```yaml\nok: maybe\n```");
    const json = "Пример:\n```json\n{\"ok\": true}\n```";
    expect(unwrapRoleEnvelope(json)).toBe(json);
    expect(unwrapRoleEnvelope("Сервер ответил ok: true — всё хорошо.")).toBe("Сервер ответил ok: true — всё хорошо.");
  });

  it("в живом снимке конверт тоже снят", () => {
    const turn = newTurn();
    turn.onEvent(text("```\nok: true\noutput: |\n  Готово.\n```"));
    expect(liveTurnsOfChat("c1")[0].items).toEqual([expect.objectContaining({ kind: "text", text: "Готово." })]);
  });
});

describe("расход хода под ответом", () => {
  beforeEach(() => _resetLiveTurnsForTests());
  const start = () => startLiveTurn({ chatId: "cu", userId: "r", name: "R", audience: () => [] });
  const piEnd = (usage: any) => ({ type: "message_end", message: { role: "assistant", model: "m1", usage } });

  it("складывает расход всех ответов модели за ход, цена из Pi", () => {
    const turn = start();
    turn.onEvent(text("а"));
    turn.onEvent(piEnd({ input: 100, output: 20, cacheRead: 900, cacheWrite: 0, cost: { total: 0.01 } }));
    turn.onEvent(text("б"));
    turn.onEvent(piEnd({ input: 50, output: 30, cacheRead: 1000, cacheWrite: 10, cost: { total: 0.02 } }));
    turn.onEvent({ type: "message_end", message: { role: "user", usage: { input: 999 } } });
    const saved = turn.finish();
    expect(saved?.items).toEqual([]);
    expect(saved?.usage).toMatchObject({ input: 150, output: 50, cache_read: 1900, cache_write: 10, model: "m1", context: 1060, calls: 2 });
    expect(saved?.usage?.cost_usd).toBeCloseTo(0.03);
    expect(saved?.usage?.generation_ms).not.toBeNull();
  });

  it("внешний агент: итог turn_usage", () => {
    const turn = start();
    turn.onEvent({ type: "turn_usage", usage: { input: 3, output: 40, cacheRead: 5000, cacheWrite: 200, costUsd: 0.05, generationMs: 2000, model: "opus" } });
    expect(turn.finish()?.usage).toEqual({ input: 3, output: 40, cache_read: 5000, cache_write: 200, cost_usd: 0.05, generation_ms: 2000, model: "opus", context: 5203, calls: 1 });
  });

  it("без расхода и шагов — по-прежнему null", () => {
    const turn = start();
    turn.onEvent(text("привет"));
    expect(turn.finish()).toBeNull();
  });
});

it("учитывает MCP и пакетные операции один раз даже при повторе результата",()=>{
  const turn=newTurn();
  turn.onEvent(toolStart("m","mcp",{tool:"list_tasks"}));
  turn.onEvent(toolEnd("m"));
  const result={details:{operation_calls:[{id:"b:1",tool:"taskflow_recall",isError:true}]}};
  turn.onEvent(toolStart("b","taskflow_batch",{}));
  turn.onEvent({type:"tool_execution_update",partialResult:result});
  turn.onEvent({...toolEnd("b"),result});
  turn.finish();
  expect(turn.requestCalls).toEqual(expect.arrayContaining([
    {tool:"mcp",operation:"list_tasks",outcome:"ok"},{tool:"taskflow_recall",outcome:"error"}
  ]));
  expect(turn.requestCalls).toHaveLength(3);
});

it("имена ресурсов берёт из вызова, включая чтение и пакет",()=>{
  const turn=newTurn();
  turn.onEvent(toolStart("s","taskflow_use_skill",{name:"plan-day",task:"private"}));
  turn.onEvent(toolEnd("s",true));
  turn.onEvent(toolStart("r","read",{path:"/private/skills/notes/SKILL.md"}));
  turn.onEvent(toolEnd("r"));
  turn.onEvent({...toolEnd("b"),result:{details:{operation_calls:[{id:"b:1",tool:"taskflow_use_skill",skill:{name:"docs"},isError:false}]}}});
  turn.finish();
  expect(turn.requestCalls).toMatchObject([{skillName:"plan-day"},{skillName:"notes"},{skillName:"docs"}]);
  expect(JSON.stringify(turn.requestCalls)).not.toContain("private");
});

it("сохраняет шаг сдачи пункта в живом ходе",()=>{
  const turn=newTurn();
  turn.onEvent(toolStart("submit","taskflow_work_item_submit",{}));
  turn.onEvent(toolEnd("submit"));
  const steps=turn.finish()?.items ?? [];
  expect(steps.some(item=>item.kind==="step" && item.tool==="taskflow_work_item_submit")).toBe(true);
});
