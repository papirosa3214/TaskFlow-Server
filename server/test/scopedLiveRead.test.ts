import {expect,it} from "vitest";
import {mkdtemp,writeFile,symlink,rm,readFile,realpath} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {hostReadCommand,executeHostRead} from "../src/runtime/scopedLiveRead.js";

it("classifies only a fixed observational argv subset, never arbitrary shell syntax",()=>{
 for(const command of ["pwd","whoami","free -h","uptime","hostname -I","ls -la /tmp/example","stat /tmp/example",
  "ip route show","ss -lntp","ps -eo pid,comm,rss,%mem,%cpu","systemctl --user is-active taskflow.service"])
  expect(hostReadCommand(command),command).not.toBeNull();
 for(const command of ["ls;touch /tmp/escaped","ls $(id)","ls `id`","ls > /tmp/escaped","ls\nrm /tmp/x",
  "ls | cat","FOO=bar ls","ls --color=always /tmp/anything","ls -R /tmp/anything","ls ../../etc",
  "stat -c %n /tmp/file","stat --printf %n /tmp/file","cat /etc/shadow","python -c pass",
  "systemctl restart taskflow.service","systemctl --user status taskflow.service","ps aux","ip route add 1.2.3.4",
  "tailscale up","ping -c 100 8.8.8.8","getent passwd","git status"])
  expect(hostReadCommand(command),command).toBeNull();
});
it.skipIf(process.platform!=="linux")("executes literal host inspection with real exit receipt, rejects protected paths and forged specs",async()=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),"tf-host-diag-")));
 try{
  const path=join(root,"file.txt");await writeFile(path,"unchanged");
  await writeFile(join(root,".env"),"RAW_SECRET");
  await symlink(join(root,".env"),join(root,"link"));
  const ls=await executeHostRead(hostReadCommand("ls -l file.txt")!,undefined,2,root);
  expect(ls.exitCode).toBe(0);expect(ls.output).toContain(path);
  const stat=await executeHostRead(hostReadCommand("stat file.txt")!,undefined,2,root);
  expect(stat.exitCode).toBe(0);expect(stat.output).toContain("Size:");
  expect(await readFile(path,"utf8")).toBe("unchanged");
  for(const command of ["ls -l .env","stat link"])await expect(executeHostRead(hostReadCommand(command)!,undefined,1,root)).rejects.toThrow();
  await expect(executeHostRead({file:"/bin/bash",args:["-c","touch /tmp/escaped"]},undefined,1,root)).rejects.toThrow();
  await expect(executeHostRead({file:"/usr/bin/ls",args:["file.txt;rm"]},undefined,1,root)).rejects.toThrow();
  const controller=new AbortController();controller.abort();
  await expect(executeHostRead(hostReadCommand("pwd")!,controller.signal,1,root)).rejects.toThrow();
 }finally{await rm(root,{recursive:true,force:true});}
},10000);
