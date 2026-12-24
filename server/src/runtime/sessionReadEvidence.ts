export type SessionReadEvidence={paths:string[];complete:boolean};
/** Only the active SDK branch, actual tool result, and corresponding call ID.
 * No raw tool output, arguments other than paths, or other branches are exposed. */
export function sessionReadEvidence(entries:readonly unknown[]):SessionReadEvidence {
 const pending=new Map<string,string[]>(),paths=new Set<string>();
 let complete=true;
 for(const entry of entries){
  if(!entry||typeof entry!=="object")continue;
  const e=entry as any;
  if(e.type==="compaction"||e.type==="branch_summary")complete=false;
  if(e.type!=="message")continue;
  const m=e.message;
  if(m?.role==="assistant"&&Array.isArray(m.content)){
   for(const c of m.content){
    if(c?.type!=="toolCall"||!["read","read_file","taskflow_read_file","taskflow_host_read"].includes(c.name)||typeof c.id!=="string")continue;
    const a=c.arguments;
    const names=[a?.path,...(Array.isArray(a?.paths)?a.paths:[])].filter((x):x is string=>typeof x==="string"&&x.length>0&&x.length<=1000);
    if(names.length)pending.set(c.id,names);
   }
  }else if(m?.role==="toolResult"&&typeof m.toolCallId==="string"){
   const names=pending.get(m.toolCallId);
   pending.delete(m.toolCallId);
   // Success must be explicit, not inferred from the tool-call request.
   if(names&&m.isError===false)for(const path of names){if(paths.size<1000)paths.add(path);else complete=false;}
   if(m.isError===false&&["taskflow_use_skill","taskflow_skills"].includes(m.toolName)){
    try{
     const text=m.content?.find((c:any)=>c.type==="text")?.text;
     const data=typeof text==="string"?JSON.parse(text):null;
     const path=data?.skill?.file??(typeof data?.base_dir==="string"?data.base_dir+"/SKILL.md":undefined);
     if(typeof path==="string"&&path.length<=1000&&typeof data?.instructions==="string"){
      if(paths.size<1000)paths.add(path);else complete=false;
     }
    }catch{complete=false;}
   }
  }
 }
 return {paths:[...paths],complete};
}
