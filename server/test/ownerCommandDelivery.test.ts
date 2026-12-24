import {expect,it,vi} from "vitest";
import {buildApp} from "../src/index.js";
import db from "../src/db.js";
import {isScopedRoleResult} from "../src/runtime/scopedAssistantTask.js";
import {ownerCommandResultTool} from "../src/runtime/ownerCommandDelivery.js";
it('owner command binds output to its source role and schedules one continuation, including nonzero exit',async()=>{
 vi.stubGlobal('fetch',async()=>{throw Error('Network disabled in fixture');});
 const app=await buildApp();
 const routes=await import("../src/routes/chats.js");
 const wake=vi.spyOn(routes,'recoverAgentDelivery').mockResolvedValue({status:'done',replyId:null} as any);
 try{
  const chatId='chat-secretary',roleId='u-secretary',messageId='command-panel-source-fixture';
  db.prepare("INSERT INTO chat_messages(id,from_user_id,channel,chat_id,text) VALUES(?,?,?,?,?)").run(messageId,roleId,'chat',chatId,'```command-panel\n{"command":"printf fixture; exit 1"}\n```');
  const auth={authorization:'Bearer '+app.jwt.sign({id:'u1'})};
  const send=(source:any)=>app.inject({method:'POST',url:'/api/owner-command/run',headers:auth,payload:{action:'chat.bash',command:"printf diagnostic-fixture; exit 1",confirm:true,source}});
  expect((await send({chat_id:'foreign-thread',message_id:messageId})).statusCode).toBe(400);
  const r=await send({chat_id:chatId,message_id:messageId});expect(r.statusCode,r.body).toBe(200);
  const {requestId,exitCode}=r.json();expect(exitCode).toBe(1);
  const queue=db.prepare("SELECT id,message_id FROM chat_message_queue WHERE chat_id=? AND role_id=? AND delivery_id=?").all(chatId,roleId,'owner-command:'+requestId) as {id:string;message_id:string}[];
  expect(queue).toHaveLength(1);
  expect(isScopedRoleResult({chatId,roleId,requestId:queue[0].message_id})).toBe(true);
  await vi.waitFor(()=>expect(wake).toHaveBeenCalledWith({chatId,roleId,queueRowId:queue[0].id}));
  const result=await ownerCommandResultTool({chatId,actor:roleId}).execute('read',{request_id:requestId});
  expect(JSON.parse(result.content[0].text)).toMatchObject({exit_code:1,text:'diagnostic-fixture'});
  await expect(ownerCommandResultTool({chatId:'other',actor:roleId}).execute('denied',{request_id:requestId})).rejects.toThrow('не найден');
 }finally{wake.mockRestore();await app.close();vi.unstubAllGlobals();}
},30000);
