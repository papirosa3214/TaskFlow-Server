import {createHmac, randomBytes} from "node:crypto";
import {realpathSync, statSync} from "node:fs";
import path from "node:path";
import {Type} from "typebox";
import type {Tool} from "./universalTaskflow.js";

type Source = {scope: string; root: string; file: string};
const refs = new Map<string,Source>();
const salt = randomBytes(32);
const maxRefs = 2048;

export const readWithFileId = Type.Object({
  path: Type.Optional(Type.String({description:"Путь к файлу. Если путь уже известен, поиска не нужно."})),
  file_id: Type.Optional(Type.String({pattern:"^file_[0-9a-f]{12}$",description:"ID исходного файла из grep. Вместо path, не вместе с ним."})),
  offset: Type.Optional(Type.Number({description:"Номер первой строки, начиная с 1."})),
  limit: Type.Optional(Type.Number({description:"Максимум строк. Маленький файл можно читать целиком без offset и limit."})),
});
export const sourceRefReadHint = "Если grep дал file_id, читай исходный файл по ID без нового поиска. Offset и limit — для нужного диапазона.";

function inProject(root: string, file: string): string | null {
  const relative = path.posix.relative(root,file);
  // Only follow ordinary source paths. The original read/grep path-based policy is unchanged.
  if (!relative || relative.length>320 || path.posix.isAbsolute(relative) || /[:\x00-\x1f\x7f\\]/.test(relative) ||
      relative.split("/").some(part=>part.startsWith(".") ||
        /(?:^|[_.-])(?:tokens?|secrets?|credentials?|passwords?|private[_-]?key)(?:$|[_.-])|\.(?:pem|key|p12|pfx|age)$/i.test(part))) return null;
  return relative;
}
export function localSourceAllowed(file: string): boolean {
  try {return realpathSync(file)===file && statSync(file).isFile();}
  catch {return false;}
}
function remember(source: Source): string {
  const id="file_"+createHmac("sha256",salt).update(JSON.stringify([
    source.scope,source.root,source.file,
  ])).digest("hex").slice(0,12);
  refs.delete(id);
  refs.set(id,source);
  if (refs.size>maxRefs) refs.delete(refs.keys().next().value!);
  return id;
}
export function resolveSourceRef(scope: string, args: any): Source | null {
  if (args?.file_id===undefined) return null;
  if (args.path!==undefined) throw new Error("Укажи либо file_id, либо path.");
  const ref = refs.get(args.file_id);
  if (!ref || ref.scope!==scope) {
    throw new Error("ID файла недоступен в этом чате или рабочей копии. Используй известный path; ищи заново только если путь неизвестен.");
  }
  for(const name of ["offset","limit"] as const) {
    const n=args[name];
    if(n!==undefined && (!Number.isSafeInteger(n) || n<1 || (name==="limit" && n>2000))) {
      throw new Error("Для чтения по ID укажи положительные целые offset и limit (limit до 2000).");
    }
  }
  return ref;
}

export function readSourcePath(ref: Source, root: string, local=false): string {
  const relative = ref.root===root ? inProject(root,ref.file) : null;
  if (!relative || (local && !localSourceAllowed(ref.file))) {
    throw new Error("Исходный файл больше не доступен в этой рабочей копии.");
  }
  return relative;
}

export function attachSourceRefs(result: any, source: Omit<Source,"file">, matchRoot: string | null,
  validate: (file: string)=>boolean = ()=>true): any {
  const block = result?.content?.[0];
  if (!matchRoot || result?.isError || block?.type!=="text" || typeof block.text!=="string") return result;
  const matches = new Map<string,number[]>();
  for (const line of block.text.split("\n")) {
    const match=/^([^:]+):(\d+): /.exec(line);
    if (!match || match[1].split("/").includes("..")) continue;
    const file=path.posix.resolve(matchRoot,match[1]);
    if (matches.has(file)) {
      const lines=matches.get(file)!;
      if (lines.length<5 && !lines.includes(Number(match[2]))) lines.push(Number(match[2]));
    } else if (matches.size<8 && inProject(source.root,file) && validate(file)) {
      matches.set(file,[Number(match[2])]);
    }
  }
  if (!matches.size) return result;
  const list=[...matches].map(([file,lines])=>`${remember({...source,file})} ${inProject(source.root,file)}: ${lines.join(",")}`);
  return {...result,content:[{
    ...block,text:`Исходники (читать через read с file_id, искать заново не нужно):\n${list.join("\n")}\n\n${block.text}`,
  },...result.content.slice(1)]};
}

type LocalSourceScope = {scope: string; cwd: string; projects?: string; codeRoot?: string | null};
function realDirectory(dir?: string | null): string | null {
  try {
    if (!dir) return null;
    const canonical=realpathSync(dir);
    return statSync(canonical).isDirectory()?canonical:null;
  } catch {return null;}
}

export function localSourceTools(tools: Tool[], input: LocalSourceScope): Tool[] {
  const {cwd,scope}=input;
  const root=realDirectory(cwd);
  if (!root) return tools;
  const projects=realDirectory(input.projects);
  const codeRoot=realDirectory(input.codeRoot);
  const scopeKey=JSON.stringify([scope,root,projects,codeRoot]);
  const sourceRoot=(target:string)=>{
    if (target===root || inProject(root,target)) return root;
    // Same first-level project boundary as the existing safe shell-read adapter.
    const under=projects && inProject(projects,target);
    return under && projects ? path.join(projects,under.split("/")[0]) : null;
  };
  return tools.map(tool=>{
    if(tool.name==="bash")return {...tool,
      description:tool.description+" Для поиска по исходникам используй grep, для чтения — read (path либо file_id из поиска) или read_many.",
    };
    if(tool.name==="grep" || (tool.name==="taskflow_code_search" && codeRoot))return {...tool,
      description:tool.description+" Возвращает ID исходников в рабочей папке для следующего read.",
      execute:async(id,args,...rest)=>{
        const result=await tool.execute(id,args,...rest);
        const code=tool.name==="taskflow_code_search";
        if (code && codeRoot) return attachSourceRefs(result,{scope:scopeKey,root:codeRoot},codeRoot,localSourceAllowed);
        try {
          const requested=path.resolve(cwd,args.path || ".");
          const target=realpathSync(requested);
          if (target!==requested) return result;
          const repo=sourceRoot(target);
          if (!repo) return result;
          const matchRoot=statSync(target).isDirectory()?target:path.dirname(target);
          return attachSourceRefs(result,{scope:scopeKey,root:repo},matchRoot,localSourceAllowed);
        } catch {return result;}
      },
    };
    if(tool.name==="read")return {...tool,
      description:tool.description+" "+sourceRefReadHint,parameters:readWithFileId,
      execute:async(id,args,...rest)=>{
        const ref=resolveSourceRef(scopeKey,args);
        if (!ref) return tool.execute(id,args,...rest);
        const {file_id,...input}=args;
        const repo=ref.root===codeRoot ? codeRoot : sourceRoot(ref.file);
        if (!repo) throw new Error("Исходный файл больше не доступен в этой рабочей копии.");
        const relative=readSourcePath(ref,repo,true);
        return tool.execute(id,{...input,path:repo===root?relative:ref.file},...rest);
      },
    };
    return tool;
  });
}
