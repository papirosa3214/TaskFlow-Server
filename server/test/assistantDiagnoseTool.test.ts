import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { assistantDiagnoseTool } from "../src/runtime/assistantDiagnoseTool.js";

const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true })));
});

async function makeHome() {
  const home = await mkdtemp(path.join(tmpdir(), "tf-diagnose-"));
  homes.push(home);
  return home;
}

async function call(tool: ReturnType<typeof assistantDiagnoseTool>, args: Record<string, unknown>) {
  const result = await tool.execute("id", args as never);
  return JSON.parse(result.content[0]!.text);
}

it("checks selected services through systemctl without a shell", async () => {
  const home = await makeHome();
  const run = vi.fn(async (_file: string, args: string[]) => {
    expect(args).toContain("--user");
    return "Id=taskflow-server.service\nLoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nMainPID=41\nWorkingDirectory=/home/taskflow/Projects/New-Todoist-live/server\n\n" +
      "Id=taskflow-voice-agent.service\nLoadState=loaded\nActiveState=inactive\nSubState=dead\nUnitFileState=disabled\nMainPID=0\nWorkingDirectory=/home/taskflow/Projects/New-Todoist-live/server/agents/secretary-voice";
  });
  const tool = assistantDiagnoseTool({ home, run });
  const result = await call(tool, { action: "services", units: ["taskflow-server.service", "taskflow-voice-agent.service"] });
  expect(result.result.services).toEqual([
    { unit: "taskflow-server.service", load: "loaded", active: "active", sub: "running", enabled: "enabled", pid: 41, cwd: "/home/taskflow/Projects/New-Todoist-live/server" },
    { unit: "taskflow-voice-agent.service", load: "loaded", active: "inactive", sub: "dead", enabled: "disabled", pid: 0, cwd: "/home/taskflow/Projects/New-Todoist-live/server/agents/secretary-voice" },
  ]);
  await expect(call(tool, { action: "services", units: ["--all"] })).rejects.toThrow("Некорректное имя сервиса");
});

it("shows only safe env values and never secrets", async () => {
  const home = await makeHome();
  await mkdir(path.join(home, "config"));
  await writeFile(path.join(home, "config", "worker.env"), [
    "LIVEKIT_URL=wss://agent.livekit.cloud?api_key=leak",
    "LIVEKIT_API_KEY=very-secret-key",
    "GEMINI_API_KEY=another-secret",
    "PORT=7880",
    "SOME_SECRET_TOKEN=hidden",
  ].join("\n"));
  const tool = assistantDiagnoseTool({ home, run: vi.fn() });
  const result = await call(tool, {
    action: "env",
    files: ["~/config/worker.env", "~/config/missing.env"],
    keys: ["LIVEKIT_URL", "LIVEKIT_API_KEY", "GEMINI_API_KEY", "PORT", "MISSING"],
  });
  const [present, missing] = result.result.files;
  expect(present.exists).toBe(true);
  expect(present.keys.LIVEKIT_URL).toEqual({ present: true, length: 38, value: "wss://agent.livekit.cloud/" });
  expect(present.keys.LIVEKIT_API_KEY).toEqual({ present: true, length: 15, value: "[скрыто]" });
  expect(present.keys.GEMINI_API_KEY).toEqual({ present: true, length: 14, value: "[скрыто]" });
  expect(present.keys.PORT).toEqual({ present: true, length: 4, value: "7880" });
  expect(present.keys.MISSING).toEqual({ present: false });
  expect(JSON.stringify(result)).not.toContain("very-secret-key");
  expect(JSON.stringify(result)).not.toContain("another-secret");
  expect(JSON.stringify(result)).not.toContain("leak");
  expect(missing).toEqual({ file: path.join(home, "config", "missing.env"), exists: false, keys: {} });
  await expect(call(tool, { action: "env", files: ["/etc/passwd"] })).rejects.toThrow("внутри домашней папки");
});

