// Рабочая папка чата. LOCK-CHAT-WORKSPACE-20261027.
//
// Владелец 27.10.2026: в чате с Помощником владельца выбрать рабочую папку,
// «как во всех других системах». Можно открыть каталог проектов или диск ВМ.
// Репозиторий самого сервера — только копией на ветке
// `roles/chat-<id>`: живое дерево не правится, вливает ветку навык по
// команде владельца.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import db from "../db.js";
import { liveServerRepo, roleWorkspace, existingRoleWorkspace } from "../runtime/roleWorkspace.js";
import { LOCAL_MACHINE_ID } from "../host/machines.js";

export interface ChatWorkspaceOption {
  name: string;
  /** Папка — git-репозиторий. */
  git: boolean;
  /** Репозиторий сервера: роль работает в копии, не в живом дереве. */
  copy: boolean;
}

export interface ChatWorkspaceDir {
  cwd: string;
  name: string;
  /** Ветка копии; null — роль работает прямо в папке проекта. */
  branch: string | null;
}

export function projectsRoot(): string {
  return process.env.TASKFLOW_PROJECTS_ROOT || path.join(os.homedir(), "Проекты");
}

function same(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

export function listChatWorkspaces(live: string = liveServerRepo()): ChatWorkspaceOption[] {
  const root = projectsRoot();
  let names: string[] = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  return names
    .filter((name) => !name.startsWith(".") && !name.startsWith("_"))
    .filter((name) => {
      try {
        return fs.statSync(path.join(root, name)).isDirectory();
      } catch {
        return false;
      }
    })
    .sort((a, b) => a.localeCompare(b, "ru"))
    .map((name) => {
      const dir = path.join(root, name);
      return { name, git: fs.existsSync(path.join(dir, ".git")), copy: same(dir, live) };
    });
}

export interface ChatFolderEntry {
  name: string;
  /** Путь от корня проектов: его и сохраняет выбор. */
  path: string;
  git: boolean;
}

export interface ChatFolderListing {
  /** "" — корень проектов. */
  path: string;
  /** Куда «наверх»; null — уже в корне. */
  parent: string | null;
  entries: ChatFolderEntry[];
}

const SKIPPED = new Set(["node_modules"]);

/** Путь от корня проектов без `..`, скрытых и служебных папок; иначе null. */
function cleanRelative(rel: string): string[] | null {
  const parts = rel.split("/").filter(Boolean);
  if (parts.some((part) => part === ".." || part.startsWith(".") || part.startsWith("_") || SKIPPED.has(part))) return null;
  return parts;
}

function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

const VM_DISK = "/";
const SYSTEM_MOUNTS = new Set(["dev","proc","sys","run"]);

/** Обычная директория на ВМ. Не раскрываем ссылки, скрытые каталоги и псевдо-ФС. */
function diskDirectory(name: string): string | null {
  if (!name.startsWith("/") || name.length > 4096 || /[\x00-\x1f\x7f]/u.test(name)) return null;
  const parts = name.split("/").filter(Boolean);
  if (parts.some(part=>part.startsWith(".")) || (parts.length && SYSTEM_MOUNTS.has(parts[0]))) return null;
  const absolute = path.join(VM_DISK,...parts);
  if (name !== absolute) return null;
  try {
    return fs.realpathSync(absolute) === absolute && isDirectory(absolute) ? absolute : null;
  } catch { return null; }
}

const isInside = (base: string, dir: string) => {
  const relative = path.relative(base,dir);
  return relative !== ".." && !relative.startsWith("../") && !path.isAbsolute(relative);
};

function diskSelection(name: string, live: string): {cwd:string; liveSubdir:string|null} | null {
  const cwd = diskDirectory(name);
  if (!cwd || cwd === VM_DISK) return null;
  let liveReal:string;
  try { liveReal = fs.realpathSync(live); } catch { return null; }
  // Нельзя выбрать родителя live и тем самым получить прямой доступ к боевой копии.
  if (cwd !== liveReal && isInside(cwd,liveReal)) return null;
  return {cwd,liveSubdir:isInside(liveReal,cwd) ? path.relative(liveReal,cwd) : null};
}

export function selectedWorkspaceUsesCopy(name: string | null, options: ChatWorkspaceOption[]): boolean {
  if (!name) return false;
  if (name.startsWith("/")) return diskSelection(name,liveServerRepo())?.liveSubdir != null;
  return options.some(option=>option.name === name.split("/")[0] && option.copy);
}

function diskListing(name: string): ChatFolderListing | null {
  const dir = diskDirectory(name);
  if (!dir) return null;
  try {
    const entries = fs.readdirSync(dir,{withFileTypes:true})
      .filter(entry=>entry.isDirectory() && !entry.name.startsWith("."))
      .map(entry=>({name:entry.name,path:path.join(dir,entry.name),git:false}))
      .filter(entry=>!!diskDirectory(entry.path))
      .sort((a,b)=>a.name.localeCompare(b.name,"ru"));
    return {path:dir,parent:dir === VM_DISK ? "" : path.dirname(dir),entries};
  } catch { return null; }
}

/**
 * Обзор папок для шторки (владелец 27.10.2026: «как обычный состав папок —
 * заходить в папку и выходить наверх»). Корень проектов и диск ВМ.
 */
export function browseChatWorkspace(rel: string, live: string = liveServerRepo()): ChatFolderListing | null {
  if (rel.startsWith("/")) return diskListing(rel);
  const parts = cleanRelative(rel);
  if (!parts) return null;
  if (parts.length === 0) {
    return {
      path: "",
      parent: null,
      entries: [{name:"Диск ВМ",path:VM_DISK,git:false}, ...listChatWorkspaces(live).map((option) => ({ name: option.name, path: option.name, git: option.git }))],
    };
  }
  const dir = path.join(projectsRoot(), ...parts);
  if (!isDirectory(dir)) return null;
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    names = [];
  }
  const entries = names
    .filter((name) => cleanRelative(name)?.length === 1 && isDirectory(path.join(dir, name)))
    .sort((a, b) => a.localeCompare(b, "ru"))
    .map((name) => ({ name, path: [...parts, name].join("/"), git: fs.existsSync(path.join(dir, name, ".git")) }));
  return { path: parts.join("/"), parent: parts.slice(0, -1).join("/"), entries };
}

