/** Evidence is observed on the server's tool events, not inferred from the
 * role's answer, display labels, or a request to execute something. */
export type SessionReadEvidence={
  paths:string[];
  metadataPaths?:string[];
  untrackedPaths?:string[];
  changedPaths?:string[];
  writes?:boolean;
  complete:boolean;
};
type Pending={tool:string;paths:string[];git?:boolean;remoteMachine?:boolean;unsupported?:boolean};
const directRead=new Set(["read","read_file","taskflow_read_file","taskflow_host_read"]);
const contentSearch=new Set(["grep","taskflow_host_grep"]);
const shellTools=new Set(["bash","shell","execute","taskflow_bash","taskflow_host_bash","run","execute_code","execute_script"]);
const directWrite=new Set(["write","edit","apply_patch","taskflow_host_write","taskflow_host_edit","taskflow_doc_write"]);
const limit=1000;
const safePath=(p:unknown):p is string=>typeof p==="string"&&p.length>0&&p.length<=1000&&!/[\r\n\0•]/.test(p)&&!p.startsWith("-")&&!p.includes("://");
const nameOf=(v:unknown)=>typeof v==="string"?v.replace(/^mcp__.*?__/,"").toLowerCase():"";
function objectOf(x:unknown):Record<string,any>{
  if(typeof x==="string"){try{x=JSON.parse(x);}catch{return {};}}
  return x&&typeof x==="object"&&!Array.isArray(x)?x as Record<string,any>:{};
}
/** Only literal, single read commands. A shell pipeline, substituted path,
 * arbitrary script or redirection is not proof of which files it read. */
