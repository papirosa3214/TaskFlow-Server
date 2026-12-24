import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AcpUpdateTranslator, acpFailureMessage, createAcpAgentSession, listAcpCapabilities, listAcpModels } from "../src/runtime/acpAgentSession.js";

const FAKE = path.resolve(__dirname, "fixtures/fake-acp-agent.mjs");
const sessions: Array<{ dispose(): void }> = [];

function start(extra: Record<string, unknown> = {}) {
  const logFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "acp-test-")), "log.jsonl");
  const events: any[] = [];
  const { env: extraEnv, ...rest } = extra;
  return createAcpAgentSession({
    cwd: os.tmpdir(),
    command: process.execPath,
    args: [FAKE],
    systemPrompt: "ИНСТРУКЦИЯ",
    ...rest,
    env: { FAKE_ACP_LOG: logFile, ...((extraEnv as Record<string, string> | undefined) ?? {}) },
  }).then((session) => {
    sessions.push(session);
    session.subscribe((e) => events.push(e));
    const log = () =>
      fs.existsSync(logFile)
        ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
        : [];
    return { session, events, log };
  });
}

afterEach(() => {
  while (sessions.length) sessions.pop()!.dispose();
});

describe("acpAgentSession: внешний агент по ACP с поверхностью сессии Pi", () => {
  it("ход: мысль и текст идут событиями Pi, ответ ложится в историю, инструкция — только в первом ходе", async () => {
    const { session, events, log } = await start();
    await session.prompt("привет");
    expect(events.some((e) => e.assistantMessageEvent?.type === "thinking_delta")).toBe(true);
    const text = events
      .filter((e) => e.assistantMessageEvent?.type === "text_delta")
      .map((e) => e.assistantMessageEvent.delta)
      .join("");
    expect(text).toBe("эхо: привет");
    const last = session.state.messages.at(-1);
    expect(last).toMatchObject({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "эхо: привет" }] });
    expect(session.sessionId).toBe("fake-1");

    await session.prompt("ещё");
    const prompts = log().filter((e) => e.kind === "prompt");
    expect(prompts[0].text).toContain("ИНСТРУКЦИЯ");
    expect(prompts[1].text).not.toContain("ИНСТРУКЦИЯ");
    // Один процесс и одна сессия на весь разговор.
    expect(log().filter((e) => e.kind === "new")).toHaveLength(1);
  });

  it("инструмент: разрешение выдаётся сразу (как bypassPermissions у Claude Code), события начала и конца", async () => {
    const { session, events, log } = await start();
    await session.prompt("вызови инструмент");
    expect(log().find((e) => e.kind === "permission")?.outcome).toEqual({ outcome: "selected", optionId: "yes" });
    expect(events.find((e) => e.type === "tool_execution_start")).toMatchObject({ toolCallId: "t1", args: { path: "/tmp/x" } });
    expect(events.find((e) => e.type === "tool_execution_end")).toMatchObject({ toolCallId: "t1", isError: false });
  });

  it("abort останавливает ход: в истории — прерванный ответ", async () => {
    const { session } = await start();
    const running = session.prompt("жди");
    await new Promise((r) => setTimeout(r, 300));
    await session.abort();
    await running;
    expect(session.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
  });

  it("steer во время хода: уточнение уходит следующим ходом той же сессии", async () => {
    const { session, log } = await start();
    const running = session.prompt("жди");
    await new Promise((r) => setTimeout(r, 300));
    await session.steer("уточнение");
    await session.abort();
    await running;
    await session.prompt("дальше");
    const texts = log().filter((e) => e.kind === "prompt").map((e) => e.text);
    expect(texts.some((t) => t.includes("уточнение"))).toBe(true);
  });

  it("передаёт агенту MCP-серверы при создании сессии", async () => {
    const mcpServers = [{ name: "taskflow", command: "node", args: ["x.js"], env: [] }];
    const { session, log } = await start({ mcpServers });
    await session.prompt("привет");
    expect(log().find((e) => e.kind === "new")?.mcpServers).toEqual(mcpServers);
  });

  it("выбранная модель уходит агенту настройкой сессии и сообщается наверх", async () => {
    const seen: string[] = [];
    const { session, log } = await start({ model: "fake/b", onModel: (m: string) => seen.push(m) });
    await session.prompt("привет");
    expect(log().filter((e) => e.kind === "set_config")).toEqual([{ kind: "set_config", configId: "model", value: "fake/b" }]);
    expect(seen).toEqual(["fake/b"]);
  });

  it("без выбора остаётся модель агента, и наверх сообщается она", async () => {
    const seen: string[] = [];
    const { session, log } = await start({ onModel: (m: string) => seen.push(m) });
    await session.prompt("привет");
    expect(log().some((e) => e.kind === "set_config")).toBe(false);
    expect(seen).toEqual(["fake/a"]);
  });

  it("чужая модель не подменяется молча: ход падает с понятной ошибкой", async () => {
    const { session, log } = await start({ model: "fake/нет-такой" });
    await expect(session.prompt("привет")).rejects.toThrow(/нет модели «fake\/нет-такой»/);
    expect(log().some((e) => e.kind === "prompt")).toBe(false);
  });

  it("список моделей агента читается из его ответа на создание сессии", async () => {
    const models = await listAcpModels({ command: process.execPath, args: [FAKE], cwd: os.tmpdir() });
    expect(models).toEqual([{ id: "fake/a", title: "Модель А" }, { id: "fake/b", title: "Модель Б" }]);
  });

  it("уровень размышлений читается вместе с моделями и идёт настройкой сессии; off = none", async () => {
    const capabilities = await listAcpCapabilities({ command: process.execPath, args: [FAKE], cwd: os.tmpdir() });
    // Словарь TaskFlow: ACP «none» — это «off», «ultra» ролям не предлагается.
    expect(capabilities.thinkingLevels).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    expect(capabilities.currentThinkingLevel).toBe("medium");

    const { session, log } = await start({ model: "fake/b", thinkingLevel: "off" });
    await session.prompt("привет");
    expect(log().filter((e) => e.kind === "set_config")).toEqual([
      { kind: "set_config", configId: "model", value: "fake/b" },
      { kind: "set_config", configId: "reasoning_effort", value: "none" },
    ]);
  });

  it("отказ агента называется вместе с моделью, а не голым Internal error", async () => {
    // Провайдер отказывает (402/нет подписки) — ACP отдаёт «Internal error» и
    // data.details. Пилюля показывает модель, иначе непонятно, что менять.
    expect(acpFailureMessage("Internal error", "custom:probe:fast")).toContain("«custom:probe:fast»");
    expect(acpFailureMessage("Internal error [admitted_turn_failed]", "custom:probe:fast")).toContain("провайдер отказал");
    expect(acpFailureMessage("таймаут", null)).toBe("внешний агент не ответил: таймаут");
  });

  it("текущий уровень агенту не переставляется, чужой — ошибка, а не тихая подмена", async () => {
    const { session, log } = await start({ thinkingLevel: "medium" });
    await session.prompt("привет");
    expect(log().some((e) => e.kind === "set_config")).toBe(false);

    const foreign = await start({ thinkingLevel: "турбо" });
    await expect(foreign.session.prompt("привет")).rejects.toThrow(/нет уровня размышлений «турбо»/);
  });
});

