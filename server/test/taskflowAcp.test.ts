import { describe, expect, it } from "vitest";
import { createTaskflowAcpApp, bridgeFromEnv, createHttpBridge } from "../src/runtime/taskflowAcp.js";
import { client, methods, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";

describe("taskflowAcp", () => {
  it("без токена не ходит в LAN-owner и говорит задать TASKFLOW_TOKEN", async () => {
    const bridge = bridgeFromEnv({});
    expect(await bridge.openSession()).toBe("taskflow-unconfigured");
    const text = await bridge.prompt("x", "привет", new AbortController().signal);
    expect(text).toContain("TASKFLOW_TOKEN");
    expect(text).toContain("api_token");
  });

  it("с существующим chatId не требует владельца для session/new", async () => {
    const bridge = createHttpBridge({
      baseUrl: "http://127.0.0.1:3001", token: "tf_test", roleId: "u-secretary", chatId: "chat-secretary",
      fetchImpl: async () => { throw new Error("network must not run"); },
    });
    expect(await bridge.openSession()).toBe("chat-secretary");
  });

  it("owner-turn открывает только chat-secretary без динамического выбора чата", async () => {
    const calls: string[] = [];
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method || "GET"} ${url}`);
      if (url.endsWith("/api/acp/taskflow/turns") && init?.method === "POST") {
        return Response.json({
          id: "turn-1", chat_id: "chat-secretary", owner_message_id: "owner-1",
          status: "running", seq: 0, events_url: "/api/acp/taskflow/turns/turn-1/events",
        }, { status: 202 });
      }
      if (url.includes("/api/acp/taskflow/turns/turn-1/events")) {
        return sse([{ seq: 1, type: "end", status: "end_turn", text: "сделано", reply_message_id: "reply-1" }]);
      }
      throw new Error(`unexpected request: ${url}`);
    };
    const bridge = createHttpBridge({
      baseUrl: "http://127.0.0.1:3001", token: "tf_test", runtimeToken: "tf_runtime", roleId: "u-secretary",
      fetchImpl: fetchImpl as typeof fetch, sleep: async () => {},
    });
    expect(await bridge.openSession()).toBe("chat-secretary");
    expect(await bridge.prompt("chat-secretary", "привет", new AbortController().signal)).toBe("сделано");
    expect(calls[0]).toContain("/api/acp/taskflow/turns");
    expect(calls.some((call) => call.includes("/messages"))).toBe(false);
    expect(calls.some((call) => call.includes("/api/threads/with-role"))).toBe(false);
  });

  it("возвращает каталог и текущую модель помощника", async () => {
    const calls: string[] = [];
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method || "GET"} ${url}`);
      if (url.endsWith("/api/roles/secretary/models")) {
        return Response.json({
          current: "opencode-go/beam-free",
          models: [
            { id: "opencode-go/beam-free", title: "Beam Free", provider: "opencode-go", modelID: "beam-free", thinkingLevels: ["low", "medium", "high"] },
            { id: "openai-codex/gpt-6-luna", title: "GPT-6 Luna", provider: "openai-codex", modelID: "gpt-6-luna", thinkingLevels: ["low", "high"] },
          ],
        });
      }
      throw new Error(`unexpected request: ${url}`);
    };
    const bridge = createHttpBridge({
      baseUrl: "http://127.0.0.1:3001", token: "tf_test", roleId: "u-secretary", fetchImpl: fetchImpl as typeof fetch,
    });
    const catalog = await bridge.models();
    expect(catalog.current).toBe("opencode-go/beam-free");
    expect(catalog.models.map((model) => model.id)).toEqual(["opencode-go/beam-free", "openai-codex/gpt-6-luna"]);
    expect(calls).toEqual(["GET http://127.0.0.1:3001/api/roles/secretary/models"]);
  });

  it("меняет routing только secretary через отдельный runtime-токен", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith("/api/runtime/routing/secretary") && init?.method === "PUT") {
        return Response.json({ role: "secretary", primary: "openai-codex/gpt-6-luna", fallbacks: ["opencode-go/beam-free"] });
      }
      if (url.endsWith("/api/roles/secretary/models")) {
        return Response.json({ current: "openai-codex/gpt-6-luna", models: [] });
      }
      throw new Error(`unexpected request: ${url}`);
    };
    const bridge = createHttpBridge({
      baseUrl: "http://127.0.0.1:3001", token: "tf_test", runtimeToken: "tf_runtime", roleId: "u-secretary",
      fetchImpl: fetchImpl as typeof fetch,
    });
    await bridge.setModel("openai-codex/gpt-6-luna");
    expect(calls[0]?.url).toBe("http://127.0.0.1:3001/api/runtime/routing/secretary");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ primary: "openai-codex/gpt-6-luna" });
    expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe("Bearer tf_runtime");
    expect((await bridge.models()).current).toBe("openai-codex/gpt-6-luna");
    expect(new Headers(calls[1]?.init?.headers).get("authorization")).toBe("Bearer tf_test");
  });
});

