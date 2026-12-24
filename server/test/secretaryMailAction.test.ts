import {expect,it,vi} from "vitest";
const mock=vi.hoisted(()=>({mail:vi.fn(async()=>({ok:true,account_id:"account",draft_id:"draft"})),register:vi.fn(async()=>"action")}));
vi.mock("../src/db.js",()=>({default:{prepare:()=>({get:()=>({id:"owner"})})}}));
vi.mock("../src/runtime/composioAccounts.js",()=>({composioAccountsCall:mock.mail,MAIL_ERRORS:{}}));
vi.mock("../src/lib/integrationActionService.js",()=>({integrationActionService:{registerGmailDraft:mock.register}}));
vi.mock("../src/lib/aiClient.js",()=>({callUnifiedAi:vi.fn(),parseJsonObject:vi.fn()}));
import {secretaryMailTools} from "../src/runtime/secretaryMailTools.js";
const factory=(name:any,_d:any,_p:any,run:any)=>({name,run});
it("binds the successfully created SAME draft to the current chat, returns only a server action reference",async()=>{
 const tool=secretaryMailTools(factory,{chatId:"chat",messageId:"message"}).find(t=>t.name==="taskflow_mail_draft");const r:any=await tool.run({to:"a@example.com",subject:"S",body:"B"});
 expect(mock.register).toHaveBeenCalledWith("owner","chat","account","draft");expect(r.ui).toEqual({type:"action_form",action_id:"action"});
});
it("preserves a created draft when UI registration fails and does not create another",async()=>{
 mock.register.mockRejectedValueOnce(Error("unavailable"));const tool=secretaryMailTools(factory,{chatId:"chat",messageId:"message"}).find(t=>t.name==="taskflow_mail_draft");const r:any=await tool.run({});expect(r.ok).toBe(true);expect(r.draft_id).toBe("draft");expect(r.ui).toBeUndefined();expect(r.ui_notice).toBeTruthy();
});
it("without chat context preserves ordinary mail tool behavior and never adds owner-send tool",async()=>{
 mock.register.mockClear();const tools=secretaryMailTools(factory);const r:any=await tools.find(t=>t.name==="taskflow_mail_draft").run({});expect(r.draft_id).toBe("draft");expect(mock.register).not.toHaveBeenCalled();expect(tools.some(t=>t.name==="taskflow_mail_send_draft")).toBe(false);
});
