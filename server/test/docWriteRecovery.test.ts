import {beforeAll,afterAll,it,expect} from "vitest";
import {buildApp} from "../src/index.js";
import {taskflowTools} from "../src/runtime/inProcessRun.js";
import db from "../src/db.js";
import {seedRoleAccounts} from "./helpers/seedOwner.js";
let app:any;
beforeAll(async()=>{app=await buildApp();seedRoleAccounts(db);});
afterAll(async()=>{await app.close();});
it("ошибка места записи даёт исполнимый путь восстановления без выдуманного global",async()=>{
 const tool:any=taskflowTools("researcher",null).find(t=>t.name==="taskflow_doc_write");
 await expect(tool.execute("missing-destination",{markdown:"# Исследование"})).rejects.toThrow(/taskflow_library.*library_subfolder/s);
});
