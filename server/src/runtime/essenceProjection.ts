/** Ephemeral projection only. Never change the Pi transcript or chat rows. */
export type CoveredEssenceTurn = { chatId:string; messageId:string; from:number; to:number };

export const normalizeEssenceMatch = (text: string): string => text.replace(/\s+/g," ").trim();
const textOf = (content: any): string => typeof content === "string" ? content :
  Array.isArray(content) ? content.filter(x=>x?.type==="text" && typeof x.text==="string").map(x=>x.text).join("\n") : "";

/** The canonical secretary envelope carries the real chat and message IDs on
 * its first line. Synthetic continuation/steer messages don't have it. */
function ownerAnchor(message:any): {chat_id:string;reply_to:string}|null {
  if(message?.role!=="user") return null;
  const text=textOf(message.content);
  const end=text.indexOf("\n");
  if(end<0||end>1024||!text.startsWith("{"))return null;
  try {
    const m=JSON.parse(text.slice(0,end));
    return typeof m?.chat_id==="string" && typeof m?.reply_to==="string" && typeof m?.now==="string" ? m : null;
  }catch{return null;}
}

function idsOf(message:any): string[] {
  if(message?.role==="toolResult") return typeof message.toolCallId==="string" && message.toolCallId ? [message.toolCallId] : [];
  return Array.isArray(message?.content) ? message.content.filter((x:any)=>x?.type==="toolCall" && typeof x.id==="string" && x.id).map((x:any)=>x.id) : [];
}

/** Is the segment closed by a real text answer, not by an interrupted tool round? */
function endsWithAnswer(messages:any[], start:number,end:number):boolean {
  let last=end-1;
  while(last>start && messages[last]?.role==="system") last--;
  const final=messages[last];
  return final?.role==="assistant" && final.stopReason==="stop" &&
    Boolean(textOf(final.content).trim()) && !toolBlocks(final).length;
}

/** A turn is replaceable only if the visible journal covers both exact endpoints.
 * Leave the current turn and the previous three untouched. Unknown events, a
 * non-final stop, or an incomplete/cross-turn tool pair keep the whole turn. */
export function projectCoveredEssence(messages:any[], coverage:readonly CoveredEssenceTurn[]):any[] {
  if (!coverage.length) return messages;
  const starts:number[]=[], counts=new Map<string,number>();
  for (const [i,m] of messages.entries()) {
    if(ownerAnchor(m)) starts.push(i);
    for(const id of idsOf(m)) counts.set(id,(counts.get(id)??0)+1);
  }
  const removed=new Set<number>();
  let complete=0;
  for(let i=starts.length-2;i>=0;i--){
    if(!endsWithAnswer(messages,starts[i],starts[i+1]) || ++complete<=MAX_HISTORY_TOOL_TURNS) continue;
    const start=starts[i], end=starts[i+1];
    // Preserve all system prompt deltas, even those between two covered turns.
    const group=messages.slice(start,end).filter(m=>m?.role!=="system");
    const anchor=ownerAnchor(group[0]), last=group.at(-1);
    if(!anchor || last?.role!=="assistant" || last.stopReason!=="stop" || !textOf(last.content).trim()) continue;
    if(!group.slice(1).every(m=>["assistant","toolResult","user"].includes(m?.role))) continue;
    const proofs=coverage.filter(p=>p.chatId===anchor.chat_id && p.messageId===anchor.reply_to &&
      group.every(m=>typeof m.timestamp==="number" && Number.isFinite(m.timestamp) && m.timestamp>=p.from && m.timestamp<=p.to));
    if(proofs.length!==1) continue;
    const calls=new Set<string>(), results=new Set<string>();
    let safe=true;
    for(const m of group){
      const ids=idsOf(m);
      if(m.role==="toolResult"){
        if(ids.length!==1 || !calls.has(ids[0]) || results.has(ids[0])) {safe=false;break;}
        results.add(ids[0]);
      }else for(const id of ids){
        if(calls.has(id) || counts.get(id)!==2) {safe=false;break;}
        calls.add(id);
      }
    }
    if(!safe || calls.size!==results.size) continue;
    for(let j=start;j<end;j++) if(messages[j]?.role!=="system") removed.add(j);
  }
  return removed.size ? messages.filter((_,i)=>!removed.has(i)) : messages;
}

export type HistoryToolBudget = {chatId:string; messageId:string};
const MAX_HISTORY_TOOL_PAIRS = 6;
const MAX_HISTORY_TOOL_TURNS = 3;
const HISTORY_TOOL_TURN_STEP = 3;