describe("TaskFlow ACP failures", () => {
  it("returns refusal instead of pretending a failed prompt succeeded", async () => {
    const notifications: unknown[] = [];
    const bridge = createHttpBridge({
      baseUrl: "http://taskflow.test", token: "tf_ai", roleId: "u-secretary", runtimeToken: "tf_runtime", chatId: "chat-secretary",
      fetchImpl: async () => Response.json({ error: "runtime auth required" }, { status: 403 }),
    });
    const peer = client().onNotification(methods.client.session.update, ({ params }) => {
      notifications.push(params);
    });
    const response = await peer.connectWith(createTaskflowAcpApp(bridge), async (ctx) => {
      await ctx.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientCapabilities: {},
        clientInfo: { name: "acp-test", version: "1" },
      });
      return ctx.request(methods.agent.session.prompt, {
        sessionId: "chat-secretary",
        prompt: [{ type: "text", text: "сделай" }],
      });
    });
    expect(response.stopReason).toBe("refusal");
    expect(notifications).toEqual([]);
  });
});

describe("TaskFlow ACP model discovery", () => {
  const catalog = {
    current: "opencode-go/hungerg-free",
    models: [{ id: "opencode-go/hungerg-free", title: "HungerG", provider: "opencode-go", modelID: "hungerg-free" }],
  };

  it("uses the OpenBot model/list wire shape without mutating routing", async () => {
    let mutations = 0;
    const bridge = {
      openSession: async () => "chat-secretary",
      prompt: async () => "ok",
      cancel: async () => {},
      models: async () => catalog,
      setModel: async () => { mutations += 1; },
    };
    const peer = client();
    await peer.connectWith(createTaskflowAcpApp(bridge), async (ctx) => {
      await ctx.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientCapabilities: {},
        clientInfo: { name: "openbot-shape-test", version: "1" },
      });
      const listed = await ctx.request("model/list", {}) as any;
      expect(listed.data[0]).toMatchObject({
        model: "opencode-go/hungerg-free",
        displayName: "opencode-go/HungerG",
        reasoningEffortConfigurable: false,
      });
      expect(listed.data[0].supportedReasoningEfforts).toBeUndefined();
      expect(mutations).toBe(0);
    });
  });

  it("changes the secretary model only through explicit session/set_model", async () => {
    const selected: string[] = [];
    const bridge = {
      openSession: async () => "chat-secretary",
      prompt: async () => "ok",
      cancel: async () => {},
      models: async () => catalog,
      setModel: async (model: string) => { selected.push(model); },
    };
    const peer = client();
    await peer.connectWith(createTaskflowAcpApp(bridge), async (ctx) => {
      await ctx.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientCapabilities: {},
        clientInfo: { name: "openbot-shape-test", version: "1" },
      });
      await ctx.request("session/set_model", { sessionId: "chat-secretary", modelId: catalog.models[0].id });
      expect(selected).toEqual([catalog.models[0].id]);
      await expect(ctx.request("session/set_model", {
        sessionId: "chat-secretary", modelId: "not-in-catalog",
      })).rejects.toThrow();
      expect(selected).toEqual([catalog.models[0].id]);
    });
  });

  it("does not expose a generic model selector during side-effect-free session discovery", async () => {
    const bridge = {
      openSession: async () => "chat-secretary",
      prompt: async () => "ok",
      cancel: async () => {},
      models: async () => catalog,
      setModel: async () => { throw new Error("discovery must not mutate"); },
    };
    const peer = client();
    await peer.connectWith(createTaskflowAcpApp(bridge), async (ctx) => {
      await ctx.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientCapabilities: {},
        clientInfo: { name: "openbot-shape-test", version: "1" },
      });
      const setup = await ctx.request(methods.agent.session.new, { cwd: "/home/taskflow", mcpServers: [] }) as any;
      expect(setup.models.currentModelId).toBe(catalog.current);
      expect(setup.models.availableModels[0]).toMatchObject({
        modelId: catalog.models[0].id, name: "opencode-go/HungerG", _meta: { supportsReasoningEffort: false },
      });
      expect(setup.configOptions ?? []).toEqual([]);
    });
  });
});

