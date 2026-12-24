import {describe, expect, it} from "vitest";
import {installContextHygiene} from "./contextHygiene.js";
import {projectCoveredEssence} from "./essenceProjection.js";
const user=(n:number)=>({role:"user",content:JSON.stringify({chat_id:"c",reply_to:`u${n}`,now:"2026"})+"\nbody",timestamp:n*1000});
const answer=(n:number)=>({role:"assistant",content:[{type:"text",text:`a${n}`}],timestamp:n*1000+100,stopReason:"stop"});
const tool=(n:number)=>[
  {role:"assistant",timestamp:n*1000+30,content:[{type:"toolCall",id:`tool${n}`}]},
  {role:"toolResult",timestamp:n*1000+50,toolCallId:`tool${n}`},
];
const turn=(n:number)=>[user(n),...tool(n),answer(n)];
const proof=(n:number)=>({chatId:"c",messageId:`u${n}`,from:n*1000,to:n*1000+999});
describe("essence projection",()=>{
  it("replaces only journal-covered old completed turns, with all tool pairs intact",()=>{
    const source=[...turn(1),...turn(2),...turn(3),...turn(4),...turn(5),user(6),...tool(6)];
    const out=projectCoveredEssence(source,[proof(1),proof(3),proof(6)]);
    expect(out).toEqual(source.slice(4));
    expect(source).toHaveLength(23);
  });
  it("keeps a turn when either transcript text or time does not match",()=>{
    const source=[...turn(1),...turn(2),...turn(3),...turn(4),user(5)];
    expect(projectCoveredEssence(source,[{...proof(1),messageId:"different"}])).toEqual(source);
    expect(projectCoveredEssence(source,[{...proof(1),to:1050}])).toEqual(source);
    expect(projectCoveredEssence(source,[proof(1),proof(1)])).toEqual(source);
  });
  it("does not remove system deltas or other chat data",()=>{
    const source=[...turn(1),{role:"system",timestamp:1900},...turn(2),...turn(3),...turn(4),user(5)];
    expect(projectCoveredEssence(source,[{...proof(1),chatId:"wrong"}])).toEqual(source);
    expect(projectCoveredEssence(source,[proof(1)])).toEqual(source.slice(4));
  });
  it("keeps a turn with an incomplete or externally referenced tool pair",()=>{
    const rest=[...turn(2),...turn(3),...turn(4),user(5)];
    const orphan=[user(1),tool(1)[0],answer(1),...rest];
    expect(projectCoveredEssence(orphan,[proof(1)])).toEqual(orphan);
    const repeated=[...turn(1),...rest,...tool(1)];
    expect(projectCoveredEssence(repeated,[proof(1)])).toEqual(repeated);
  });
});

describe("pilot tool budget at the Pi request boundary",()=>{
  async function transform(source:any[], n:number, coverage:ReturnType<typeof proof>[]=[]) {
    const session={agent:{transformContext:undefined as any}};
    installContextHygiene(session,{coveredEssence:coverage,historyToolBudget:{chatId:"c",messageId:`u${n}`}});
    return await session.agent.transformContext(source) as any[];
  }
  const ids=(m:any[])=>m.filter(x=>x.role==="toolResult").map(x=>x.toolCallId);
  const callIds=(m:any[])=>m.flatMap(x=>x.role==="assistant"? x.content.filter((x:any)=>x.type==="toolCall").map((x:any)=>x.id):[]);
  it("replaces covered turns, keeps six newest historical pairs, and leaves the full active turn untouched",async()=>{
    const finished=(n:number)=>[user(n),...Array.from({length:4},(_,i)=>tool(n*10+i)).flat(),answer(n)];
    const current=[user(8),...Array.from({length:10},(_,i)=>tool(80+i)).flat()];
    const source=[...turn(1),...finished(2),...finished(3),...finished(4),...finished(5),...finished(6),...finished(7),...current];
    const original=structuredClone(source);
    const out=await transform(source,8,[proof(1)]);
    expect(out).not.toContain(source[0]);
    expect(ids(out)).toEqual([62,63,70,71,72,73,80,81,82,83,84,85,86,87,88,89].map(n=>`tool${n}`));
    expect(callIds(out)).toEqual(ids(out));
    expect(out.slice(-current.length).every((m,i)=>m===current[i])).toBe(true);
    for(const n of [5,6,7]) expect(out).toContainEqual(answer(n));
    expect(source).toEqual(original);
  });
  it("drops older tools without inventing a summary, but keeps uncovered conversational history and system deltas",async()=>{
    const system={role:"system",content:"delta"};
    const incomplete=[user(4),...tool(4),{...answer(4),stopReason:"aborted"}];
    const source=[...turn(1),system,...turn(2),...turn(3),...incomplete,...turn(5),user(6)];
    const out=await transform(source,6,[proof(2)]);
    expect(ids(out)).toEqual(["tool1","tool2","tool3","tool5"]);
    expect(callIds(out)).toEqual(ids(out));
    for(const m of [user(1),answer(1),user(2),answer(2),system,...incomplete.filter(x=>x.role==="user")]) expect(out).toContainEqual(m);
  });
  it("retains complete pairs only and does not split a signed multi-call assistant frame",async()=>{
    const a=tool(101), b=tool(102), c=tool(103);
    const signed={...a[0],content:[{type:"text",text:"visible"},{type:"thinking",thinkingSignature:"sig"},...[a,b,c].map(x=>(x[0] as any).content[0])]};
    const source=[user(1),signed,a[1],b[1],c[1],answer(1),user(2),
      ...Array.from({length:5},(_,i)=>tool(200+i)).flat(),tool(299)[0],answer(2),user(3)];
    const out=await transform(source,3);
    expect(ids(out)).toEqual([200,201,202,203,204].map(n=>`tool${n}`));
    expect(callIds(out)).toEqual(ids(out));
    expect(out.find(m=>m.content?.[0]?.text==="visible")?.content).toEqual([{type:"text",text:"visible"}]);
  });
  it("does not mistake the previous turn for the current one and keeps cross-boundary dependencies valid",async()=>{
    const source=[...turn(1),user(2),tool(2)[0],user(3),tool(2)[1]];
    expect(await transform(source,4)).toEqual(source);
    expect(await transform(source,3)).toEqual(source);
  });
});
