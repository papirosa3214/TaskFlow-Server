import { it, expect, vi } from "vitest";
import { ChatWorkflow, validateJobs, reviewWork } from "../src/runtime/chatWorkflow.js";
import { type ReviewAttempt } from "../src/runtime/chatReviewDiagnostics.js";
import { ChatWorkCycle } from "../src/runtime/chatWorkCycle.js";
const items = [
  { id: "a", title: "A" },
  { id: "b", title: "B" },
];
const job = (item: string, role: string, scope: string, after: string[] = []) => ({
  item,
  role,
  scope,
  after,
  question: "Проверить " + scope,
  acceptance: "Точный отчёт",
});
const jobs = [job("a", "analyst", "doc"), job("b", "qa", "tests")];
function fixture() {
  const snap = {
    item: "a",
    revision: 1,
    items,
    done: [] as string[],
    request: "Сделай",
    flow: {} as any,
    waiting: false,
    blocked: false,
  };
  const save = (rev: number, flow: any) => {
    if (rev !== snap.revision) throw Error("stale");
    snap.flow = structuredClone(flow);
  };
  const call = vi.fn(async (args: any) => ({ details: { room_chat_id: args.role } }));
  const fresh = () =>
    new ChatWorkflow(
      { snapshot: () => structuredClone(snap), save, room: (id: string) => "finished" },
    );
  return { snap, fresh, call };
}
it("отсекает циклические зависимости и пересечение путей", () => {
  expect(() => validateJobs(items, [job("a", "a", "x", ["b"]), job("b", "b", "y", ["a"])])).toThrow();
  expect(() => validateJobs(items, [job("a", "a", "src"), job("b", "b", "src/x")])).toThrow();
});
it("запускает готовые части один раз и переживает повторную доставку", async () => {
  const { fresh, call } = fixture();
  await fresh().schedule(jobs, call);
  await fresh().dispatch(call);
  expect(call).toHaveBeenCalledTimes(2);
});
it("открывает зависимую часть только после сдачи предпосылки", async () => {
  const { fresh, call, snap } = fixture();
  await fresh().schedule([jobs[0], job("b", "qa", "tests", ["a"])], call);
  expect(call).toHaveBeenCalledTimes(1);
  snap.item = "b";
  snap.done = ["a"];
  snap.revision++;
  await fresh().dispatch(call);
  expect(call).toHaveBeenCalledTimes(2);
});

it("повторяет проверку после сбоя и принимает явный REWORK", async () => {
  let calls = 0;
  const verdict = await reviewWork(async () => {
    if (++calls === 1) throw Error("temporary error");
    return { content: [{ type: "text", text: '{"verdict":"REWORK","reason":"Уточни результат"}' }] };
  }, {});
  expect(verdict).toEqual({ verdict: "REWORK", reason: "Уточни результат" });
  expect(calls).toBe(2);
});
it("не принимает повреждённый ответ проверяющего", async () => {
  expect((await reviewWork(async () => ({ content: [{ text: "PASS" }] }), {})).verdict).toBe("UNAVAILABLE");
});
it("завершённый план не подменяет итоговый ответ", () => {
  const s = { item: "", revision: 8, waiting: false, blocked: false, finished: true };
  const cycle = new ChatWorkCycle(() => s, undefined, "QUICK");
  expect(cycle.finalNotice()).toBeNull();
});
it("не повторяет прерванный запуск без подтверждения", async () => {
  const { fresh, call, snap } = fixture();
  snap.flow.jobs = [{ ...jobs[0], status: "reserved" }];
  await fresh().dispatch(call);
  expect(call).not.toHaveBeenCalled();
  expect(fresh().issue()).toContain("не подтверждён");
});

it("не передаёт поле room, подставленное в план извне", async () => {
  const { fresh, snap } = fixture();
  const forged = { ...jobs[0], room: "other-chat" };
  await fresh().schedule([forged], async () => {
    throw Error("отказ");
  });
  expect(snap.flow.jobs[0].room).toBeUndefined();
  expect(fresh().issue()).toBeTruthy();
});

it("восстанавливает комнату после сбоя между запуском и записью ответа", async () => {
  const { snap, call } = fixture();
  snap.flow.jobs = [{ ...jobs[0], status: "reserved" }];
  const flow = new ChatWorkflow(
    {
      snapshot: () => structuredClone(snap),
      save: (_rev, flow) => {
        snap.flow = flow;
      },
      room: () => "finished",
      recover: () => "existing",
    },
  );
  await flow.dispatch(call);
  expect(call).not.toHaveBeenCalled();
  expect(flow.issue()).toBeNull();
  expect(snap.flow.jobs[0].room).toBe("existing");
});

