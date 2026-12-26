import {ScopeVerifier,extensionSupported,protectedScopePath,validScopePath,scopeSnapshotHash,scopeEntryHash,createScopeProposal,verifySelectiveWithoutGrant,verifyWithoutConfirmation,
 type ScopeContext,type TreeSnapshot,type SnapshotEntry,type FileRule,type Candidate,type ApprovedScope,type ExtensionJudge} from "./changeScopePolicy.js";

type BaseContext=Omit<ScopeContext,"baseRevision">;
type Snapshot={revision:string;files:unknown[]};
const plain=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
function decode(raw:unknown):{revision:string;tree:TreeSnapshot}{
 if(!plain(raw)||typeof raw.revision!=="string"||!raw.revision||raw.revision.length>200||!Array.isArray(raw.files)||raw.files.length>250)
  throw Error("Нет точного исходного снимка удалённой папки.");
 const tree=new Map<string,SnapshotEntry>();let bytes=0;
 for(const entry of raw.files){
  if(!Array.isArray(entry)||entry.length!==2||typeof entry[0]!=="string"||!plain(entry[1]))throw Error("Некорректный снимок.");
  const p=validScopePath(entry[0]),e=entry[1];
  if(tree.has(p)||protectedScopePath(p)||typeof e.text!=="string"||e.text.includes("\0")||!Number.isSafeInteger(e.mode)||Number(e.mode)<0||Number(e.mode)>0o777)
   throw Error("Защищённый, двоичный или повреждённый файл: "+p);
  bytes+=Buffer.byteLength(e.text);if(bytes>512*1024)throw Error("Снимок пакета слишком велик; выбери более точные файлы.");
  tree.set(p,{text:e.text,mode:Number(e.mode)});
 }
 scopeSnapshotHash(tree);
 return {revision:raw.revision,tree};
}
function rulesOf(value:unknown):FileRule[]{
 if(!Array.isArray(value)||!value.length||value.length>50)throw Error("Укажи 1–50 файлов для одного согласования.");
 return value.map(rule=>{
  if(!plain(rule)||typeof rule.path!=="string"||!["modify","create","delete"].includes(String(rule.type)))throw Error("Некорректное правило.");
  const file:FileRule={path:validScopePath(rule.path),type:rule.type as FileRule["type"]};
  if(rule.ranges!==undefined){
   if(!Array.isArray(rule.ranges))throw Error("Некорректные диапазоны.");
   file.ranges=rule.ranges.map(r=>{if(!plain(r)||!Number.isInteger(r.start)||!Number.isInteger(r.end))throw Error("Некорректный диапазон.");return {start:Number(r.start),end:Number(r.end)};});
  }
  return file;
 });
}
function freePath(ctx:ScopeContext,p:string){
 // Only the authenticated worker may attest that filesystem ancestry has
 // no Git/app markers. The server independently narrows the ordinary-doc type.
 return ctx.baseRevision.startsWith("directory:")&&!protectedScopePath(p)&&
  !ctx.root.split("/").some(part=>/^(?:etc|usr|var|opt|srv|boot|sys|lib|root|Проекты|projects|src|server|app|config|deploy|systemd|node_modules)$/i.test(part)||part.startsWith("."))&&
  !p.split("/").some(part=>part.startsWith(".")||/^(?:agents?|role|system|claude|skill|instructions?|requirements|design|makefile|dockerfile)(?:[._-]|$)/i.test(part))&&
  /\.(?:md|txt|rst|csv|tsv|rtf)$/i.test(p);
}
export type RemoteScopeBridge={
 confirmed:()=>boolean;
 ask:(context:ScopeContext,goal:string,rules:FileRule[],snapshot:TreeSnapshot,related:boolean,signal:AbortSignal)=>Promise<ApprovedScope>;
 grant:(context:ScopeContext)=>ApprovedScope;
 judge:ExtensionJudge;
 askExtension?:(grant:ApprovedScope,changes:readonly Candidate[],signal:AbortSignal)=>Promise<boolean>;
};
export function createRemoteScopeVerifier(binding:BaseContext,bridge:RemoteScopeBridge){
 const verifier=new ScopeVerifier(bridge.judge);let original:{context:ScopeContext;tree:TreeSnapshot}|undefined;
 let closed=false;
 const refusedExtensions=new Set<string>();
 const context=(revision:string):ScopeContext=>({...binding,baseRevision:revision});
 return {
  async execute(args:Record<string,unknown>,signal:AbortSignal){
   signal.throwIfAborted();if(closed)throw Error("Пакет уже завершён.");
   if(args.action==="propose"){
    if(!bridge.confirmed())return {status:"confirmation_disabled"};
    const snap=decode(args.base),ctx=context(snap.revision),rules=rulesOf(args.files);
    const goal=typeof args.goal==="string"?args.goal:"";
    createScopeProposal(ctx,goal,rules,snap.tree,args.related!==false);
    if(original&&scopeSnapshotHash(original.tree)!==scopeSnapshotHash(snap.tree))throw Error("Исходный снимок пакета изменён.");
    const grant=await bridge.ask(ctx,goal,rules,snap.tree,args.related!==false,signal);
    signal.throwIfAborted();
    if(grant.proposal.baseline!==scopeSnapshotHash(snap.tree)||JSON.stringify(grant.proposal.context)!==JSON.stringify(ctx))throw Error("Согласование другой области.");
    original={context:ctx,tree:snap.tree};
    return {status:"approved",scope:grant.proposal.id};
   }
   if(args.action==="apply"){
    const base=decode(args.base),stage=decode(args.stage),live=decode(args.live),ctx=context(base.revision);
    if(stage.revision!==base.revision||live.revision!==base.revision)throw Error("Ревизия изменилась.");
    if(original&&(JSON.stringify(ctx)!==JSON.stringify(original.context)||[...original.tree].some(([path,entry])=>scopeEntryHash(entry)!==scopeEntryHash(base.tree.get(path)))))
     throw Error("Пакет не соответствует исходному согласованию.");
    const actualBase=base.tree;
    const free=new Set(Array.isArray(args.freePaths)?args.freePaths.filter((p):p is string=>typeof p==="string"&&freePath(ctx,p)):[]);
    const confirmed=bridge.confirmed();let grant:ApprovedScope|undefined;
    if(confirmed)try{grant=bridge.grant(ctx);}catch{/* exact verifier rejects protected changes */}
    const reason=typeof args.reason==="string"?args.reason:"";
    let verdict=!confirmed?await verifyWithoutConfirmation(actualBase,stage.tree,live.tree):
      grant?await verifier.verify(grant,ctx,actualBase,stage.tree,live.tree,reason,Date.now(),free,original?.tree??actualBase):await verifySelectiveWithoutGrant(actualBase,stage.tree,live.tree,free);
    if(confirmed&&grant?.proposal.related&&!verdict.allowed&&bridge.askExtension){
     const blocked=verdict.changes.filter(c=>c.decision!=="approved"&&c.decision!=="related");
     if(blocked.length&&blocked.length<=50&&blocked.every(c=>c.decision==="owner"&&extensionSupported(c))){
      const key=grant.proposal.id+":"+blocked.map(c=>c.id).sort().join(":");
      if(!refusedExtensions.has(key)){
       const allowed=await bridge.askExtension(grant,blocked,signal);
       signal.throwIfAborted();
       if(allowed&&bridge.confirmed()){
        const current=bridge.grant(ctx);
        if(current.proposal.id!==grant.proposal.id)throw Error("Пакет изменился после согласования.");
        verifier.recordOwnerExtension(current,blocked);
        verdict=await verifier.verify(current,ctx,actualBase,stage.tree,live.tree,reason,Date.now(),free,original?.tree??actualBase);
       }else refusedExtensions.add(key);
      }
     }
    }
    signal.throwIfAborted();
    if(bridge.confirmed()!==confirmed)throw Error("Режим подтверждения изменился; повтори проверку.");
    if(confirmed&&grant)bridge.grant(ctx); // revoke after asynchronous review must fail
    if(verdict.allowed)closed=true;
    return {status:verdict.allowed?"verified":"rejected",baseHash:scopeSnapshotHash(actualBase),stageHash:scopeSnapshotHash(stage.tree),
      changes:verdict.changes.map(({patch,...change})=>change)};
   }
   if(args.action==="cancel"){closed=true;return {status:"cancelled"};}
   throw Error("Неизвестное действие пакета.");
  }
 };
}
