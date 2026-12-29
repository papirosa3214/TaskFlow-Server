import {afterEach,expect,it,vi} from "vitest";
const mocks=vi.hoisted(()=>({complete:vi.fn(),retired:vi.fn()}));
vi.mock("../src/runtime/PiRuntimeAdapter.js",()=>({getModelRuntime:async()=>({getModel:(provider:string,id:string)=>({provider,id}),completeSimple:mocks.complete})}));
vi.mock("../src/runtime/modelRetirement.js",()=>({assertModelNotRetired:mocks.retired}));
import {callRuntimeModel} from "../src/lib/runtimeAi.js";
afterEach(()=>mocks.complete.mockReset());
it("prioritizes background local memory without tagging cloud requests or changing budgets",async()=>{
  mocks.complete.mockResolvedValue({content:[{type:"text",text:"ok"}],stopReason:"stop"});
  expect(await callRuntimeModel({systemPrompt:"s",userPrompt:"u",modelRef:"ollama/qwen3.5:9b",maxTokens:800,localPriority:"background"})).toBe("ok");
  expect(mocks.complete.mock.calls[0][2]).toMatchObject({maxTokens:800,headers:{"x-taskflow-ollama-priority":"background"}});
  await callRuntimeModel({systemPrompt:"s",userPrompt:"u",modelRef:"openai/fixture-only",maxTokens:800,localPriority:"background"});
  expect(mocks.complete.mock.calls[1][2]).not.toHaveProperty("headers");
  await callRuntimeModel({systemPrompt:"s",userPrompt:"u",modelRef:"ollama/qwen3.5:9b",maxTokens:123});
  expect(mocks.complete.mock.calls[2][2]).toMatchObject({maxTokens:123,headers:{"x-taskflow-ollama-priority":"interactive"}});
});
