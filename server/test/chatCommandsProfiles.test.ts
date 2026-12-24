import {beforeAll,it,expect} from "vitest";
import db,{migrate} from "../src/db.js";
import {runMigrations} from "../src/migrations.js";
import {seedRoleAccounts} from "./helpers/seedOwner.js";
import {listChatCommands,resolveSlashCommand} from "../src/runtime/chatCommands.js";
beforeAll(()=>{migrate();runMigrations();seedRoleAccounts(db);});
it("chat commands match session profile and cannot invoke hidden card actions",async()=>{
 const context={role:"builder",mode:"work" as const,executionMode:"chat" as const};
 const commands=await listChatCommands(context);
 const names=commands.map(c=>c.id);
 for(const name of ["taskflow_tasks","taskflow_step","taskflow_plans","taskflow_slot"])expect(names).not.toContain(name);
 expect(names).toContain("taskflow_knowledge");
 const resolved=await resolveSlashCommand({...context,invocation:{kind:"mcp",name:"taskflow_create_task",rest:"",role:null}});
 expect(resolved.ok).toBe(false);
});
it("card commands have no chat group and Orchestrator keeps card management",async()=>{
 const card=await listChatCommands({role:"builder",mode:"work",executionMode:"card"});
 expect(card.map(c=>c.id)).not.toContain("taskflow_chats");
 expect(card.map(c=>c.id)).toContain("taskflow_step");
 const manager=await listChatCommands({role:"code_orchestrator",mode:"work",executionMode:"chat"});
 expect(manager.map(c=>c.id)).toContain("taskflow_tasks");
});
