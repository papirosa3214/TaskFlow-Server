import { execFile } from "node:child_process";
import { Type } from "typebox";
import type { Tool } from "./universalTaskflow.js";

type Method = "GET" | "POST" | "PATCH" | "PUT";
type Send = (method:Method, endpoint:string, body:Record<string,unknown>|undefined, signal?:AbortSignal)=>Promise<string>;

const readSections = new Set([
  "actions","branches","commits","compare","contents","contributors","git","issues",
  "labels","milestones","pulls","releases","statuses","tags",
]);
const writePaths: Record<Exclude<Method,"GET">, RegExp> = {
  POST:/^(?:issues|issues\/\d+\/(?:comments|labels|assignees)|pulls|pulls\/\d+\/(?:reviews|comments)|git\/(?:refs|blobs|trees|commits)|releases|actions\/workflows\/[^/]+\/dispatches)$/,
  PATCH:/^(?:issues\/\d+|pulls\/\d+|git\/refs\/heads\/.+|releases\/\d+)$/,
  PUT:/^(?:contents\/.+|pulls\/\d+\/merge)$/u,
};

function allowedEndpoint(method: Method, endpoint: string, body?:Record<string,unknown>): boolean {
  if (!endpoint || endpoint.length > 2000 || /[\s#\\{}]/u.test(endpoint)) return false;
  const [path] = endpoint.split("?",1);
  // Only repo-relative API paths. Block encoded path separators and traversal.
  if (!/^[\w.\-/]+$/u.test(path) || path.split("/").some(part=>!part || part==="." || part==="..")) return false;
  if (method==="GET" && /^(?:user(?:\/repos)?|orgs\/[\w.-]+\/repos|search\/(?:repositories|issues|code|commits))$/u.test(path)) return !body;
  const match=/^repos\/([\w.-]+)\/([\w.-]+)(?:\/(.+))?$/u.exec(path);
  if (!match) return false;
  const [,owner,repo,relative=""] = match;
  const section = relative.split("/",1)[0];
  if (method==="GET") return !body && (!section || readSections.has(section)) &&
    !/(?:^|\/)(?:secrets|variables|permissions|private-key|public-key)(?:\/|$)/u.test(relative);
  if (!body || !Object.hasOwn(writePaths,method)) return false;
  if (owner.toLowerCase()==="papirosa3214" && repo.toLowerCase()==="new-todoist" &&
      (section==="pulls" || section==="actions")) return false;
  if (section==="git" && body.force===true) return false;
  if (method==="PUT") return /^contents\/(?!\.github\/workflows\/).+/u.test(relative)
    || /^pulls\/\d+\/merge$/u.test(relative);
  return writePaths[method].test(relative);
}

const sendWithGh: Send = (method,endpoint,body,signal)=>new Promise((resolve,reject)=>{
  const args=["api","--hostname","github.com","--method",method,endpoint,...(body ? ["--input","-"] : [])];
  const child=execFile("gh",args,{timeout:20_000,maxBuffer:2*1024*1024,signal,env:{...process.env,GH_PROMPT_DISABLED:"1"}},(error,stdout,stderr)=>{
    if (error) {
      const http=stderr.match(/\bHTTP (\d{3})\b/u)?.[1];
      reject(new Error(http ? "GitHub API: HTTP "+http : "Не удалось выполнить запрос GitHub через gh."));
    } else resolve(stdout);
  });
  child.stdin?.on("error",()=>{});
  child.stdin?.end(body ? JSON.stringify(body) : undefined);
});

export function assistantGitHubTool(send:Send=sendWithGh): Tool {
  return {
    name:"taskflow_github",
    description:"GitHub через аккаунт владельца. GET user/repos и search/repositories; GET repos/OWNER/REPO/{contents,commits,branches,issues,pulls,actions,releases}. Для записи укажи method и JSON body: issues и комментарии, PR и ревью, ветки/коммиты Git Data API, файлы и релизы. Для TaskFlow соблюдай прямую публикацию в main.",
    parameters:Type.Object({
      method:Type.Union([Type.Literal("GET"),Type.Literal("POST"),Type.Literal("PATCH"),Type.Literal("PUT")]),
      endpoint:Type.String({minLength:1,maxLength:2000}),
      body:Type.Optional(Type.Object({},{additionalProperties:true})),
    },{additionalProperties:false}),
    async execute(_id,{method,endpoint,body},signal){
      if (!allowedEndpoint(method,endpoint,body)) throw new Error("Этот метод и путь GitHub не разрешены.");
      if (body && Buffer.byteLength(JSON.stringify(body))>512*1024) throw new Error("Слишком большой запрос GitHub.");
      const output=await send(method,endpoint,body,signal);
      const text=output.length>24_000 ? output.slice(0,24_000)+"\nОтвет сокращён. Запроси меньшую страницу." : output;
      return {content:[{type:"text",text:text || "GitHub принял запрос."}]};
    },
  };
}
