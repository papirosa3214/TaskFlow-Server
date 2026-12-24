import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ownerPiMcpServer, piBinary, piRunMcpServers, preparePiRunAgentDir, PI_AUTH_FILES } from "./piExternalAgent.js";

/**
 * Каталог агента для запуска Pi: mcp.json с мостом запуска, вход и модели
 * симлинками, чужие настройки и пакеты не переносятся (владелец 03.12.2026).
 */
describe("preparePiRunAgentDir", () => {
  let source = "";
  let dir = "";

  beforeEach(() => {
    source = fs.mkdtempSync(path.join(os.tmpdir(), "pi-source-"));
    dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pi-target-")), "agent");
    for (const file of PI_AUTH_FILES) fs.writeFileSync(path.join(source, file), `{"${file}":true}`);
    fs.writeFileSync(
      path.join(source, "settings.json"),
      JSON.stringify({ defaultModel: "modelgo/deepseek-v4.1-flash", packages: ["npm:@plannotator/pi-extension"] }),
    );
  });

  afterEach(() => {
    fs.rmSync(source, { recursive: true, force: true });
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  });

  it("кладёт mcpServers запуска в mcp.json своего каталога", () => {
    const run = preparePiRunAgentDir({
      source,
      dir,
      servers: {
        taskflow_run: { command: "/usr/bin/node", args: ["bridge.mjs"], env: { TASKFLOW_RUN_ID: "r1" }, exposure: "direct" },
      },
    });
    const mcp = JSON.parse(fs.readFileSync(path.join(run.dir, "mcp.json"), "utf8"));
    expect(mcp.mcpServers.taskflow_run).toEqual({
      command: "/usr/bin/node",
      args: ["bridge.mjs"],
      env: { TASKFLOW_RUN_ID: "r1" },
      exposure: "direct",
    });
    // Сессии — симлинк в каталог владельца: разговор продолжается в терминале.
    expect(fs.realpathSync(path.join(run.dir, "sessions"))).toBe(fs.realpathSync(path.join(source, "sessions")));
  });

  it("берёт вход и модели из каталога владельца, пакеты не переносит", () => {
    const run = preparePiRunAgentDir({ source, dir, servers: {} });
    for (const file of PI_AUTH_FILES) {
      expect(fs.readFileSync(path.join(run.dir, file), "utf8")).toBe(`{"${file}":true}`);
    }
    const settings = JSON.parse(fs.readFileSync(path.join(run.dir, "settings.json"), "utf8"));
    expect(settings).toEqual({ defaultProvider: "modelgo", defaultModel: "deepseek-v4.1-flash" });
  });

  it("без defaultModel владельца берёт модель из каталога агента", () => {
    fs.writeFileSync(path.join(source, "settings.json"), JSON.stringify({}));
    const run = preparePiRunAgentDir({ source, dir, servers: {}, defaultModel: "modelgo/deepseek-v4.1-flash" });
    expect(JSON.parse(fs.readFileSync(path.join(run.dir, "settings.json"), "utf8"))).toEqual({
      defaultProvider: "modelgo",
      defaultModel: "deepseek-v4.1-flash",
    });
  });

  it("бинарник pi ищется и без mise-шима в PATH сервиса", () => {
    const found = piBinary({ PATH: "/nonexistent" } as NodeJS.ProcessEnv);
    expect(found === null || fs.existsSync(found)).toBe(true);
    const explicit = path.join(source, "pi");
    fs.writeFileSync(explicit, "#!/bin/sh\n");
    expect(piBinary({ PATH: "/nonexistent", PI_ACP_PI_COMMAND: explicit } as NodeJS.ProcessEnv)).toBe(explicit);
  });

  it("уборка убирает каталог запуска", () => {
    const run = preparePiRunAgentDir({ source, dir, servers: {} });
    expect(fs.existsSync(run.dir)).toBe(true);
    run.dispose();
    expect(fs.existsSync(run.dir)).toBe(false);
  });

  it("добавляет AgentMemory из mcp.json владельца к серверам запуска Pi", () => {
    const agentmemory = {
      command: "/usr/bin/node",
      args: ["/opt/agentmemory/dist/standalone.mjs"],
      env: { AGENTMEMORY_TOOLS: "all", AGENTMEMORY_FORCE_PROXY: "1" },
      exposure: "direct",
    };
    fs.writeFileSync(path.join(source, "mcp.json"), JSON.stringify({ mcpServers: { agentmemory } }));
    const servers = { taskflow_run: { command: "node", args: ["bridge.mjs"] } };

    expect(ownerPiMcpServer("agentmemory", source)).toEqual(agentmemory);
    expect(piRunMcpServers(servers, source)).toEqual({ ...servers, agentmemory });
  });

  it("без AgentMemory в mcp.json владельца набор серверов не меняется", () => {
    fs.writeFileSync(path.join(source, "mcp.json"), JSON.stringify({ mcpServers: {} }));
    const servers = { taskflow_run: { command: "node", args: ["bridge.mjs"] } };
    expect(ownerPiMcpServer("agentmemory", source)).toBeNull();
    expect(piRunMcpServers(servers, source)).toBe(servers);
  });
});