describe("acpAgentSession: одна сессия на разговор, а не новая на каждое сообщение", () => {
  it("resumeSessionId продолжает сессию через session/load: новой не создаёт, инструкцию повторно не шлёт", async () => {
    const { session, log } = await start({ resumeSessionId: "fake-saved" });
    await session.prompt("привет");
    const kinds = log().map((e) => e.kind);
    expect(kinds).toContain("load");
    expect(kinds).not.toContain("new");
    expect(log().find((e) => e.kind === "load")?.sessionId).toBe("fake-saved");
    const prompt = log().find((e) => e.kind === "prompt");
    expect(prompt?.sessionId).toBe("fake-saved");
    expect(prompt?.text).not.toContain("ИНСТРУКЦИЯ");
    expect(session.sessionId).toBe("fake-saved");
  });

  it("сессия пропала (load → null): создаётся новая, инструкция идёт с первым ходом", async () => {
    const { session, log } = await start({ resumeSessionId: "gone-42" });
    await session.prompt("привет");
    const kinds = log().map((e) => e.kind);
    expect(kinds).toContain("load");
    expect(kinds).toContain("new");
    expect(log().find((e) => e.kind === "prompt")?.text).toContain("ИНСТРУКЦИЯ");
    expect(session.sessionId).toBe("fake-1");
  });

  it("продолжение без configOptions и с выбранной моделью: уходим в новую, выбор не теряется", async () => {
    const { session, log } = await start({ resumeSessionId: "nocfg-1", model: "fake/b" });
    await session.prompt("привет");
    const kinds = log().map((e) => e.kind);
    expect(kinds).toContain("load");
    expect(kinds).toContain("new");
    expect(log().find((e) => e.kind === "set_config")).toMatchObject({ configId: "model", value: "fake/b" });
    expect(session.sessionId).toBe("fake-1");
  });
});

