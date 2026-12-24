import {afterAll,beforeAll,describe,expect,it,vi} from "vitest";
import {mkdtempSync,mkdirSync,writeFileSync,symlinkSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {buildApp} from "../src/index.js";
import db,{withOwnerChatCreation} from "../src/db.js";
import {openChatSession,markChatContextCompacted,closeChatSession} from "../src/runtime/chatContextUsage.js";
import {__setTokenThresholdForTests} from "../src/runtime/tokenCompaction.js";
import {saveToolResult,artifactMeta} from "../src/runtime/toolResultArtifact.js";
import {setSetting} from "../src/lib/serverSettings.js";
vi.mock("../src/runtime/roleWorkspace.js",async(importOriginal)=>{const actual=await importOriginal<any>();return {...actual,liveServerRepo:()=>process.env.TEST_THREAD_LIVE_REPO??actual.liveServerRepo()};});
vi.mock("../src/runtime/composioRuntime.js",()=>({connectRoleComposio:async()=>({tools:[],close:async()=>{}})}));
vi.mock("../src/runtime/graftMcp.js",()=>({connectRoleMcp:async()=>({tools:[],close:async()=>{}})}));
describe("thread menu live routes",()=>{
 let app:Awaited<ReturnType<typeof buildApp>>,owner:string,headers:{authorization:string};
 const root=mkdtempSync(join(tmpdir(),"thread-root-"));
 const outside=mkdtempSync(join(tmpdir(),"thread-out-"));
 beforeAll(async()=>{
  process.env.TASKFLOW_TOOL_RESULTS_DIR=join(root,"outputs");process.env.TASKFLOW_PROJECTS_ROOT=root;mkdirSync(join(root,"demo"));mkdirSync(join(root,"demo","notes"));
  writeFileSync(join(root,"demo","notes","report.txt"),"visible");writeFileSync(join(root,"demo",".env"),"private");
  writeFileSync(join(outside,"private.txt"),"private");symlinkSync(outside,join(root,"demo","escape"));
  app=await buildApp();owner=(db.prepare("SELECT id FROM users WHERE role='owner' LIMIT 1").get() as any).id;
  headers={authorization:"Bearer "+app.jwt.sign({id:owner})};
  db.prepare("INSERT OR IGNORE INTO users(id,name,role,type,role_key,is_system_bot) VALUES ('role_researcher','Peer','agent','ai','researcher',1)").run();
  for(const id of ['audit-parent','audit-child','audit-unrelated']){
   withOwnerChatCreation(owner,()=>db.prepare("INSERT INTO chats(id,kind,created_by,workspace) VALUES (?,'direct',?,'demo')").run(id,owner));
   for(const member of [owner,id==='audit-child'?'role_researcher':'u-secretary'])db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES (?,?)").run(id,member);
  }
  db.prepare("INSERT INTO chat_messages(id,from_user_id,chat_id,text,channel,steps) VALUES (?,'u-secretary',?,'question','chat',?)").run('audit-call','audit-parent',JSON.stringify({coordination:{question_id:'audit-q',recipient_id:'role_researcher',child_chat_id:'audit-child',recipient_name:'Peer'}}));
  db.prepare("INSERT INTO chat_messages(id,from_user_id,chat_id,text,channel,steps) VALUES (?,'u-secretary',?,'question','chat',?)").run('audit-in','audit-child',JSON.stringify({coordination_origin:{chat_id:'audit-parent',message_id:'audit-call',requester_id:'u-secretary'}}));
 });
 afterAll(async()=>{__setTokenThresholdForTests(null);await app.close();rmSync(root,{recursive:true,force:true});rmSync(outside,{recursive:true,force:true});});
 const get=(chat:string,path='thread-resources',auth=headers)=>app.inject({method:'GET',url:'/api/threads/'+chat+'/'+path,headers:auth});
 it('lists workspace root and returns usable absolute child paths',async()=>{
  const res=await get('audit-parent','files');expect(res.statusCode).toBe(200);
  expect(res.json().path).toBe(join(root,'demo'));expect(res.json().parent).toBeNull();
  expect(res.json().entries.map((e:any)=>e.name)).toEqual(['notes']);
  const sub=await get('audit-parent','files?path='+encodeURIComponent(join(root,'demo','notes')));
  expect(sub.statusCode).toBe(200);expect(sub.json().entries[0].path).toBe(join(root,'demo','notes','report.txt'));
 });
 it('rejects symlink escape, traversal and hidden secrets',async()=>{
  for(const path of ['escape','escape/private.txt','../','.env']){
   const res=await get('audit-parent','files?path='+encodeURIComponent(path));expect([400,403,404]).toContain(res.statusCode);expect(res.body).not.toContain('private');
  }
 });
 it('uses actual outgoing recipient and incoming origin; does not use memberships',async()=>{
  const out=(await get('audit-parent')).json().colleagues;
  expect(out).toEqual([expect.objectContaining({roleID:'role_researcher',direction:'outgoing',count:1})]);
  expect((await get('audit-child')).json().colleagues).toEqual([expect.objectContaining({roleID:'u-secretary',direction:'incoming',count:1})]);
  expect((await get('audit-unrelated')).json().colleagues).toEqual([]);
 });
 it('shows archived role calls in parent history only to authorized readers',async()=>{
  db.prepare("UPDATE chats SET parent_chat_id='audit-parent',call_role_id='role_researcher',call_state='done',archived_at=CURRENT_TIMESTAMP WHERE id='audit-child'").run();
  const expected=expect.objectContaining({chatID:'audit-child',kind:'background',state:'done'});
  expect((await get('audit-parent')).json().subagents).toContainEqual(expected);
  const member={authorization:'Bearer '+app.jwt.sign({id:'u-secretary'})};
  const restricted=await get('audit-parent','thread-resources',member);
  expect(restricted.statusCode).toBe(200);
  expect(restricted.json().subagents).not.toContainEqual(expected);
  expect((await get('audit-unrelated')).json().subagents).toEqual([]);
 });
 it('rejects unrelated authenticated participant and anonymous request',async()=>{
  expect((await get('audit-parent','thread-resources',{authorization:'Bearer '+app.jwt.sign({id:'role_researcher'})})).statusCode).toBe(403);
  expect((await get('audit-parent','thread-resources',{} as any)).statusCode).toBe(401);
 });
 it('exposes actual configured compaction budget and invalidates old token counts',async()=>{
  __setTokenThresholdForTests({enabled:true});
  // Registry types retain literal defaults; runtime metadata permits numeric settings.
  const writeNumericSetting=setSetting as unknown as (key:string,value:number,actor:string)=>void;
  writeNumericSetting('context_high_pct',70,owner);writeNumericSetting('context_low_pct',40,owner);
  let tokens:number|null=10000;
  const session={systemPrompt:'instructions',state:{messages:[]},getActiveToolNames:()=>[],getAllTools:()=>[],getContextUsage:()=>({tokens,contextWindow:100000})};
  openChatSession({chatId:'audit-parent',roleId:'u-secretary',session,sessionId:'live',provider:'fixture',model:'fixture'});
  const before=await get('audit-parent','thread-resources?role_id=u-secretary');expect(before.json().context.compaction).toMatchObject({status:'confirmed',highTokens:70000,lowTokens:40000});
  tokens=null;markChatContextCompacted('audit-parent','u-secretary');
  const after=(await get('audit-parent','thread-resources?role_id=u-secretary')).json();expect(after.context.status).toBe('after_compaction');expect(after.context.tokens).toBeNull();
 });
 it('reports the SDK threshold and preserves it when a turn closes',async()=>{
  __setTokenThresholdForTests({enabled:false});
  const active=(await get('audit-parent','thread-resources?role_id=u-secretary')).json();
  expect(active.context.compaction).toMatchObject({status:'confirmed',mode:'pi',highTokens:95904,lowTokens:null,keepRecentTokens:16000,messageLimit:50});
  closeChatSession('audit-parent','u-secretary');
  expect((await get('audit-parent','thread-resources?role_id=u-secretary')).json().context.compaction).toEqual(active.context.compaction);
  expect((await get('audit-parent','thread-resources?role_id=role_researcher')).statusCode).toBe(404);
 });
 it('does not follow a visible alias to a hidden directory',async()=>{
  mkdirSync(join(root,'demo','.secrets'));writeFileSync(join(root,'demo','.secrets','key.txt'),'hidden');
  symlinkSync(join(root,'demo','.secrets'),join(root,'demo','alias'));
  const res=await get('audit-parent','files?path=alias');expect([400,403,404]).toContain(res.statusCode);
  expect((await get('audit-parent','files')).json().entries.some((e:any)=>e.name==='alias')).toBe(false);
 });
 it('reads the existing chat worktree and never creates one from GET',async()=>{
  const previous=process.env.TASKFLOW_ROLE_WORKTREES;
  process.env.TASKFLOW_ROLE_WORKTREES=join(root,'copies');process.env.TEST_THREAD_LIVE_REPO=join(root,'demo');
  const copy=join(root,'copies','chat-audit-parent');mkdirSync(copy,{recursive:true});writeFileSync(join(copy,'.git'),'fixture');writeFileSync(join(copy,'work.txt'),'working copy');
  try{
   const res=await get('audit-parent','files');expect(res.statusCode).toBe(200);expect(res.json().path).toBe(copy);
   expect(res.json().entries.map((e:any)=>e.name)).toEqual(['work.txt']);
   expect((await get('audit-unrelated','files')).statusCode).toBe(409);
  }finally{process.env.TASKFLOW_ROLE_WORKTREES=previous;delete process.env.TEST_THREAD_LIVE_REPO;}
 });
 it('excludes technical tool results without deleting the original storage',async()=>{
  const own=saveToolResult({text:'own full output',tool:'fixture',scope:{chatId:'audit-parent'}});
  const other=saveToolResult({text:'foreign full output',tool:'fixture',scope:{chatId:'audit-unrelated'}});
  db.prepare("INSERT INTO chat_messages(id,from_user_id,chat_id,text,channel) VALUES ('output-refs','u-secretary','audit-parent',?,'chat')").run('артефакт '+own.id+' артефакт '+other.id);
  const result=(await get('audit-parent')).json().artifacts;
  expect(result.some((a:any)=>a.id===own.id)).toBe(false);
  expect(artifactMeta(own.id)).toBeTruthy();
  expect(result.some((a:any)=>a.id===other.id)).toBe(false);
 });

 it('lists explicitly rendered HTML, not technical command panels; reads only a visible thread artifact',async()=>{
  const text='```html\n<html><title>Отчёт</title>Готово</html>\n```\n```command-panel\n{"command":"echo noop","label":"run"}\n```';
  db.prepare("INSERT INTO chat_messages(id,from_user_id,chat_id,text,channel) VALUES ('html-ref','u-secretary','audit-parent',?,'chat')").run(text);
  const items=(await get('audit-parent')).json().artifacts.filter((a:any)=>a.kind==='html_artifact');
  expect(items).toHaveLength(1);
  expect(items[0].title).toBe('Отчёт');
  expect((await get('audit-parent','artifacts/'+items[0].id+'/content')).json().content).toContain('Готово');
  expect((await get('audit-unrelated','artifacts/'+items[0].id+'/content')).statusCode).toBe(404);
  expect((await get('audit-parent','artifacts/'+items[0].id+'/content',{authorization:'Bearer '+app.jwt.sign({id:'role_researcher'})})).statusCode).toBe(403);
 });

 it('retains user-attached HTML and Markdown files as attachments',async()=>{
  for(const [id,name,mime] of [['user-html','report.html','text/html'],['user-md','guide.md','text/markdown']]){
   db.prepare("INSERT INTO attachments(id,user_id,file_name,mime,size,stored_name,chat_message_id) VALUES (?,?,?,?,?,?,?)").run(id,owner,name,mime,42,id,'audit-call');
  }
  const result=(await get('audit-parent')).json();
  expect(result.attachments).toEqual(expect.arrayContaining([
   expect.objectContaining({id:'user-html',name:'report.html',mime:'text/html'}),
   expect.objectContaining({id:'user-md',name:'guide.md',mime:'text/markdown'})
  ]));
 });

});
