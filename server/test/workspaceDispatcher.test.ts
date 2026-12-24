import {expect,it,vi} from "vitest";
import Database from "better-sqlite3";
import {createWorkspaceDispatcher} from "../src/runtime/workspaceDispatcher.js";

it("server reserves the first repo, allocates a separate second branch, and keeps unfinished work",async()=>{
 const db=new Database(":memory:");
 const merged=new Set<string>();
 const host=vi.fn(async(_machine:string,args:Record<string,unknown>)=>{
  const branch=String(args.branch),id=String(args.taskId);
  if(args.action==="release")return {branch,state:merged.has(id)?"released" as const:"pending" as const};
  const mode=args.preferPrimary===true?"primary" as const:"worktree" as const;
  return {branch,mode,base:"a".repeat(40),path:mode==="primary"?String(args.repo):"/tmp/managed/"+id};
 });
 try{
  const d=createWorkspaceDispatcher(db,host);
  const [a,b]=await Promise.all([d.acquire({machineId:"mac",repo:"/repo",holder:"one"}),d.acquire({machineId:"mac",repo:"/repo",holder:"two"})]);
  expect(a.mode).toBe("primary");expect(b.mode).toBe("worktree");expect(a.branch).not.toBe(b.branch);
  expect(await d.idle(a.id)).toBe(false);expect(d.byId(a.id)?.state).toBe("idle");
  const c=await d.acquire({machineId:"mac",repo:"/repo",holder:"three"});
  expect(c.mode).toBe("worktree");
  merged.add(a.id);await d.reconcile();
  expect(d.byId(a.id)?.state).toBe("released");
  const next=await d.acquire({machineId:"mac",repo:"/repo",holder:"four"});
  expect(next.mode).toBe("primary");
  expect((await d.acquire({machineId:"mac",repo:"/repo",holder:"two"})).id).toBe(b.id);
 }finally{db.close();}
});
