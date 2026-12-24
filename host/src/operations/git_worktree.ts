import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveWithin } from "../pathSafety.js";
import { BadArgsError, type Operation, optionalString, requireString } from "./types.js";

/**
 * Worktree для роли на маке (D6a). Логика списана с server/src/runtime/roleWorkspace.ts:
 * ветка `roles/<карточка>`, база `worktreesBase()`, переиспользование уже
 * заведённой копии. Отличие одно — на маке это Swift-репозиторий, поэтому
 * подстановка node_modules из живой копии не нужна.
 */
export interface GitWorktreeResult {
  action: "create" | "remove";
  repo: string;
  path: string;
  branch: string;
  /** create: копия была уже заведена и переиспользована. remove: её не было. */
  changed: boolean;
}

const TASK_ID = /^[A-Za-z0-9._-]{1,64}$/;
const BRANCH = /^[A-Za-z0-9._/-]{1,120}$/;

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 60_000 }, (error, stdout, stderr) => {
      if (error) {
        const detail = (stderr || error.message).trim().split("\n")[0] || error.message;
        reject(new BadArgsError(`git ${args.join(" ")}: ${detail}`));
        return;
      }
      resolve(stdout.trim());
    });
  });
}

/** Ветка рабочей копии карточки — тот же вид, что roleBranch() на .110. */
export function roleBranch(taskId: string): string {
  return `roles/${taskId}`;
}

