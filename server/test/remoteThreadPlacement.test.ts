import Database from "better-sqlite3";
import {LOCAL_MACHINE_ID} from "../src/host/machines.js";
import {describe,expect,it} from "vitest";
import {createRemoteThreadPlacements,REMOTE_THREAD_PLACEMENT_SCHEMA,type ThreadPlacement} from "../src/runtime/remoteThreadPlacement.js";

function fixture(){
 const db=new Database(":memory:");
 db.exec(REMOTE_THREAD_PLACEMENT_SCHEMA);
 const local:ThreadPlacement={chatId:"chat",environmentId:LOCAL_MACHINE_ID,firstMessageId:"message",workspaceRoot:"/home/taskflow/projects",workspaceMode:"local",branch:null};
 const ready=new Set([LOCAL_MACHINE_ID,"mac-stable-id"]);
 const placements=createRemoteThreadPlacements(db,p=>ready.has(p.environmentId));
 return {db,placements,ready,local};
}
describe("thread placement belongs to exactly one execution environment",()=>{
 it("binds the owner-selected environment once and retries the same first message idempotently",()=>{
  const {db,placements,local}=fixture();
  const remote={...local,environmentId:"mac-stable-id",workspaceRoot:"/Users/taskflow/Projects/TaskFlowNativeBuild"};
  expect(placements.bind(remote)).toEqual(remote);
  expect(placements.bind(remote)).toEqual(remote);
  expect(placements.get("chat")).toEqual(remote);
  expect(()=>placements.bind(local)).toThrow("Другой");
  expect(()=>placements.bind({...remote,firstMessageId:"retry-different"})).toThrow("Другой");
  expect(()=>placements.bind({...remote,workspaceRoot:"/Users/taskflow/Downloads"})).toThrow("Другой");
  db.close();
 });
 it("does not reserve a thread on a disconnected or unsupported environment",()=>{
  const {db,placements,local,ready}=fixture();
  ready.delete("mac-stable-id");
  expect(()=>placements.bind({...local,environmentId:"mac-stable-id"})).toThrow("Недоступная");
  expect(placements.get("chat")).toBeNull();
  db.close();
 });
 it("does not silently rebind or fall back on later host loss",()=>{
  const {db,placements,local,ready}=fixture();
  const remote={...local,environmentId:"mac-stable-id",workspaceRoot:"/Users/taskflow/Projects/TaskFlowNativeBuild"};
  placements.bind(remote);
  ready.delete("mac-stable-id");
  expect(placements.get("chat")).toEqual(remote);
  expect(()=>placements.requireReady("chat")).toThrow("Недоступная");
  expect(()=>placements.bind(local)).toThrow("Другой");
  expect(placements.get("chat")).toEqual(remote);
  db.close();
 });
 it("rejects malformed, relative, root and traversal paths before matching a destination",()=>{
  const {db,placements,local}=fixture();
  for(const path of ["../other","/","/Users/taskflow/../other","/Users/taskflow//Projects","/Users/taskflow/Projects/","/Users/taskflow/\u0000"])
   expect(()=>placements.bind({...local,environmentId:"mac-stable-id",workspaceRoot:path})).toThrow("Папка");
  expect(()=>placements.bind({...local,environmentId:"mac-stable-id",workspaceRoot:null})).toThrow("Папка");
  expect(placements.get("chat")).toBeNull();
  db.close();
 });
 it("permits no selected folder on the local server but not a remote checkout with no folder",()=>{
  const {db,placements,local}=fixture();
  expect(placements.bind({...local,workspaceRoot:null})).toEqual({...local,workspaceRoot:null});
  db.close();
 });
 it("keeps the first-send creation in the same DB transaction and rolls back on failure",()=>{
  const {db,placements,local}=fixture();
  expect(()=>db.transaction(()=>{placements.bind(local);throw Error("message insert failed")})()).toThrow("message insert failed");
  expect(placements.get("chat")).toBeNull();
  db.close();
 });
});
