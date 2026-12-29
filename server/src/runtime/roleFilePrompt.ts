import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { commitRoleInstructions, ensureRoleHome, roleHome } from "./roleHome.js";
import { openUIInstruction } from "../lib/openUI.js";

export type RoleFilePrompt = {
  sections: {preamble:string;role_file:string;agents_file:string};
  text: string;
  goalOnly?: string;
  voiceOnly?: string;
  voiceWorkerSuffix?: string;
};

const ROLE_FILE_MAX=512*1024;
export const ROLE_INSTRUCTION_NAMES=["ROLE.md","AGENTS.md","SYSTEM.md"] as const;
export type RoleInstructionName=typeof ROLE_INSTRUCTION_NAMES[number];
export function isRoleInstructionName(name:string):name is RoleInstructionName {
  return (ROLE_INSTRUCTION_NAMES as readonly string[]).includes(name);
}

export function hasRoleInstructionFiles(role:string):boolean {
  return fs.existsSync(roleHome(role).system);
}

function readFile(file:string):Buffer {
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try {
    const stat=fs.fstatSync(fd);
    if (!stat.isFile() || stat.size>ROLE_FILE_MAX) throw new Error("Недопустимый файл инструкции: "+file);
    const bytes=Buffer.alloc(stat.size);
    let offset=0;
    while(offset<bytes.length){
      const size=fs.readSync(fd,bytes,offset,bytes.length-offset,null);
      if(!size) throw new Error("Файл изменился во время чтения");
      offset+=size;
    }
    const tail=Buffer.alloc(1);
    if(fs.readSync(fd,tail,0,1,null)) throw new Error("Файл изменился во время чтения");
    return bytes;
  } finally { fs.closeSync(fd); }
}

export type RoleInstructionDocument={name:RoleInstructionName;text:string;revision:string;shared?:true};
function document(file:string,name:RoleInstructionName):RoleInstructionDocument {
  const bytes=readFile(file);
  return {name,text:new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes),revision:createHash("sha256").update(bytes).digest("hex")};
}

export function readRoleInstructionDocument(role:string,name:RoleInstructionName):RoleInstructionDocument|null {
  if(!isRoleInstructionName(name) || !hasRoleInstructionFiles(role))return null;
  const home=roleHome(role);
  const value=document(name==="AGENTS.md"?home.agents:path.join(home.dir,name),name);
  return name==="AGENTS.md"&&home.usesSharedAgents?{...value,shared:true}:value;
}

function replaceRoleInstruction(file:string,text:string,beforeWrite:()=>void=()=>{},create=false){
  const temp=path.join(path.dirname(file),".role-instruction-"+randomUUID());
  try {
    fs.writeFileSync(temp,text,{flag:"wx",mode:0o600});
    beforeWrite();
    if(create) fs.linkSync(temp,file);
    else fs.renameSync(temp,file);
  } finally { fs.rmSync(temp,{force:true}); }
}

export class RoleInstructionConflict extends Error {}
export class RoleInstructionInvalid extends Error {}
const voiceOpen="<!-- taskflow:voice-only -->";
const voiceClose="<!-- /taskflow:voice-only -->";
const workerSeparator="<!-- taskflow:voice-worker -->";
function projectSecretarySystem(system:string):{preamble:string;voiceOnly?:string;voiceWorkerSuffix?:string} {
  const opening=system.indexOf(voiceOpen), closing=system.indexOf(voiceClose);
  if(opening===-1 && closing===-1) {
    if(system.includes(workerSeparator)) throw new RoleInstructionInvalid("Секция воркера допустима только внутри голосовой секции.");
    return {preamble:system};
  }
  const match=/\r?\n<!-- taskflow:voice-only -->\r?\n([\s\S]+?)\r?\n<!-- \/taskflow:voice-only -->(?:\r?\n)?$/.exec(system);
  if(!match || !match[1].trim() || opening!==system.lastIndexOf(voiceOpen) || closing!==system.lastIndexOf(voiceClose))
    throw new RoleInstructionInvalid("В SYSTEM.md нужна одна непустая голосовая секция в самом конце, с обеими метками на отдельных строках.");
  const preamble=system.slice(0,match.index);
  if(!system.includes(workerSeparator)) return {preamble,voiceOnly:match[1]};
  const parts=/^([\s\S]+?)\r?\n<!-- taskflow:voice-worker -->\r?\n([\s\S]+)$/.exec(match[1]);
  if(!parts || !parts[1].trim() || !parts[2].trim() || system.indexOf(workerSeparator)!==system.lastIndexOf(workerSeparator))
    throw new RoleInstructionInvalid("Метка воркера должна стоять на отдельной строке между двумя непустыми голосовыми секциями.");
  return {preamble,voiceOnly:parts[1],voiceWorkerSuffix:parts[2]};
}
const goalOpen="<!-- taskflow:goal-only -->";
const goalClose="<!-- /taskflow:goal-only -->";

