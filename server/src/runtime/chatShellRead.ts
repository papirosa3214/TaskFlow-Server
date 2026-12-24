import {opendirSync, realpathSync, statSync} from "node:fs";
import {isAbsolute, relative, resolve, sep} from "node:path";
import type {Tool} from "./universalTaskflow.js";

type ReadScope = {cwd:string; home:string; projects?:string; roleSkills?:string};
type ReadStep = {name:"read";args:{path:string;offset:number;limit:number}} |
  {name:"grep";args:{path:string;pattern:string;literal?:boolean;limit:number}} |
  {name:"directory";args:{path:string;limit:number}};
const maxLines=160;
const allowedPath=/^[\p{L}\p{N}_. /()\-]+$/u;
const sensitive=/(?:^|[_.-])(?:tokens?|secrets?|credentials?|passwords?|private[_-]?key)(?:$|[_.-])|\.(?:pem|key|session|p12|pfx)$/i;
const isInside=(root:string,path:string)=> {
  const rel=relative(root,path);
  return rel==="" || (!isAbsolute(rel) && rel!==".." && !rel.startsWith(".."+sep));
};

function permitted(root:string, value:string):string|null {
  if (!allowedPath.test(value) || value.split("/").some(part=>part===".." || (part.startsWith(".") && part!=="."))) return null;
  const path=resolve(root,value);
  try {
    const actual=realpathSync(path);
    // Deliberately do not traverse symlinks, even within an allowed tree.
    if (actual!==path) return null;
    return path;
  } catch {return null;}
}

function readPath(cwd:string, name:string, scope:ReadScope) {
  return permitted(cwd,name.startsWith("~/") ? scope.home+name.slice(1) : name);
}

function allowedTarget(path:string,boundary:string,scope:ReadScope,kind:"file"|"directory"):boolean {
  const relativeParts=relative(boundary,path).split(sep);
  if(isInside(boundary,path) && !relativeParts.some(p=>sensitive.test(p)))return true;
  // A role already has read access to its own installed skill instructions.
  // This is not permission to visit another role or arbitrary skill assets.
  const skills=scope.roleSkills && permitted(scope.cwd,scope.roleSkills);
  if(!skills || !isInside(skills,path))return false;
  if(kind==="directory")return path===skills;
  const [skill, file, ...rest]=relative(skills,path).split(sep);
  return !!skill && !sensitive.test(skill) && file==="SKILL.md" && !rest.length;
}

function readDirectory(path:string, limit:number):string {
  const entries=opendirSync(path);
  const names:string[]=[];
  try {
    let count=0;
    for(let entry=entries.readSync();entry;entry=entries.readSync()){
      if(++count>4096)throw new Error("Слишком много объектов для безопасного просмотра каталога.");
      if(entry.name.startsWith(".") || !allowedPath.test(entry.name) || sensitive.test(entry.name)) continue;
      if(entry.isDirectory() || entry.isFile())names.push(entry.name);
    }
  } finally {entries.closeSync();}
  return names.sort().slice(0,limit).join("\n");
}

