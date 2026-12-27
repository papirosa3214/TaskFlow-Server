/** Run from server/: tsx scripts/migrate-role-instruction-files.ts [--apply] [--role key]. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { openUIInstruction } from "../src/lib/openUI.js";
import { ROLE_FILE_OPERATING_RULES } from "../src/runtime/roleFileDefaults.js";

const args=process.argv.slice(2);
let apply=false;
const keys=new Set<string>();
for(let i=0;i<args.length;i++){
  if(args[i]==="--apply") apply=true;
  else if(args[i]==="--role" && /^[a-z][a-z0-9_-]{1,31}$/.test(args[i+1]??"")) keys.add(args[++i]);
  else throw new Error("Неизвестный или неполный аргумент: "+args[i]);
}
const db=new Database(process.env.DB_PATH || path.resolve("taskflow.db"),{readonly:true,fileMustExist:true});
const rows=db.prepare("SELECT key,title,summary FROM roles WHERE runtime='pi' AND enabled=1 ORDER BY key").all() as {key:string;title:string;summary:string|null}[];
db.close();
for(const key of keys) if(!rows.some(row=>row.key===key)) throw new Error("Неактивная или не-Pi роль: "+key);
const root=path.resolve(process.env.TASKFLOW_ROLES_DIR || path.join(os.homedir(),"taskflow","roles"));
if(fs.existsSync(path.join(root,"AGENTS.md"))) throw new Error("Общий AGENTS.md уже подключён; миграция старых отдельных файлов не применяется.");
function regular(file:string):string {
  const stat=fs.lstatSync(file);
  if(!stat.isFile() || stat.size>512*1024) throw new Error("Недопустимый файл: "+file);
  return fs.readFileSync(file,"utf8");
}
function atomic(file:string,text:string,create=false){
  const temp=path.join(path.dirname(file),"."+path.basename(file)+"."+randomUUID());
  try {fs.writeFileSync(temp,text,{flag:"wx",mode:0o600});if(create)fs.linkSync(temp,file);else fs.renameSync(temp,file);}
  finally {fs.rmSync(temp,{force:true});}
}



const prepared=rows.filter(r=>!keys.size || keys.has(r.key)).flatMap(r=>{
  if(!/^[a-z][a-z0-9_-]{1,31}$/.test(r.key)) throw new Error("Недопустимый ключ роли");
  const dir=path.join(root,r.key);
  if(!fs.lstatSync(dir).isDirectory()) throw new Error("Недопустимый каталог роли: "+dir);
  const marker=path.join(dir,"ROLE.md");
  if(fs.existsSync(marker)){
    // An owner-authored or previously migrated role is never overwritten.
    regular(marker); regular(path.join(dir,"SYSTEM.md")); regular(path.join(dir,"AGENTS.md"));
    console.log(r.key+": три файла уже есть, пропущено");
    return [];
  }
  const systemFile=path.join(dir,"SYSTEM.md"),agentsFile=path.join(dir,"AGENTS.md");
  const system=regular(systemFile),agents=regular(agentsFile);
  if(!system.trim() || !agents.trim()) throw new Error("Пустые действующие инструкции: "+r.key);
  return [{r,marker,systemFile,agentsFile,system,agents,nextSystem:system.replaceAll("{{OPENUI_COMPONENTS}}",()=>openUIInstruction()),
    nextAgents:agents.trimEnd()+"\n\n"+ROLE_FILE_OPERATING_RULES+"\n",
    identity:[`# ${r.title}`,`Ключ роли: ${r.key}.`,r.summary || ""].filter(Boolean).join("\n\n")+"\n"}];
});
for(const p of prepared) console.log([p.r.key,p.nextSystem.length,p.nextAgents.length,p.identity.length].join(" "));
if(apply && prepared.length){
  const backupBase=path.join(os.homedir(),".local","state","taskflow-role-instruction-backups");
  fs.mkdirSync(backupBase,{recursive:true,mode:0o700});
  const backup=fs.mkdtempSync(path.join(backupBase,"transfer-"));
  for(const p of prepared){
    if(regular(p.systemFile)!==p.system || regular(p.agentsFile)!==p.agents || fs.existsSync(p.marker))
      throw new Error("Файлы изменились во время подготовки: "+p.r.key);
    const dir=path.join(backup,p.r.key);
    fs.mkdirSync(dir,{mode:0o700});
    fs.writeFileSync(path.join(dir,"SYSTEM.md"),p.system,{mode:0o600,flag:"wx"});
    fs.writeFileSync(path.join(dir,"AGENTS.md"),p.agents,{mode:0o600,flag:"wx"});
    try {
      if(p.system!==p.nextSystem) atomic(p.systemFile,p.nextSystem);
      atomic(p.agentsFile,p.nextAgents);
      atomic(p.marker,p.identity,true); // activate last
    } catch (error) {
      atomic(p.systemFile,p.system); atomic(p.agentsFile,p.agents);
      throw error;
    }
  }
  console.log("Активировано: "+prepared.length);
}