/** Explicit, owner-editable goal section before the optional voice footer.
 * Project by mode at the common file boundary, not just at the Pi chat adapter. */
function projectGoalSection(system:string,goal:boolean,source:RoleInstructionName="SYSTEM.md"):{preamble:string;goalOnly?:string} {
  const opening=system.indexOf(goalOpen),closing=system.indexOf(goalClose);
  if(opening===-1&&closing===-1)return {preamble:system};
  const match=/(?:^|(\r?\n\r?\n))<!-- taskflow:goal-only -->\r?\n([\s\S]+?)\r?\n<!-- \/taskflow:goal-only -->((?:\r?\n)*)$/.exec(system);
  if(!match||!match[2].trim()||opening!==system.lastIndexOf(goalOpen)||closing!==system.lastIndexOf(goalClose))
    throw new RoleInstructionInvalid("В "+source+" нужна одна непустая секция цели в конце (в SYSTEM.md перед голосовой секцией), с обеими метками на отдельных строках.");
  const base=system.slice(0,match.index),goalOnly=match[2],trailing=match[3];
  return {preamble:base+(goal?(match[1]??"")+goalOnly:"")+trailing,goalOnly};
}
function projectRoleSystem(role:string,system:string,goal:boolean){
  const voice=role==="secretary"?projectSecretarySystem(system):{preamble:system};
  if([voice.voiceOnly,voice.voiceWorkerSuffix].some(value=>value?.includes(goalOpen)||value?.includes(goalClose)))
    throw new RoleInstructionInvalid("Секция цели не может находиться внутри голосовой секции.");
  return {...voice,...projectGoalSection(voice.preamble,goal)};
}

export function writeRoleInstructionDocument(role:string,name:RoleInstructionName,text:string,revision:string):RoleInstructionDocument|null {
  const before=readRoleInstructionDocument(role,name);
  if(!before)return null;
  if(before.revision!==revision)throw new RoleInstructionConflict("Файл уже изменился на сервере. Твоя правка не отправлена.");
  if(Buffer.byteLength(text)>ROLE_FILE_MAX || text.indexOf(String.fromCharCode(0))!==-1)
    throw new RoleInstructionInvalid("Нужен текст UTF-8 размером до 512 КБ.");
  if(name==="SYSTEM.md") projectRoleSystem(role,text,false);
  if(name==="AGENTS.md") projectGoalSection(text,false,name);
  if(text===before.text)return before;
  const home=roleHome(role);
  if (name==="AGENTS.md" && Boolean(before.shared)!==home.usesSharedAgents) throw new RoleInstructionConflict("Источник AGENTS.md изменился. Открой файл заново.");
  const file=name==="AGENTS.md"?home.agents:path.join(home.dir,name);
  replaceRoleInstruction(file,text,()=>{
    if(document(file,name).revision!==revision)throw new RoleInstructionConflict("Файл уже изменился на сервере. Твоя правка не отправлена.");
  });
  commitRoleInstructions([name==="AGENTS.md"&&home.usesSharedAgents?"AGENTS.md":role + "/" + name], `${role}: правка ${name} из приложения`);
  return readRoleInstructionDocument(role,name);
}

