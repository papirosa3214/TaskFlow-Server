import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { T3Adapter, type LaunchInput } from "../src/integrations/t3/adapter.js";
import { configuredT3Hosts, T3Transport, type T3Host } from "../src/integrations/t3/transport.js";
import { projectT3Approval } from "../src/integrations/t3/approvals.js";
import { registerT3Routes, T3_ROUTE_PARAM_LIMIT } from "../src/routes/t3.js";

vi.mock("../src/auth.js", () => ({
  authOrApiToken: (req: { headers: Record<string, string>; userId?: string }, reply: { code: (code: number) => { send: () => void } }) => {
    req.userId = req.headers["x-test-user"];
    if (!req.userId) reply.code(401).send();
    return Promise.resolve();
  },
}));
vi.mock("../src/access.js", () => ({
  isOwner: (id: string) => id === "owner" || id === "secretary",
  isSecretary: (id: string) => id === "secretary",
}));

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const close of cleanup.splice(0).reverse()) await close();
});

const launch: LaunchInput = {
  requestId: "assignment-a", projectId: "project-a", worktreePath: "/checkout/worktree",
  title: "Test", providerInstanceId: "codex", model: "fixture-model", text: "One task",
};

type Frame = { id: string; tag: string; payload: Record<string, unknown> };

