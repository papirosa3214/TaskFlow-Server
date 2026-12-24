import os from "node:os";
import { statfs } from "node:fs/promises";
import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { BadArgsError, type Operation } from "./types.js";

type CpuTimes = {idle:number;total:number};
function counters(): CpuTimes {
  return os.cpus().reduce((a,c)=>({idle:a.idle+c.times.idle,total:a.total+Object.values(c.times).reduce((x,y)=>x+y,0)}),{idle:0,total:0});
}
export function cpuLoad(before:CpuTimes,after:CpuTimes):number|null {
  const total=after.total-before.total, idle=after.idle-before.idle;
  return total>0 && idle>=0 && idle<=total ? Math.round(100*(total-idle)/total) : null;
}
export function parseMacMemory(text:string,total:number) {
  const page=Number(text.match(/page size of (\d+) bytes/)?.[1]);
  const pages=(label:string)=> {const match=text.match(new RegExp(`^${label}:\\s*(\\d+)\\.?$`,"m")); return match ? Number(match[1]) : null};
  const keys=["Pages active","Pages inactive","Pages speculative","Pages wired down","Pages occupied by compressor","File-backed pages","Pages purgeable"];
  const v=keys.map(pages);
  if (!Number.isFinite(page)||page<=0||v.some(x=>x===null)||total<=0) return null;
  const [active,inactive,speculative,wired,compressor,fileBacked,purgeable]=v as [number,number,number,number,number,number,number];
  const used=Math.min(total,Math.max(0,page*(active+inactive+speculative+wired+compressor-fileBacked-purgeable)));
  return {total_bytes:total,used_bytes:used,available_bytes:total-used,estimated:true};
}
export function parseMacGPU(text:string) {
  const match=text.match(/"Device Utilization %"\s*=\s*(\d+(?:\.\d+)?)/);
  const percent=Number(match?.[1]);
  if (!match||!Number.isFinite(percent)||percent<0||percent>100) return null;
  return {name:"Apple GPU",load_percent:Math.round(percent),frequency_mhz:null,temperature_c:null};
}
function fixedCommand(file:string,args:string[],signal:AbortSignal):Promise<string|null>{
  return new Promise(resolve=>execFile(file,args,{timeout:1500,maxBuffer:512*1024,encoding:"utf8",signal},(error,stdout)=>resolve(error?null:stdout)));
}
async function disk(path:string) {
  try {const s=await statfs(path);const total=s.blocks*s.bsize,used=(s.blocks-s.bfree)*s.bsize,available=s.bavail*s.bsize;return total>0?{total_bytes:total,used_bytes:used,available_bytes:available,temperature_c:null}:null} catch{return null}
}
/** Fixed read-only probes. No paths, commands or model input are accepted. */
export const hardwareMetrics:Operation=async(args,context)=>{
  if(Object.keys(args).length)throw new BadArgsError("Показатели машины не принимают аргументы");
  const before=counters();
  const mac=os.platform()==="darwin";
  const [memoryText,gpuText,storage]=await Promise.all([
    mac?fixedCommand("/usr/bin/vm_stat",[],context.signal):Promise.resolve(null),
    mac?fixedCommand("/usr/sbin/ioreg",["-r","-d","1","-c","IOAccelerator"],context.signal):Promise.resolve(null),
    disk(mac?"/System/Volumes/Data":"/"),
    sleep(350,undefined,{signal:context.signal}),
  ]);
  const cpus=os.cpus();
  return {sampled_at:new Date().toISOString(),cpu:{name:cpus[0]?.model??"CPU",logical_cores:cpus.length,load_percent:cpuLoad(before,counters()),frequency_mhz:null,temperature_c:null},
    gpu:gpuText?parseMacGPU(gpuText):null,memory:memoryText?parseMacMemory(memoryText,os.totalmem()):null,disk:storage};
};