function words(raw:string):string[]|null {
  const out:string[]=[];
  const one=/(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"'<>|;&]+)|(\|))(?=$|[ \t])/y;
  let index=0;
  while(index<raw.length){
    if(raw[index]===" " || raw[index]==="\t"){index++;continue;}
    one.lastIndex=index;
    const match=one.exec(raw);
    if(!match)return null;
    out.push(match[1]??match[2]??match[3]??match[4]);
    index=one.lastIndex;
  }
  return out;
}

function line(raw:string|undefined):number|null{
  if (!raw || !/^\d{1,6}$/.test(raw)) return null;
  const n=Number(raw);
  return n>0?n:null;
}
function count(raw:string|undefined):number|null {
  const n=line(raw);
  return n!==null && n<=maxLines?n:null;
}

/** All-or-nothing translation. A mixed command with even one unknown segment
 * stays ordinary Bash. No original text is ever passed to an interpreter. */
export function legacyShellReads(command:unknown,scope:ReadScope):ReadStep[]|null {
  if(typeof command!=="string" || command.length>1600 || /[\x00-\x1f\x7f$`<>&*?!{}]/.test(command.replaceAll("&&","").replace(/ 2>\/dev\/null(?= *(?:;|&&|$))/g,"")))return null;
  const parts=command.trim().split(/\s*(?:&&|;)\s*/);
  if(parts.length>6 || parts.some(p=>!p))return null;
  let cwd:string;
  try {cwd=realpathSync(scope.cwd);} catch {return null;}
  let boundary=cwd;
  const steps:ReadStep[]=[];
  for(let i=0;i<parts.length;i++){
    const quietSed=/^sed[ \t]+-n[ \t]/.test(parts[i]);
    const tokens=words(quietSed ? parts[i].replace(/ 2>\/dev\/null$/,"") : parts[i]);
    if(!tokens?.length)return null;
    const [op,...rest]=tokens;
    if(op==="cd"){
      if(i!==0 || rest.length!==1 || !parts[i+1])return null;
      const name=rest[0].startsWith("~/") ? scope.home+rest[0].slice(1) : rest[0];
      const target=permitted(cwd,name);
      if(!target)return null;
      if(!isInside(boundary,target)){
        if(!scope.projects)return null;
        let projects:string;
        try {projects=realpathSync(scope.projects);} catch {return null;}
        if(projects===target || !isInside(projects,target))return null;
        boundary=resolve(projects,relative(projects,target).split(sep)[0]);
      }
      try {if(!statSync(target).isDirectory())return null;} catch {return null;}
      cwd=target;
      continue;
    }
    if(op==="echo" && steps.length && rest.length===1 && /^(?:={2,8}|-{2,8})$/.test(rest[0]))continue;
    if(op==="ls"){
      if(rest.length!==1 && rest.length!==4 && rest.length!==5)return null;
      const limit=rest.length===1 ? maxLines : rest[1]==="|" && rest[2]==="head"
        ? (rest.length===4 && /^-\d+$/.test(rest[3]) ? count(rest[3].slice(1))
          : rest.length===5 && rest[3]==="-n" ? count(rest[4]) : null) : null;
      if(!limit || rest[0].startsWith("-"))return null;
      const path=readPath(cwd,rest[0],scope);
      if(!path || !allowedTarget(path,boundary,scope,"directory"))return null;
      try {if(!statSync(path).isDirectory())return null;} catch {return null;}
      steps.push({name:"directory",args:{path,limit}});
      continue;
    }
    let file:string|undefined, offset=1, limit:number|null=maxLines;
    let pattern:string|undefined, literal:boolean|undefined;
    if(op==="cat" && rest.length===1){file=rest[0];}
    else if(op==="head" && rest.length===3 && rest[0]==="-n"){file=rest[2];limit=count(rest[1]);}
    else if(op==="head" && rest.length===2 && /^-\d+$/.test(rest[0])){file=rest[1];limit=count(rest[0].slice(1));}
    else if(op==="sed" && rest.length===3 && rest[0]==="-n"){
      const match=/^(\d{1,6})(?:,(\d{1,6}))?p$/.exec(rest[1]);
      if(!match)return null;
      const start=line(match[1]),end=line(match[2]??match[1]);
      if(start===null || end===null || end<start || end-start>=maxLines)return null;
      offset=start;limit=end-start+1;file=rest[2];
    } else if((op==="grep" || op==="rg") && rest[0]==="-n" && [3,6,7].includes(rest.length)){
      pattern=rest[1];file=rest[2];limit=40;
      if(rest.length!==3){
        if(rest[3]!=="|" || rest[4]!=="head")return null;
        if(rest.length===6 && /^-\d+$/.test(rest[5]))limit=count(rest[5].slice(1));
        else if(rest.length===7 && rest[5]==="-n")limit=count(rest[6]);
        else return null;
      }
      if(!pattern || pattern.length>120 || pattern.startsWith("-"))return null;
      if(op==="grep"){
        const tokens=pattern.split("\\|");
        if(tokens.some(t=>!t || !/^[\p{L}\p{N}_. :\-]+$/u.test(t)))return null;
        if(tokens.length===1 && !pattern.includes("."))literal=true;
        else pattern=tokens.join("|");
      }
    } else return null;
    if(!file || file.startsWith("-") || limit===null)return null;
    const path=readPath(cwd,file,scope);
    if(!path || !allowedTarget(path,boundary,scope,"file"))return null;
    try {if(!statSync(path).isFile())return null;} catch {return null;}
    steps.push(pattern===undefined ? {name:"read",args:{path,offset,limit}} :
      {name:"grep",args:{path,pattern,limit,...(literal ? {literal} : {})}});
  }
  return steps.length ? steps : null;
}

export function routeChatShellReads(tools:Tool[],scope:ReadScope):Tool[] {
  return tools.map(tool=>tool.name!=="bash"?tool:{
    ...tool,
    execute:async(id,args,signal,onUpdate)=>{
      const parsed = args?.action==null && args?.job_id==null && (args?.background==null || args.background===false)
        ? legacyShellReads(args?.command,scope) : null;
      if(!parsed || parsed.some(step=>step.name!=="directory" && !tools.some(t=>t.name===step.name))){
        try {return await tool.execute(id,args,signal,onUpdate);}
        catch(error){
          if(error instanceof Error && error.message.startsWith("Сначала taskflow_work_plan:")){
            throw new Error("Сервер не подтвердил, что вся команда Bash только читает разрешённые данные. Bash не запущен. "+error.message,{cause:error});
          }
          throw error;
        }
      }
      const content:any[]=[];
      for(let i=0;i<parsed.length;i++){
        signal?.throwIfAborted();
        const step=parsed[i];
        if(step.name==="directory"){
          content.push({type:"text",text:readDirectory(step.args.path,step.args.limit)});
          continue;
        }
        const reader=tools.find(t=>t.name===step.name)!;
        const result=await reader.execute(`${id}:read:${i}`,step.args,signal,onUpdate);
        if(result?.isError)return result;
        if(Array.isArray(result?.content))content.push(...result.content);
      }
      return {content,details:{routedRead:true}};
    }
  });
}