it("probes allowed HTTP hosts with auth from a file and rejects unsafe requests", async () => {
  const home = await makeHome();
  await writeFile(path.join(home, ".env"), "MY_API_KEY=test-secret\n");
  const request = vi.fn(async () => new Response("{\"ok\":true}", { status: 200, headers: { "content-type": "application/json" } }));
  const tool = assistantDiagnoseTool({ home, request });
  const result = await call(tool, {
    action: "http", url: "http://127.0.0.1:8644/health", auth: "bearer", auth_file: "~/.env", auth_key: "MY_API_KEY",
  });
  expect(result.result).toMatchObject({ status: 200, ok: true, content_type: "application/json" });
  expect(JSON.stringify(result)).not.toContain("test-secret");
  expect(request.mock.calls[0]?.[0]).toBe("http://127.0.0.1:8644/health");
  expect((request.mock.calls[0]?.[1] as RequestInit).headers).toEqual({ Authorization: "Bearer test-secret" });
  await expect(call(tool, { action: "http", url: "https://example.com/" })).rejects.toThrow("разрешённый список");
  await expect(call(tool, { action: "http", url: "https://generativelanguage.googleapis.com/v1beta/models", method: "POST", body: "not-json" }))
    .rejects.toThrow("body для POST");
  await expect(call(tool, { action: "http", url: "http://127.0.0.1:1/", auth: "bearer", auth_file: "~/.env", auth_key: "NO_KEY" }))
    .rejects.toThrow("отсутствует");
});

it("lists listening ports with process filters", async () => {
  const home = await makeHome();
  const run = vi.fn(async () => [
    'LISTEN 0 128 127.0.0.1:3001 0.0.0.0:* users:(("node",pid=90,fd=9))',
    'LISTEN 0 128 [::]:7880 [::]:* users:(("livekit-server",pid=77,fd=3))',
    'LISTEN 0 128 127.0.0.1:8644 0.0.0.0:* users:(("node",pid=90,fd=8))',
  ].join("\n"));
  const tool = assistantDiagnoseTool({ home, run });
  const result = await call(tool, { action: "ports", pid: 90 });
  expect(result.result.ports).toEqual([
    { address: "127.0.0.1", port: 3001, processes: [{ name: "node", pid: 90 }] },
    { address: "127.0.0.1", port: 8644, processes: [{ name: "node", pid: 90 }] },
  ]);
  const byPort = await call(tool, { action: "ports", port: 7880 });
  expect(byPort.result.ports[0]).toMatchObject({ address: "::", port: 7880 });
});

it("runs one read-only sqlite query and blocks writes and path escapes", async () => {
  const home = await makeHome();
  const db = path.join(home, "server", "taskflow.db");
  await mkdir(path.dirname(db), { recursive: true });
  await writeFile(db, "placeholder");
  const run = vi.fn(async (_file: string, args: string[]) => {
    expect(args).toContain("-readonly");
    expect(args).toContain("-json");
    return "[{\"member_id\":\"u1\",\"chat_id\":\"chat-secretary\"}]";
  });
  const tool = assistantDiagnoseTool({ home, run });
  const result = await call(tool, {
    action: "sqlite", path: "~/server/taskflow.db", query: "SELECT member_id, chat_id FROM chat_members WHERE chat_id = 'chat-secretary';",
  });
  expect(result.result.rows).toEqual([{ member_id: "u1", chat_id: "chat-secretary" }]);
  expect(run.mock.calls[0]?.[1]).toEqual(["-readonly", "-json", "-cmd", ".timeout 2000", db, "SELECT member_id, chat_id FROM chat_members WHERE chat_id = 'chat-secretary'"]);
  await expect(call(tool, { action: "sqlite", path: "~/server/taskflow.db", query: "DELETE FROM chat_members" }))
    .rejects.toThrow("Разрешены только");
  await expect(call(tool, { action: "sqlite", path: "~/server/taskflow.db", query: "SELECT 1; DROP TABLE x" }))
    .rejects.toThrow("один SQL-запрос");
  await expect(call(tool, { action: "sqlite", path: "~/server/taskflow.db", query: "PRAGMA writable_schema = 1" }))
    .rejects.toThrow("Разрешены только");
  await expect(call(tool, { action: "sqlite", path: "/etc/example.db", query: "SELECT 1" }))
    .rejects.toThrow("внутри домашней папки");
});
