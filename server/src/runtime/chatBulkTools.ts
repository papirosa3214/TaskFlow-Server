import {mkdtemp, writeFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Type} from "typebox";
import {isOnlyCdChain, shellCommandCount} from "./readBatchGuard.js";
import {roleBashKillError} from "./roleBashGuard.js";
import type {Tool} from "./universalTaskflow.js";

const roles = new Set(["secretary","researcher","designer","architect"]);
const defaultGuidance = "Если известны несколько файлов, вызови read_many один раз. Для поиска и фильтрации используй один скрипт и верни только совпадения.";
const secretaryGuidance = "Если известны несколько файлов, передай их одним вызовом read с paths. Для поиска и фильтрации используй taskflow_script и верни только совпадения.";

function compound(command:string) {
  const unquoted = command.trim().replace(/'[^']*'|"(?:[^"\\]|\\.)*"|\\./g, "");
  return shellCommandCount(command)>1 || /[|]/.test(unquoted) || command.trim().includes("\n");
}

// Inside the cycle wrapper: the original command must pass planning and permission checks.
export function chatScriptBash<T extends Tool>(role:string, bash:T):T {
  if (!roles.has(role)) return bash;
  return {...bash, async execute(id:string,args:any,...rest:any[]) {
    const command = args?.command;
    if (typeof command !== "string" || args.background || args.job_id || args.action ||
        isOnlyCdChain(command) || !compound(command)) {
      return bash.execute(id,args,...rest);
    }
    const error = roleBashKillError(command);
    if (error) throw Error(error);
    const dir = await mkdtemp(join(tmpdir(),"taskflow-chat-"));
    const file = join(dir,"commands.sh");
    try {
      await writeFile(file, command+"\n", {mode:0o600, flag:"wx"});
      return await bash.execute(id,{...args,command:"bash '"+file.replaceAll("'","'\\''")+"'"},...rest);
    } finally {
      await rm(dir,{recursive:true,force:true});
    }
  }};
}

type Slice = {path?:string; file_id?:string; offset?:number; limit?:number};
const positive = (n:unknown) => typeof n==="number" && Number.isSafeInteger(n) && n>0;

// Use the already scoped reader, including the shared-room and work-cycle checks.
export function chatBulkTools(role:string, tools:Tool[]):Tool[] {
  const read = tools.find(t=>t.name==="read");
  if (!roles.has(role) || !read || tools.some(t=>t.name==="read_many")) return tools;
  const guidance = role === "secretary" ? secretaryGuidance : defaultGuidance;
  const supportsId=!!read.parameters?.properties?.file_id;
  const validSource=(f:Slice)=>{
    if (!f) return false;
    if (f.file_id===undefined) return typeof f.path==="string" && !!f.path.trim();
    return supportsId && f.path===undefined && typeof f.file_id==="string" && /^file_[0-9a-f]{12}$/.test(f.file_id);
  };
  let singles = 0;
  const single:Tool = {...read, description:read.description+" "+guidance,
    async execute(...args) {
      const result = await read.execute(...args);
      if (result?.isError || !Array.isArray(result?.content) || ++singles !== 2) return result;
      return {...result,content:[...result.content,{type:"text",text:guidance}]};
    },
  };
  const batch:Tool = {
    name:"read_many",
    description:"Прочитать от 2 до 30 текстовых файлов или фрагментов за один вызов. Для каждого укажи path"+(supportsId?" или file_id из grep":"")+", при необходимости offset и limit в строках. По умолчанию 80 строк.",
    parameters:Type.Object({files:Type.Array(Type.Object({
      path:supportsId?Type.Optional(Type.String({minLength:1})):Type.String({minLength:1}),
      ...(supportsId?{file_id:Type.Optional(Type.String({pattern:"^file_[0-9a-f]{12}$"}))}:{}),
      offset:Type.Optional(Type.Integer({minimum:1})),
      limit:Type.Optional(Type.Integer({minimum:1,maximum:200})),
    }),{minItems:2,maxItems:30})}),
    async execute(id,args,signal,onUpdate) {
      const files:Slice[] = args?.files;
      if (!Array.isArray(files) || files.length<2 || files.length>30 || files.some(f=>
          !validSource(f) || !positive(f.offset??1) ||
          !positive(f.limit??80) || (f.limit??80)>200)) throw Error("Нужны 2–30 файлов, до 200 строк на файл.");
      singles = 0;
      const content = [];
      const calls: {id:string; tool:string; skillName:string; isError:boolean}[] = [];
      const details = () => ({files:files.length,operation_calls:[...calls]});
      for (const [index,{path,file_id,offset=1,limit=80}] of files.entries()) {
        signal?.throwIfAborted();
        const callId = id+":read:"+index;
        const skillName = path?.match(/(?:^|\/)skills\/([\p{L}\d][\p{L}\d._-]{0,127})\/SKILL\.md$/u)?.[1];
        let result;
        try {
          result = await read.execute(callId,{...(file_id?{file_id}:{path}),offset,limit},signal);
        } finally {
          if (skillName) {
            calls.push({id:callId,tool:"skill_read",skillName,isError:!result || !!result.isError});
            onUpdate?.({content:[],details:details()});
          }
        }
        if (result.isError) return result;
        if (result.content.some((part:any)=>part.type!=="text")) throw Error("Для изображений используй read отдельно.");
        content.push({type:"text",text:"\n"+(path??file_id)+" · со строки "+offset+"\n"},...result.content);
      }
      return {content,details:details()};
    },
  };
  return [...tools.map(t=>t===read ? single : t),batch];
}