async function stubT3(id: string, stalledRpc?: string, approvalId="request-a") {
  const calls: Frame[] = [];
  const receipts = new Map<string, unknown>();
  const ticket = `fixture-ticket-${id}`;
  const bearer = `fixture-session-${id}`;
  let loseLaunchReply = false;
  let defaultRuntimeMode: string | undefined = "approval-required";
  let projectMode: string | undefined;
  let closedSockets = 0;
  let approvalStatus = "pending";
  let approvalPrompt = "fixture command";
  let streamCount = 0;
  let appliedCommands = 0;
  let lastThreadId: string | undefined;
  let selection = { instanceId: "codex", model: "fixture-model" };
  let activeRun = false, background = false, archived = false, loseConfigureReply = false;

  const projection = () => ({
    thread: { id: lastThreadId ?? "existing", projectId: "project-a", worktreePath: "/checkout/worktree",
      providerInstanceId: selection.instanceId, modelSelection: selection, runtimeMode: "approval-required", interactionMode: "default",
      archivedAt: archived ? "2026-12-29T00:00:00.000Z" : null, deletedAt: null },
    runs: activeRun ? [{id:"run-a",threadId:"existing",status:"running"}] : [],
    nodes: [], subagents: background ? [{id:"child-a",threadId:"existing",status:"running"}] : [],
    messages: [{ id: "message-a", role: "assistant", text: "Answer" }],
    turnItems: [{ type: "reasoning", text: "hidden" }, { type: "assistant_message", text: "Answer" }, {type:"approval_request",id:"approval-item",nodeId:"node-a",requestId:approvalId,requestKind:"command",prompt:approvalPrompt}],
    visibleTurnItems: [{ item: { type: "reasoning", text: "hidden" } }],
    runtimeRequests: [{ id: approvalId, nodeId:"node-a", kind: "command", status: approvalStatus, responseCapability: { type: "live" } }],
  });

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "", "http://localhost");
    const answer = (value: unknown) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (url.pathname === "/.well-known/t3/environment") {
      expect(request.headers.authorization).toBeUndefined();
      return answer({ environmentId: id, orchestrationProtocolVersion: 2, serverVersion: "0.1.16" });
    }
    if (request.headers.authorization !== `Bearer ${bearer}` || request.headers["x-t3-orchestration-protocol"] !== "2") {
      return response.writeHead(401).end();
    }
    if (request.method === "POST" && url.pathname === "/api/auth/websocket-ticket/rpc") return answer({ ticket });
    if (url.pathname === "/api/orchestration/shell") {
      return answer({ snapshotSequence: 4, projects: [{ id: "project-a" }], threads: archived ? [] : [{...projection().thread,status:activeRun ? "running" : "idle",activeRunId:activeRun ? "run-a" : null,pendingBackgroundTasks:background ? [{id:"child-a"}] : [],runningSubagentCount:background ? 1 : 0,pendingRuntimeRequest: approvalStatus === "pending" ? {id:approvalId} : null}], archivedThreads: [] });
    }
    if (["/api/orchestration/threads/existing", "/api/orchestration/threads/existing/bounded"].includes(url.pathname)) {
      return answer({ snapshotSequence: 4, projection: projection(), historyCursor: "c+n?", hasMoreHistory: true });
    }
    if (url.pathname === "/api/orchestration/threads/existing/history" && url.searchParams.get("cursor") === "c+n?") {
      return answer({ items: projection().turnItems.map((item) => ({ item })), nextCursor: null });
    }
    return response.writeHead(404).end();
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "", "http://localhost");
    if (url.pathname !== "/ws" || url.searchParams.get("orchestrationProtocol") !== "2" ||
        url.searchParams.get("wsTicket") !== ticket) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit("connection", ws));
  });
  wss.on("connection", (socket: WebSocket) => {
    socket.once("close", () => { closedSockets++; });
    let dropAfterAck = false;
    socket.on("message", (data) => {
      const frame = JSON.parse(String(data));
      if (frame._tag === "Ping") return socket.send(JSON.stringify({ _tag: "Pong" }));
      if (frame._tag === "Ack") {
        if (dropAfterAck) socket.terminate();
        return;
      }
      expect(frame._tag).toBe("Request");
      expect(frame.headers).toEqual([]);
      calls.push(frame);
      const send = (value: object) => socket.send(JSON.stringify({ requestId: frame.id, ...value }));
      const succeed = (value: unknown) => send({ _tag: "Exit", exit: { _tag: "Success", value } });
      if (frame.tag === stalledRpc) return;
      if (frame.tag === "server.getConfig") {
        return succeed({ settings: {defaultRuntimeMode, projectSettingsOverrides: projectMode === undefined ? {} : {"project-a": {defaultRuntimeMode: projectMode}}}, providers: [{ instanceId: "codex", driver: "codex", enabled: true, installed: true,
          auth: { secret: "private-fixture" }, models: [{ slug: "fixture-model", name: "Fixture model" }, {slug:"fixture-other",name:"Other"}] },
          {instanceId:"pi",driver:"pi",enabled:true,installed:true,models:[{slug:"fixture-pi",name:"Pi"}]},
          {instanceId:"disabled",driver:"pi",enabled:false,installed:true,models:[{slug:"fixture-pi",name:"Pi"}]}] });
      }
      if (frame.tag === "orchestration.subscribeThread") {
        streamCount++;
        if (streamCount === 1) {
          expect(frame.payload.afterSequence).toBe(4);
          dropAfterAck = true;
          return send({ _tag: "Chunk", values: [{ kind: "event", sequence: 5, event: {
            type: "turn-item.updated", payload: { type: "reasoning", text: "hidden" },
          } }] });
        }
        expect(frame.payload.afterSequence).toBe(5);
        send({ _tag: "Chunk", values: [5, 6].map((sequence) => ({
          kind: "event", sequence, event: { type: "message.updated", payload: { id: "message-a" } },
        })) });
        return succeed(null);
      }
      const { commandId } = frame.payload;
      if (receipts.has(commandId)) return succeed(receipts.get(commandId));
      if (frame.tag === "orchestration.launchThread") {
        lastThreadId = frame.payload.threadId;
        const result = { threadId: lastThreadId, resumed: false, projection: projection() };
        receipts.set(commandId, result);
        if (loseLaunchReply) {
          loseLaunchReply = false;
          return socket.terminate();
        }
        return succeed(result);
      }
      expect(frame.tag).toBe("orchestration.dispatchCommand");
      appliedCommands++;
      if (frame.payload.type === "runtime-request.respond") approvalStatus = "resolved";
      if (["thread.model-selection.set", "provider.switch"].includes(String(frame.payload.type))) {
        expect(frame.payload.threadId).toBe("existing");
        selection = frame.payload.modelSelection as typeof selection;
      }
      const result = { sequence: 6 + appliedCommands };
      receipts.set(commandId, result);
      if (loseConfigureReply && ["thread.model-selection.set", "provider.switch"].includes(String(frame.payload.type))) {
        loseConfigureReply = false; return socket.terminate();
      }
      return succeed(result);
    });
  });
  await listen(server);
  const origin = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const host: T3Host = { id, label: id, origin, bearer: () => bearer };
  cleanup.push(async () => {
    for (const socket of wss.clients) socket.terminate();
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    host, calls, receipts, setDefaultMode:(v:string|undefined)=>{defaultRuntimeMode=v;}, setProjectMode:(v:string|undefined)=>{projectMode=v;}, clearApproval:()=>{approvalStatus="resolved";}, setActive:(v:boolean)=>{activeRun=v;}, setBackground:(v:boolean)=>{background=v;}, setArchived:(v:boolean)=>{archived=v;}, loseNextConfigure:()=>{loseConfigureReply=true;}, changeApprovalPrompt: (prompt:string) => { approvalPrompt=prompt; }, loseNextLaunch: () => { loseLaunchReply = true; },
    applied: () => appliedCommands, openSockets: () => wss.clients.size, closedSockets: () => closedSockets,
  };
}

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
}

