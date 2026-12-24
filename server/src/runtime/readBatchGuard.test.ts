import { describe, expect, it } from "vitest";
import { ReadBatchGuard, isOneByOneShellRead, withReadBatchLimit, scriptForOneByOne, readSliceFor, shellCommandCount, isOnlyCdChain, writeChainScript } from "./readBatchGuard.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const guard = () => new ReadBatchGuard({ role: "secretary", chatId: "c1" });

  it("heredoc — несколько команд, а не одна", () => {
    expect(shellCommandCount("python3 - <<'PY'\nprint(1)\nPY")).toBe(2);
    const g = guard();
    expect(g.check("bash", { command: "python3 - <<'PY'\nprint(1)\nPY" })).toContain("Склейка команд отклонена");
  });

  it("разделители внутри кавычек — не склейка", () => {
    expect(shellCommandCount(`grep -n "a;b" file.ts`)).toBe(1);
    expect(shellCommandCount(`rg -n 'x && y' src`)).toBe(1);
    expect(shellCommandCount(`echo "a; b" ; echo c`)).toBe(2);
  });

describe("writeChainScript", () => {
  it("склейка становится одним файлом-скриптом", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chain-"));
    const command = "rg a src ; rg b src";
    const script = writeChainScript(command, dir);
    expect(fs.existsSync(script)).toBe(true);
    expect(fs.readFileSync(script, "utf8")).toContain(command);
    expect(writeChainScript(command, dir)).toBe(script);
  });

  // С ACL (владелец 08.12.2026) group-биты в stat показывают маску ACL, поэтому
  // «только владелец» проверяем по правам группы и остальных.
  const hasNoGroupOrOtherAccess = (target: string): boolean => {
    let acl = "";
    try {
      acl = execFileSync("getfacl", ["-c", target], { encoding: "utf8" });
    } catch {
      return (fs.statSync(target).mode & 0o077) === 0;
    }
    return /^group::---$/m.test(acl) && /^other::---$/m.test(acl);
  };

  it("каталог и скрипт недоступны посторонним", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "chain-mode-"));
    const dir = path.join(base, "nested");
    const script = writeChainScript("rg a src ; rg b src", dir);
    expect(hasNoGroupOrOtherAccess(dir)).toBe(true);
    expect(hasNoGroupOrOtherAccess(script)).toBe(true);
    // Уже существующий каталог со старыми правами тоже закрывается.
    const legacy = path.join(base, "legacy");
    fs.mkdirSync(legacy, { mode: 0o755 });
    fs.chmodSync(legacy, 0o755);
    const legacyScript = writeChainScript("rg a src", legacy);
    expect(hasNoGroupOrOtherAccess(legacy)).toBe(true);
    expect(hasNoGroupOrOtherAccess(legacyScript)).toBe(true);
  });

  it("пользователю роли выдан ACL, а посторонних по-прежнему нет", () => {
    const roleUser = process.env.TASKFLOW_ROLE_USER || "tfrole";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chain-acl-"));
    const script = writeChainScript("rg a src ; rg b src", dir);
    let acl = "";
    try {
      acl = execFileSync("getfacl", ["-c", script], { encoding: "utf8" });
    } catch {
      return; // Без setfacl/getfacl проверять нечего.
    }
    if (!acl.includes(`user:${roleUser}:`)) return; // ACL не применился — ФС без поддержки.
    expect(acl).toContain(`user:${roleUser}:r-x`);
    expect(hasNoGroupOrOtherAccess(script)).toBe(true);
    expect(hasNoGroupOrOtherAccess(dir)).toBe(true);
  });
});

