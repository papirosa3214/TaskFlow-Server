import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { assistantLogsTool } from "../src/runtime/assistantLogsTool.js";

const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true })));
});

async function fixture() {
  const home = await mkdtemp(path.join(tmpdir(), "tf-logs-"));
  homes.push(home);
  const file = path.join(home, "server", "dev-server.log");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, [
    "[2026-12-18T19:40:00Z] unrelated",
    '[2026-12-18T19:41:00.000Z] [provider-diagnostics] {"timestamp":"2026-12-18T19:41:00.000Z","event":"model_result","chat_id":"secretary","status":403,"attempts":2,"error":{"message":"<html><style>x</style><body>Forbidden &amp; denied</body></html>"}}',
    '[2026-12-18T19:42:00.000Z] [provider-diagnostics] {"timestamp":"2026-12-18T19:42:00.000Z","event":"retry","chat_id":"secretary","status":429,"attempts":1}',
    '[2026-12-18T19:43:00.000Z] [provider-diagnostics] {"timestamp":"2026-12-18T19:43:00.000Z","event":"model_result","chat_id":"other","status":400,"attempts":1,"error":"bad request"}',
    "2026-12-18T19:44:00Z plain line without marker",
  ].join("\n"));
  return { home, file };
}

async function call(tool: ReturnType<typeof assistantLogsTool>, args: Record<string, unknown>) {
  const result = await tool.execute("id", args as never);
  return JSON.parse(result.content[0]!.text);
}

it("filters provider records and returns latest matches in chronological order", async () => {
  const { home } = await fixture();
  const tool = assistantLogsTool({ home });
  const result = await call(tool, {
    path: "~/server/dev-server.log",
    json_after: "[provider-diagnostics]",
    where: { event: "model_result" },
    since: "2026-12-18T19:40:30Z",
    until: "2026-12-18T19:44:30Z",
    limit: 1,
  });
  expect(result.truncated).toBe(true);
  expect(result.matches).toHaveLength(1);
  expect(result.matches[0].timestamp).toBe("2026-12-18T19:43:00.000Z");
  expect(result.matches[0].selected_fields).toMatchObject({
    event: "model_result",
    chat_id: "other",
    status: 400,
    error: "bad request",
  });
  const two = await call(tool, {
    path: "~/server/dev-server.log",
    json_after: "[provider-diagnostics]",
    where: { event: "model_result" },
    fields: ["event", "chat_id", "status", "error.message"],
    since: "2026-12-18T19:40:30Z",
    limit: 2,
  });
  expect(two.matches.map((match: { timestamp: string }) => match.timestamp)).toEqual([
    "2026-12-18T19:41:00.000Z",
    "2026-12-18T19:43:00.000Z",
  ]);
  expect(two.matches[0].selected_fields).toEqual({
    event: "model_result",
    chat_id: "secretary",
    status: 403,
    "error.message": "Forbidden & denied",
  });
  expect(JSON.stringify(two)).not.toContain("<html>");
  await expect(call(tool, { path: "~/server/dev-server.log", regex: "[", limit: 1 })).rejects.toThrow("Некорректная регулярка");
});

it("supports contains, plain lines, and timestamp boundary stop", async () => {
  const { home } = await fixture();
  const tool = assistantLogsTool({ home });
  const result = await call(tool, { path: "~/server/dev-server.log", contains: "plain line", limit: 5 });
  expect(result.matches).toEqual([{ timestamp: "2026-12-18T19:44:00.000Z", text: "2026-12-18T19:44:00Z plain line without marker" }]);
  const earlier = await call(tool, { path: "~/server/dev-server.log", since: "2026-12-18T19:41:30Z", limit: 3 });
  expect(earlier.matches.map((match: { timestamp: string }) => match.timestamp)).toEqual([
    "2026-12-18T19:42:00.000Z",
    "2026-12-18T19:43:00.000Z",
    "2026-12-18T19:44:00.000Z",
  ]);
  await expect(call(tool, { path: "../../etc/passwd" })).rejects.toThrow("внутри домашней папки");
  await expect(call(tool, { path: "~/server/dev-server.log", where: { a: "x" }, fields: [] })).rejects.toThrow("fields");
  await expect(call(tool, { path: "~/server/dev-server.log", json_after: "provider" })).rejects.toThrow("маркером");
});

it("queries journalctl for a unit and filters JSON log lines", async () => {
  const { home } = await fixture();
  const run = vi.fn(async (_file: string, args: string[]) => {
    expect(args).toContain("--user");
    expect(args).toContain("taskflow-voice-agent");
    expect(args).toContain("--since");
    return [
      '{"message":"registered worker","level":"info","timestamp":"2026-12-18T19:41:00.000Z","service":"voice"}',
      '{"message":"other line","level":"debug","timestamp":"2026-12-18T19:42:00.000Z"}',
    ].join("\n");
  });
  const tool = assistantLogsTool({ home, run });
  const result = await call(tool, {
    unit: "taskflow-voice-agent", manager: "user", contains: "registered", since: "2026-12-18T19:40:00Z", fields: ["message", "level"],
  });
  expect(result.matches).toEqual([{
    timestamp: "2026-12-18T19:41:00.000Z",
    selected_fields: { message: "registered worker", level: "info" },
  }]);
  await expect(call(tool, { unit: "-bad", manager: "user" })).rejects.toThrow("Некорректное имя unit");
  await expect(call(tool, { path: "~/x", unit: "x", manager: "user" })).rejects.toThrow("ровно одно");
});