describe("T3 Code v0.1.16 adapter", () => {
  it("uses the configured environment identity and keeps matching providers on different hosts", async () => {
    const a = await stubT3("host-a");
    const b = await stubT3("host-b");
    const first = new T3Adapter(a.host);
    const second = new T3Adapter(b.host);
    expect(await first.shell()).toMatchObject({ projects: [{ id: "project-a" }], snapshotSequence: 4 });
    expect(await first.providers()).toEqual(await second.providers());
    expect(JSON.stringify(await first.providers())).not.toContain("private-fixture");
    const result = await first.launch(launch);
    expect(result).toMatchObject({ hostId: "host-a", projection: { thread: { worktreePath: launch.worktreePath } } });
    expect(result.threadId).not.toBe((await second.launch(launch)).threadId);
    await expect(new T3Adapter({ ...b.host, id: "wrong-host" }).shell()).rejects.toMatchObject({ status: 502 });
  });

  it("uses the owner-native T3 default and project override without accepting agent-supplied mode", async () => {
    const stub = await stubT3("host-a");
    const api=new T3Adapter(stub.host);
    stub.setDefaultMode("full-access");
    await api.launch(launch);
    expect(stub.calls.find(c=>c.tag==="orchestration.launchThread")?.payload.runtimeMode).toBe("full-access");
    stub.setProjectMode("auto-accept-edits");
    await api.launch({...launch,requestId:"project-mode", runtimeMode:"full-access"} as LaunchInput);
    expect(stub.calls.filter(c=>c.tag==="orchestration.launchThread").at(-1)?.payload.runtimeMode).toBe("auto-accept-edits");
    stub.setProjectMode(undefined);
    stub.setDefaultMode(undefined);
    await expect(api.launch({...launch,requestId:"unknown-mode"})).rejects.toMatchObject({status:503});
    expect(stub.calls.filter(c=>c.tag==="orchestration.launchThread")).toHaveLength(2);
  });

  it("reconciles an accepted launch after disconnect and retries messages with the same T3 receipt", async () => {
    const stub = await stubT3("host-a");
    stub.loseNextLaunch();
    await expect(new T3Adapter(stub.host).launch(launch)).rejects.toMatchObject({ status: 503 });
    const restarted = new T3Adapter(stub.host);
    const result = await restarted.launch(launch);
    const launches=stub.calls.filter(c=>c.tag==="orchestration.launchThread");
    expect(launches[0].payload).toEqual(launches[1].payload);
    expect(launches[1].payload).toMatchObject({
      threadId: result.threadId, creationSource:"mobile", runtimeMode: "approval-required",
      workspaceStrategy: { type: "existing_worktree", worktreePath: launch.worktreePath },
      modelSelection: { instanceId: launch.providerInstanceId, model: launch.model },
    });
    expect(stub.receipts.size).toBe(1);
    expect(await restarted.send(String(result.threadId), "msg-key", "Follow-up"))
      .toEqual(await new T3Adapter(stub.host).send(String(result.threadId), "msg-key", "Follow-up"));
    expect(stub.applied()).toBe(1);
    expect(stub.calls.find(c=>c.payload.type==="message.dispatch")?.payload).toMatchObject({createdBy:"user",creationSource:"mobile"});
  });

  it("configures the same native thread using the exact same-instance and cross-provider commands", async () => {
    const stub = await stubT3("host-a"); stub.clearApproval();
    const adapter = new T3Adapter(stub.host);
    const same = { requestId: "same", expectedProviderInstanceId: "codex", expectedModel: "fixture-model", providerInstanceId: "codex", model: "fixture-other" };
    expect(await adapter.configure("existing", same)).toMatchObject({ hostId:"host-a",threadId:"existing",status:"confirmed",modelSelection:{instanceId:"codex",model:"fixture-other"},runtimeMode:"approval-required" });
    expect(stub.calls.filter(c=>c.tag==="orchestration.dispatchCommand").at(-1)?.payload).toMatchObject({ type:"thread.model-selection.set",threadId:"existing",modelSelection:{ instanceId:"codex",model:"fixture-other" } });
    const cross = {...same,requestId:"cross",expectedModel:"fixture-other",providerInstanceId:"pi",model:"fixture-pi"};
    expect(await adapter.configure("existing", cross)).toMatchObject({status:"confirmed",modelSelection:{instanceId:"pi",model:"fixture-pi"}});
    expect(stub.calls.filter(c=>c.tag==="orchestration.dispatchCommand").at(-1)?.payload).toMatchObject({type:"provider.switch",threadId:"existing",modelSelection:{instanceId:"pi",model:"fixture-pi"}});
    expect(await adapter.configure("existing", cross)).toMatchObject({status:"unchanged"});
    expect(stub.applied()).toBe(2);
    expect(stub.calls.some(c=>c.tag==="orchestration.launchThread"||c.payload.type==="message.dispatch")).toBe(false);
  });

  it("rejects stale, busy, pending, archived and unavailable selection before native dispatch",async()=>{
    const stub=await stubT3("host-a"); const other=await stubT3("host-b"); other.clearApproval();
    const adapter=new T3Adapter(stub.host);
    const input={requestId:"switch",expectedProviderInstanceId:"codex",expectedModel:"fixture-model",providerInstanceId:"pi",model:"fixture-pi"};
    await expect(adapter.configure("existing",input)).rejects.toMatchObject({status:409});
    stub.clearApproval();stub.setActive(true);await expect(adapter.configure("existing",input)).rejects.toMatchObject({status:409});
    stub.setActive(false);stub.setBackground(true);await expect(adapter.configure("existing",input)).rejects.toMatchObject({status:409});
    stub.setBackground(false);await expect(adapter.configure("existing",{...input,expectedModel:"stale"})).rejects.toMatchObject({status:409});
    await expect(adapter.configure("existing",{...input,providerInstanceId:"disabled"})).rejects.toMatchObject({status:409});
    await expect(adapter.configure("existing",{...input,model:"unknown"})).rejects.toMatchObject({status:409});
    stub.setArchived(true);await expect(adapter.configure("existing",input)).rejects.toMatchObject({status:409});
    expect(stub.applied()).toBe(0);expect(other.applied()).toBe(0);
  });

  it("reconciles a lost configure response by reading T3 and never dispatches twice",async()=>{
    const stub=await stubT3("host-a");stub.clearApproval();stub.loseNextConfigure();
    const input={requestId:"switch",expectedProviderInstanceId:"codex",expectedModel:"fixture-model",providerInstanceId:"pi",model:"fixture-pi"};
    const adapter=new T3Adapter(stub.host);
    expect(await adapter.configure("existing",input)).toMatchObject({status:"confirmed",modelSelection:{instanceId:"pi",model:"fixture-pi"}});
    expect(await adapter.configure("existing",input)).toMatchObject({status:"unchanged"});
    expect(stub.applied()).toBe(1);
  });

  it("permits direct owner configure only, and rejects arbitrary mode fields",async()=>{
    const stub=await stubT3("host-a");stub.clearApproval();
    vi.stubEnv("TASKFLOW_T3_HOSTS",JSON.stringify([{id:stub.host.id,label:"VM",url:stub.host.origin.origin,bearerEnv:"TASKFLOW_T3_TEST_SESSION"}]));
    vi.stubEnv("TASKFLOW_T3_TEST_SESSION",stub.host.bearer());
    const app=Fastify({routerOptions:{maxParamLength:T3_ROUTE_PARAM_LIMIT}});cleanup.push(()=>app.close());await registerT3Routes(app);
    const url="/api/t3/hosts/host-a/threads/existing/configure";
    const input={requestId:"switch",expectedProviderInstanceId:"codex",expectedModel:"fixture-model",providerInstanceId:"pi",model:"fixture-pi"};
    expect((await app.inject({url,method:"POST",payload:input})).statusCode).toBe(401);
    expect((await app.inject({url,method:"POST",payload:input,headers:{"x-test-user":"secretary"}})).statusCode).toBe(403);
    expect((await app.inject({url,method:"POST",payload:{...input,runtimeMode:"full-access"},headers:{"x-test-user":"owner"}})).statusCode).toBe(400);
    expect((await app.inject({url,method:"POST",payload:input,headers:{"x-test-user":"owner"}})).json()).toMatchObject({status:"confirmed",threadId:"existing"});
    expect(stub.applied()).toBe(1);
  });

  it("resumes a disconnected stream by sequence without repeating events or exposing reasoning", async () => {
    const stub = await stubT3("host-a");
    const adapter = new T3Adapter(stub.host);
    const snapshot = await adapter.snapshot("existing");
    expect(snapshot.projection.visibleTurnItems).toEqual([]);
    expect(snapshot.projection.turnItems).toEqual([{ type: "assistant_message", text: "Answer" },{type:"approval_request",id:"approval-item",nodeId:"node-a",requestId:"request-a",requestKind:"command",prompt:"fixture command"}]);
    expect(await adapter.history("existing", "c+n?")).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ item: expect.objectContaining({ type: "assistant_message" }) })]) });
    const first = adapter.events("existing", 4, AbortSignal.timeout(2000));
    expect((await first.next()).value).toEqual({ kind: "cursor", sequence: 5 });
    await expect(first.next()).rejects.toMatchObject({ status: 503 });
    const resumed = await Array.fromAsync(adapter.events("existing", 5, AbortSignal.timeout(2000)));
    expect(resumed).toEqual([{ kind: "event", sequence: 6, event: { type: "message.updated", payload: { id: "message-a" } } }]);
  });

  it("guards TaskFlow routes and sends stop and approval only to their exact targets", async () => {
    const stub = await stubT3("host-a");
    vi.stubEnv("TASKFLOW_T3_HOSTS", JSON.stringify([
      { id: stub.host.id, label: "Linux fixture", url: stub.host.origin.origin, bearerEnv: "TASKFLOW_T3_TEST_SESSION" },
    ]));
    vi.stubEnv("TASKFLOW_T3_TEST_SESSION", stub.host.bearer());
    const app = Fastify({routerOptions:{maxParamLength:T3_ROUTE_PARAM_LIMIT}});
    cleanup.push(() => app.close());
    await registerT3Routes(app);
    const host = "/api/t3/hosts/host-a";
    const thread = `${host}/threads/existing`;
    const headers = { "x-test-user": "owner" };
    expect((await app.inject({ url: "/api/t3/hosts" })).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/t3/hosts", headers: { "x-test-user": "secretary" } })).statusCode).toBe(403);
    expect((await app.inject({ url: "/api/t3/hosts", headers })).json()).toEqual({ hosts: [{ id: "host-a", label: "Linux fixture" }] });
    expect((await app.inject({ url: `${host}/shell`, headers })).statusCode).toBe(200);
    expect((await app.inject({ url: `${thread}/stop`, method: "POST", payload: { runId: "run-a" }, headers })).statusCode).toBe(200);
    const snapshot = (await app.inject({url:thread,headers})).json();
    const fingerprint = snapshot.approvalFingerprints["request-a"];
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    const approve = (id: string, decision: string, shownFingerprint=fingerprint) => app.inject({
      url: `${thread}/approvals/${id}`, method: "POST", payload: { decision, fingerprint:shownFingerprint }, headers,
    });
    expect((await approve("wrong-request", "accept")).statusCode).toBe(409);
    expect((await approve("request-a", "acceptAlways")).statusCode).toBe(400);
    expect((await approve("request-a", "accept", "0".repeat(64))).statusCode).toBe(409);
    expect((await app.inject({url:`${thread}/approvals/request-a`,method:"POST",payload:{decision:"accept"},headers})).statusCode).toBe(400);
    stub.changeApprovalPrompt("changed command on same native request ID");
    expect((await approve("request-a", "accept")).statusCode).toBe(409);
    const updatedFingerprint=(await app.inject({url:thread,headers})).json().approvalFingerprints["request-a"];
    expect(updatedFingerprint).not.toBe(fingerprint);
    expect((await approve("request-a", "accept",updatedFingerprint)).statusCode).toBe(200);
    expect((await approve("request-a", "decline")).statusCode).toBe(409);
    expect(stub.calls.map(({ payload }) => payload)).toEqual([
      expect.objectContaining({ type: "run.interrupt", threadId: "existing", runId: "run-a" }),
      expect.objectContaining({ type: "runtime-request.respond", threadId: "existing", requestId: "request-a", decision: "accept" }),
    ]);
  });

  it("projects pending native requests once and preserves a real-shaped long approval ID through HTTP", async () => {
    const approvalId="request:"+("native%3Arun%253A".repeat(26));
    expect(approvalId.length).toBeGreaterThan(400);
    const stub = await stubT3("host-long",undefined,approvalId);
    vi.stubEnv("TASKFLOW_T3_HOSTS",JSON.stringify([{id:stub.host.id,label:"VM",url:stub.host.origin.origin,bearerEnv:"TASKFLOW_T3_TEST_SESSION"}]));
    vi.stubEnv("TASKFLOW_T3_TEST_SESSION",stub.host.bearer());
    const app = Fastify({routerOptions:{maxParamLength:T3_ROUTE_PARAM_LIMIT}});
    cleanup.push(()=>app.close());
    await registerT3Routes(app);
    const headers={"x-test-user":"owner"};
    expect((await app.inject({url:"/api/t3/approvals",headers:{"x-test-user":"secretary"}})).statusCode).toBe(403);
    const get=()=>app.inject({url:"/api/t3/approvals",headers});
    expect((await get()).json()).toMatchObject({approvals:[{hostId:"host-long",threadId:"existing",requestId:approvalId,item:{prompt:"fixture command"}}],unavailableHosts:[]});
    const unproject=projectT3Approval("host-long","existing",approvalId,"parent-question");
    expect(unproject).not.toBeNull();
    try{expect((await get()).json().approvals).toEqual([]);}finally{unproject?.();}
    const fingerprint=(await get()).json().approvals[0].fingerprint;
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    const url="/api/t3/hosts/host-long/threads/existing/approvals/"+encodeURIComponent(approvalId);
    expect((await app.inject({url,method:"POST",payload:{decision:"accept",fingerprint},headers})).statusCode).toBe(200);
    expect(stub.calls.at(-1)?.payload).toMatchObject({type:"runtime-request.respond",requestId:approvalId,threadId:"existing"});
    expect((await get()).json().approvals).toEqual([]);
  });

  it("closes the upstream WebSocket after a successful RPC", async () => {
    const stub = await stubT3("host-a");
    await new T3Adapter(stub.host).providers();
    await vi.waitFor(() => {
      expect(stub.closedSockets()).toBe(1);
      expect(stub.openSockets()).toBe(0);
    });
  });

  it.each([
    ["streaming", "events", "orchestration.subscribeShell"],
    ["unary", "providers", "server.getConfig"],
  ])("closes the upstream WebSocket when a %s HTTP client disconnects", async (_mode, path, tag) => {
    const stub = await stubT3("host-a", tag);
    vi.stubEnv("TASKFLOW_T3_HOSTS", JSON.stringify([
      { id: stub.host.id, label: "Linux fixture", url: stub.host.origin.origin, bearerEnv: "TASKFLOW_T3_TEST_SESSION" },
    ]));
    vi.stubEnv("TASKFLOW_T3_TEST_SESSION", stub.host.bearer());
    const app = Fastify({routerOptions:{maxParamLength:T3_ROUTE_PARAM_LIMIT}});
    cleanup.push(() => app.close());
    await registerT3Routes(app);
    const origin = await app.listen({ port: 0, host: "127.0.0.1" });
    const controller = new AbortController();
    try {
      const response = fetch(`${origin}/api/t3/hosts/host-a/${path}`, {
        headers: { "x-test-user": "owner" }, signal: controller.signal,
      });
      const outcome = expect(response).rejects.toMatchObject({ name: "AbortError" });
      await vi.waitFor(() => expect(stub.calls).toHaveLength(1));
      expect(stub.openSockets()).toBe(1);
      controller.abort();
      await outcome;
      await vi.waitFor(() => {
        expect(stub.closedSockets()).toBe(1);
        expect(stub.openSockets()).toBe(0);
      });
    } finally {
      controller.abort();
    }
  });

  it("closes an established WebSocket when an idle stream times out", async () => {
    const stub = await stubT3("host-a", "orchestration.subscribeShell");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stream = new T3Transport(stub.host).stream("orchestration.subscribeShell", {}, new AbortController().signal);
    const next = stream.next().catch((error: unknown) => error);
    await vi.waitFor(() => expect(stub.calls).toHaveLength(1));
    expect(stub.openSockets()).toBe(1);
    await vi.advanceTimersByTimeAsync(45_000);
    vi.useRealTimers();
    await vi.waitFor(() => {
      expect(stub.closedSockets()).toBe(1);
      expect(stub.openSockets()).toBe(0);
    });
    expect(await next).toMatchObject({ status: 503 });
  });

  it("rejects insecure remote origins in server configuration", () => {
    expect(() => configuredT3Hosts({
      TASKFLOW_T3_HOSTS: '[{"id":"a","label":"A","url":"http://remote.invalid","bearerEnv":"TASKFLOW_T3_TEST_SESSION"}]',
    })).toThrow("HTTPS");
  });
});