export function validChatWorkspace(name: string, live: string = liveServerRepo()): boolean {
  if (name.startsWith("/")) return !!diskSelection(name,live);
  const parts = cleanRelative(name);
  if (!parts?.length) return false;
  if (!listChatWorkspaces(live).some((option) => option.name === parts[0])) return false;
  return isDirectory(path.join(projectsRoot(), ...parts));
}

export function chatIdOfCopy(chatId: string): string {
  return `chat-${chatId}`;
}

/** Папка хода роли для выбранного в чате проекта; null — по умолчанию. */
export function chatWorkspaceDir(
  chatId: string,
  name: string | null | undefined,
  live: string = liveServerRepo(),
): ChatWorkspaceDir | null {
  if (!name || !validChatWorkspace(name, live)) return null;
  if (name.startsWith("/")) {
    const selection = diskSelection(name,live);
    if (!selection) return null;
    if (selection.liveSubdir === null) return {cwd:selection.cwd,name,branch:null};
    const copyId = chatIdOfCopy(chatId);
    const base = fs.realpathSync(roleWorkspace(copyId,live,live));
    const nested = fs.realpathSync(path.join(base,selection.liveSubdir));
    if (same(base,live) || !isDirectory(nested) || !isInside(base,nested)) return null;
    return {cwd:nested,name,branch:`roles/${copyId}`};
  }
  const [top, ...sub] = cleanRelative(name)!;
  const option = listChatWorkspaces(live).find((item) => item.name === top);
  if (!option) return null;
  if (!option.copy) return { cwd: path.join(projectsRoot(), top, ...sub), name, branch: null };
  // Внутри репозитория сервера — та же вложенная папка, но в копии.
  const copyId = chatIdOfCopy(chatId);
  const base = roleWorkspace(copyId, live, live);
  const nested = path.join(base, ...sub);
  return { cwd: isDirectory(nested) ? nested : base, name, branch: `roles/${copyId}` };
}

/** Выбор, сохранённый за чатом (колонка `chats.workspace`). */
export function chatWorkspaceName(chatId: string): string | null {
  try {
    const row = db.prepare("SELECT workspace FROM chats WHERE id = ?").get(chatId) as
      | { workspace: string | null }
      | undefined;
    return row?.workspace ?? null;
  } catch {
    return null; // миграция ещё не прошла
  }
}

