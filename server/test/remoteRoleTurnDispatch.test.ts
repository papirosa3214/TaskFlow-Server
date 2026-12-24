import { afterEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { createRemoteRoleTurnLeases, REMOTE_ROLE_TURN_SCHEMA } from "../src/runtime/remoteRoleTurnLease.js";
import { dispatchRemoteRoleTurn, ROLE_TURN_CAPABILITY, type RemoteRoleTurnTarget } from "../src/runtime/remoteRoleTurnDispatch.js";

const turn={deliveryId:"delivery-1",chatId:"chat",roleId:"u-secretary",machineId:"mac",generation:7};
const dbs: Database.Database[]=[];
afterEach(()=> { for(const db of dbs.splice(0)) db.close(); });
function setup() {
  const db=new Database(":memory:");
  dbs.push(db);
  db.exec(REMOTE_ROLE_TURN_SCHEMA);
  const leases=createRemoteRoleTurnLeases(db,()=>7);
  const callback=vi.fn();
  const ready: RemoteRoleTurnTarget = {
    machineId:"mac", hasCapability: capability=>capability===ROLE_TURN_CAPABILITY,
    async start({accept}) {
      if(!accept())throw Error("fenced");
      return {text:"итог",sessionId:"mac-session"};
    },
  };
  const submit=(target:RemoteRoleTurnTarget|null, signal?:AbortSignal)=>dispatchRemoteRoleTurn(
    {turn, payload:{text:"test"},signal},
    {leases,resolveTarget:()=>target,persistFinal:callback},
  );
  return {ready,leases,callback,submit};
}

it("sends a claimed delivery to the selected capable machine only once",async()=>{
  const {ready,callback,submit}=setup();
  const start=vi.spyOn(ready,"start");
  await expect(submit(ready)).resolves.toEqual({state:"completed",final:{text:"итог",sessionId:"mac-session"}});
  await expect(submit(ready)).resolves.toEqual({state:"already_claimed"});
  expect(start).toHaveBeenCalledOnce();
  expect(callback).toHaveBeenCalledOnce();
});

it("does not claim for an offline, different, or old shell-only machine",async()=>{
  const {ready,submit,callback}=setup();
  const start=vi.spyOn(ready,"start");
  await expect(submit(null)).resolves.toEqual({state:"offline"});
  await expect(submit({...ready,machineId:"windows"})).resolves.toEqual({state:"offline"});
  await expect(submit({...ready,hasCapability:()=>false})).resolves.toEqual({state:"unsupported"});
  expect(start).not.toHaveBeenCalled();
  expect(callback).not.toHaveBeenCalled();
  await expect(submit(ready)).resolves.toMatchObject({state:"completed"});
});

it("an ambiguous disconnect does not retry and does not fall back to the VM",async()=>{
  const {ready,submit,callback}=setup();
  const start=vi.fn(async ({accept})=>{expect(accept()).toBe(true);throw Error("socket closed");});
  await expect(submit({...ready,start})).resolves.toEqual({state:"uncertain"});
  await expect(submit(ready)).resolves.toEqual({state:"already_claimed"});
  expect(start).toHaveBeenCalledOnce();
  expect(callback).not.toHaveBeenCalled();
});

it("Stop fences before transport completion even when the host returns late",async()=>{
  const {ready,submit,callback}=setup();
  const controller=new AbortController();
  let resolve!: (value:{text:string;sessionId:string|null})=>void;
  let receivedSignal: AbortSignal|undefined;
  const start:RemoteRoleTurnTarget["start"]=({accept,signal})=>{
    if(!accept())throw Error("fenced");
    receivedSignal=signal;
    return new Promise(r=>{resolve=r;});
  };
  const active=submit({...ready,start},controller.signal);
  controller.abort();
  expect(receivedSignal?.aborted).toBe(true);
  await expect(active).resolves.toEqual({state:"stopped"});
  resolve({text:"late",sessionId:"late"});
  await new Promise(r=>setImmediate(r));
  expect(callback).not.toHaveBeenCalled();
});

it("never saves a final answer before the selected host acknowledges",async()=>{
  const {ready,submit,callback}=setup();
  await expect(submit({...ready,start:async()=>({text:"unacknowledged",sessionId:null})}))
    .resolves.toEqual({state:"uncertain"});
  expect(callback).not.toHaveBeenCalled();
  await expect(submit(ready)).resolves.toEqual({state:"already_claimed"});
});
