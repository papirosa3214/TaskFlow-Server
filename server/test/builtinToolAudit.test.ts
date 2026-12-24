import {beforeAll,it,expect} from "vitest";
import db,{migrate} from "../src/db.js";
import {runMigrations} from "../src/migrations.js";
import {withBuiltinToolAudit} from "../src/runtime/builtinToolAudit.js";
import {isServiceRefusalCode, BUILTIN_TOOL_FAILED} from "../src/runtime/toolRefusalCodes.js";
import {toolOutcomeStats} from "../src/runtime/errorLoopStop.js";

beforeAll(()=>{migrate();runMigrations();});

const rows=(runId:string)=>db
 .prepare("SELECT tool, operation, outcome, error_code, duration_ms FROM role_tool_audit WHERE run_id=? ORDER BY rowid")
 .all(runId) as Array<{tool:string;operation:string;outcome:string;error_code:string|null;duration_ms:number|null}>;

const ctx=(runId:string)=>({role:"secretary",model:"minimax/deepseek-v4.1-flash",mode:"work",runId,chatId:"chat-a",sessionId:runId});

// Владелец 30.11.2026: «за сегодня 59 вызовов и всё?» — журнал видел только
// инструменты TaskFlow, а bash/read/edit/write в него не попадали вовсе.
it("вызов bash попадает в журнал как успешный вызов роли",async()=>{
 const tool={name:"bash",execute:async()=>({content:[{type:"text",text:"ok"}]})};
 const [wrapped]=withBuiltinToolAudit([tool],ctx("builtin-ok"));
 await (wrapped as any).execute("call-1",{command:"ls"});
 const [row]=rows("builtin-ok");
 expect(row.tool).toBe("bash");
 expect(row.operation).toBe("bash");
 expect(row.outcome).toBe("ok");
 expect(row.error_code).toBeNull();
});

it("ненулевой код возврата команды пишется отказом с кодом встроенного инструмента",async()=>{
 const tool={name:"bash",execute:async()=>({content:[{type:"text",text:"Command exited with code 2"}],isError:true})};
 const [wrapped]=withBuiltinToolAudit([tool],ctx("builtin-fail"));
 await (wrapped as any).execute("call-2",{command:"false"});
 const [row]=rows("builtin-fail");
 expect(row.outcome).toBe("error");
 expect(row.error_code).toBe(BUILTIN_TOOL_FAILED);
});

it("исключение инструмента не глотается и тоже попадает в журнал",async()=>{
 const tool={name:"edit",execute:()=>{throw new Error("edit failed");}};
 const [wrapped]=withBuiltinToolAudit([tool],ctx("builtin-throw"));
 await expect(Promise.resolve().then(()=>(wrapped as any).execute("call-3",{}))).rejects.toThrow("edit failed");
 const [row]=rows("builtin-throw");
 expect(row.tool).toBe("edit");
 expect(row.outcome).toBe("error");
});

it("синхронный успешный вызов тоже считается",()=>{
 const tool={name:"read",execute:()=>({content:[{type:"text",text:"file"}]})};
 const [wrapped]=withBuiltinToolAudit([tool],ctx("builtin-sync"));
 (wrapped as any).execute("call-4",{path:"a.ts"});
 const [row]=rows("builtin-sync");
 expect(row.outcome).toBe("ok");
 expect(row.tool).toBe("read");
});

it("отказ встроенного инструмента служебный: цикл по нему не считается",async()=>{
 const tool={name:"bash",execute:async()=>({content:[{type:"text",text:"Command exited with code 1"}],isError:true})};
 const [wrapped]=withBuiltinToolAudit([tool],{...ctx("builtin-loop"),taskId:"task-loop",subtaskId:"slot-loop"});
 for(const id of ["a","b","c"]) await (wrapped as any).execute(id,{command:"false"});
 expect(isServiceRefusalCode(BUILTIN_TOOL_FAILED)).toBe(true);
 const stats=toolOutcomeStats("slot-loop",10);
 expect(stats.loopErrors).toBe(0);
 expect(stats.serviceRefusals).toBeGreaterThanOrEqual(3);
});

it("без роли учёт не ставится: инструмент остаётся исходным",()=>{
 const tool={name:"bash",execute:()=>1};
 const [same]=withBuiltinToolAudit([tool],{role:""});
 expect(same).toBe(tool);
});
