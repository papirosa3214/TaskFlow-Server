// Изоляция роли на .110 (16.10.2026): bash от tfrole, файлы — только в рабочей
// копии. Тесты на bash пропускаются, если на машине нет tfrole/sudoers.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { grantRoleAccess, guardPath, isolatedLocalOperations, roleRoots, ROLE_USER, roleProxyExports } from "../src/runtime/localRoleOperations.js";

const work = fs.mkdtempSync(path.join(os.homedir(), ".local", "state", "taskflow-runs", "worktrees", "iso-test-"));
const roleReady = (() => {
  try { execFileSync("sudo", ["-n", "-u", ROLE_USER, "/bin/bash", "-c", "true"]); return true; } catch { return false; }
})();
// Рабочая копия роли недоступна пользователю tfrole (каталог в ~/ скрыт
// правами 700) — тогда bash от роли не может в неё войти, и проверять
// изоляцию не на чем. Пропускаем, а не роняем прогон.
if (roleReady) grantRoleAccess(work);
const roleCanWork = (() => {
  if (!roleReady) return false;
  try { execFileSync("sudo", ["-n", "-u", ROLE_USER, "/bin/bash", "-c", `cd ${work} && pwd`]); return true; }
  catch { return false; }
})();

async function run(cmd: string): Promise<{ code: number | null; out: string }> {
  const ops = isolatedLocalOperations(work);
  let out = "";
  const r = await ops.bash.exec(cmd, work, { onData: (b) => { out += b.toString(); } });
  return { code: r.exitCode, out };
}

describe("файловые инструменты роли", () => {
  it("пускают в рабочую копию и не пускают в ~/.ssh", async () => {
    const ops = isolatedLocalOperations(work);
    await ops.write.writeFile(path.join(work, "a.txt"), "ok");
    expect((await ops.read.readFile(path.join(work, "a.txt"))).toString()).toBe("ok");
    await expect(ops.read.readFile(path.join(os.homedir(), ".ssh", "id_rsa"))).rejects.toThrow(/запрещено/);
    await expect(ops.write.writeFile(path.join(os.homedir(), "x.txt"), "x")).rejects.toThrow(/запрещено/);
  });

  it("не выпускают наружу через символическую ссылку", () => {
    const link = path.join(work, "ssh-link");
    fs.symlinkSync(path.join(os.homedir(), ".ssh"), link);
    expect(() => guardPath(path.join(link, "id_rsa"), roleRoots(work).read, "чтение")).toThrow(/запрещено/);
  });
});

describe.skipIf(!roleCanWork)("bash роли", () => {
  it("исполняется от tfrole в рабочей копии", async () => {
    const r = await run("whoami; pwd");
    expect(r.out).toContain(ROLE_USER);
    expect(r.out).toContain(fs.realpathSync(work));
  });

  it("не читает ключ ssh и ключ vault владельца", async () => {
    const r = await run(`cat ${os.homedir()}/.ssh/id_rsa >/dev/null 2>&1 && echo SSH-OPEN; cat ${os.homedir()}/.claude/age-key.txt >/dev/null 2>&1 && echo VAULT-OPEN; echo done`);
    expect(r.out).not.toContain("SSH-OPEN");
    expect(r.out).not.toContain("VAULT-OPEN");
    expect(r.out).toContain("done");
  });

  it("не видит секреты из окружения сервера", async () => {
    process.env.TF_TEST_SECRET = "s3cr3t";
    const r = await run("echo [$TF_TEST_SECRET]");
    expect(r.out).toContain("[]");
  });
});

describe("roleProxyExports", () => {
  it("routes role bash through the smart gateway entry by default", () => {
    const line = roleProxyExports({});
    expect(line).toContain("https_proxy='http://127.0.0.1:10818'");
    expect(line).toContain("HTTPS_PROXY='http://127.0.0.1:10818'");
    expect(line).toContain("no_proxy='localhost,127.0.0.1");
    expect(line).toContain("NODE_USE_ENV_PROXY=1");
  });
  it("can be switched off or pointed elsewhere", () => {
    expect(roleProxyExports({ TASKFLOW_ROLE_PROXY: "" })).toBe("");
    expect(roleProxyExports({ TASKFLOW_ROLE_PROXY: "http://h:1" })).toContain("http_proxy='http://h:1'");
  });
});

describe.skipIf(!roleReady)("Git роли в linked worktree", () => {
  it("сохраняет два последовательных коммита под tfrole, не меняя main", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "role-git-acl-"));
    fs.chmodSync(root, 0o755);
    const live = path.join(root, "live");
    const tree = path.join(root, "work");
    fs.mkdirSync(live);
    const git = (...args: string[]) => execFileSync("git", ["-C", live, ...args], {
      encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
    }).trim();
    try {
      git("init", "-q", "-b", "main");
      git("config", "user.name", "Git fixture");
      git("config", "user.email", "fixture@example.invalid");
      fs.writeFileSync(path.join(live, "seed"), "initial");
      git("add", "seed"); git("commit", "-qm", "initial");
      const main = git("rev-parse", "main");
      git("worktree", "add", "-qb", "roles/fixture", tree);
      const remote = path.join(root, "remote.git");
      execFileSync("git", ["init", "--bare", "-q", remote]);
      git("remote", "add", "fixture", remote);
      git("push", "-q", "fixture", "roles/fixture");
      grantRoleAccess(remote);
      grantRoleAccess(tree);
      const cmd = `cd '${tree}' && printf first > result && git add result && git commit -qm first && printf second >> result && git add result && git commit -qm second`;
      execFileSync("sudo", ["-n", "-u", ROLE_USER, "/bin/bash", "-c", cmd], { encoding: "utf8" });
      grantRoleAccess(tree); // повторный ход: файлы и Git metadata уже принадлежат tfrole
      execFileSync("sudo", ["-n", "-u", ROLE_USER, "/bin/bash", "-c",
        `cd '${tree}' && git push -q fixture HEAD:refs/heads/roles/fixture`], { encoding: "utf8" });
      expect(git("rev-parse", "refs/remotes/fixture/roles/fixture")).toBe(git("rev-parse", "roles/fixture"));
      expect(git("rev-list", "--count", "main..roles/fixture")).toBe("2");
      expect(git("rev-parse", "main")).toBe(main);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