/** Инструкция роли: SYSTEM.md (общее) → ROLE.md (роль) → AGENTS.md (агент). Пустые пропускаются. */
export function readRoleFilePrompt(role:string,goal=false):RoleFilePrompt {
  // Изменения инструкций, сделанные ролью через обычный write/edit, попадают
  // в git-историю перед сборкой промпта следующего хода.
  const home=roleHome(role);
  commitRoleInstructions([role + "/SYSTEM.md", role + "/ROLE.md", home.usesSharedAgents?"AGENTS.md":role + "/AGENTS.md"], "авто: правка инструкций роли " + role);
  const read=(name:RoleInstructionName,file:string):string=>{
    if(!fs.existsSync(file)) return "";
    const raw=document(file,name).text;
    return raw.trim() ? raw : "";
  };
  const system=read("SYSTEM.md",home.system);
  const roleFile=read("ROLE.md",path.join(home.dir,"ROLE.md"));
  const agentsFile=home.usesSharedAgents?document(home.agents,"AGENTS.md").text:read("AGENTS.md",home.agents);
  const {preamble,goalOnly:systemGoal,voiceOnly,voiceWorkerSuffix}=projectRoleSystem(role,system,goal);
  const {preamble:agents,goalOnly:agentsGoal}=projectGoalSection(agentsFile,goal,"AGENTS.md");
  if(systemGoal!==undefined&&agentsGoal!==undefined)throw new RoleInstructionInvalid("Секция цели должна находиться только в одном файле: SYSTEM.md или AGENTS.md.");
  const goalOnly=systemGoal??agentsGoal;
  const sections={preamble,role_file:roleFile,agents_file:agents};
  const text=[sections.preamble,sections.role_file,sections.agents_file].filter(Boolean).join("\n\n");
  return {sections,text,...(goalOnly===undefined?{}:{goalOnly}),...(voiceOnly===undefined?{}:{voiceOnly}),...(voiceWorkerSuffix===undefined?{}:{voiceWorkerSuffix})};
}

export function requireRoleFilePrompt(role:string,goal=false):RoleFilePrompt {
  const files=readRoleFilePrompt(role,goal);
  if(goal && files.goalOnly===undefined) throw new RoleInstructionInvalid("Нет явной секции правил цели в SYSTEM.md или AGENTS.md. Добавьте секцию taskflow:goal-only в редакторе инструкций.");
  return files;
}

/** New Pi roles start with files as the source, not a second DB prompt. */
export function initializeRoleInstructionFiles(role:string,title:string,summary:string,prompt:string){
  const home=ensureRoleHome(role);
  if (!fs.lstatSync(home.dir).isDirectory())throw new Error("Папка роли не является обычным каталогом");
  if (home.usesSharedAgents) {
    // New roles inherit the same file; their specialization never goes into it.
    const identity=path.join(home.dir,"ROLE.md");
    if (!fs.existsSync(identity)) replaceRoleInstruction(identity,[`# ${title}`,`Ключ роли: ${role}.`,summary,prompt].filter(Boolean).join("\n\n")+"\n",()=>{},true);
    commitRoleInstructions([role+"/SYSTEM.md",role+"/ROLE.md"],role+": создание роли с общими правилами");
    return;
  }
  if (fs.existsSync(home.system) && fs.readFileSync(home.system,"utf8").trim()) return;
  const base=[`# ${title}`,`Ключ роли: ${role}.`,summary,prompt].filter(Boolean).join("\n\n");
  replaceRoleInstruction(home.system,base.replaceAll("{{OPENUI_COMPONENTS}}",()=>openUIInstruction())+"\n",()=>{},true);
}

/** The saved transcript is untouched. Keep SDK tool changes at their original
 * position; discard the old text updates, not the execution history. */
export function applyRoleFilePrompt(messages:any[],prompt:RoleFilePrompt,turnData:string):any[] {
  const head={role:"system",content:"",timestamp:0,sections:prompt.sections};
  const out:any[]=[head];
  for (const [index,m] of messages.entries()) {
    if (m?.role==="system") {
      const tools={...(m.toolsAdded?.length?{toolsAdded:m.toolsAdded}:{}),...(m.toolsRemoved?.length?{toolsRemoved:m.toolsRemoved}:{})};
      if (index===0) Object.assign(head,tools);
      else if (Object.keys(tools).length) out.push({role:"system",content:"",...tools,...(m.timestamp===undefined?{}:{timestamp:m.timestamp})});
    } else if (m?.role!=="developer") out.push(m);
  }
  if (turnData) {
    // Carry runtime data at user-message priority, not as instructions.
    // Append at the tail: changing checklist stays in the suffix and does not
    // rewrite the earlier prefix that the provider already cached.
    out.push({role:"user",content:turnData,timestamp:0});
  }
  return out;
}
