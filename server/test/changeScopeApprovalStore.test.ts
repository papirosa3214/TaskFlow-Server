import {expect,it} from "vitest";
import db from "../src/db.js";
import {migrate} from "../src/db.js";
import {runMigrations} from "../src/migrations.js";
import {requestScopeApproval,approvedScopeFor,revokeScope} from "../src/runtime/changeScopeApprovalStore.js";
import {answerQuestionRow,questionsOfChat} from "../src/lib/chatQuestions.js";

it("один пакет сохраняется в обычных вопросах, подтверждённое решение доступно после возобновления и отзывается",()=>{
 migrate();runMigrations();
 const chatId="chat-secretary",roleId="u-secretary",requestId="scope-fixture-owner-request";
 // seed routine normally makes this personal room and its owner.
 db.prepare("INSERT OR IGNORE INTO chat_messages(id,from_user_id,channel,chat_id,text) VALUES(?, 'u1','chat',?,?)").run(requestId,chatId,"Исправь экран");
 const ctx={chatId,roleId,requestId,machineId:"server-110",root:"/projects/app",baseRevision:"base"};
 const base=new Map([["src/a.ts",{text:"first\nold\nlast\n",mode:0o644}]]);
 const rules=[{path:"src/a.ts",type:"modify" as const,ranges:[{start:2,end:2}]}];
 const a=requestScopeApproval(ctx,"Исправь экран",rules,base,true),b=requestScopeApproval(ctx,"Исправь экран",rules,base,true);
 expect(b.question?.id).toBe(a.question?.id);expect(questionsOfChat(chatId).filter(q=>q.id===a.question?.id)).toHaveLength(1);
 expect(()=>approvedScopeFor(ctx)).toThrow();
 expect(()=>requestScopeApproval(ctx,"Другая цель",rules,base,true)).toThrow();
 // SQLite timestamps are seconds; use the actual answer, allowing the same second.
 answerQuestionRow(a.question!.id,{answers:[{questionIndex:0,selected:["Разрешить пакет"]}]});
 expect(approvedScopeFor(ctx).proposal.id).toBe(a.proposal.id);
 expect(()=>approvedScopeFor({...ctx,machineId:"other"})).toThrow();
 revokeScope(ctx);
 expect(()=>approvedScopeFor(ctx)).toThrow();
});