it("принимает ручной повтор после отказа запуска", async () => {
  const { fresh, snap } = fixture();
  snap.flow.jobs = [{ ...jobs[0], status: "failed", error: "занят" }];
  const flow = fresh();
  flow.replacement("analyst", "new-room");
  expect(flow.issue()).toBeNull();
});

it("отклоняет удаление или подмену параллельной части в активном плане", async () => {
  const { fresh, call } = fixture();
  const flow = fresh();
  await flow.schedule(jobs, call);
  const cycle = new ChatWorkCycle(
    () => ({ item: "a", revision: 1, blocked: false, waiting: false }),
    undefined,
    undefined,
    flow,
  );
  const execute = vi.fn(async () => ({}));
  await expect(cycle.run("taskflow_work_plan", { items: [items[0]] }, execute)).rejects.toThrow("делег");
  await expect(
    cycle.run("taskflow_work_plan", { items: [items[0], { id: "b", title: "другая задача" }] }, execute),
  ).rejects.toThrow("делег");
  expect(execute).not.toHaveBeenCalled();
});
it("проверяет исполнителя до записи плана и умеет заменить отказавшую роль", async () => {
  const { snap } = fixture();
  const workflow = new ChatWorkflow(
    {
      snapshot: () => structuredClone(snap),
      save: (_rev, f) => {
        snap.flow = f;
      },
      room: () => "finished",
    },
    ["qa", "analyst"],
  );
  const call = vi.fn();
  await expect(workflow.schedule([job("a", "missing", "docs")], call)).rejects.toThrow("исполнител");
  expect(call).not.toHaveBeenCalled();
  snap.flow.jobs = [{ ...jobs[0], status: "failed" }];
  workflow.replacement("qa", "other-room", "analyst");
  expect(workflow.issue()).toBeNull();
  expect(snap.flow.jobs[0].role).toBe("qa");
});

it("отказывает в замене до вызова занятого другим пунктом исполнителя", async () => {
  const { fresh, snap } = fixture();
  snap.flow.jobs = [
    { ...jobs[0], status: "failed" },
    { ...jobs[1], status: "queued" },
  ];
  const cycle = new ChatWorkCycle(() => snap, undefined, undefined, fresh());
  const execute = vi.fn(async () => ({ details: { room_chat_id: "wrong-room" } }));
  await expect(cycle.run("taskflow_call_role", { role: "qa", replaces: "analyst" }, execute)).rejects.toThrow(
    "друг",
  );
  expect(execute).not.toHaveBeenCalled();
});

it("записывает ошибки проверки до повторной попытки и не сохраняет секреты или тело", async () => {
  const logged: ReviewAttempt[] = [];
  let attempt = 0;
  const verdict = await reviewWork(async () => {
    if (++attempt === 1) throw Object.assign(Error("fetch failed"), {cause: {code:"UND_ERR_HEADERS_TIMEOUT"}});
    return {stopReason: "error", errorMessage: 'HTTP 429 {"error":{"message":"quota exceeded, api_key=synthetic-secret"},"payload":"private input"}'};
  }, {}, undefined, a => logged.push(a));
  expect(logged).toMatchObject([
    { attempt:1,status:"provider_error",code:"UND_ERR_HEADERS_TIMEOUT",diagnostic:"fetch failed" },
    { attempt:2,status:"provider_error",code:"429",diagnostic:"HTTP 429 quota exceeded, api_key=[скрыто]" },
  ]);
  expect(JSON.stringify(logged)).not.toMatch(/synthetic-secret|private input/);
  expect(verdict).toMatchObject({verdict:"UNAVAILABLE",reason:expect.stringContaining("429")});
});

it("отличает повреждённый ответ от технического сбоя и сохраняет успешный повтор", async () => {
  const logged: ReviewAttempt[] = [];
  let attempt = 0;
  const result = await reviewWork(async () => ({content: [{type:"text",
    text: ++attempt === 1 ? "private output" : '{"verdict":"PASS","reason":"Проверено"}'}]}),
  {},undefined,a => logged.push(a));
  expect(result.verdict).toBe("PASS");
  expect(logged.map(a=>[a.attempt,a.status])).toEqual([[1,"invalid_response"],[2,"PASS"]]);
  expect(JSON.stringify(logged)).not.toContain("private output");
});