const toolBlocks = (m:any):any[] => m?.role==="assistant" && Array.isArray(m.content)
  ? m.content.filter((b:any)=>b?.type==="toolCall") : [];
const knownId = (id:unknown): id is string => typeof id==="string" && id.length>0;

/**
 * Budget the historical tool protocol, not the visible conversation. Journal
 * substitution happens separately. With incomplete journal coverage, keep
 * actual user and assistant text as fallback, never fabricate a journal entry.
 * Return null if we cannot establish a safe boundary for this live request.
 */
export function projectHistoryToolBudget(messages:any[], key:HistoryToolBudget):any[]|null {
  const starts:number[]=[];
  for(const [i,m] of messages.entries()) {
    const anchor=ownerAnchor(m);
    if(anchor?.chat_id===key.chatId) starts.push(i);
  }
  const active=starts.at(-1);
  if(active===undefined || ownerAnchor(messages[active])?.reply_to!==key.messageId ||
     starts.slice(0,-1).some(i=>ownerAnchor(messages[i])?.reply_to===key.messageId)) return null;

  const eligible=new Set<number>();
  const turnFor=new Map<number,number>();
  const completeTurns:Array<{start:number;end:number}>=[];
  for(let turn=starts.length-2;turn>=0;turn--){
    const start=starts[turn], end=starts[turn+1];
    if(endsWithAnswer(messages,start,end)) completeTurns.push({start,end});
  }
  // Ступенчатая граница, как в contextHygiene: окно старых tool-пар
  // пересчитывается раз в HISTORY_TOOL_TURN_STEP ходов, а не на каждом ходу.
  const older=completeTurns.length-MAX_HISTORY_TOOL_TURNS;
  const skip=older>0?Math.floor(older/HISTORY_TOOL_TURN_STEP)*HISTORY_TOOL_TURN_STEP:0;
  const keepCount=completeTurns.length-skip;
  for(const {start,end} of completeTurns.slice(0,keepCount)){
    for(let i=start;i<end;i++) { eligible.add(i); turnFor.set(i,start); }
  }

  type Occurrences={calls:number[]; results:number[]};
  const byId=new Map<string,Occurrences>();
  for(const [i,m] of messages.entries()) {
    const add=(id:unknown,kind:keyof Occurrences)=>{
      if(!knownId(id)) return;
      const entry=byId.get(id)??{calls:[],results:[]};
      entry[kind].push(i);
      byId.set(id,entry);
    };
    for(const block of toolBlocks(m)) add(block.id,"calls");
    if(m?.role==="toolResult") add(m.toolCallId,"results");
  }
  // Don't detach a live/resumed result from an earlier request.
  for(const {calls,results} of byId.values()) {
    const positions=[...calls,...results];
    if(positions.some(i=>i<active) && positions.some(i=>i>=active)) return null;
  }

  const keep=new Set<string>();
  const keptResults=new Set<number>();
  for(let i=active-1;i>=0 && keep.size<MAX_HISTORY_TOOL_PAIRS;i--){
    if(!eligible.has(i)) continue;
    const blocks=toolBlocks(messages[i]);
    if(!blocks.length) continue;
    const turn=turnFor.get(i);
    const candidates=blocks.filter(b=>{
      const hit=knownId(b.id)?byId.get(b.id):undefined;
      return hit?.calls.length===1 && hit.results.length===1 && hit.results[0]>i && turnFor.get(hit.results[0])===turn;
    });
    const room=MAX_HISTORY_TOOL_PAIRS-keep.size;
    const signed=messages[i].content.some((b:any)=>b?.thoughtSignature || b?.thought_signature || b?.thinkingSignature || b?.signature);
    if(signed && (candidates.length!==blocks.length || candidates.length>room)) continue;
    for(const b of candidates.slice(-room)){
      keep.add(b.id);
      keptResults.add(byId.get(b.id)!.results[0]);
    }
  }

  return messages.flatMap((m,i)=>{
    if(i>=active) return [m];
    if(m?.role==="toolResult") return keptResults.has(i)?[m]:[];
    const blocks=toolBlocks(m);
    if(!blocks.length || blocks.every(b=>keep.has(b.id))) return [m];
    const content=m.content.filter((b:any)=>b?.type==="toolCall" ? keep.has(b.id) : b?.type!=="thinking");
    return content.length ? [{...m,content}] : [];
  });
}