function literalRead(command:string):string[]{
  if(command.length>4096)return [];
  // A narrowly recognized, literal Python read is also executable evidence
  // when the script exited successfully. General Python or heredocs are not.
  const py=/^python3?\s+-c\s+'print\(open\("([^"\\$\r\n]+)"\)\.read\(\)\)'$/.exec(command.trim());
  if(py&&safePath(py[1]))return [py[1]];
  if(/[;&|<>$`\\\r\n*?{}]/.test(command))return [];
  const tokens=command.match(/"[^"]*"|'[^']*'|[^\s"']+/g)??[];
  const words=tokens.map(t=>t.replace(/^["']|["']$/g,""));
  const [tool,...args]=words;
  if(tool==="cat")return args.length&&args.every(safePath)?args:[];
  if(["head","tail"].includes(tool)&&args.length===3&&args[0]==="-n"&&/^\d+$/.test(args[1])&&safePath(args[2]))return [args[2]];
  if(tool==="sed"&&args.length===3&&args[0]==="-n"&&/^\d+(,\d+)?p$/.test(args[1])&&safePath(args[2]))return [args[2]];
  if(tool==="nl"&&args.length===2&&args[0]==="-ba"&&safePath(args[1]))return [args[1]];
  return [];
}
function resultText(result:unknown):string{
  const r=objectOf(result);const data=objectOf(r.structuredContent);
  if(typeof data.output==="string")return data.output.slice(0,100000);
  if(typeof r.output==="string")return r.output.slice(0,100000);
  return Array.isArray(r.content)?r.content.filter((x:any)=>x?.type==="text"&&typeof x.text==="string").map((x:any)=>x.text).join("\n").slice(0,100000):"";
}
function metadataFromGit(text:string):{path:string;kind:"untracked"|"changed"}[]{
  const paths:{path:string;kind:"untracked"|"changed"}[]=[];
  for(const line of text.split(/\r?\n/)){
    // Git porcelain status and diff --stat/--numstat: these prove a Git
    // observation, not that the file's contents were opened or understood.
    const m=/^([ MADRCU?!]{2})\s+(.+)$/.exec(line);
    const stat=/^\s*(.*?)\s+\|\s+(?:\d+|Bin\b)/.exec(line);
    const num=/^(?:\d+|-)\t(?:\d+|-)\t(.+)$/.exec(line);
    const path=(m?.[2]??stat?.[1]??num?.[1])?.trim();
    if(path&&safePath(path)&&m?.[1]!=="!!"&&!path.includes("...")&&!path.includes(" -> ")&&!path.startsWith('"'))paths.push({path,kind:m?.[1]==="??"?"untracked":"changed"});
  }
  return paths;
}
export class ReadEvidenceCollector{
  constructor(private readonly historical=false){}
  private readonly pending=new Map<string,Pending>();
  private readonly paths=new Set<string>();
  private readonly metadataPaths=new Set<string>();
  private readonly untrackedPaths=new Set<string>();
  private readonly changedPaths=new Set<string>();
  private readonly gitArtifacts=new Set<string>();
  private complete=true;
  private writes=false;
  incomplete(){this.complete=false;}
  private add(target:Set<string>,p:unknown){if(safePath(p)){if(target.size<limit)target.add(p);else this.incomplete();}}
  private addGit(text:string){for(const {path,kind} of metadataFromGit(text)){this.add(this.metadataPaths,path);this.add(kind==="untracked"?this.untrackedPaths:this.changedPaths,path);}}
  call(id:unknown,name:unknown,args:unknown){
    if(typeof id!=="string"||!id||id.length>400)return;
    const tool=nameOf(name),outer=objectOf(args),a=objectOf(outer.arguments??outer.args??outer);
    const paths=[a.path,a.file,a.file_path,a.filePath,...(Array.isArray(a.paths)?a.paths:[])].filter(safePath);
    const cmd=typeof a.command==="string"?a.command:undefined;
    if(this.pending.size>=limit){this.incomplete();return;}
    if(shellTools.has(tool)){
      // Ignore quoted strings so echo "git status" is not a Git receipt.
      const shellSyntax=cmd?.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g,'""')??"";
      const git=/(?:^|[;&|()]\s*)(?:do\s+)?git\s+(?:(?:-C\s+[^\s;]+)\s+)?(?:status\s+(?:--porcelain\b|-s\b|-sb\b|-bs\b)|diff\s+[^;&|()]*--(?:stat|numstat)\b)/.test(shellSyntax);
      const literal=cmd?literalRead(cmd):[];
      this.pending.set(id,{tool,paths:literal,git,remoteMachine:typeof a.machine==="string"&&!["server-110",".110"].includes(a.machine),unsupported:!literal.length&&!git});
    }else if(directRead.has(tool)||contentSearch.has(tool)||directWrite.has(tool)||tool==="taskflow_tool_result"||tool==="taskflow_use_skill"||tool==="taskflow_skills"){
      this.pending.set(id,{tool,paths:tool==="taskflow_tool_result"&&safePath(a.id)?[a.id]:paths});
    }else{
      // An opaque MCP/script/provider might touch files. It is not proof
      // of either reading or not reading a path.
      this.pending.set(id,{tool,paths:[],unsupported:true});
    }
  }
  result(id:unknown,isError:unknown,result:unknown){
    if(typeof id!=="string")return;
    const c=this.pending.get(id);this.pending.delete(id);
    if(!c){this.incomplete();return;}
    const r=objectOf(result),d=objectOf(r.structuredContent),details=objectOf(r.details);
    const explicitError=isError===true||r.isError===true||r.ok===false||d.ok===false||["running","pending","unknown_outcome","not_approved","denied","blocked","failed","error","cancelled"].includes(String(d.state??d.status??r.state??r.status));
    const ok=isError===false&&!explicitError;
    const remoteExit=c.remoteMachine?/\nКод выхода: (\d+)\s*$/.exec(resultText(result))?.[1]:undefined;
    const exit=d.exit_code??r.exit_code??details.exit_code??d.exitCode??details.exitCode??(remoteExit===undefined?undefined:Number(remoteExit));
    if(shellTools.has(c.tool)){
      // A compound command may fail after Git already emitted porcelain
      // rows. The output is useful as metadata, never as proof of a read.
      if(c.git&&!this.historical){
        const text=resultText(result);
        this.addGit(text);
        const artifact=/Полный текст сохранён на сервере: артефакт ([a-f0-9]{24})\b/.exec(text)?.[1];
        if(artifact&&this.gitArtifacts.size<limit)this.gitArtifacts.add(artifact);
      }
      if(ok&&exit===0){
        for(const p of c.paths)this.add(this.paths,p);
        if(Array.isArray(details.taskflow_file_changes?.files)&&details.taskflow_file_changes.files.length)this.writes=true;
      }
      // Shell execution may have additional effects we cannot observe.
      if(c.unsupported||!ok||exit!==0||!c.paths.length)this.incomplete();
    }else if(!this.historical&&c.tool==="taskflow_tool_result"&&ok&&c.paths.some(p=>this.gitArtifacts.has(p))){
      this.addGit(resultText(result));
    }else if(ok&&directRead.has(c.tool)){
      for(const p of c.paths)this.add(this.paths,p);
      if(!c.paths.length)this.incomplete();
    }else if(ok&&contentSearch.has(c.tool)){
      // A search directory is not a file. Only a literal file with a
      // matching result (or a result's explicit filename) is observable.
      const text=resultText(result);
      for(const p of c.paths)if(/\.[a-z0-9]{1,10}$/i.test(p)&&text.includes(p+":"))this.add(this.paths,p);
      for(const line of text.split(/\r?\n/)){
        const file=/^([^\r\n:]+\.[a-z0-9]{1,10}):\d+:/i.exec(line)?.[1];
        if(file)this.add(this.paths,file);
      }
      this.incomplete();
    }else if(ok&&directWrite.has(c.tool)){
      this.writes=true;
    }else if(ok&&["taskflow_use_skill","taskflow_skills"].includes(c.tool)){
      try{
        const data=JSON.parse(resultText(result));
        const path=data?.skill?.file??(typeof data?.base_dir==="string"?data.base_dir+"/SKILL.md":undefined);
        if(typeof data?.instructions==="string")this.add(this.paths,path);else this.incomplete();
      }catch{this.incomplete();}
    }else if(c.unsupported||isError!==false)this.incomplete();
  }
  observe(event:unknown){
    const e=objectOf(event);
    if(e.type==="tool_execution_start")this.call(e.toolCallId,e.toolName,e.args);
    else if(e.type==="tool_execution_end")this.result(e.toolCallId,e.isError,e.result);
  }
  snapshot():SessionReadEvidence{
    return {paths:[...this.paths],metadataPaths:[...this.metadataPaths],untrackedPaths:[...this.untrackedPaths],changedPaths:[...this.changedPaths],writes:this.writes,complete:this.complete&&this.pending.size===0};
  }
}
export function mergeReadEvidence(...inputs:(SessionReadEvidence|undefined)[]):SessionReadEvidence{
  const actual=inputs.filter((e):e is SessionReadEvidence=>Boolean(e));
  return {paths:[...new Set(actual.flatMap(e=>e.paths))].slice(0,limit),
    metadataPaths:[...new Set(actual.flatMap(e=>e.metadataPaths??[]))].slice(0,limit),
    untrackedPaths:[...new Set(actual.flatMap(e=>e.untrackedPaths??[]))].slice(0,limit),
    changedPaths:[...new Set(actual.flatMap(e=>e.changedPaths??[]))].slice(0,limit),
    writes:inputs.at(-1)?.writes===true,complete:actual.length>0&&actual.every(e=>e.complete)};
}
/** Reuse the same collector on the active SDK branch, including prior turns.
 * Never consume a different branch or claim files hidden by compaction. */
export function sessionReadEvidence(entries:readonly unknown[]):SessionReadEvidence {
  const collector=new ReadEvidenceCollector(true);
  if(!Array.isArray(entries)){collector.incomplete();return collector.snapshot();}
  if(entries.length>2000)collector.incomplete();
  for(const entry of entries.slice(-2000)){
    const e=objectOf(entry);
    if(e.type==="compaction"||e.type==="branch_summary")collector.incomplete();
    if(e.type!=="message")continue;
    const m=e.message;
    if(m?.role==="assistant"&&Array.isArray(m.content)){
      for(const c of m.content)if(c?.type==="toolCall")collector.call(c.id,c.name,c.arguments);
    }else if(m?.role==="toolResult"&&typeof m.toolCallId==="string"){
      collector.result(m.toolCallId,m.isError,m);
    }
  }
  const evidence=collector.snapshot();
  return {paths:evidence.paths,complete:evidence.complete};
}