it("сохраняет многострочную причину доработки в статусе и журнале", async () => {
  const logged: ReviewAttempt[] = [];
  const reason = "Первая причина.\nВторая причина.";
  const verdict = await reviewWork(async () => ({content:[{type:"text",text:JSON.stringify({verdict:"REWORK",reason})}]}),
    {},undefined,a => logged.push(a));
  expect(verdict).toEqual({verdict:"REWORK",reason});
  expect(logged[0]).toMatchObject({status:"REWORK",diagnostic:reason});
});

it("sends a stable separate reviewer session in both OpenCode attempts", async () => {
  const {reviewCompletionOptions} = await import("../src/runtime/chatWorkflow.js");
  const {streamSimple} = await import("@earendil-works/pi-ai/api/openai-completions");
  const {normalizeContext} = await import("@earendil-works/pi-ai");
  const identity={itemId:"one",revision:1,sourceId:"user",reviewId:"fixture-review"};
  const options=reviewCompletionOptions("opencode-go",identity);
  expect(reviewCompletionOptions("openai",identity)).not.toHaveProperty("headers");
  let calls=0;
  const receipt:typeof fetch=async (input,init)=>{
    const req=new Request(input,init);
    expect(req.headers.get("x-opencode-session")).toBe("taskflow-review-fixture-review");
    expect(req.url).toBe("http://127.0.0.1:1/v1/chat/completions");
    expect((await req.json()).tools).toBeUndefined();
    if(++calls===1)return new Response('{"error":{"message":"temporary test refusal"}}',{status:400});
    return new Response("data: "+JSON.stringify({
      id:"review-fixture",object:"chat.completion.chunk",created:1,model:"fixture-only",
      choices:[{index:0,delta:{role:"assistant",content:'{"verdict":"PASS","reason":"Проверено"}'},finish_reason:"stop"}],
    })+"\n\ndata: [DONE]\n\n",{headers:{"Content-Type":"text/event-stream"}});
  };
  const verdict=await reviewWork(ctx=>streamSimple({
    id:"fixture-only",name:"Fixture",api:"openai-completions",provider:"opencode-go",
    baseUrl:"http://127.0.0.1:1/v1",reasoning:false,input:["text"],contextWindow:8192,maxTokens:1200,
    cost:{input:0,output:0,cacheRead:0,cacheWrite:0},
  },normalizeContext({messages:[{role:"system",content:ctx.systemPrompt,timestamp:0},...ctx.messages]}),
  {...options,apiKey:"fixture-only-not-a-real-key",fetch:receipt,maxRetries:0,signal:AbortSignal.timeout(2000)}).result(),{test:true});
  expect(calls).toBe(2);
  expect(verdict).toEqual({verdict:"PASS",reason:"Проверено"});
});

it("не превращает блокировку без причины в разрешение закрыть план", async () => {
  const block = {stopReason:"stop", content:[{type:"text",text:'{"verdict":"BLOCKED"}'}]};
  const model=vi.fn().mockResolvedValueOnce(block).mockRejectedValueOnce(Error("temporary"));
  await expect(reviewWork(model,{})).resolves.toMatchObject({verdict:"BLOCKED",reason:expect.stringContaining("не указал причину")});
  expect(model).toHaveBeenCalledTimes(2);
  const retry=vi.fn().mockResolvedValueOnce(block)
    .mockResolvedValueOnce({content:[{type:"text",text:'{"verdict":"BLOCKED","reason":"Нет данных о версии файла"}'}]});
  await expect(reviewWork(retry,{})).resolves.toEqual({verdict:"BLOCKED",reason:"Нет данных о версии файла"});
});

it("не обходит отмену или бюджет модели", async () => {
  const model=vi.fn().mockRejectedValue(Object.assign(Error("cap"),{code:"CHAT_MODEL_REQUEST_BUDGET"}));
  await expect(reviewWork(model,{})).rejects.toMatchObject({code:"CHAT_MODEL_REQUEST_BUDGET"});
  expect(model).toHaveBeenCalledTimes(1);
});

it("explains the pre-close review phase without accepting claims as evidence", async () => {
  const complete = vi.fn(async (_ctx:any) => ({
    stopReason:"stop",content:[{type:"text",text:JSON.stringify({verdict:"REWORK",reason:"нет фактического вывода"})}],
  }));
  await expect(reviewWork(complete,{item:"a",evidence:[],verification:"проверил"}))
    .resolves.toEqual({verdict:"REWORK",reason:"нет фактического вывода"});
  expect(complete.mock.calls[0][0].systemPrompt).toContain("сервер закрывает его только после вердикта");
  expect(complete.mock.calls[0][0].systemPrompt).toContain("заявление в verification не заменяет фактические данные");
});

