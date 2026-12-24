import {spawn} from "node:child_process";
import {promises as fs} from "node:fs";
import path from "node:path";
import os from "node:os";
import type {BashOperations} from "@earendil-works/pi-coding-agent";

export type ShellOptions=Parameters<BashOperations["exec"]>[2];
type ExecResult={exitCode:number|null};
async function spawnBounded(file:string,args:string[],cwd:string,options:ShellOptions,home:string):Promise<ExecResult>{
 options.signal?.throwIfAborted();
 return new Promise((resolve,reject)=>{
  const child=spawn(file,args,{cwd,detached:true,stdio:["ignore","pipe","pipe"],env:{PATH:"/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",HOME:home,TMPDIR:home,LC_ALL:"C",GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",GIT_TERMINAL_PROMPT:"0"}});
  let bytes=0,reason:Error|undefined;
  const kill=()=>{try{if(child.pid)process.kill(-child.pid,"SIGKILL");}catch{/* exited */}};
  const consume=(data:Buffer)=>{bytes+=data.length;if(bytes>4*1024*1024){reason=Error("Bash: вывод превышает 4 МиБ.");kill();return;}options.onData(data);};
  child.stdout.on("data",consume);child.stderr.on("data",consume);
  const timeout=setTimeout(()=>{reason=Error("Bash: истёк таймаут.");kill();},Math.min(180,Math.max(1,options.timeout??60))*1000);timeout.unref?.();
  const abort=()=>{reason=Error("Bash: отменено.");kill();};options.signal?.addEventListener("abort",abort,{once:true});if(options.signal?.aborted)abort();
  const clean=()=>{clearTimeout(timeout);options.signal?.removeEventListener("abort",abort);};
  child.once("error",error=>{clean();reject(error);});
  child.once("close",code=>{clean();if(reason)reject(reason);else resolve({exitCode:code});});
 });
}

/** Ordinary, known diagnostics are real host operations, not a copied
 * workspace or a general shell. The literal argv prevents redirects,
 * substitutions and accidental modifications. */
export async function remoteDiagnostic(command:string,root:string,options:ShellOptions):Promise<ExecResult|null>{
 const text=command.trim();
 if(text==="pwd"){options.onData(Buffer.from(root+"\n"));return {exitCode:0};}
 if(text==="ls"||text==="ls -la"||text==="ls -l"){
  const entries=(await fs.readdir(root,{withFileTypes:true})).filter(e=>!/^\.env|^\.ssh$|^\.gnupg$|^credentials(?:\.|$)|\.(?:pem|p12|pfx|key|age)$/i.test(e.name));
  options.onData(Buffer.from(entries.map(e=>e.name+(e.isDirectory()?"/":"")).join("\n")+"\n"));return {exitCode:0};
 }
 const words=text.split(/[ \t]+/);const name=words.shift(),args=words;
 const exact=(...choices:string[])=>choices.includes(args.join(" "));
 const files:Record<string,string>={uname:"/usr/bin/uname",uptime:"/usr/bin/uptime",hostname:"/bin/hostname",df:"/bin/df",vm_stat:"/usr/bin/vm_stat",sysctl:"/usr/sbin/sysctl",ping:"/sbin/ping"};
 if(name&&(
  name==="uname"&&exact("","-a","-m","-r")||name==="uptime"&&exact("")||
  name==="hostname"&&exact("","-s")||name==="df"&&exact("","-h")||name==="vm_stat"&&exact("")||
  name==="sysctl"&&exact("hw.memsize","hw.ncpu","hw.memsize hw.ncpu")||
  name==="ping"&&args.length===3&&args[0]==="-c"&&/^[1-4]$/.test(args[1]??"")&&/^[a-zA-Z0-9.:-]+$/.test(args[2]??"")&&!args[2]?.startsWith("-")
 )){
  const file=files[name];if(!file)return null;
  return spawnBounded(file,args,root,options,os.tmpdir());
 }
 if(name==="git"&&exact("status --short","status --porcelain","diff --stat","diff --name-only","rev-parse HEAD"))
  return spawnBounded("/usr/bin/git",["-c","core.hooksPath=/dev/null","-c","core.fsmonitor=false",...args],root,options,os.tmpdir());
 return null;
}
const escaped=(p:string)=>JSON.stringify(p);
export async function runIsolatedMacCommand(command:string,stage:string,original:string,options:ShellOptions):Promise<ExecResult>{
 if(process.platform!=="darwin")throw Error("Произвольный Bash удалённого этапа поддерживается на macOS; команду не выполняю вне изоляции.");
 const work=await fs.realpath(stage),tmp=path.join(work,".taskflow-command-tmp");
 await fs.mkdir(tmp,{mode:0o700});
 // On macOS 27 a deny-default profile can abort dyld before bash starts.
 // Deny all writes first, allow only this dedicated copy, deny access to
 // user/other scratch files and the original source. No broad tmp grant.
 const profile=["(version 1)","(allow default)","(deny file-write*)","(deny mach-lookup)","(deny appleevent-send)","(deny signal)","(deny process-info*)",
  "(deny file-read* (subpath \"/Users\") (subpath \"/Volumes\") (subpath \"/private/tmp\") (subpath \"/private/var/folders\") (subpath "+escaped(original)+") (subpath \"/Library/Keychains\") (subpath \"/private/var/db\") (subpath \"/private/var/root\") (subpath \"/private/etc/ssh\"))",
  "(allow file-read-metadata)","(deny network*)",
  "(allow file-read* file-write* (subpath "+escaped(work)+") (literal \"/dev/null\"))"].join("\n");
 try{return await spawnBounded("/usr/bin/sandbox-exec",["-p",profile,"/bin/bash","-c",command],work,options,tmp);}
 finally{await fs.rm(tmp,{recursive:true,force:true});}
}