describe("ReadBatchGuard", () => {
  it("одиночное чтение — это команда без склейки", () => {
    expect(isOneByOneShellRead({ command: "rg -n foo src" })).toBe(true);
    expect(isOneByOneShellRead({ command: "ls -la ~/Проекты" })).toBe(true);
    expect(isOneByOneShellRead({ command: "git status" })).toBe(true);
  });

  it("склейка, запись и запуск сборки — не чтение", () => {
    expect(isOneByOneShellRead({ command: "rg a . ; rg b ." })).toBe(false);
    expect(isOneByOneShellRead({ command: "npm run build" })).toBe(false);
    expect(isOneByOneShellRead({ command: "rm -rf /tmp/x" })).toBe(false);
    expect(isOneByOneShellRead({ command: "git commit -m x" })).toBe(false);
    expect(isOneByOneShellRead({ command: "sed -i 's/a/b/' f" })).toBe(false);
  });

  it("первое чтение пропускается, второе одиночное собирается в пачку", () => {
    const g = guard();
    expect(g.check("bash", { command: "ls src" })).toBeNull();
    expect(g.check("bash", { command: "rg foo src" })).toBeNull();
    expect(g.lastBatch).toContain("read-batch");
  });

  it("склейка в одну команду теперь отклоняется (владелец 05.12.2026)", () => {
    const g = guard();
    expect(g.check("bash", { command: "ls src" })).toBeNull();
    expect(g.check("bash", { command: "rg a . ; rg b ." })).toContain("Склейка команд отклонена");
  });

  it("склейка команд отклоняется до запуска (владелец 05.12.2026)", () => {
    const g = guard();
    expect(g.check("bash", { command: "rg a src ; rg b src" })).toContain("Склейка команд отклонена");
    expect(g.check("bash", { command: "cd ~/x && python3 - <<'PY'\nprint(1)\nPY" })).toContain("Склейка команд отклонена");
    expect(g.check("bash", { command: "make a && make b" })).toContain("Склейка команд отклонена");
  });

  it("cd папка && одна команда и один скрипт — не склейка", () => {
    const g = guard();
    expect(isOnlyCdChain("cd ~/x && npm run build")).toBe(true);
    expect(isOnlyCdChain("cd ~/x && a ; b")).toBe(false);
    expect(g.check("bash", { command: "cd ~/x && npm run build" })).toBeNull();
    expect(g.check("bash", { command: "bash ~/taskflow/shared/scripts/server-check.sh" })).toBeNull();
    expect(shellCommandCount("rg a . ; rg b .")).toBe(2);
  });

  it("no_batch разрешает осознанное второе чтение", () => {
    const g = guard();
    g.check("bash", { command: "ls src" });
    expect(g.check("bash", { command: "rg foo src", no_batch: true })).toBeNull();
  });

  it("другие роли не ограничиваются лимитом чтений", () => {
    const g = new ReadBatchGuard({ role: "builder" });
    g.check("bash", { command: "ls src" });
    expect(g.check("bash", { command: "ls test" })).toBeNull();
  });

  it("встроенные read и grep: первое чтение проходит, второе одиночное — отклоняется", () => {
    const g = guard();
    expect(g.check("read", { path: "src/a.ts" })).toBeNull();
    const hint = g.check("read", { path: "src/b.ts" });
    expect(hint).toContain("Одиночное чтение или поиск отклонены");
    expect(hint).toContain("п. 2 «Чтение и поиск»");
    const h = guard();
    expect(h.check("grep", { pattern: "foo", path: "src", limit: 10 })).toBeNull();
    expect(h.check("ls", { path: "src" })).toContain("Одиночное чтение или поиск отклонены");
  });

  it("точечный read с offset/limit после grep разрешён и не считается разведкой", () => {
    const g = guard();
    expect(g.check("grep", { pattern: "foo", path: "src", limit: 10 })).toBeNull();
    expect(g.check("read", { file_id: "file_abcdef123456", offset: 1, limit: 40 })).toBeNull();
    expect(g.check("read", { path: "src/a.ts", offset: 10, limit: 20 })).toBeNull();
    expect(g.check("read", { path: "src/b.ts" })).toContain("Одиночное чтение или поиск отклонены");
  });

  it("taskflow_script и пачка не обнуляют счётчик одиночных чтений", () => {
    const g = guard();
    expect(g.check("read", { path: "src/a.ts" })).toBeNull();
    expect(g.check("taskflow_script", { operation: "grep", path: "src", pattern: "foo" })).toBeNull();
    expect(g.check("grep", { pattern: "bar", path: "src", limit: 10 })).toContain("Одиночное чтение или поиск отклонены");
    const h = guard();
    expect(h.check("ls", { path: "src" })).toBeNull();
    expect(h.check("read_many", { files: [{ path: "a" }, { path: "b" }] })).toBeNull();
    expect(h.check("read", { path: "c.ts" })).toContain("Одиночное чтение или поиск отклонены");
  });

  it("обёртка встроенного read блокирует второй одиночный вызов без запуска инструмента", async () => {
    let ran = 0;
    const g = guard();
    const tool = withReadBatchLimit({ name: "read", execute: (_id: string, _args: any) => { ran += 1; return "ok"; } }, g);
    await expect(tool.execute("1", { path: "a.ts" })).resolves.toBe("ok");
    await expect(tool.execute("2", { path: "b.ts" })).rejects.toThrow("Одиночное чтение или поиск отклонены");
    expect(ran).toBe(1);
  });

  it("подмена скриптами работает у любой роли, общий каталог", async () => {
    const seen: string[] = [];
    const tool = withReadBatchLimit({ name: "bash", execute: (_id: string, args: any) => { seen.push(args.command); return { content: [{ type: "text", text: "ok" }] }; } }, new ReadBatchGuard({ role: "builder" }));
    await tool.execute("1", { command: "sqlite3 ~/Проекты/New-Todoist-live/server/taskflow.db \"select 1\"" });
    expect(seen[0]).toContain("taskflow/shared/scripts/db-query.sh");
    expect(seen[0]).not.toContain("roles/secretary");
  });

  it("вместо отказа одиночный sqlite3 исполняется через db-query.sh", async () => {
    const g = guard();
    const seen: string[] = [];
    const tool = withReadBatchLimit({ name: "bash", execute: (_id: string, args: any) => { seen.push(args.command); return "ok"; } }, g);
    await tool.execute("1", { command: "ls src" });
    await tool.execute("2", { command: 'sqlite3 ~/Проекты/New-Todoist-live/server/taskflow.db "select 1"' });
    expect(seen).toHaveLength(2);
    expect(seen[1]).toContain("db-query.sh");
    expect(seen[1]).toContain("select 1");
  });

  it("вместо отказа одиночный vitest исполняется через server-tests.sh", async () => {
    const g = guard();
    const seen: string[] = [];
    const tool = withReadBatchLimit({ name: "bash", execute: (_id: string, args: any) => { seen.push(args.command); return "ok"; } }, g);
    await tool.execute("1", { command: "ls src" });
    await tool.execute("2", { command: "npx vitest run server/test/chatLiveTurn.test.ts" });
    expect(seen[1]).toContain("server-tests.sh chatLiveTurn");
  });

  it("нечитающая команда исполняется как есть, а второе одиночное чтение — пачкой", async () => {
    const g = guard();
    const seen: string[] = [];
    const tool = withReadBatchLimit({ name: "bash", execute: (_id: string, args: any) => { seen.push(args.command); return "ok"; } }, g);
    await tool.execute("1", { command: "ls src" });
    await tool.execute("2", { command: "npm run build" });
    expect(seen[1]).toBe("npm run build");
    await tool.execute("3", { command: "find src -name foo" });
    expect(seen[2]).toContain("read-batch");
  });

  it("cd … && чтение — тоже одиночная разведка", () => {
    expect(isOneByOneShellRead({ command: "cd /tmp && ls -la" })).toBe(true);
    expect(isOneByOneShellRead({ command: "cd /tmp && ls && rg x" })).toBe(false);
    expect(isOneByOneShellRead({ command: "cd /tmp && rm -rf x" })).toBe(false);
  });

  it("второе одиночное чтение исполняется пачкой с пояснением", async () => {
    const g = guard();
    const tool = withReadBatchLimit({ name: "bash", execute: (_id: string, args: any) => ({ content: [{ type: "text", text: "вывод: " + args.command }] }) }, g);
    await tool.execute("1", { command: "ls src" });
    const out: any = await tool.execute("2", { command: "find src -name foo" });
    expect(out.content[0].text).toContain("read-batch");
    expect(JSON.stringify(out)).toContain("собраны в один скрипт");
  });

  it("оболочка timeout и cd не мешают подмене", () => {
    const a = scriptForOneByOne('timeout 60 sqlite3 ~/x.db "select 1"');
    expect(a?.command).toContain("db-query.sh");
    const b = scriptForOneByOne('cd /home/taskflow/Projects/New-Todoist-live && timeout 120 npx vitest run server/test/chatLiveTurn.test.ts');
    expect(b?.command).toContain("server-tests.sh chatLiveTurn");
  });

  it("одиночный поиск по коду уходит в code-find.sh", () => {
    const q = scriptForOneByOne('rg -n "toolGroupsV1" /home/taskflow/Projects/New-Todoist-live/server/src');
    expect(q?.command).toContain("code-find.sh");
    expect(q?.command).toContain("server");
  });

  it("вопрос к клиенту на Mac — через mac-client.sh", () => {
    const st = scriptForOneByOne('ssh mac "zsh -lc \'cd ~/Проекты/TaskFlowNativeBuild && git status --porcelain\'"');
    expect(st?.command).toContain("mac-client.sh status");
    const lg = scriptForOneByOne('timeout 30 ssh mac "zsh -lc \'cd ~/Проекты/TaskFlowNativeBuild && git log -n 3 --oneline\'"');
    expect(lg?.command).toContain("mac-client.sh log 3");
  });

  it("запись и сборка не подменяются", () => {
    expect(scriptForOneByOne("git commit -m x")).toBeNull();
    expect(scriptForOneByOne("npm run build")).toBeNull();
  });

  it("sed -n и head -n читаются как read: без запуска bash", async () => {
    const file = path.join(os.tmpdir(), `tf-slice-${process.pid}.txt`);
    fs.writeFileSync(file, ["1", "2", "3", "4", "5"].join("\n"));
    expect(readSliceFor(`sed -n '2,4p' ${file}`)).toEqual({ path: file, offset: 2, limit: 3 });
    expect(readSliceFor(`head -n 2 ${file}`)).toEqual({ path: file, offset: 1, limit: 2 });
    let ran = 0;
    const tool = withReadBatchLimit({ name: "bash", execute: () => { ran += 1; return { content: [{ type: "text", text: "bash" }] }; } }, guard());
    const out: any = await tool.execute("1", { command: `sed -n '2,4p' ${file}` });
    expect(out.content[0].text).toBe("2\n3\n4");
    expect(ran).toBe(0);
  });

  it("git сервера, ssh-чтение клиента и tsc уходят в готовые скрипты", () => {
    expect(scriptForOneByOne("git status --porcelain")?.command).toContain("git-summary.sh");
    expect(scriptForOneByOne("git diff server/src/index.ts")?.command).toContain("git-summary.sh server/src/index.ts");
    expect(scriptForOneByOne("git log -n 5 --oneline")?.command).toContain("git-summary.sh --log 5");
    expect(scriptForOneByOne("git show --stat eee4bf45")?.command).toContain("git-summary.sh --show eee4bf45");
    expect(scriptForOneByOne("./node_modules/.bin/tsc --noEmit")?.command).toContain("server-check.sh --types");
    const cat = scriptForOneByOne("ssh mac \"zsh -lc 'cd ~/Проекты/TaskFlowNativeBuild && sed -n \"1,40p\" Sources/App/Root.swift\"'\"");
    expect(cat?.command).toContain("mac-client.sh cat Sources/App/Root.swift");
    const diff = scriptForOneByOne("ssh mac \"zsh -lc 'cd ~/Проекты/TaskFlowNativeBuild && git diff'\"");
    expect(diff?.command).toContain("mac-client.sh diff");
    const t = scriptForOneByOne("ssh mac \"zsh -lc 'cd ~/Проекты/TaskFlowNativeBuild && python3 Tools/test_chat_v1_live_store.py'\"");
    expect(t?.command).toContain("mac-client.sh tests");
  });

  it("запись и push не подменяются", () => {
    expect(scriptForOneByOne("git commit -m x")).toBeNull();
    expect(scriptForOneByOne("git push origin main")).toBeNull();
  });

  it("флаги grep, sqlite3 и -C снимаются перед подменой", () => {
    const g1 = scriptForOneByOne('grep -rn "toolGroup" /home/taskflow/Projects/New-Todoist-live/server/src');
    expect(g1?.command).toContain("code-find.sh");
    const g2 = scriptForOneByOne('rg -C 2 -n "readSliceFor" /home/taskflow/Projects/New-Todoist-live/server/src');
    expect(g2?.command).toContain("code-find.sh");
    const s1 = scriptForOneByOne('sqlite3 -separator "," ~/x.db "select 1,2"');
    expect(s1?.command).toContain("db-query.sh -csv");
    const s2 = scriptForOneByOne('sqlite3 -readonly ~/x.db "select 1"');
    expect(s2?.command).toContain("db-query.sh");
  });
});
