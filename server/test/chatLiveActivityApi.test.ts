import Fastify from 'fastify';
import {describe,it,expect,afterEach} from 'vitest';
import { buildApp } from '../src/index.js';
import db, { withOwnerChatCreation } from '../src/db.js';
const apps:any[]=[];
afterEach(async()=>{for(const app of apps.splice(0))await app.close();});
describe('Комната: API Live Activity',()=>{
 it('показывает свою комнату и не раскрывает чужую',async()=>{
  const app=await buildApp();apps.push(app);
  const registered=await app.inject({method:'POST',url:'/api/auth/register',payload:{name:'Владелец',email:`activity-${Date.now()}@test.local`,password:'password123'}});
  const owner=registered.json();expect(owner.token).toBeTruthy();
  db.prepare("UPDATE users SET role='owner' WHERE id=?").run(owner.user.id);
  const id='chat-live-activity-api';
  withOwnerChatCreation(owner.user.id,()=>db.prepare('INSERT INTO chats(id,title,kind,created_by) VALUES(?,?,?,?)').run(id,'Название комнаты','group',owner.user.id));
  db.prepare('INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)').run(id,owner.user.id);
  const headers={authorization:`Bearer ${owner.token}`};
  const res=await app.inject({url:`/api/threads/${id}/live-activity`,headers});
  expect(res.statusCode).toBe(200);expect(res.json().activity).toMatchObject({title:'Название комнаты',working:false});
  expect((await app.inject({url:'/api/threads/not-my-room/live-activity',headers})).statusCode).toBe(404);
  expect((await app.inject({url:`/api/threads/${id}/live-activity`})).statusCode).toBe(401);
 });
});
