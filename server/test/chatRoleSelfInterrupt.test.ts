import {beforeAll,afterAll,afterEach,describe,it,expect,vi} from 'vitest';
import {buildApp} from '../src/index.js';
import db,{withOwnerChatCreation} from '../src/db.js';
import {startLiveTurn,_resetLiveTurnsForTests,liveTurnsOfChat} from '../src/runtime/chatLiveTurn.js';
import * as adapter from '../src/runtime/PiRuntimeAdapter.js';
import {currentChatGeneration} from '../src/runtime/chatQueue.js';
import {setSetting} from '../src/lib/serverSettings.js';
import {seedRoleAccounts} from './helpers/seedOwner.js';
let app:any;
beforeAll(async()=>{app=await buildApp();seedRoleAccounts(db);});
afterEach(()=>{vi.restoreAllMocks();_resetLiveTurnsForTests();});
afterAll(async()=>{await app.close();});
describe('Промежуточные ответы роли не являются вводом человека',()=>{
 it.each(['u-secretary','role_builder'])('%s получает ack без отмены своего хода',async role=>{
  const chat='self-interrupt-'+role;
  withOwnerChatCreation('u1',()=>db.prepare("INSERT INTO chats(id,title,kind,created_by,room_kind) VALUES(?,?,'direct','u1','personal')").run(chat,'Личная комната'));
  db.prepare('INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)').run(chat,'u1');
  db.prepare('INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)').run(chat,role);
  const original='owner-question-'+role;
  db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,channel) VALUES(?,?,'u1','Проверь код','chat')").run(original,chat);
  const live=startLiveTurn({chatId:chat,userId:role,name:role,audience:()=>[]});
  let release!:()=>void;
  const blocked=new Promise<void>(resolve=>release=resolve);
  const cancel=vi.spyOn(adapter,'cancelChatRunsFor').mockImplementation(async()=>{await blocked;return 0;});
  const idle=vi.spyOn(adapter,'waitChatRunsIdle').mockResolvedValue(true);
  const before=currentChatGeneration(chat,role);
  const request=app.inject({method:'POST',url:`/api/threads/${chat}/messages`,headers:{authorization:`Bearer ${app.jwt.sign({id:role})}`},payload:{text:'Беру: проверяю код, затем вернусь с результатом.',reply_to_message_id:original}}).then((r:any)=>r);
  try{
   const result=await Promise.race([request,new Promise<'blocked'>(resolve=>setTimeout(()=>resolve('blocked'),250))]);
   expect(result,'Отправка статуса роли ждёт отмену собственного хода').not.toBe('blocked');
   if(result==='blocked')return;
   expect(result.statusCode).toBe(200);
   expect(cancel).not.toHaveBeenCalled();expect(idle).not.toHaveBeenCalled();
   expect(currentChatGeneration(chat,role)).toBe(before);
   expect(liveTurnsOfChat(chat)).toHaveLength(1);
   expect(db.prepare('SELECT count(*) n FROM chat_messages WHERE chat_id=? AND from_user_id=?').get(chat,role)).toMatchObject({n:1});
  }finally{release();await request;live.finish();}
 });
 it('ввод человека сохраняет прежнюю границу остановки',async()=>{
  const chat='self-interrupt-human-control';
  withOwnerChatCreation('u1',()=>db.prepare("INSERT INTO chats(id,title,kind,created_by,room_kind) VALUES(?,?,'group','u1',NULL)").run(chat,'Обычная группа'));
  for(const id of ['u1','u-secretary'])db.prepare('INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)').run(chat,id);
  setSetting('chat_queue_defer_enabled',false,'u1');
  const live=startLiveTurn({chatId:chat,userId:'u-secretary',name:'Помощник',audience:()=>[]});
  const cancel=vi.spyOn(adapter,'cancelChatRunsFor').mockResolvedValue(0);
  const idle=vi.spyOn(adapter,'waitChatRunsIdle').mockResolvedValue(true);
  const before=currentChatGeneration(chat,'u-secretary');
  try{
   const response=await app.inject({method:'POST',url:`/api/threads/${chat}/messages`,headers:{authorization:`Bearer ${app.jwt.sign({id:'u1'})}`},payload:{text:'Новое уточнение владельца'}});
   expect(response.statusCode).toBe(200);
   expect(cancel).toHaveBeenCalledWith(chat,'u-secretary');expect(idle).toHaveBeenCalled();
   expect(currentChatGeneration(chat,'u-secretary')).toBeGreaterThan(before);
  }finally{live.finish();}
 });

});