/** Чат, откуда пришло обращение к коллеге (`steps.coordination_origin`). */
function coordinationOriginChat(messageId: string | undefined): string | null {
  if (!messageId) return null;
  try {
    const row = db
      .prepare("SELECT json_extract(steps,'$.coordination_origin.chat_id') AS origin FROM chat_messages WHERE id = ? AND json_valid(steps)")
      .get(messageId) as { origin: string | null } | undefined;
    return row?.origin ?? null;
  } catch {
    return null;
  }
}

/**
 * Папка хода для чата; при сбое копии — null (ход идёт в папке роли).
 * Коллега, которого привлекли из чата с выбранной папкой, работает в той
 * же папке и той же копии, что и привлёкшая его роль (владелец 27.10.2026).
 */
export function resolveChatWorkspace(chatId: string | undefined, messageId?: string): ChatWorkspaceDir | null {
  if (!chatId) return null;
  try {
    const own = chatWorkspaceName(chatId);
    if (own) return chatWorkspaceDir(chatId, own);
    const origin = coordinationOriginChat(messageId);
    const inherited = origin ? chatWorkspaceName(origin) : null;
    return origin && inherited ? chatWorkspaceDir(origin, inherited) : null;
  } catch (error) {
    console.warn("[chat-workspace] папка чата недоступна:", error instanceof Error ? error.message : error);
    return null;
  }
}

/** The already existing execution folder; GET must not create a workspace. */
export function readChatWorkspaceDir(chatId:string,live:string=liveServerRepo()):ChatWorkspaceDir|null {
  const name=chatWorkspaceName(chatId);
  if(!name || !validChatWorkspace(name,live))return null;
  try{
    if(name.startsWith("/")){
      const selection=diskSelection(name,live);
      if(!selection)return null;
      if(selection.liveSubdir===null)return {cwd:selection.cwd,name,branch:null};
      const copy=existingRoleWorkspace(chatIdOfCopy(chatId),live,live);
      if(!copy || same(copy,live))return null;
      const base=fs.realpathSync(copy);
      const cwd=fs.realpathSync(path.join(base,selection.liveSubdir));
      return isDirectory(cwd) && isInside(base,cwd) ? {cwd,name,branch:`roles/${chatIdOfCopy(chatId)}`} : null;
    }
    const [top,...sub]=cleanRelative(name)!;
    const project=path.join(projectsRoot(),top);
    const rel=path.relative(fs.realpathSync(projectsRoot()),fs.realpathSync(project));
    if(rel.startsWith("..") || path.isAbsolute(rel))return null;
    const base=existingRoleWorkspace(chatIdOfCopy(chatId),project,live);if(!base)return null;
    const nested=path.join(base,...sub),cwd=isDirectory(nested)?nested:base;
    const inner=path.relative(fs.realpathSync(base),fs.realpathSync(cwd));
    if(inner.startsWith("..") || path.isAbsolute(inner))return null;
    return {cwd,name,branch:same(project,live)?`roles/${chatIdOfCopy(chatId)}`:null};
  }catch{return null;}
}


/** Resolve one turn's project without creating a branch or changing chat settings. */
export function assignedChatWorkspace(
  chatId: string, name: string, live: string = liveServerRepo(),
): ChatWorkspaceDir | null {
  const parts = cleanRelative(name);
  if (!parts?.length || !listChatWorkspaces(live).some(option => option.name === parts[0])) return null;
  const [top, ...sub] = parts;
  try {
    const root = fs.realpathSync(projectsRoot());
    const project = fs.realpathSync(path.join(root, top));
    const requested = fs.realpathSync(path.join(project, ...sub));
    const inside = (parent: string, child: string) => {
      const rel = path.relative(parent, child);
      return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
    };
    if (!inside(root, project) || project === root || !inside(project, requested) || !isDirectory(requested)) return null;
    if (!same(project, live)) return {cwd:requested,name,branch:null};
    const copyId = chatIdOfCopy(chatId);
    const copy = existingRoleWorkspace(copyId, project, live);
    if (!copy || same(copy, live)) return null;
    const base = fs.realpathSync(copy);
    const cwd = fs.realpathSync(path.join(base, ...sub));
    return inside(base,cwd) && isDirectory(cwd) ? {cwd,name,branch:"roles/"+copyId} : null;
  } catch {
    return null;
  }
}
