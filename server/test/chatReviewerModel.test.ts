import db,{migrate,withOwnerChatCreation} from "../src/db.js";
import {runMigrations} from "../src/migrations.js";
import {seedRoleAccounts} from "./helpers/seedOwner.js";
import { selectChatReviewerModel } from "../src/runtime/chatReviewerModel.js";
import { describe, expect, it } from "vitest";
import { DEFAULTS, getServerSetting } from "../src/lib/serverSettingsRegistry.js";
import {
  ChatReviewerConfigurationError,
  parseChatReviewerModel,
} from "../src/runtime/chatReviewerModel.js";

describe("параметр модели независимой проверки", () => {
  it("доступен в существующих настройках чатов, по умолчанию использует модель исполнителя", () => {
    expect(getServerSetting("chat_work_reviewer_model")).toMatchObject({
      group: "чаты",
      kind: "string",
      default: "",
    });
    expect(parseChatReviewerModel(DEFAULTS.chat_work_reviewer_model)).toBeNull();
    expect(parseChatReviewerModel("   ")).toBeNull();
  });

  it.each([
    [" opencode-go/deepseek-v4.1-flash ", "opencode-go", "deepseek-v4.1-flash"],
    ["openrouter/vendor/model", "openrouter", "vendor/model"],
    ["ollama/qwen3.5:9b", "ollama", "qwen3.5:9b"],
  ])("сохраняет точную пару %s", (value, provider, model) => {
    expect(parseChatReviewerModel(value)).toEqual({ provider, model });
  });

  it.each(["bare-model", "/model", "provider/", "p//model", "p/m d", "p/m\nodel", "https://x/model?key=secret"])(
    "не угадывает провайдера и не раскрывает ошибочный ввод",
    value => {
      expect(() => parseChatReviewerModel(value)).toThrow(ChatReviewerConfigurationError);
      expect(() => parseChatReviewerModel(value)).toThrow("Укажи модель независимой проверки в формате «провайдер/модель».");
    },
  );
});

it("выбирает конкретную модель проверки, не подменяя её моделью исполнителя", () => {
  const worker = {provider:"one",id:"worker"};
  const reviewer = {provider:"two",id:"nested/reviewer"};
  const lookup = (provider:string, id:string) => provider === reviewer.provider && id === reviewer.id ? reviewer : undefined;
  expect(selectChatReviewerModel("",worker,()=>{throw Error("не нужен поиск");})).toBe(worker);
  expect(selectChatReviewerModel("two/nested/reviewer",worker,lookup)).toBe(reviewer);
  expect(()=>selectChatReviewerModel("one/nested/reviewer",worker,lookup)).toThrow("недоступна");
  expect(()=>selectChatReviewerModel("two/nested/reviewer",worker,()=>worker)).toThrow("недоступна");
});

it("использует фиксированный локальный адрес; ошибки не становятся вердиктом", async () => {
  const { localChatReviewer, completeLocalChatReview } = await import("../src/runtime/chatReviewerModel.js");
  expect(localChatReviewer(" ollama/qwen3.5:9b ")).toBe(true);
  expect(localChatReviewer("")).toBe(false);
  expect(localChatReviewer("ollama/bge-m3")).toBe(false);
  const input = {systemPrompt:"review",messages:[{role:"user" as const,content:"fixture"}]};
  let calls = 0;
  const fetcher: typeof fetch = async (url, opts) => {
    calls++;
    expect(url).toBe("http://127.0.0.1:11434/api/chat");
    expect(opts?.redirect).toBe("error");
    expect(JSON.parse(String(opts?.body))).toMatchObject({model:"qwen3.5:9b",think:false,stream:false,truncate:false});
    return new Response(JSON.stringify({done:true,done_reason:"stop",message:{content:'{"verdict":"PASS","reason":"Проверено"}'}}));
  };
  expect(await completeLocalChatReview(input,undefined,fetcher)).toEqual({content:[{type:"text",text:'{"verdict":"PASS","reason":"Проверено"}'}],stopReason:"stop"});
  expect(calls).toBe(1);
  await expect(completeLocalChatReview(input,undefined,async()=>new Response("secret",{status:503}))).rejects.toThrow("HTTP 503");
  migrate(); runMigrations(); seedRoleAccounts(db);
  withOwnerChatCreation("u1",()=>db.prepare("INSERT INTO chats(id,title,created_by,room_kind) VALUES(?,?,?,?)").run("local-test","Локальный тест","u1","dm"));
  const { withChatModelRequestScope, withModelPurpose } = await import("../src/runtime/chatModelRequests.js");
  await withChatModelRequestScope({chatId:"local-test",messageId:"local-test",role:"test"},async()=>{
    await withModelPurpose("review",async()=>{
      await completeLocalChatReview(input,undefined,fetcher);
      await expect(completeLocalChatReview(input,undefined,fetcher)).rejects.toMatchObject({code:"CHAT_MODEL_REQUEST_BUDGET"});
    });
  },1);
  expect(calls).toBe(2);
  expect(db.prepare("SELECT purpose,kind,provider,model FROM chat_model_request_events WHERE chat_id=? ORDER BY rowid").all("local-test")).toEqual([
    {purpose:"review",kind:"request",provider:"ollama",model:"qwen3.5:9b"},
    {purpose:"review",kind:"budget_block",provider:"ollama",model:"qwen3.5:9b"},
  ]);
});
