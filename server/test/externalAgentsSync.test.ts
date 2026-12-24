import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import db, { migrate } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { knownAgent, loadCustomAgents, syncExternalAgents } from "../src/lib/externalAgents.js";
import { externalRuntime, refreshRoles, ROLE_NAMES } from "../src/roleRouting.js";

describe("«Обновить»: внешние агенты заводятся участниками", () => {
  beforeAll(() => { migrate(); runMigrations(); });
  it("установленный Claude Code становится участником со своей учёткой и иконкой, повтор не дублирует", async () => {
    const fakeFetch = (async () => new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', { status: 200 })) as unknown as typeof fetch;
    const first = await syncExternalAgents(fakeFetch);
    const claude = first.find((a) => a.runtime === "claude-code")!;
    if (!claude.installed) return; // на машине без claude проверять нечего
    expect(claude.enabled).toBe(true);
    expect(externalRuntime("claude_code")).toBe("claude-code");
    expect(ROLE_NAMES).toContain("claude_code");
    const user = db.prepare("SELECT name, type, avatar_url FROM users WHERE id = 'role_claude_code'").get() as any;
    expect(user).toMatchObject({ name: "Claude Code", type: "ai" });
    expect(user.avatar_url).toMatch(/^\/api\/avatars\/agent-claude-code-[0-9a-f]{12}\.svg$/);
    await syncExternalAgents(fakeFetch);
    expect((db.prepare("SELECT COUNT(*) AS n FROM roles WHERE key = 'claude_code'").get() as any).n).toBe(1);
    // внутренние роли остаются на Pi
    expect(externalRuntime("builder")).toBeNull();
  });

  it("«Обновить» со списком заводит только названных агентов, остальных не трогает", async () => {
    const fakeFetch = (async () => new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', { status: 200 })) as unknown as typeof fetch;
    const first = await syncExternalAgents(fakeFetch);
    if (!first.find((a) => a.runtime === "claude-code")?.installed) return;
    db.prepare("UPDATE roles SET enabled = 0 WHERE key = 'claude_code'").run();
    await syncExternalAgents(fakeFetch, ["opencode"]);
    expect((db.prepare("SELECT enabled FROM roles WHERE key = 'claude_code'").get() as any).enabled).toBe(0);
    await syncExternalAgents(fakeFetch, ["claude-code"]);
    expect((db.prepare("SELECT enabled FROM roles WHERE key = 'claude_code'").get() as any).enabled).toBe(1);
  });
});


describe("внешние агенты: встроенные ACP и пользовательский реестр", () => {
  const previous = process.env.TASKFLOW_EXTERNAL_AGENTS_FILE;
  const cleanup: Array<() => void> = [];
  afterEach(() => {
    while (cleanup.length) cleanup.pop()!();
    if (previous === undefined) delete process.env.TASKFLOW_EXTERNAL_AGENTS_FILE;
    else process.env.TASKFLOW_EXTERNAL_AGENTS_FILE = previous;
  });

  it("встроенные Cursor, Droid и Goose описаны как ACP", () => {
    expect(knownAgent("cursor")).toMatchObject({ key: "cursor", binary: "cursor-agent", adapter: "acp", acpArgs: ["acp", "--trust"] });
    expect(knownAgent("droid")).toMatchObject({
      key: "droid", binary: "droid", adapter: "acp", acpArgs: ["exec", "--output-format", "acp-daemon"],
      env: { DROID_DISABLE_AUTO_UPDATE: "true", FACTORY_DROID_AUTO_UPDATE_ENABLED: "false" },
    });
    expect(knownAgent("goose")).toMatchObject({ key: "goose", binary: "goose", adapter: "acp", acpArgs: ["acp"] });
  });

  it("произвольный ACP-агент из agents.json находится и заводится участником", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-agents-"));
    const bin = path.join(dir, "probe-agent");
    fs.writeFileSync(bin, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'probe 1.2.3'; exit 0; fi\nexit 0\n", { mode: 0o755 });
    const cfg = path.join(dir, "agents.json");
    fs.writeFileSync(cfg, JSON.stringify({ agents: [{
      runtime: "probe-acp", key: "probe_acp", title: "Пробный ACP", binary: bin,
      acpArgs: ["--acp"], env: { PROBE_FLAG: "1" }, models: [{ id: "m1" }], color: "#123456",
    }] }));
    process.env.TASKFLOW_EXTERNAL_AGENTS_FILE = cfg;
    cleanup.push(() => {
      db.prepare("DELETE FROM users WHERE id = 'role_probe_acp'").run();
      db.prepare("DELETE FROM roles WHERE key = 'probe_acp'").run();
      refreshRoles();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    expect(knownAgent("probe-acp")).toMatchObject({
      key: "probe_acp", title: "Пробный ACP", adapter: "acp", acpArgs: ["--acp"],
      env: { PROBE_FLAG: "1" }, models: [{ id: "m1", title: "m1" }], color: "#123456",
    });
    expect(loadCustomAgents()).toHaveLength(1);
    const fakeFetch = (async () => new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', { status: 200 })) as unknown as typeof fetch;
    const agents = await syncExternalAgents(fakeFetch, ["probe-acp"]);
    expect(agents.find((a) => a.runtime === "probe-acp")).toMatchObject({
      installed: true, path: bin, version: "probe 1.2.3", supported: true, enabled: true,
    });
    expect(externalRuntime("probe_acp")).toBe("probe-acp");
    expect(ROLE_NAMES).toContain("probe_acp");
  });

  it("некорректные и конфликтующие записи реестра пропускаются", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-agents-bad-"));
    const cfg = path.join(dir, "agents.json");
    fs.writeFileSync(cfg, JSON.stringify([
      { runtime: "cursor", key: "fake_cursor", binary: "/bin/echo" },
      { runtime: "bad-agent", key: "bad_agent", binary: "/bin/echo", adapter: "bogus" },
      { runtime: "no-binary", key: "no_binary" },
    ]));
    process.env.TASKFLOW_EXTERNAL_AGENTS_FILE = cfg;
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    expect(loadCustomAgents()).toEqual([]);
    expect(knownAgent("cursor")?.title).toBe("Cursor Agent");
    expect(knownAgent("bad-agent")).toBeUndefined();
  });
});
