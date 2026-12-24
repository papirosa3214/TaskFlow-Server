import Database from "better-sqlite3";
import {describe,it,expect} from "vitest";
import {REMOTE_THREAD_STATE_SCHEMA,createRemoteThreadState} from "../src/runtime/remoteThreadState.js";
import {createRemoteRoleTurnLeases} from "../src/runtime/remoteRoleTurnLease.js";

describe("remote thread draft + durable receipt",()=>{
 function fixture(){
  const db=new Database(":memory:");
  db.exec(REMOTE_THREAD_STATE_SCHEMA+"CREATE TABLE msgs(chat TEXT,id TEXT)");
  let online=true,gen=0;
  const state=createRemoteThreadState(db,p=>online&&p.environmentId==="mac"&&p.workspaceRoot==="/Users/test/project",
   (chat,owner)=>chat==="chat"&&owner==="owner",chat=>!db.prepare("SELECT 1 FROM msgs WHERE chat=?").get(chat));
  return {db,state,leases:createRemoteRoleTurnLeases(db,()=>gen),offline:()=>online=false,next:()=>gen++};
 }
 const draft={chatId:"chat",ownerId:"owner",environmentId:"mac",workspaceRoot:"/Users/test/project"};
 it("binds only the first real message, rolling back a failed insertion",()=>{
  const {db,state}=fixture();
  expect(()=>state.select({...draft,ownerId:"other"})).toThrow();
  expect(()=>state.select({...draft,workspaceRoot:"/"})).toThrow();
  state.select(draft);
  expect(state.placement("chat")).toBeNull();
  expect(()=>db.transaction(()=>{state.bindFirst("chat","owner","first");throw Error("failed insert");})()).toThrow();
  expect(state.getDraft("chat")).toEqual(draft);
  expect(state.placement("chat")).toBeNull();
  db.transaction(()=>{state.bindFirst("chat","owner","first");db.prepare("INSERT INTO msgs VALUES (?,?)").run("chat","first")})();
  expect(state.placement("chat")?.firstMessageId).toBe("first");
  expect(state.getDraft("chat")).toBeNull();
  expect(()=>state.clear("chat","owner")).toThrow();
  expect(()=>state.select(draft)).toThrow();
  expect(state.bindFirst("chat","owner","second")?.firstMessageId).toBe("first");
  db.close();
 });
 it("keeps the selected draft when the host disconnects before first send",()=>{
  const {db,state,offline}=fixture();state.select(draft);offline();
  expect(()=>state.bindFirst("chat","owner","first")).toThrow();
  expect(state.getDraft("chat")).toEqual(draft);
  expect(state.placement("chat")).toBeNull();
  db.close();
 });
 it("persists one receipt in the same lease transaction and fences a new generation",()=>{
  const {db,state,leases,next}=fixture();
  const turn={deliveryId:"delivery",chatId:"chat",roleId:"assistant",machineId:"mac",generation:0};
  const ticket=leases.claim(turn)!;expect(leases.ack(ticket)).toBe(true);
  expect(leases.finish(ticket,()=>state.saveReceipt(ticket,{sessionId:"session",text:"answer"}))).toBe(true);
  expect(state.receipt(turn)).toEqual({sessionId:"session",text:"answer"});
  expect(state.receipt({...turn,machineId:"vm"})).toBeNull();
  next();expect(state.receipt({...turn,generation:1})).toBeNull();
  expect(leases.claim(turn)).toBeNull();db.close();
 });
});
