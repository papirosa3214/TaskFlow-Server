import { describe, expect, it, vi } from "vitest";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { installSteeringBoundary } from "../src/runtime/steeringBoundary.js";
import { isServerRefusal } from "../src/runtime/serverRefusal.js";
import { sendServerGuidance } from "../src/runtime/serverGuidance.js";

const guidance = { source: "runtime_guards", text: "Исправь аргументы и продолжи поручение.", toolCallId: "call-1" };

describe("происхождение служебных подсказок", () => {
  it("Pi получает отдельное custom-событие, без нового пользовательского хода", async () => {
    const enqueue = vi.fn();
    const session = { agent: { steer: enqueue }, steer: vi.fn(), prompt: vi.fn(), sendCustomMessage: vi.fn() };
    await sendServerGuidance(session, guidance);
    expect(enqueue).toHaveBeenCalledTimes(1);
    const message = enqueue.mock.calls[0][0];
    expect(message).toMatchObject({ role: "custom", customType: "taskflow_server_guidance", display: false,
      details: { origin: "taskflow_server", source: "runtime_guards", toolCallId: "call-1" } });
    expect(session.steer).not.toHaveBeenCalled();
    expect(session.prompt).not.toHaveBeenCalled();
    expect(session.sendCustomMessage).not.toHaveBeenCalled();
  });

  it("источник виден модели и после записи/чтения сессии и преобразования SDK", async () => {
    let persisted: any;
    await sendServerGuidance({ agent: { steer: (message: any) => { persisted = JSON.parse(JSON.stringify(message)); } } }, guidance);
    const [wire] = convertToLlm([persisted]);
    expect(wire.role).toBe("user"); // Ограничение протокола SDK: происхождение должно быть в content.
    const text = JSON.stringify(wire.content);
    expect(text).toContain("Служебная подсказка сервера TaskFlow");
    expect(text).toContain("не сообщение владельца");
    expect(text).toContain("не новая задача");
    expect(text).toContain("runtime_guards");
    expect(text).toContain(guidance.text);
  });

  it("CLI/ACP с интерфейсом steer получают тот же явный источник в тексте", async () => {
    const steer = vi.fn().mockResolvedValue(undefined);
    await sendServerGuidance({ steer }, guidance);
    expect(steer).toHaveBeenCalledTimes(1);
    expect(steer.mock.calls[0][0]).toContain("не сообщение владельца");
    expect(steer.mock.calls[0][0]).toContain(guidance.text);
  });

  it("не посылает пустые подсказки", async () => {
    const steer = vi.fn();
    await sendServerGuidance({ steer }, { source: "runtime_guards", text: "  " });
    expect(steer).not.toHaveBeenCalled();
  });

  it("ошибка доставки не вызывает повторную отправку другим транспортом", async () => {
    const steer = vi.fn();
    await expect(sendServerGuidance({ agent: { steer: () => { throw new Error("closed"); } }, steer }, guidance)).rejects.toThrow("closed");
    expect(steer).not.toHaveBeenCalled();
  });

  it("не изменяет обычный user-ввод при преобразовании SDK", () => {
    const owner = { role: "user" as const, content: [{ type: "text" as const, text: "Моё уточнение" }], timestamp: 0 };
    expect(convertToLlm([owner])[0]).toEqual(owner);
  });
});


it("реальный Pi loop учитывает серверную подсказку, но не снимает уже готовые вызовы", async () => {
  const sdk = await import("@earendil-works/pi-agent-core");
  const calls: string[] = [], contexts: any[] = [];
  const model = { id: "fixture", name: "fixture", api: "openai-completions", provider: "fixture", baseUrl: "", reasoning: false,
    input: ["text"], cost: {input:0,output:0,cacheRead:0,cacheWrite:0}, contextWindow:10000,maxTokens:1000 };
  let session: any;
  let active = 0, peak = 0;
  const agent = new sdk.Agent({
    initialState: { model, tools: [{ name: "act", label: "act", description: "fixture", parameters: Type.Object({id:Type.String()}),
      execute: async (_id: string, args: any) => {
        calls.push(args.id);
        if (args.id === "first") await sendServerGuidance(session, guidance);
        return { content: [{type:"text",text:"ok"}], details:{} };
      } }] },
    convertToLlm,
    streamFn: async (_model: any, context: any) => {
      peak = Math.max(peak, ++active);
      contexts.push(structuredClone(context.messages));
      const first = contexts.length === 1;
      const message = { role:"assistant", content:first
        ? ["first","obsolete"].map(id=>({type:"toolCall",id,name:"act",arguments:{id}}))
        : [{type:"text",text:"Готово"}], api:model.api,provider:model.provider,model:model.id,
        stopReason:first?"toolUse":"stop",timestamp:Date.now(),
        usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}} };
      return { async *[Symbol.asyncIterator]() { active--; yield {type:"done",reason:message.stopReason,message}; }, result:async()=>message };
    },
  });
  session = { agent, getSteeringMessages: () => [] };
  installSteeringBoundary(session);
  await agent.prompt("Поручение владельца");
  // Владелец 29.11.2026: инфо-подсказка не рвёт очередь — оба вызова из пачки выполняются.
  expect(calls).toEqual(["first", "obsolete"]);
  expect(contexts).toHaveLength(2); // Исходный запрос + продолжение после результатов инструментов.
  expect(peak).toBe(1);
  const custom = agent.state.messages.find((m:any)=>m.role==="custom");
  expect(custom.details.origin).toBe("taskflow_server");
  // Подсказка добавляется информацией в следующий запрос, а не отказом в результате.
  expect(JSON.stringify(contexts[1])).toContain("не сообщение владельца");
  const noRefusal = contexts[1].find((m:any)=>m.role==="toolResult" && m.toolCallId==="obsolete");
  expect(isServerRefusal(JSON.stringify(noRefusal?.content ?? ""))).toBe(false);
});
