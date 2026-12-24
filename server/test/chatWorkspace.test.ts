// Рабочая папка чата: выбор из проектов, копия для репозитория сервера.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assignedChatWorkspace, browseChatWorkspace, chatWorkspaceDir, listChatWorkspaces, validChatWorkspace } from "../src/lib/chatWorkspace.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "chat-ws-"));
const projects = path.join(root, "Проекты");
const live = path.join(projects, "New-Todoist");
const worktrees = path.join(root, "worktrees");
// Как в worktreeInspect.test.ts: заглушку test/setup.ts снимаем только у
// своего git во временном репозитории.
const testEnv = { ...process.env };
delete testEnv.GIT_CONFIG_COUNT;
for (const key of Object.keys(testEnv)) {
  if (key.startsWith("GIT_CONFIG_KEY_") || key.startsWith("GIT_CONFIG_VALUE_")) delete testEnv[key];
}
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: testEnv }).trim();
const previous = { root: process.env.TASKFLOW_PROJECTS_ROOT, wt: process.env.TASKFLOW_ROLE_WORKTREES };

beforeAll(() => {
  fs.mkdirSync(live, { recursive: true });
  fs.mkdirSync(path.join(projects, "CRM", ".git"), { recursive: true });
  fs.mkdirSync(path.join(projects, "notes"), { recursive: true });
  fs.mkdirSync(path.join(projects, "_archive"), { recursive: true });
  fs.writeFileSync(path.join(projects, "file.txt"), "x");
  git(live, "init", "-q", "-b", "main");
  git(live, "config", "user.email", "t@t");
  git(live, "config", "user.name", "t");
  fs.writeFileSync(path.join(live, "a.txt"), "1\n");
  fs.mkdirSync(path.join(live, "server"), { recursive: true });
  fs.writeFileSync(path.join(live, "server", "s.txt"), "s\n");
  fs.mkdirSync(path.join(projects, "CRM", "app", "src"), { recursive: true });
  git(live, "add", ".");
  git(live, "commit", "-qm", "base");
  process.env.TASKFLOW_PROJECTS_ROOT = projects;
  process.env.TASKFLOW_ROLE_WORKTREES = worktrees;
});
afterAll(() => {
  process.env.TASKFLOW_PROJECTS_ROOT = previous.root;
  process.env.TASKFLOW_ROLE_WORKTREES = previous.wt;
  if (previous.root === undefined) delete process.env.TASKFLOW_PROJECTS_ROOT;
  if (previous.wt === undefined) delete process.env.TASKFLOW_ROLE_WORKTREES;
  fs.rmSync(root, { recursive: true, force: true });
});

