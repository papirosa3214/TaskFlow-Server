import {beforeEach,afterEach,it,expect} from 'vitest';
import Database from 'better-sqlite3';
import {createOpenUIStateService,OPENUI_STATE_SCHEMA} from '../src/lib/openUIState.js';
let db:any,s:any;
const text='До\n```openui\n// @library intelligent\n$n = 0\nroot = Col([Button("Ещё", @Set($n, $n+1)),Text($n)])\n```\nПосле';
beforeEach(()=>{db=new Database(':memory:');db.pragma('foreign_keys=ON');db.exec('CREATE TABLE users(id TEXT PRIMARY KEY,role TEXT);CREATE TABLE chats(id TEXT PRIMARY KEY);CREATE TABLE chat_members(chat_id TEXT,member_id TEXT);CREATE TABLE chat_messages(id TEXT PRIMARY KEY,chat_id TEXT,text TEXT);');db.exec(OPENUI_STATE_SCHEMA);db.prepare('INSERT INTO users VALUES (?,?)').run('o','owner');db.prepare('INSERT INTO users VALUES (?,?)').run('r','role');db.prepare('INSERT INTO chats VALUES (?)').run('c');db.prepare('INSERT INTO chat_members VALUES (?,?)').run('c','o');db.prepare('INSERT INTO chat_messages VALUES (?,?,?)').run('m','c',text);s=createOpenUIStateService(db);});
afterEach(()=>db.close());
it("denies retired chat state even when a snapshot exists",async()=>{
 db.prepare("INSERT INTO chat_openui_state(message_id,block_id,library,source_id,revision,state_json,widget_json) VALUES (?,?,?,?,?,?,?)").run("m","0","intelligent","legacy",7,"{}","{}");
 await expect(s.load("o","c","m",0)).rejects.toMatchObject({status:404});
 expect(()=>s.execute("o","c","m",{widget_index:0,node_id:"old",event:"press",revision:7,request_id:"attempt"})).toThrow("OpenUI block unavailable");
 expect(db.prepare("SELECT revision FROM chat_openui_state").get().revision).toBe(7);
});
it("still denies an outsider before attempting to open a retired source",async()=>{
 await expect(s.load("r","c","m",0)).rejects.toMatchObject({status:403});
});
it("keeps existing snapshot cleanup when a message is removed",()=>{
 db.prepare("INSERT INTO chat_openui_state(message_id,block_id,library,source_id,state_json,widget_json) VALUES (?,?,?,?,?,?)").run("m","0","intelligent","legacy","{}","{}");
 db.prepare("DELETE FROM chat_messages WHERE id=?").run("m");
 expect(db.prepare("SELECT count(*) n FROM chat_openui_state").get().n).toBe(0);
});
