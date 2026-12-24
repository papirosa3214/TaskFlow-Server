import {expect,it,vi} from "vitest";
import {createGmailDraftAdapter} from "../src/lib/gmailDraftAction.js";
const binding={id:"a",kind:"gmail_draft",ownerId:"o",chatId:"c",accountId:"account",resourceId:"draft"};
const signal=new AbortController().signal;
const fields={to:"a@example.com",cc:"",bcc:"",subject:"S",body:"B"};
it("uses only immutable binding and passes cancellation to read/save/send",async()=>{
 const bridge=vi.fn(async(_owner,_input,_signal)=>({fields,fingerprint:"v1",receipt:{messageId:"sent"}}));
 const a=createGmailDraftAdapter(bridge);await a.read(binding,signal);await a.save(binding,fields,signal);await a.send(binding,signal);
 expect(bridge.mock.calls.map(c=>c[1].operation)).toEqual(["read","save","send"]);
 expect(bridge.mock.calls.every(c=>c[0]==="o"&&c[1].accountId==="account"&&c[1].resourceId==="draft"&&c[2]===signal)).toBe(true);
 expect(bridge.mock.calls[1][1].expectedFingerprint).toBe("v1");
});
it("rejects form identity/URL fields and missing body types",()=>{
 const a=createGmailDraftAdapter(vi.fn());expect(()=>a.validate({...fields,accountId:"other"})).toThrow();expect(()=>a.validate({...fields,body:3})).toThrow();
});
it("does not return credentials or raw MIME from provider read",async()=>{
 const a=createGmailDraftAdapter(vi.fn(async()=>({fields,fingerprint:"v1",raw:"secret raw",token:"secret"})));
 expect(await a.read(binding,signal)).toEqual({fields,fingerprint:"v1"});
});
it("provider errors never become a success receipt",async()=>{
 const a=createGmailDraftAdapter(vi.fn(async()=>({error:"mail_failed"})));
 await expect(a.send(binding,signal)).rejects.toThrow();
});
