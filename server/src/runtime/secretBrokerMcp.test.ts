import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import test from "node:test";
import { createAgentSession } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createTaskResourceLoader } from "./instructionResources.js";
import { SECRET_BROKER_MCP_NAMES, secretBrokerMcpExtensionFactories, secretBrokerMcpToolNames, secretBrokerMcpUrl } from "./secretBrokerMcp.js";

type SeenRequest = { method?: string; authorization?: string; session?: string; body: unknown };

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : undefined;
}

async function withMockMcp(run: (url: string, seen: SeenRequest[], closed: () => boolean) => Promise<void>): Promise<void> {
  const seen: SeenRequest[] = [];
  let activeSessions = 0;
  let closes = 0;
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readBody(req);
    seen.push({ method: req.method, authorization: req.headers.authorization, session: String(req.headers["mcp-session-id"] ?? ""), body });
    assert.equal(req.url, "/mcp");
    assert.equal(req.headers.authorization, "Bearer local-mock-token");
    if (req.method === "GET") {
      res.writeHead(405, { allow: "POST, DELETE", "content-type": "application/json" });
      res.end();
      return;
    }
    const rpc = (body ?? {}) as { id?: number; method?: string; params?: Record<string, unknown> };
    const reply = (value: unknown, status = 200) => {
      if (status !== 200) {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: value }));
        return;
      }
      if (rpc.id === undefined) {
        res.writeHead(202, { "content-type": "application/json" });
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-type": "application/json",
        "mcp-session-id": "local-mock-session",
      });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: value }));
    };
    try {
      switch (rpc.method) {
        case "initialize":
          activeSessions += 1;
          reply({
            protocolVersion: (rpc.params?.protocolVersion as string) ?? "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "local-broker-mock", version: "1.0.0" },
          });
          break;
        case "tools/list":
          reply({ tools: [
            { name: "list_capabilities", description: "Local mock capabilities", inputSchema: { type: "object", properties: {} } },
            { name: "request_status", description: "Local mock status", inputSchema: { type: "object", properties: {} } },
            { name: "invoke_service", description: "Local mock invoke", inputSchema: { type: "object", properties: {} } },
            { name: "not_allowlisted", description: "Must never reach a Pi session", inputSchema: { type: "object", properties: {} } },
          ] });
          break;
        case "notifications/initialized":
          reply(undefined);
          break;
        case "tools/call":
          reply({ content: [{ type: "text", text: "local-mock-ok" }] });
          break;
        case "DELETE":
        case undefined:
          req.on("end", () => {});
          break;
        default:
          reply({ code: -32601, message: "Unknown mock method" }, 400);
      }
    } catch (error) {
      reply({ code: -32603, message: error instanceof Error ? error.message : String(error) }, 500);
    }
    if (req.method === "DELETE") {
      closes += 1;
      activeSessions = Math.max(0, activeSessions - 1);
      res.writeHead(200, { "content-type": "application/json" });
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  try {
    await run(`http://127.0.0.1:${address.port}/mcp`, seen, () => activeSessions === 0 && closes > 0);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test("secret broker MCP rejects credentials in URLs and insecure token files", async () => {
  assert.equal(secretBrokerMcpUrl("https://broker.example"), "https://broker.example/mcp");
  assert.equal(secretBrokerMcpUrl("http://127.0.0.1:28443/"), "http://127.0.0.1:28443/mcp");
  assert.equal(secretBrokerMcpUrl("http://localhost:8080/custom"), "http://localhost:8080/custom");
  assert.equal(secretBrokerMcpUrl("http://[::1]:28443"), "http://[::1]:28443/mcp");
  assert.throws(() => secretBrokerMcpUrl("http://broker.example/mcp"), /HTTPS/);
  assert.throws(() => secretBrokerMcpUrl("https://user:secret@broker.example/mcp"), /credentials/);
  assert.throws(() => secretBrokerMcpUrl("ftp://127.0.0.1/mcp"), /HTTP\(S\)/);

  const dir = await mkdtemp(join(tmpdir(), "secret-broker-mcp-token-"));
  const tokenPath = join(dir, "connection-token");
  const previous = {
    url: process.env.TASKFLOW_SECRET_BROKER_MCP_URL,
    tokenPath: process.env.TASKFLOW_SECRET_BROKER_MCP_TOKEN_PATH,
  };
  try {
    delete process.env.TASKFLOW_SECRET_BROKER_MCP_URL;
    delete process.env.TASKFLOW_SECRET_BROKER_MCP_TOKEN_PATH;
    assert.deepEqual(secretBrokerMcpExtensionFactories("secretary", false), []);
    assert.deepEqual(secretBrokerMcpToolNames("secretary", false), []);
    process.env.TASKFLOW_SECRET_BROKER_MCP_URL = "http://127.0.0.1:28443/mcp";
    assert.throws(() => secretBrokerMcpExtensionFactories("secretary", false), /TOKEN_PATH/);
    await writeFile(tokenPath, "local-test-token\n", { mode: 0o600 });
    process.env.TASKFLOW_SECRET_BROKER_MCP_TOKEN_PATH = tokenPath;
    await chmod(tokenPath, 0o600);
    assert.equal(secretBrokerMcpExtensionFactories("secretary", false).length, 1);
    await chmod(tokenPath, 0o644);
    assert.throws(() => secretBrokerMcpExtensionFactories("secretary", false), /credential unavailable/);
  } finally {
    await chmod(tokenPath, 0o600).catch(() => {});
    await rm(dir, { recursive: true, force: true });
    for (const [key, value] of Object.entries({ TASKFLOW_SECRET_BROKER_MCP_URL: previous.url, TASKFLOW_SECRET_BROKER_MCP_TOKEN_PATH: previous.tokenPath })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("secret broker MCP uses the real HTTP transport and direct allowlist only in secretary work mode", async () => {
  const dir = await mkdtemp(join(tmpdir(), "secret-broker-mcp-"));
  const tokenPath = join(dir, "connection-token");
  const keys = ["TASKFLOW_SECRET_BROKER_MCP_URL", "TASKFLOW_SECRET_BROKER_MCP_TOKEN_PATH"] as const;
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    await writeFile(tokenPath, "local-mock-token\n", { mode: 0o600 });
    await chmod(tokenPath, 0o600);
    process.env.TASKFLOW_SECRET_BROKER_MCP_TOKEN_PATH = tokenPath;
    assert.deepEqual(secretBrokerMcpExtensionFactories("secretary", true), []);
    assert.deepEqual(secretBrokerMcpExtensionFactories("developer", false), []);
    assert.deepEqual(secretBrokerMcpToolNames("secretary", true), []);

    await withMockMcp(async (url, seen, closed) => {
      process.env.TASKFLOW_SECRET_BROKER_MCP_URL = url;
      const factories = secretBrokerMcpExtensionFactories("secretary", false);
      assert.equal(factories.length, 1);
      assert.deepEqual(secretBrokerMcpToolNames("secretary", false), [...SECRET_BROKER_MCP_NAMES]);
      const resources = await createTaskResourceLoader("secretary", dir, "local mock", undefined, false, [], { skillIndex: false });
      assert.equal(resources.getExtensions().errors.length, 0);
      const { session } = await createAgentSession({
        cwd: dir,
        resourceLoader: resources,
        sessionManager: SessionManager.inMemory(dir),
        tools: secretBrokerMcpToolNames("secretary", false),
      });
      await session.bindExtensions({});
      try {
        const secretNames = [...SECRET_BROKER_MCP_NAMES];
        let registered = session.extensionRunner.getAllRegisteredTools().map((tool) => tool.definition.name);
        for (let attempt = 0; attempt < 100 && !secretNames.every((name) => registered.includes(name)); attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          registered = session.extensionRunner.getAllRegisteredTools().map((tool) => tool.definition.name);
        }
        assert(registered.includes("mcp__secret_broker__not_allowlisted"), "the mock exposes an extra tool to verify filtering");
        await session.extensionRunner.emitBeforeAgentStart(
          { messageType: "user", prompt: "" },
          { cwd: dir, selectedTools: secretNames },
        );
        const directNames = session.extensionRunner.getActiveTools().filter((name) => name.startsWith("mcp__secret_broker__"));
        assert.deepEqual(directNames, [...SECRET_BROKER_MCP_NAMES]);
        const capabilities = session.extensionRunner.getToolDefinition(SECRET_BROKER_MCP_NAMES[0]);
        assert(capabilities);
        await capabilities.execute(
          "local-mock-call",
          {},
          undefined,
          undefined,
          session.extensionRunner.createToolContext("local-mock-call", undefined),
        );
        const calls = seen.filter((request) => (request.body as { method?: string })?.method === "tools/call");
        assert.equal(calls.length, 1);
        assert.equal(calls[0]?.session, "local-mock-session");
        assert.equal(calls[0]?.authorization, "Bearer local-mock-token");
      } finally {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        session.dispose();
      }
      assert(closed());
    });
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await rm(dir, { recursive: true, force: true });
  }
});