function sse(events: Array<Record<string, unknown>>): Response {
  return new Response(events.map((event) => `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

describe("TaskFlow ACP owner turns", () => {
  it("создаёт turn только с prompt/client_message_id, слушает live SSE и отменяет его", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    let released = false;
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const encoder = new TextEncoder();
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, init });
      if (url.endsWith("/api/acp/taskflow/turns") && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        expect(body.prompt).toBe("сделай");
        expect(body.client_message_id).toEqual(expect.any(String));
        expect(Object.keys(body).sort()).toEqual(["chat_id", "client_message_id", "prompt"]);
        expect(body.chat_id).toBe("chat-secretary");
        return Response.json({
          id: "turn-1", chat_id: "chat-secretary", owner_message_id: "owner-1",
          status: "running", seq: 0, events_url: "/api/acp/taskflow/turns/turn-1/events",
        }, { status: 202 });
      }
      if (url.includes("/turn-1/events")) {
        if (released) {
          return sse([{ seq: 2, type: "end", status: "end_turn", text: "готово", reply_message_id: "reply-1" }]);
        }
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            controller.enqueue(encoder.encode(
              "id: 1\nevent: live_text\ndata: {\"seq\":1,\"type\":\"live_text\",\"text\":\"живой текст\"}\n\n",
            ));
          },
        }), { headers: { "content-type": "text/event-stream" } });
      }
      if (url.endsWith("/turn-1") && init?.method === "DELETE") {
        released = true;
        streamController?.enqueue(encoder.encode(
          "id: 2\nevent: end\ndata: {\"seq\":2,\"type\":\"end\",\"status\":\"end_turn\",\"text\":\"готово\",\"reply_message_id\":\"reply-1\"}\n\n",
        ));
        streamController?.close();
        return Response.json({ id: "turn-1", status: "end_turn", seq: 2 });
      }
      throw new Error(`unexpected request ${init?.method} ${url}`);
    };
    const bridge = createHttpBridge({
      baseUrl: "http://taskflow.test", token: "tf_ai", runtimeToken: "tf_runtime", roleId: "u-secretary",
      chatId: "chat-secretary", timeoutMs: 500, fetchImpl: fetchImpl as typeof fetch,
    });
    const answer = bridge.prompt("chat-secretary", "сделай", new AbortController().signal);
    answer.catch(() => {});
    for (let i = 0; i < 100 && !requests.some((request) => request.url.includes("/events")); i += 1)
      await new Promise((resolve) => setTimeout(resolve, 0));
    await bridge.cancel("chat-secretary");
    expect(await answer).toBe("готово");
    expect(new Headers(requests[0]?.init?.headers).get("authorization")).toBe("Bearer tf_runtime");
    expect(requests.some((request) => request.url.includes("/messages"))).toBe(false);
    expect(requests.some((request) => request.init?.method === "DELETE")).toBe(true);
  });

  it("reconnects SSE with both since and Last-Event-ID", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, init });
      if (url.endsWith("/api/acp/taskflow/turns") && init?.method === "POST") {
        return Response.json({
          id: "turn-1", chat_id: "chat-secretary", owner_message_id: "owner-1",
          status: "running", seq: 0, events_url: "/api/acp/taskflow/turns/turn-1/events",
        }, { status: 202 });
      }
      if (url.includes("since=1")) {
        return sse([{ seq: 2, type: "end", status: "end_turn", text: "готово", reply_message_id: "reply-1" }]);
      }
      if (url.includes("/turn-1/events")) {
        return sse([{ seq: 1, type: "live_text", text: "живой " }]);
      }
      throw new Error(`unexpected request ${init?.method} ${url}`);
    };
    const bridge = createHttpBridge({
      baseUrl: "http://taskflow.test", token: "tf_ai", runtimeToken: "tf_runtime", roleId: "u-secretary",
      chatId: "chat-secretary", timeoutMs: 500, fetchImpl: fetchImpl as typeof fetch,
    });
    expect(await bridge.prompt("chat-secretary", "сделай", new AbortController().signal)).toBe("готово");
    const resumed = requests.find((request) => request.url.includes("since=1"));
    expect(new Headers(resumed?.init?.headers).get("last-event-id")).toBe("1");
  });

  it("accepts a terminal event replayed at the same Last-Event-ID cursor", async () => {
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/acp/taskflow/turns") && init?.method === "POST") {
        return Response.json({
          id: "turn-1", chat_id: "chat-secretary", owner_message_id: "owner-1",
          status: "end_turn", seq: 2, events_url: "/api/acp/taskflow/turns/turn-1/events",
        }, { status: 202 });
      }
      if (url.includes("/turn-1/events?since=2")) {
        return sse([{ seq: 2, type: "end", status: "end_turn", text: "готово", reply_message_id: "reply-1" }]);
      }
      throw new Error(`unexpected request ${init?.method} ${url}`);
    };
    const bridge = createHttpBridge({
      baseUrl: "http://taskflow.test", token: "tf_ai", runtimeToken: "tf_runtime", roleId: "u-secretary",
      chatId: "chat-secretary", timeoutMs: 500, fetchImpl: fetchImpl as typeof fetch,
    });
    expect(await bridge.prompt("chat-secretary", "сделай", new AbortController().signal)).toBe("готово");
  });

  it("отклоняет чужой chatId вместо перенаправления на secretary", async () => {
    const bridge = createHttpBridge({
      baseUrl: "http://taskflow.test", token: "tf_ai", roleId: "u-secretary", chatId: "foreign", runtimeToken: "tf_runtime",
      fetchImpl: async () => Response.json({ error: "Чат не найден" }, { status: 404 }) as Response,
    });
    await expect(bridge.prompt("foreign", "текст", new AbortController().signal)).rejects.toThrow("Чат не найден");
  });
});
