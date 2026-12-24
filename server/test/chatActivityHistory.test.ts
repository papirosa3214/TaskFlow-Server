import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { readChatActivityHistory } from '../src/lib/chatActivityHistory.js';

let db: Database.Database;
afterEach(() => db?.close());
function fixture() {
 db = new Database(':memory:');
 db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY, type TEXT);
 CREATE TABLE chats(id TEXT PRIMARY KEY, closed_at TEXT, archived_at TEXT,branch_of_chat_id TEXT,branch_of_message_id TEXT);
 CREATE TABLE chat_members(chat_id TEXT,member_id TEXT);
 CREATE TABLE attachments(chat_message_id TEXT);
 CREATE TABLE chat_messages(id TEXT PRIMARY KEY,from_user_id TEXT,to_user_id TEXT,chat_id TEXT,text TEXT,created_at TEXT,channel TEXT DEFAULT 'chat',kind TEXT,message_type TEXT,is_session_marker INTEGER DEFAULT 0,service_turn TEXT,partial INTEGER DEFAULT 0,reply_to_message_id TEXT,delivery_state TEXT DEFAULT 'pending');
 INSERT INTO users VALUES ('u1','human'),('u2','human'),('ai1','ai'),('ai2','ai');
 INSERT INTO chats VALUES ('a','2026-12-01','2026-12-01',NULL,NULL),('b',NULL,NULL,NULL,NULL),('human',NULL,NULL,NULL,NULL);
 INSERT INTO chat_members VALUES ('a','ai1'),('a','ai2'),('a','u1'),('b','ai1'),('human','u2');`);
 return (id:string, from='u1', chat:string|null='a', time='2026-12-02 22:30:00', extra:Record<string,unknown>={}) => {
  const row={id,from_user_id:from,chat_id:chat,text:'hello',created_at:time,...extra};
  const keys=Object.keys(row); db.prepare(`INSERT INTO chat_messages (${keys.join(',')}) VALUES (${keys.map(()=>'?').join(',')})`).run(...Object.values(row));
 };
}
const now=new Date('2026-12-04T09:00:00Z');
const read=(tz='Europe/Moscow')=>readChatActivityHistory(db,'u1',tz,now);

describe('owner chat activity history',()=>{
 it('counts saved group and archived requests once, including attachment-only input',()=>{
  const add=fixture(); add('one'); add('two','u1','b'); add('file','u1','a',undefined,{text:''});
  db.prepare('INSERT INTO attachments VALUES (?)').run('file');
  db.prepare('INSERT INTO attachments VALUES (?)').run('file');
  const result=read(); expect(result.history_start).toBe('2026-12-03');
  expect(result.days.find(d=>d.day==='2026-12-03')).toEqual({day:'2026-12-03',requests:3,replies:0,chats:2});
 });
 it('excludes humans, empty drafts, service, markers, system and rules',()=>{
  const add=fixture(); add('human','u1','human'); add('other','u2'); add('ai','ai1');
  add('empty','u1','a',undefined,{text:'  '}); add('marker','u1','a',undefined,{is_session_marker:1});
  add('system','u1','a',undefined,{message_type:'system'}); add('rule','u1','a',undefined,{kind:'rule'});
  add('service','u1','a',undefined,{service_turn:'auto'});
  expect(read().days.reduce((s,d)=>s+d.requests,0)).toBe(0); expect(read().history_start).toBeNull();
 });
 it('counts only full AI replies explicitly linked to owner requests, on reply day',()=>{
  const add=fixture(); add('request');
  add('reply','ai1','a','2026-12-04 01:00:00',{reply_to_message_id:'request'});
  add('partial','ai1','a',undefined,{reply_to_message_id:'request',partial:1});
  add('system','ai1','a',undefined,{reply_to_message_id:'request',message_type:'system'});
  add('unlinked','ai1'); add('wrong-chat','ai1','b',undefined,{reply_to_message_id:'request'});
  expect(read().days.find(d=>d.day==='2026-12-04')?.replies).toBe(1);
  expect(read().days.reduce((s,d)=>s+d.replies,0)).toBe(1);
 });
 it('uses caller timezone with a complete Monday-aligned 26 week grid and zero future days',()=>{
  const add=fixture(); add('request'); add('future','u1','a','2026-12-06 09:00:00');
  const moscow=read(); const utc=read('UTC');
  expect(moscow.days).toHaveLength(182); expect(moscow.days[0].day).toBe('2026-06-08');
  expect(moscow.days.at(-1)?.day).toBe('2026-12-06');
  expect(moscow.days.find(d=>d.day==='2026-12-03')?.requests).toBe(1);
  expect(utc.days.find(d=>d.day==='2026-12-02')?.requests).toBe(1);
  expect(moscow.days.at(-1)?.requests).toBe(0);
 });
 it('supports direct legacy AI requests and ignores invalid timestamps',()=>{
  const add=fixture(); add('legacy','u1',null,undefined,{to_user_id:'ai1',channel:'agents'});
  add('invalid','u1','a','invalid');
  expect(read().days.reduce((s,d)=>s+d.requests,0)).toBe(1);
 });
 it('preserves earliest history outside visible range and handles daylight saving',()=>{
  const add=fixture(); add('old','u1','a','2025-01-01 00:00:00');
  add('dst1','u1','a','2026-11-01 05:30:00'); add('dst2','u1','a','2026-11-01 06:30:00');
  const result=read('America/New_York'); expect(result.history_start).toBe('2024-12-31');
  expect(result.days.find(d=>d.day==='2026-11-01')?.requests).toBe(2);
 });
 it('counts fanout and role-request copies once while retaining linked replies and later branch input',()=>{
  const add=fixture(); add('root');
  db.exec("INSERT INTO chats VALUES ('branch',NULL,NULL,'a','root'); INSERT INTO chat_members VALUES ('branch','ai1')");
  add('fanout-copy','u1','branch');
  add('role-copy','u1','b',undefined,{reply_to_message_id:'root'});
  add('branch-answer','ai1','branch',undefined,{reply_to_message_id:'fanout-copy'});
  add('role-answer','ai1','b',undefined,{reply_to_message_id:'role-copy'});
  expect(read().days.find(d=>d.day==='2026-12-03')).toEqual({day:'2026-12-03',requests:1,replies:2,chats:1});
  add('later-input','u1','branch','2026-12-03 04:00:00');
  expect(read().days.find(d=>d.day==='2026-12-03')).toEqual({day:'2026-12-03',requests:2,replies:2,chats:2});
 });
 it('rejects invalid timezone',()=>{fixture();expect(()=>read('Bad/Zone')).toThrow(RangeError);});
});

it('API authenticates, restricts owner access and validates the timezone',async()=>{
 const {buildApp}=await import('../src/index.js');
 const {seedRoleAccounts}=await import('./helpers/seedOwner.js');
 const {default:appDB}=await import('../src/db.js');
 const app=await buildApp(); seedRoleAccounts(appDB);
 try {
  const headers={authorization:'Bearer '+app.jwt.sign({id:'u1'})};
  const owner=await app.inject({method:'GET',url:'/api/stats/chat-activity?time_zone=Europe%2FMoscow',headers});
  expect(owner.statusCode,owner.body).toBe(200); expect(owner.json().days).toHaveLength(182);
  expect(owner.json().time_zone).toBe('Europe/Moscow');
  expect((await app.inject({method:'GET',url:'/api/stats/chat-activity'})).statusCode).toBe(401);
  expect((await app.inject({method:'GET',url:'/api/stats/chat-activity',headers:{authorization:'Bearer '+app.jwt.sign({id:'role_builder'})}})).statusCode).toBe(403);
  expect((await app.inject({method:'GET',url:'/api/stats/chat-activity?time_zone=Bad%2FZone',headers})).statusCode).toBe(400);
 } finally { await app.close(); }
});