export const gitWorktree: Operation = async (args, context) => {
  const action = requireString(args, "action");
  if (!["create","remove","acquire","release","inspect"].includes(action)) throw new BadArgsError("Неизвестное действие рабочей папки.");
  const repo = resolveWithin(context.roots, requireString(args, "repo"), { label: "git_worktree.repo" });
  if(action==="inspect")return {repo,head:await git(repo,["rev-parse","HEAD"]),branch:await git(repo,["branch","--show-current"]),dirty:!!await git(repo,["status","--porcelain"])};
  const taskId = requireString(args, "taskId");
  if (!TASK_ID.test(taskId)) throw new BadArgsError(`«${taskId}» не похоже на id карточки: ожидаются буквы, цифры, точка, дефис и подчёркивание`);

  const branch = optionalString(args, "branch") ?? roleBranch(taskId);
  if (!BRANCH.test(branch) || branch.includes("..")) throw new BadArgsError(`«${branch}» не похоже на имя ветки`);

  // База может лежать вне корня (например, в ~/.local) — но только если её
  // разрешил конфиг: иначе роль вынесла бы worktree куда угодно.
  const dir = resolveWithin([context.worktreesBase, ...context.roots], path.join(context.worktreesBase, taskId), { label: "git_worktree.dir" });

  // Server-managed ordinary-thread lease. It never uses the currently
  // checked-out branch as the base of a secondary checkout. The server
  // serializes acquisition by canonical repository, while Git rechecks the
  // actual worktree immediately before any mutation.
  if(action==="acquire"||action==="release"){
    if(!/^taskflow\/[a-zA-Z0-9._-]{1,64}$/.test(branch))throw new BadArgsError("Требуется управляемая сервером ветка taskflow/<id>.");
    const top=await git(repo,["rev-parse","--show-toplevel"]);
    if(fs.realpathSync(top)!==fs.realpathSync(repo))throw new BadArgsError("Выбери канонический корень репозитория.");
    const remotes=(await git(repo,["remote"])).split("\n");
    const remote=remotes.includes("origin")?"origin":remotes.includes("github")?"github":null;
    if(!remote)throw new BadArgsError("У репозитория нет канонического удалённого main.");
    const current=await git(repo,["branch","--show-current"]);
    const isClean=async(cwd:string)=>!(await git(cwd,["status","--porcelain","--untracked-files=normal"]));
    const ancestor=async(cwd:string,sha:string,base:string)=>git(cwd,["merge-base","--is-ancestor",sha,base]).then(()=>true).catch(()=>false);
    const assignedPath=fs.existsSync(path.join(dir,".git"))?dir:current===branch?repo:null;
    if(assignedPath){
      const actualBranch=await git(assignedPath,["branch","--show-current"]);
      const actualCommon=await git(assignedPath,["rev-parse","--path-format=absolute","--git-common-dir"]);
      const expectedCommon=await git(repo,["rev-parse","--path-format=absolute","--git-common-dir"]);
      if(actualBranch!==branch||fs.realpathSync(actualCommon)!==fs.realpathSync(expectedCommon))throw new BadArgsError("Рабочая папка не соответствует назначенной ветке.");
    }
    if(action==="acquire"&&assignedPath){
      const recorded=typeof args.baseSha==="string"&&/^[a-f0-9]{40,64}$/.test(args.baseSha)?args.baseSha:await git(assignedPath,["rev-parse","HEAD"]);
      if(!await ancestor(assignedPath,recorded,await git(assignedPath,["rev-parse","HEAD"])))throw new BadArgsError("Базовая ревизия назначенной ветки изменилась.");
      return {action,repo,path:assignedPath,branch,mode:assignedPath===repo?"primary":"worktree",base:recorded,changed:false};
    }
    await git(repo,["fetch","--quiet",remote,"main"]);
    const upstream=await git(repo,["rev-parse",remote+"/main"]);
    if(!/^[a-f0-9]{40,64}$/.test(upstream))throw new BadArgsError("Не удалось подтвердить актуальный main.");
    if(action==="release"){
      if(!assignedPath){
       const head=await git(repo,["rev-parse","--verify","--quiet","refs/heads/"+branch]).catch(()=>null);
       if(head&&!await ancestor(repo,head,upstream))return {action,repo,path:null,branch,state:"pending",changed:false,main:upstream,head};
       return {action,repo,path:null,branch,state:"released",changed:false,main:upstream};
      }
      const head=await git(assignedPath,["rev-parse","HEAD"]);
      if(!await isClean(assignedPath)||!await ancestor(assignedPath,head,upstream)){
       return {action,repo,path:assignedPath,branch,state:"pending",changed:false,main:upstream,head};
      }
      if(assignedPath===repo){
       // The canonical checkout returns to main only when it is clean and
       // the entire branch is included in fetched main. Never reset/stash.
       const localMain=await git(repo,["rev-parse","main"]);
       if(!await ancestor(repo,localMain,upstream))throw new BadArgsError("Локальная main расходится с GitHub; автоматическое обновление не выполнено.");
       await git(repo,["switch","main"]);
       await git(repo,["merge","--ff-only",upstream]);
      }else{
       await git(repo,["worktree","remove",assignedPath]);
       // A secondary PR may finish after the primary has been released.
       // Advance the actual canonical checkout immediately only when free.
       if(await git(repo,["branch","--show-current"])==="main"&&await isClean(repo)&&await ancestor(repo,await git(repo,["rev-parse","HEAD"]),upstream))
        await git(repo,["merge","--ff-only",upstream]);
      }
      // Exact expected ref + reachability was checked above; do not retain
      // meaningless work branches after accepted changes.
      await git(repo,["update-ref","-d","refs/heads/"+branch,head]);
      return {action,repo,path:assignedPath,branch,state:"released",changed:true,main:upstream,head};
    }
    const branchExists=await git(repo,["rev-parse","--verify","--quiet","refs/heads/"+branch]).then(()=>true).catch(()=>false);
    if(branchExists)throw new BadArgsError("Ветка уже существует без подтверждённой рабочей папки; нужна проверка незавершённых изменений.");
    if(args.preferPrimary===true&&current==="main"&&await isClean(repo)&&await ancestor(repo,await git(repo,["rev-parse","HEAD"]),upstream)){
      await git(repo,["merge","--ff-only",upstream]);
      await git(repo,["switch","-c",branch,upstream]);
      return {action,repo,path:repo,branch,mode:"primary",base:upstream,changed:true};
    }
    // Dirty, leased or diverged canonical checkout stays completely intact.
    fs.mkdirSync(path.dirname(dir),{recursive:true});
    await git(repo,["worktree","add","-b",branch,dir,upstream]);
    return {action,repo,path:dir,branch,mode:"worktree",base:upstream,changed:true};
  }

  if (action === "remove") {
    if (!fs.existsSync(dir)) return { action, repo, path: dir, branch, changed: false };
    await git(repo, ["worktree", "remove", dir]);
    await git(repo, ["worktree", "prune"]).catch(() => {});
    return { action, repo, path: dir, branch, changed: true };
  }

  if (fs.existsSync(path.join(dir, ".git"))) {
    return { action, repo, path: dir, branch, changed: false };
  }

  fs.mkdirSync(path.dirname(dir), { recursive: true });
  await git(repo, ["worktree", "prune"]).catch(() => {});
  const hasBranch = await git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])
    .then(() => true)
    .catch(() => false);
  // Ветки может ещё не быть (первый заход роли) — тогда создаём её от HEAD.
  await git(repo, hasBranch ? ["worktree", "add", dir, branch] : ["worktree", "add", "-b", branch, dir, "HEAD"]);

  return { action, repo, path: dir, branch, changed: true };
};

/** Имя операции в протоколе — без подчёркивания имя файла, как в остальном списке. */
export const gitWorktreeOpName = "git_worktree";