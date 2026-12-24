// Кнопка «Записать как навык» под ответом роли (владелец 19.11.2026):
// маршрут владельца, повтор — 409, не владелец — 403, запуск хода роли —
// подменой раннера, без настоящего Pi.
import {beforeAll,afterAll,afterEach,beforeEach,describe,it,expect} from 'vitest';
import {buildApp} from '../src/index.js';
import db,{withOwnerChatCreation} from '../src/db.js';
import {_setSkillReviewRunnerForTests} from '../src/routes/chats.js';
import {seedRoleAccounts} from './helpers/seedOwner.js';

let app:any;
beforeAll(async()=>{app=await buildApp();seedRoleAccounts(db);});
afterEach(()=>{_setSkillReviewRunnerForTests(null);});
afterAll(async()=>{await app.close();});

const CHAT='save-skill-chat';
const MESSAGE='save-skill-msg';

function seedChat():void{
  db.prepare('DELETE FROM chat_messages WHERE chat_id=?').run(CHAT);
  db.prepare('DELETE FROM chat_members WHERE chat_id=?').run(CHAT);
  db.prepare('DELETE FROM chats WHERE id=?').run(CHAT);
  withOwnerChatCreation('u1',()=>db.prepare("INSERT INTO chats(id,title,kind,created_by,room_kind) VALUES(?,?,'direct','u1','personal')").run(CHAT,'Личная комната'));
  db.prepare('INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)').run(CHAT,'u1');
  db.prepare('INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)').run(CHAT,'role_builder');
  db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,channel,turn_review) VALUES(?,?,'role_builder','Сделала','chat',?)")
    .run(MESSAGE,CHAT,JSON.stringify({
      actions:8,errors:0,duration_ms:42000,difficulties:[],skill_candidate:true,skill_saved:null,
    }));
}

const asOwner=()=>({authorization:`Bearer ${app.jwt.sign({id:'u1'})}`});
const asRole=()=>({authorization:`Bearer ${app.jwt.sign({id:'role_builder'})}`});
const url=()=>`/api/threads/${CHAT}/messages/${MESSAGE}/save-skill`;

beforeEach(()=>seedChat());

describe('POST save-skill',()=>{
  it('владелец получает 202, роль будится просьбой владельца',async()=>{
    const jobs:any[]=[];
    _setSkillReviewRunnerForTests(async(job)=>{jobs.push(job);});
    const response=await app.inject({method:'POST',url:url(),headers:asOwner()});
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ok:true});
    // Просьба владельца легла в ленту ответом на ход-источник.
    const request=db.prepare("SELECT from_user_id,text,reply_to_message_id FROM chat_messages WHERE chat_id=? AND from_user_id='u1'").get(CHAT) as any;
    expect(request.text).toContain('Запиши этот ход как навык');
    expect(request.reply_to_message_id).toBe(MESSAGE);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].role).toBe('builder');
    expect(jobs[0].sourceMessageId).toBe(MESSAGE);
  });

  it('повторный вызов на то же сообщение — 409',async()=>{
    _setSkillReviewRunnerForTests(async()=>{});
    expect((await app.inject({method:'POST',url:url(),headers:asOwner()})).statusCode).toBe(202);
    // Роль успела сохранить навык — отметка в разборе хода.
    const stored=JSON.parse((db.prepare('SELECT turn_review FROM chat_messages WHERE id=?').get(MESSAGE) as any).turn_review);
    db.prepare('UPDATE chat_messages SET turn_review=? WHERE id=?').run(JSON.stringify({...stored,skill_saved:'github-bypass'}),MESSAGE);
    const again=await app.inject({method:'POST',url:url(),headers:asOwner()});
    expect(again.statusCode).toBe(409);
  });

  it('не владелец — 403',async()=>{
    const response=await app.inject({method:'POST',url:url(),headers:asRole()});
    expect(response.statusCode).toBe(403);
  });

  it('сообщение без разбора хода — 409',async()=>{
    db.prepare('UPDATE chat_messages SET turn_review=NULL WHERE id=?').run(MESSAGE);
    const response=await app.inject({method:'POST',url:url(),headers:asOwner()});
    expect(response.statusCode).toBe(409);
  });

  it('чужой чат — 404',async()=>{
    const response=await app.inject({method:'POST',url:`/api/threads/net-chat/messages/${MESSAGE}/save-skill`,headers:asOwner()});
    expect(response.statusCode).toBe(404);
  });
});
