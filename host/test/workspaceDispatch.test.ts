import {expect,it} from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {gitWorktree} from "../src/operations/git_worktree.js";
import {bash} from "../src/operations/bash.js";
import {makeContext} from "./helpers.js";

it("allocates the canonical checkout first, forks the second from upstream, and cleans only accepted work",async()=>{
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"tf-dispatch-")));
 const repo=path.join(root,"repo"),remote=path.join(root,"origin.git"),base=path.join(root,"worktrees");
 const git=(cwd:string,...args:string[])=>execFileSync("git",["-c","user.name=Fixture","-c","user.email=fixture@example.invalid","-C",cwd,...args],{encoding:"utf8"}).trim();
 try{
  fs.mkdirSync(repo);fs.mkdirSync(remote);fs.mkdirSync(base);
  git(repo,"init","-q","-b","main");git(remote,"init","-q","--bare","-b","main");
  fs.writeFileSync(path.join(repo,"common.txt"),"base");
  git(repo,"add","common.txt");git(repo,"commit","-qm","base");
  git(repo,"remote","add","origin",remote);git(repo,"push","-q","-u","origin","main");
  const ctx=makeContext({roots:[repo],worktreesBase:base});
  const call=(action:string,id:string,preferPrimary=true)=>gitWorktree({action,repo,taskId:id,branch:"taskflow/"+id,preferPrimary},ctx) as Promise<any>;
  const primary=await call("acquire","one");
  expect(primary.mode).toBe("primary");expect(primary.path).toBe(repo);
  fs.writeFileSync(path.join(repo,"first.txt"),"first draft");
  const second=await call("acquire","two",false);
  expect(second.mode).toBe("worktree");expect(second.path).not.toBe(repo);expect(second.base).toBe(primary.base);
  expect(fs.existsSync(path.join(second.path,"first.txt"))).toBe(false);
  fs.writeFileSync(path.join(second.path,"second.txt"),"draft");
  expect((await call("release","two")).state).toBe("pending");expect(fs.existsSync(second.path)).toBe(true);
  expect((await call("acquire","one")).path).toBe(repo);
  git(repo,"add","first.txt");git(repo,"commit","-qm","first");git(repo,"push","-q","origin","HEAD:main");
  expect((await call("release","one")).state).toBe("released");expect(git(repo,"branch","--show-current")).toBe("main");
  git(second.path,"add","second.txt");git(second.path,"commit","-qm","second");
  git(second.path,"fetch","-q","origin","main");git(second.path,"merge","--no-edit","origin/main");
  git(second.path,"push","-q","origin","HEAD:main");
  expect((await call("release","two")).state).toBe("released");expect(fs.existsSync(second.path)).toBe(false);
  expect(git(repo,"rev-parse","HEAD")).toBe(git(repo,"rev-parse","origin/main"));
  expect(fs.readFileSync(path.join(repo,"second.txt"),"utf8")).toBe("draft");
  expect(git(repo,"status","--porcelain")).toBe("");
  // A pre-existing dirty canonical folder (e.g. another external agent)
  // stays untouched even if the server offered it first.
  fs.writeFileSync(path.join(repo,"external.txt"),"not ours");
  const third=await call("acquire","three",true);
  expect(third.mode).toBe("worktree");expect(fs.existsSync(path.join(third.path,"external.txt"))).toBe(false);
  const marker=path.join(root,"marker");
  const out=await bash({command:"printf real > "+JSON.stringify(marker),cwd:third.path,ownerExecution:true,workspaceLease:{id:"three",repo,branch:"taskflow/three",mode:"worktree"}},ctx) as {exitCode:number};
  expect(out.exitCode).toBe(0);expect(fs.readFileSync(marker,"utf8")).toBe("real");
  expect((await call("release","three")).state).toBe("released");
  expect(fs.readFileSync(path.join(repo,"external.txt"),"utf8")).toBe("not ours");
 }finally{fs.rmSync(root,{recursive:true,force:true});}
},30000);
