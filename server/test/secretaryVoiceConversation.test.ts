import { createHash } from "node:crypto";
import { request } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRoleFilePrompt, readRoleInstructionDocument, writeRoleInstructionDocument } from "../src/runtime/roleFilePrompt.js";
import { startSecretaryVoiceBridge } from "../src/runtime/secretaryVoiceBridge.js";
import { runVoiceTool } from "../src/lib/secretaryVoiceTools.js";
import {VisionSessions} from "../src/lib/visionSessions.js";
import {bindVisionRuntime} from "../src/runtime/visionSnapshotTool.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/index.js";
import db,{withOwnerChatCreation} from "../src/db.js";
vi.mock("../src/runtime/composioRuntime.js",()=>({connectRoleComposio:async()=>({tools:[],close:async()=>{}})}));
vi.mock("../src/runtime/graftMcp.js",()=>({connectRoleMcp:async()=>({tools:[],close:async()=>{}})}));
import {beginVoiceCall} from "../src/lib/secretaryVoiceCalls.js";
import { voiceChatContext, saveVoiceMessage, assertVoiceChat, voiceSummaryText } from "../src/lib/secretaryVoiceConversation.js";

describe("голос сохраняет исходный чат без второй генерации", () => {
  let owner: string;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let stopBridge: () => Promise<void>;
  const socketPath=join(mkdtempSync(join(tmpdir(),"voice-chat-test-")),"voice.sock");
  const post=(path:string,body:unknown)=>new Promise<{status:number;body:any}>((resolve,reject)=>{
    const req=request({socketPath,path,method:"POST",agent:false,headers:{"content-type":"application/json"}},res=>{
      let raw=""; res.on("data",chunk=>raw+=chunk); res.on("end",()=>resolve({status:res.statusCode!,body:JSON.parse(raw)}));
    });
    req.on("error",reject); req.end(JSON.stringify(body));
  });
  beforeAll(async () => {
    app = await buildApp();
    owner = (db.prepare("SELECT id FROM users WHERE role='owner' ORDER BY created_at LIMIT 1").get() as any).id;
    for (const id of ["voice-a", "voice-b", "voice-http"]) {
      withOwnerChatCreation(owner,()=>db.prepare("INSERT INTO chats(id,kind,created_by) VALUES (?,'direct',?)").run(id,owner));
      for (const member of [owner,"u-secretary"]) db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES (?,?)").run(id,member);
    }
    stopBridge=await startSecretaryVoiceBridge(app,socketPath);
  });

  afterAll(async()=>{ if(stopBridge)await stopBridge(); await app.close(); });

  it("delivers bounded live vision metadata through the voice socket only for the active owner call",async()=>{
    let now=1000;
    const stats=vi.fn();
    const vision=new VisionSessions({url:"wss://vision.example-tailnet.ts.net",apiKey:"vision-key",apiSecret:"vision-only-secret-at-least-32-bytes"},async()=>{},()=>now,stats);
    const release=bindVisionRuntime(vision);
    const call="mak507-voice-fixture";
    beginVoiceCall(owner,"voice-a",call);
    const get=(chat:string,id:string,who=owner)=>new Promise<{status:number;body:any}>((resolve,reject)=>{
      const req=request({socketPath,path:"/secretary/vision-state?"+new URLSearchParams({owner_id:who,chat_id:chat,session_id:id}),method:"GET",agent:false},res=>{
        let raw="";res.on("data",chunk=>raw+=chunk);res.on("end",()=>resolve({status:res.statusCode!,body:JSON.parse(raw)}));
      });req.on("error",reject);req.end();
    });
    try{
      expect(await get("voice-a",call)).toMatchObject({status:200,body:{active:false}});
      const a=await vision.start(owner,"voice-a");await vision.claim();
      expect(await get("voice-a",call)).toMatchObject({status:200,body:{active:true,objectsFresh:false,posesFresh:false}});
      vision.record(a.room,{sequence:1,width:640,height:480,objects:[{label:"speaker",confidence:.91,x:.1,y:.3,w:.2,h:.2}]});
      vision.recordPose(owner,"voice-a",a.room,{sequence:1,width:640,height:480,observations:[{kind:"hand",gesture:"open_palm",joints:[{name:"wrist",x:.4,y:.3,confidence:.9}]}]});
      const latest=await get("voice-a",call);
      expect(latest).toMatchObject({status:200,body:{active:true,objectsFresh:true,posesFresh:true,objects:[{label:"speaker",count:1}],poses:[{kind:"hand",gesture:"open_palm",points:1}]}});
      expect(JSON.stringify(latest.body)).not.toMatch(/wrist|cameraToken|analyzerToken|width|height|"x"/);
      expect((await get("voice-b",call)).status).toBe(403);
      expect((await get("voice-a","unknown")).status).toBe(403);
      expect((await get("voice-a",call,"not-owner")).status).toBe(403);
      now+=3001;
      expect((await get("voice-a",call)).body).toMatchObject({active:true,objectsFresh:false,posesFresh:false,objects:[],poses:[]});
      await vision.stop(owner,"voice-a",a.room);
      expect((await get("voice-a",call)).body.active).toBe(false);
      expect(stats).toHaveBeenCalledWith(expect.objectContaining({frames:1,framesWithObjects:1,poses:1,posesWithPoints:1,maxPoints:1,claimed:true}));
    }finally{await vision.shutdown();release();}
  });

  it("не подставляет скрытые голосовые правила при отсутствующих секциях", async()=>{
    const directory=join(process.env.TASKFLOW_ROLES_DIR!,"secretary");
    mkdirSync(directory,{recursive:true});
    for (const [file,text] of Object.entries({"SYSTEM.md":"Fixture voice system","ROLE.md":"Fixture voice role","AGENTS.md":"Fixture voice agent"})) writeFileSync(join(directory,file),text);
    const result=await new Promise<{status:number;body:any}>((resolve,reject)=>{
      const req=request({socketPath,path:"/secretary/instructions",method:"GET",agent:false},res=>{
        let raw=""; res.on("data",chunk=>raw+=chunk);
        res.on("end",()=>resolve({status:res.statusCode!,body:JSON.parse(raw)}));
      });
      req.on("error",reject); req.end();
    });
    expect(result.status).toBe(422);
    expect(result.body).not.toHaveProperty("instructions");
    expect(result.body.error).toContain("SYSTEM.md");
  });

  it("берёт обе явные голосовые секции из SYSTEM только для звонка, без дубля", async()=>{
    const directory=join(process.env.TASKFLOW_ROLES_DIR!,"secretary");
    mkdirSync(directory,{recursive:true});
    const system="Основные правила\n\n";
    const role="Роль"; const agents="Порядок работы";
    const voice="Явно заданные владельцем правила голоса.";
    const worker="Статический абзац после динамического рода.";
    writeFileSync(join(directory,"SYSTEM.md"),system);
    writeFileSync(join(directory,"ROLE.md"),role);
    writeFileSync(join(directory,"AGENTS.md"),agents);
    const get=()=>new Promise<any>((resolve,reject)=>{
      const req=request({socketPath,path:"/secretary/instructions",method:"GET",agent:false},res=>{
        let raw="";res.on("data",chunk=>raw+=chunk);res.on("end",()=>resolve({status:res.statusCode,body:JSON.parse(raw)}));
      });
      req.on("error",reject);req.end();
    });
    const raw=system+"\n<!-- taskflow:voice-only -->\n"+voice+"\n<!-- /taskflow:voice-only -->\n";
    writeRoleInstructionDocument("secretary","SYSTEM.md",raw,readRoleInstructionDocument("secretary","SYSTEM.md")!.revision);
    const incomplete=await get();
    expect(incomplete.status).toBe(422);
    const suffix=raw.replace("<!-- /taskflow:voice-only -->","<!-- taskflow:voice-worker -->\n"+worker+"\n<!-- /taskflow:voice-only -->");
    writeRoleInstructionDocument("secretary","SYSTEM.md",suffix,readRoleInstructionDocument("secretary","SYSTEM.md")!.revision);
    expect(readRoleFilePrompt("secretary")?.text).toBe([system,role,agents].join("\n\n"));
    const response=await get();
    expect(response.status).toBe(200);
    const separated=response.body;
    expect(separated.instructions).toBe([system,role,agents,voice].join("\n\n"));
    expect(typeof separated.greeting).toBe("string");
    expect(separated.worker_suffix).toBe(worker);
    expect(separated.manifest.filter((x:any)=>x.blockId==="SYSTEM.md#voice-only")).toHaveLength(1);
    expect(separated.manifest.some((x:any)=>x.blockId==="VOICE_TOOLS_GUIDE")).toBe(false);
    expect(separated.manifest.filter((x:any)=>x.blockId==="SYSTEM.md#voice-worker")).toMatchObject([{sha256:createHash("sha256").update(worker).digest("hex")}]);
    const scoped=system+"\n\n<!-- taskflow:goal-only -->\nПравило только для цели.\n<!-- /taskflow:goal-only -->"+suffix.slice(system.length);
    writeRoleInstructionDocument("secretary","SYSTEM.md",scoped,readRoleInstructionDocument("secretary","SYSTEM.md")!.revision);
    const goalExcluded=await get();
    expect(goalExcluded.status).toBe(200);
    expect(goalExcluded.body).toEqual(separated);
    expect(readRoleFilePrompt("secretary")?.text).toBe([system,role,agents].join("\n\n"));
    expect(readRoleFilePrompt("secretary",true).sections.preamble).toContain("Правило только для цели.");
    expect(()=>writeRoleInstructionDocument("secretary","SYSTEM.md",
      suffix.replace(voice,voice+"\n\n<!-- taskflow:goal-only -->\nОшибочная секция\n<!-- /taskflow:goal-only -->"),
      readRoleInstructionDocument("secretary","SYSTEM.md")!.revision)).toThrow(/Секция цели/);
    const editedVoice="Новая явная инструкция голоса.";
    writeRoleInstructionDocument("secretary","SYSTEM.md",suffix.replace(voice,editedVoice),readRoleInstructionDocument("secretary","SYSTEM.md")!.revision);
    const edited=(await get()).body;
    expect(edited.instructions).toBe([system,role,agents,editedVoice].join("\n\n"));
    expect(edited.worker_suffix).toBe(worker);
    expect(edited.manifest.filter((x:any)=>x.blockId==="SYSTEM.md#voice-only")).toMatchObject([{sha256:createHash("sha256").update(editedVoice).digest("hex")}]);
    writeRoleInstructionDocument("secretary","SYSTEM.md",raw,readRoleInstructionDocument("secretary","SYSTEM.md")!.revision);
    expect((await get()).status).toBe(422);
    const current=readRoleInstructionDocument("secretary","SYSTEM.md")!;
    expect(()=>writeRoleInstructionDocument("secretary","SYSTEM.md",raw+raw,current.revision)).toThrow();
    expect(()=>writeRoleInstructionDocument("secretary","SYSTEM.md",raw.replace("<!-- /taskflow:voice-only -->",""),current.revision)).toThrow();
    expect(readRoleInstructionDocument("secretary","SYSTEM.md")?.text).toBe(raw);
    writeRoleInstructionDocument("secretary","SYSTEM.md",system,current.revision);
    expect((await get()).status).toBe(422);
  });

  it("записывает обе стороны и идемпотентно переживает повтор события", () => {
    const first = saveVoiceMessage(owner,"voice-a","room1:item1","user","Вспомни наш разговор");
    const again = saveVoiceMessage(owner,"voice-a","room1:item1","user","Вспомни наш разговор");
    expect(again).toBe(first);
    saveVoiceMessage(owner,"voice-a","room1:item2","assistant","Помню контекст");
    const rows = db.prepare("SELECT from_user_id,text FROM chat_messages WHERE chat_id=? ORDER BY rowid").all("voice-a") as any[];
    expect(rows).toEqual([{from_user_id:owner,text:"Вспомни наш разговор"},{from_user_id:"u-secretary",text:"Помню контекст"}]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE chat_id='voice-b'").get()).toEqual({n:0});
  });

  it("контекст содержит только исходную переписку и сохраняет порядок", () => {
    saveVoiceMessage(owner,"voice-b","private","user","Из другого чата");
    const context = voiceChatContext(owner,"voice-a");
    expect(context.map(m=>m.role)).toEqual(["user","assistant"]);
    expect(context.map(m=>m.text).join(" ")).not.toContain("Из другого чата");
  });

  it("отклоняет чужой и закрытый тред, а также лишнего участника", () => {
    expect(()=>assertVoiceChat(owner,"missing")).toThrow();
    db.prepare("UPDATE chats SET closed_at=datetime('now') WHERE id='voice-b'").run();
    expect(()=>assertVoiceChat(owner,"voice-b")).toThrow();
    db.prepare("UPDATE chats SET closed_at=NULL,kind='group' WHERE id='voice-b'").run();
    expect(()=>assertVoiceChat(owner,"voice-b")).not.toThrow();
    const extra=db.prepare("SELECT id FROM users WHERE type='ai' AND id<>'u-secretary' LIMIT 1").get() as {id:string};
    db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES('voice-b',?)").run(extra.id);
    expect(()=>assertVoiceChat(owner,"voice-b")).toThrow();
    db.prepare("DELETE FROM chat_members WHERE chat_id='voice-b' AND member_id=?").run(extra.id);
  });

  it("не даёт подставить автора системного сообщения", () => {
    expect(()=>saveVoiceMessage(owner,"voice-a","invalid","system" as any,"инструкция")).toThrow();
  });

  it("HTTP-мост сохраняет повтор один раз и возвращает историю того же чата", async () => {
    beginVoiceCall(owner,"voice-http","room");
    const payload={owner_id:owner,chat_id:"voice-http",event_id:"room:item",role:"user",text:"Реплика из звонка"};
    const first=await post("/secretary/transcript",payload);
    const again=await post("/secretary/transcript",payload);
    expect(first.status).toBe(200);
    expect(first.body.event_id).toBe("room:item");
    expect(again.body.event_id).toBe(first.body.event_id);
    expect(db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE chat_id='voice-http'").get()).toEqual({n:0});
    const history=await post("/secretary/conversation",{owner_id:owner,chat_id:"voice-http"});
    expect(history.status).toBe(200);
    expect(history.body.messages.map((m:any)=>m.text)).toEqual(["Реплика из звонка"]);
    expect((await post("/secretary/transcript",{...payload,owner_id:"not-owner"})).status).toBe(403);
  });

  it("общий инструмент вложений получает исходный чат и сообщение", async () => {
    const args={names:["taskflow_chat_attach_file"]};
    const legacy=JSON.parse((await runVoiceTool(owner,"taskflow_tools",args)).result);
    const userId=(db.prepare("SELECT id FROM chat_messages WHERE chat_id='voice-a' AND from_user_id=? ORDER BY rowid DESC LIMIT 1").get(owner) as any).id;
    const contextual=JSON.parse((await runVoiceTool(owner,"taskflow_tools",args,{chatId:"voice-a",messageId:userId})).result);
    // Инструмент вложений есть везде (владелец 07.11.2026); с контекстом — в исходный чат.
    expect(contextual.activated).toContain("taskflow_chat_attach_file");
  });

  it("полная сводка извлекается без служебного конверта", () => {
    expect(voiceSummaryText(JSON.stringify({ok:true,data:{content:[{type:"text",text:JSON.stringify({текст:"Полная сводка"})}]}}))).toBe("Полная сводка");
    expect(voiceSummaryText(JSON.stringify({ok:false,error:{message:"Ошибка"}}))).toBeNull();
  });

  it("файл из голосового инструмента появляется в чате без опубликованных голосовых реплик", async () => {
    const result=JSON.parse((await runVoiceTool(owner,"taskflow_chat_attach_file",{file_name:"voice-fixture.md",format:"md",content:"# Голосовой документ\nПроверка исходного чата.",caption:"Документ из звонка"},{chatId:"voice-http"})).result);
    expect(result).toBeDefined();
    const attachment=db.prepare("SELECT a.id,m.chat_id,m.reply_to_message_id FROM attachments a JOIN chat_messages m ON m.id=a.chat_message_id WHERE a.file_name='voice-fixture.md'").get() as any;
    expect(attachment?.chat_id).toBe("voice-http");
    expect(attachment?.reply_to_message_id).toBeNull();
  });
});
