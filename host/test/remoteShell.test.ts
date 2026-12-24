import {describe,expect,it} from "vitest";
import {promises as fs} from "node:fs";
import os from "node:os";
import path from "node:path";
import {remoteDiagnostic,runIsolatedMacCommand} from "../src/remoteShell.js";

describe("remote shell",()=>{
 it("runs literal diagnostics without a copy and refuses compound commands",async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"tf-remote-diagnostic-"));
  try{
   await fs.writeFile(path.join(dir,"visible.md"),"sample");
   await fs.writeFile(path.join(dir,".env"),"test only");
   const output:Buffer[]=[];
   const opts={onData:(data:Buffer)=>output.push(data),timeout:2};
   expect(await remoteDiagnostic("pwd",dir,opts)).toEqual({exitCode:0});
   expect(await remoteDiagnostic("ls",dir,opts)).toEqual({exitCode:0});
   expect(Buffer.concat(output).toString()).toContain("visible.md");
   expect(Buffer.concat(output).toString()).not.toContain(".env");
   expect(await remoteDiagnostic("pwd; touch unwanted",dir,opts)).toBeNull();
   expect(await fs.readdir(dir)).not.toContain("unwanted");
  }finally{await fs.rm(dir,{recursive:true,force:true});}
 });
 it.skipIf(process.platform!=="darwin")("allows changes only inside its private stage",async()=>{
  const dir=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"tf-remote-shell-")));
  const original=path.join(dir,"original"),stage=path.join(dir,"stage");
  try{
   await fs.mkdir(original);await fs.mkdir(stage);
   await fs.writeFile(path.join(original,"probe"),"unchanged");
   const opts={onData:(_data:Buffer)=>{},timeout:3};
   expect((await runIsolatedMacCommand("printf changed > probe",stage,original,opts)).exitCode).toBe(0);
   expect((await runIsolatedMacCommand("printf changed > ../original/probe",stage,original,opts)).exitCode).not.toBe(0);
   expect(await fs.readFile(path.join(original,"probe"),"utf8")).toBe("unchanged");
   expect(await fs.readFile(path.join(stage,"probe"),"utf8")).toBe("changed");
  }finally{await fs.rm(dir,{recursive:true,force:true});}
 });
});