it("Bash with known file changes cannot replace reading the changed result", async () => {
  const {snap,fresh}=fixture();
  const cycle=new ChatWorkCycle(()=>snap,undefined,undefined,fresh());
  const submit=vi.fn(async()=>({}));
  const finish=()=>cycle.run("taskflow_work_item_submit",{item_id:"a",result:"изменил",verification:"проверено"},submit);
  await cycle.run("bash",{command:"run update"},async()=>({
    structuredContent:{exit_code:0,output:"script ran"},
    details:{taskflow_file_changes:{files:[{path:"config",after:"changed"}]}},
  }));
  await cycle.run("bash",{command:"run tests"},async()=>({structuredContent:{exit_code:0,output:"all tests passed"}}));
  await expect(finish()).rejects.toThrow("file:config");
  await cycle.run("read",{path:"config"},async()=>({content:[{type:"text",text:"changed"}]}));
  await finish();
  expect(submit).toHaveBeenCalledTimes(1);
});

it("hides sensitive output and keeps failed execution as a receipt only for the same revision", async () => {
  const {snap,fresh}=fixture();
  const cycle=new ChatWorkCycle(()=>snap,undefined,undefined,fresh());
  const shell=(command:string,exit_code:number,output:string)=>cycle.run("bash",{command},async()=>({
    isError:exit_code!==0,structuredContent:{exit_code,output},
  }));
  const finish=()=>cycle.run("taskflow_work_item_submit",{item_id:"a",result:"отчёт",verification:"проверено"},async()=>({}));
  await shell("cat .env",0,"bare secret which a regex cannot identify");
  await expect(finish()).rejects.toThrow("проверк");
  await shell("check endpoint",7,"connection refused");
  await expect(finish()).rejects.toThrow("проверк");
  await shell("test response",0,"API token: test-token-value\nreachable");
  await expect(finish()).resolves.toEqual({});
  snap.revision++;
  await cycle.run("read",{path:"STATUS.md"},async()=>({content:[{type:"text",text:"новый исходник"}]}));
  await finish();
});

it("MAK-340 tells the reviewer the exact character limit from the first request", async () => {
  const limits: string[] = [];
  const result = await reviewWork(async (ctx) => {
    limits.push(ctx.systemPrompt);
    if (limits.length === 1) return {stopReason: "length", content: []};
    return {stopReason: "stop", content: [{type: "text", text: JSON.stringify({verdict: "PASS", reason: "Факты подтверждены."})}]};
  }, {item: "one"});
  expect(result).toEqual({verdict: "PASS", reason: "Факты подтверждены."});
  expect(limits).toHaveLength(2);
  for (const prompt of limits) expect(prompt).toContain("Поле reason: не более 240 символов, включая пробелы.");
});

it("проверяет итог обычного ответа без требования закрыть этап", async ()=>{
  const finalAnswer="OpenUI с фото и ссылкой";
  const complete=vi.fn(async (_ctx:any)=>({stopReason:"stop",content:[{type:"text",text:JSON.stringify({verdict:"PASS",reason:"Фото и ссылка есть."})}]}));
  const result=await reviewWork(complete,{request:"Покажи ворота",finalAnswer},undefined,undefined,"answer");
  expect(result).toEqual({verdict:"PASS",reason:"Фото и ссылка есть."});
  const ctx=complete.mock.calls[0][0];
  expect(ctx.systemPrompt).toContain("Проверь итоговый ответ");
  expect(ctx.systemPrompt).not.toContain("текущего пункта");
  expect(JSON.parse(ctx.messages[0].content).finalAnswer).toBe(finalAnswer);
});

it("retries a tone verdict that quotes the owner instead of the Assistant", async()=>{
  const complete=vi.fn()
    .mockResolvedValueOnce({content:[{type:"text",text:JSON.stringify({verdict:"REWORK",reason:"Ответ содержит оскорбление.",answer_quote:"Блин, остановись"})}]})
    .mockResolvedValueOnce({content:[{type:"text",text:JSON.stringify({verdict:"PASS",reason:"Помощник остановился."})}]});
  expect(await reviewWork(complete,{request:"Блин, остановись",finalAnswer:"Остановился."},undefined,undefined,"answer"))
    .toEqual({verdict:"PASS",reason:"Помощник остановился."});
});
