// The live tool advertises its own input contract; the retired prompt did not.
import {it,expect,beforeAll,afterAll} from "vitest";
import {buildApp} from "../src/index.js";
import db from "../src/db.js";
import {seedRoleAccounts} from "./helpers/seedOwner.js";
let app:Awaited<ReturnType<typeof buildApp>>;
beforeAll(async()=>{app=await buildApp();await app.ready();seedRoleAccounts(db);});
afterAll(async()=>{await app.close();});
import {taskflowTools} from "../src/runtime/inProcessRun.js";
it("active chat submit tool advertises the 400-character contract",()=>{
  const tool=taskflowTools("builder",null,undefined,undefined,true,{chatId:"c",messageId:"m"}).find(t=>t.name==="taskflow_work_item_submit");
  expect(tool).toBeDefined();
  expect(tool?.description).toContain("400 символов");
  expect(tool?.description).toContain("пункт вне очереди не принимается");
});