describe("chat workspace", () => {
  it("lists project folders only, server repo marked as copy", () => {
    const list = listChatWorkspaces(live);
    expect(list.map((w) => [w.name, w.git, w.copy])).toEqual([
      ["CRM", true, false],
      ["New-Todoist", true, true],
      ["notes", false, false],
    ]);
  });

  it("accepts only listed names", () => {
    expect(validChatWorkspace("CRM", live)).toBe(true);
    expect(validChatWorkspace("_archive", live)).toBe(false);
    expect(validChatWorkspace("../etc", live)).toBe(false);
    expect(validChatWorkspace("file.txt", live)).toBe(false);
  });

  it("plain project — the folder itself; server repo — own copy on roles/chat-<id>", () => {
    expect(chatWorkspaceDir("c1", "CRM", live)).toEqual({ cwd: path.join(projects, "CRM"), name: "CRM", branch: null });
    const copy = chatWorkspaceDir("c1", "New-Todoist", live);
    expect(copy?.cwd).toBe(path.join(worktrees, "chat-c1"));
    expect(copy?.branch).toBe("roles/chat-c1");
    expect(git(copy!.cwd, "rev-parse", "--abbrev-ref", "HEAD")).toBe("roles/chat-c1");
    expect(chatWorkspaceDir("c1", null, live)).toBeNull();
    expect(chatWorkspaceDir("c1", "gone", live)).toBeNull();
  });

  it("assigns an existing project without creating a copy or escaping Project folders", () => {
    fs.symlinkSync(root,path.join(projects,"CRM","escape"),"dir");
    try {
      expect(assignedChatWorkspace("intake","CRM/app",live)?.cwd).toBe(path.join(projects,"CRM","app"));
      expect(assignedChatWorkspace("intake","CRM/escape",live)).toBeNull();
      expect(assignedChatWorkspace("intake","New-Todoist/server",live)).toBeNull();
      expect(fs.existsSync(path.join(worktrees,"chat-intake"))).toBe(false);
      expect(assignedChatWorkspace("c1","New-Todoist/server",live)?.cwd).toBe(path.join(worktrees,"chat-c1","server"));
    } finally { fs.unlinkSync(path.join(projects,"CRM","escape")); }
  });

  it("browse: folders inside, parent to go up, hidden and .. refused", () => {
    expect(browseChatWorkspace("", live)).toMatchObject({ path: "", parent: null });
    expect(browseChatWorkspace("", live)?.entries.map((e) => e.name)).toEqual(["Диск ВМ", "CRM", "New-Todoist", "notes"]);
    const crm = browseChatWorkspace("CRM", live);
    expect(crm).toMatchObject({ path: "CRM", parent: "" });
    expect(crm?.entries.map((e) => [e.name, e.path])).toEqual([["app", "CRM/app"]]);
    expect(browseChatWorkspace("CRM/app", live)?.parent).toBe("CRM");
    expect(browseChatWorkspace("../etc", live)).toBeNull();
    expect(browseChatWorkspace("CRM/.git", live)).toBeNull();
    expect(browseChatWorkspace("_archive", live)).toBeNull();
  });

  it("browses the VM disk and resolves an explicitly selected folder outside projects", () => {
    const documents = path.join(root, "Documents");
    fs.mkdirSync(documents);
    fs.writeFileSync(path.join(documents, "draft.md"), "not a directory");
    const direct = fs.realpathSync(documents);
    expect(browseChatWorkspace("/", live)).toMatchObject({path:"/",parent:""});
    const listing = browseChatWorkspace(fs.realpathSync(root), live);
    expect(listing?.entries).toContainEqual({name:"Documents",path:direct,git:false});
    expect(browseChatWorkspace(direct, live)?.entries).toEqual([]);
    expect(validChatWorkspace(direct, live)).toBe(true);
    expect(chatWorkspaceDir("outside", direct, live)).toEqual({cwd:direct,name:direct,branch:null});
  });

  it("rejects links, traversal, special filesystems and ancestors of the live repo as cwd", () => {
    const alias = path.join(root,"live-alias");
    fs.symlinkSync(live,alias,"dir");
    try {
      expect(browseChatWorkspace(alias, live)).toBeNull();
      expect(validChatWorkspace(alias, live)).toBe(false);
      expect(validChatWorkspace(path.join(root,"Documents") + "/../Проекты", live)).toBe(false);
      expect(browseChatWorkspace("/proc", live)).toBeNull();
      expect(validChatWorkspace("/", live)).toBe(false);
      expect(validChatWorkspace(fs.realpathSync(root), live)).toBe(false);
      expect(browseChatWorkspace(fs.realpathSync(root), live)).not.toBeNull();
    } finally { fs.unlinkSync(alias); }
  });

  it("selecting a live repo subdirectory from disk still uses the per-chat copy", () => {
    const absolute = fs.realpathSync(path.join(live,"server"));
    const copy = chatWorkspaceDir("disk-live",absolute,live);
    expect(copy?.cwd).toBe(path.join(worktrees,"chat-disk-live","server"));
    expect(copy?.branch).toBe("roles/chat-disk-live");
  });

  it("nested choice: plain folder as is, inside server repo — same subfolder of the copy", () => {
    expect(validChatWorkspace("CRM/app/src", live)).toBe(true);
    expect(validChatWorkspace("CRM/nope", live)).toBe(false);
    expect(chatWorkspaceDir("c2", "CRM/app", live)).toEqual({ cwd: path.join(projects, "CRM", "app"), name: "CRM/app", branch: null });
    const copy = chatWorkspaceDir("c2", "New-Todoist/server", live);
    expect(copy?.cwd).toBe(path.join(worktrees, "chat-c2", "server"));
    expect(copy?.branch).toBe("roles/chat-c2");
  });
});