it("projects Pi ACP public captions and late metadata without leaking raw input",()=>{
  const events:any[]=[];
  const translator=new AcpUpdateTranslator(event=>events.push(event),true);
  translator.update({sessionUpdate:"tool_call",toolCallId:"a",title:"terminal",kind:"execute"});
  translator.update({sessionUpdate:"tool_call_update",toolCallId:"a",rawInput:{command:"git status --short; echo PRIVATE_ARG"}});
  translator.update({sessionUpdate:"tool_call_update",toolCallId:"a",status:"completed"});
  translator.update({sessionUpdate:"tool_call_update",toolCallId:"a",status:"completed"});
  expect(events).toEqual([
    {type:"tool_execution_start",toolCallId:"a",toolName:"execute",args:{},publicToolDescription:"Запускает команду"},
    {type:"public_tool_description",toolCallId:"a",publicToolDescription:"Проверяет состояние репозитория"},
    {type:"tool_execution_end",toolCallId:"a",isError:false},
  ]);
  expect(JSON.stringify(events)).not.toContain("PRIVATE_ARG");
});


describe("acpAgentSession: расход хода", () => {
  const usages = (events: any[]) => events.filter((e) => e.type === "turn_usage").map((e) => e.usage);

  it("ACP ответ с usage: input без кэша, кэш и output раздельно", async () => {
    const { session, events } = await start();
    await session.prompt("расход");
    expect(usages(events)).toEqual([{
      input: 15, output: 10, cacheRead: 5, cacheWrite: 0, costUsd: null,
      generationMs: null, model: "fake/a", contextTokens: 20, calls: 1,
    }]);
  });

  it("Grok Build: _meta.usage за ход, input без cachedReadTokens", async () => {
    const { session, events } = await start();
    await session.prompt("grok");
    expect(usages(events)).toMatchObject([{ input: 80, output: 5, cacheRead: 20, cacheWrite: 0, calls: 2 }]);
  });

  it("Goose: кумулятивный usage превращается в расход текущего хода", async () => {
    const { session, events } = await start({ env: { FAKE_ACP_AGENT_NAME: "goose" } });
    await session.prompt("гусь");
    await session.prompt("гусь");
    expect(usages(events).map((u: any) => ({ input: u.input, output: u.output }))).toEqual([
      { input: 100, output: 5 },
      { input: 100, output: 5 },
    ]);
  });

  it("если агент не прислал usage, turn_usage не выдумывается", async () => {
    const { session, events } = await start();
    await session.prompt("привет");
    expect(usages(events)).toEqual([]);
  });
});
