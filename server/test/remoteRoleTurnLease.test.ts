import { afterEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import {mkdtempSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import { createRemoteRoleTurnLeases, REMOTE_ROLE_TURN_SCHEMA } from "../src/runtime/remoteRoleTurnLease.js";

const dbs: Database.Database[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });
const request = {deliveryId:"delivery-1",chatId:"chat-a",roleId:"u-secretary",machineId:"mac",generation:7};
function fixture() {
  const db = new Database(":memory:");
  dbs.push(db);
  db.exec(REMOTE_ROLE_TURN_SCHEMA);
  let gen = 7;
  const generation = (chat: string, role: string) => {
    expect([chat, role]).toEqual(["chat-a","u-secretary"]);
    return gen;
  };
  return {db, store:createRemoteRoleTurnLeases(db,generation), generation, bump:()=>{gen++;}};
}

it("claims once before sending; another process or reconnect cannot send the same delivery again", () => {
  const {db,store,generation}=fixture();
  const ticket=store.claim(request);
  expect(ticket).toMatchObject({...request,attemptId:expect.any(String)});
  expect(store.claim(request)).toBeNull();
  const reopened=createRemoteRoleTurnLeases(db,generation);
  expect(reopened.claim({...request,machineId:"windows"})).toBeNull();
  expect(reopened.claim({...request,generation:8})).toBeNull();
});

it("keeps an uncertain dispatch after a real SQLite close/reopen", () => {
  const dir=mkdtempSync(join(tmpdir(),"remote-turn-"));
  const file=join(dir,"one.sqlite");
  try {
    const first=new Database(file);
    try {
      first.exec(REMOTE_ROLE_TURN_SCHEMA);
      const store=createRemoteRoleTurnLeases(first,()=>7);
      const ticket=store.claim(request)!;
      expect(ticket).toBeTruthy();
      store.terminate(ticket,"uncertain");
    } finally {first.close();}
    const second=new Database(file);
    try {
      const reopened=createRemoteRoleTurnLeases(second,()=>7);
      expect(reopened.claim(request)).toBeNull();
      expect(reopened.claim({...request,deliveryId:"owner-requested-new-turn"})).toBeTruthy();
    } finally {second.close();}
  } finally {rmSync(dir,{recursive:true,force:true});}
});

it("owner stop during transit prevents the first worker acknowledgement", () => {
  const {store}=fixture();
  const ticket=store.claim(request)!;
  expect(store.terminate(ticket,"stop")).toBe(true);
  expect(store.ack(ticket)).toBe(false);
  expect(store.finish(ticket,()=>{throw Error("must not persist");})).toBe(false);
});

it("blocks an unconfirmed, wrong-machine or wrong-attempt result", () => {
  const {store}=fixture();
  const ticket=store.claim(request)!;
  const persist=vi.fn();
  expect(store.finish(ticket,persist)).toBe(false);
  expect(store.ack({...ticket,machineId:"windows"})).toBe(false);
  expect(store.ack({...ticket,attemptId:"wrong"})).toBe(false);
  expect(store.ack(ticket)).toBe(true);
  expect(store.ack(ticket)).toBe(false);
  expect(store.finish({...ticket,roleId:"u-other"},persist)).toBe(false);
  expect(store.finish(ticket,persist)).toBe(true);
  expect(store.finish(ticket,persist)).toBe(false);
  expect(persist).toHaveBeenCalledOnce();
});

it.each(["stop","uncertain"] as const)("after %s a late acceptance/result cannot close the delivery", outcome => {
  const {store}=fixture();
  const ticket=store.claim(request)!;
  expect(store.ack(ticket)).toBe(true);
  expect(store.terminate(ticket,outcome)).toBe(true);
  expect(store.terminate(ticket,outcome)).toBe(false);
  expect(store.ack(ticket)).toBe(false);
  const persist=vi.fn();
  expect(store.finish(ticket,persist)).toBe(false);
  expect(persist).not.toHaveBeenCalled();
  expect(store.claim(request)).toBeNull();
  expect(store.claim({...request,deliveryId:"explicit-new-user-delivery"})).not.toBeNull();
});

it("after a new generation does not accept a reply from the old chat run", () => {
  const {store,bump}=fixture();
  const ticket=store.claim(request)!;
  expect(store.ack(ticket)).toBe(true);
  bump();
  const persist=vi.fn();
  expect(store.finish(ticket,persist)).toBe(false);
  expect(persist).not.toHaveBeenCalled();
  expect(store.claim({...request,deliveryId:"late-old-delivery"})).toBeNull();
  expect(store.claim({...request,deliveryId:"fresh",generation:8})).not.toBeNull();
});

it("finishes atomically with the reply; saving failure does not consume successful completion", () => {
  const {db,store}=fixture();
  db.exec("CREATE TABLE fixture_reply (text TEXT NOT NULL)");
  const ticket=store.claim(request)!;
  store.ack(ticket);
  const insert=()=>db.prepare("INSERT INTO fixture_reply VALUES ('accepted')").run();
  expect(()=>store.finish(ticket,()=>{insert();throw new Error("store unavailable");})).toThrow("store unavailable");
  expect(db.prepare("SELECT COUNT(*) AS n FROM fixture_reply").get()).toEqual({n:0});
  expect(store.finish(ticket,insert)).toBe(true);
  expect(db.prepare("SELECT COUNT(*) AS n FROM fixture_reply").get()).toEqual({n:1});
});
