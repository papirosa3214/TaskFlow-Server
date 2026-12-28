import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
const mocks=vi.hoisted(()=>({remote:vi.fn<()=>Promise<string>>(),append:vi.fn(()=> "record"), settings:vi.fn((key:string)=>key==="essence_batch_enabled"?true: key==="essence_min_messages"?6:10)}));
vi.mock("../src/db.js",()=>({default:{prepare:(sql:string)=>sql.includes("INSERT INTO chat_essence_attempts")?{run:()=>({changes:1})}:sql.includes("MAX(covered_through_rowid)")?{get:()=>({mark:0})}:{all:()=>Array.from({length:6},(_,i)=>({rowid:i+1,text:"synthetic "+i,role:i%2?"owner":"role"}))}}}));
vi.mock("../src/lib/serverSettings.js",()=>({getSetting:mocks.settings}));
vi.mock("../src/runtime/essenceJournal.js",()=>({appendEssence:mocks.append}));
vi.mock("../src/runtime/essenceFreeModel.js",()=>({askFreeEssenceModel:mocks.remote}));
describe("background journal",()=>{
 it("continues independently, suppresses duplicate calls, records successful payload and respects cooldown on failure",async()=>{
  vi.stubEnv("TASKFLOW_ESSENCE_MODEL_REF","opencode-go/subq-savant-1.4-free");
  const {maybeDistillEssence}=await import("../src/runtime/essenceBatch.js");
  let done!:(s:string)=>void;
  mocks.remote.mockImplementationOnce(()=> new Promise(resolve=>{done=resolve}));
  const running=maybeDistillEssence({chatId:"synthetic",role:"secretary"});
  expect(mocks.remote).toHaveBeenCalledTimes(1);
  // No wait for the journal is needed, and a second trigger returns immediately.
  expect(await maybeDistillEssence({chatId:"synthetic",role:"secretary"})).toBe(0);
  expect(mocks.append).not.toHaveBeenCalled();
  done("ТЕЗИС: синтетическая проверка");
  expect(await running).toBe(6);
  expect(mocks.append).toHaveBeenCalledWith(expect.objectContaining({coveredThroughRowid:6,messagesCovered:6}));
  mocks.remote.mockRejectedValueOnce(new Error("429"));
  expect(await maybeDistillEssence({chatId:"failure",role:"secretary"})).toBe(0);
  expect(await maybeDistillEssence({chatId:"failure",role:"secretary"})).toBe(0);
  expect(mocks.remote).toHaveBeenCalledTimes(2);
  // A failed batch has not advanced the watermark. No hot retry; retry only
  // on a later eligible turn, then commit the same batch exactly once.
  expect(mocks.append).toHaveBeenCalledTimes(1);
  const now=Date.now();
  const clock=vi.spyOn(Date,"now").mockReturnValue(now+10*60_000+1);
  try {
   mocks.remote.mockResolvedValueOnce("ТЕЗИС: повтор после паузы");
   expect(await maybeDistillEssence({chatId:"failure",role:"secretary"})).toBe(6);
   expect(mocks.remote).toHaveBeenCalledTimes(3);
   expect(mocks.append).toHaveBeenCalledTimes(2);
   expect(mocks.append).toHaveBeenLastCalledWith(expect.objectContaining({chatId:"failure",coveredThroughRowid:6,messagesCovered:6}));
  } finally { clock.mockRestore(); }
  expect(readFileSync(new URL("../src/runtime/PiRuntimeAdapter.ts",import.meta.url),"utf8")).toContain("void maybeDistillEssence(");
  vi.unstubAllEnvs();
 });
});
