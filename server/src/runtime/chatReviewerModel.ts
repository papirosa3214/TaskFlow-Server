import {localContextFor,localPriorityHeaders} from "../lib/ollamaProfile.js";
import { randomUUID } from "node:crypto";
import { Agent } from "undici";
import { admitModelRequest, currentModelRequestScope } from "./chatModelRequests.js";

export class ChatReviewerConfigurationError extends Error {
  readonly code = "CHAT_REVIEWER_MODEL_INVALID";
}

export type ChatReviewerModelRef = { provider: string; model: string };

/** No provider inference: a provider and a model together select a reviewer. */
export function parseChatReviewerModel(setting: string): ChatReviewerModelRef | null {
  const value = setting.trim();
  if (!value) return null;
  const slash = value.indexOf("/");
  const provider = value.slice(0, slash);
  const model = value.slice(slash + 1);
  // Model IDs may contain their own namespace (openrouter/vendor/model) or a tag.
  if (!/^[\w.-]+$/.test(provider) || !/^[\w.:-]+(?:\/[\w.:-]+)*$/.test(model) || slash < 1 || value.length > 255) {
    throw new ChatReviewerConfigurationError("Укажи модель независимой проверки в формате «провайдер/модель».");
  }
  return { provider, model };
}

type RuntimeModel = {provider?:string;id?:string};

export function selectChatReviewerModel<T extends RuntimeModel>(
  setting: string, fallback: T, lookup: (provider:string, model:string) => T | undefined,
): T {
  const ref = parseChatReviewerModel(setting);
  if (!ref) return fallback;
  const model = lookup(ref.provider, ref.model);
  if (!model || model.provider !== ref.provider || model.id !== ref.model)
    throw new ChatReviewerConfigurationError("Модель независимой проверки недоступна. Проверь выбор в параметрах сервера.");
  return model;
}

export const LOCAL_PROVIDER = "ollama";
export const LOCAL_MODEL = "qwen3.5:9b";
const localDispatcher = new Agent();

export function localChatReviewer(setting: string): boolean {
  return setting.trim() === LOCAL_PROVIDER + "/" + LOCAL_MODEL;
}

type ReviewContext = {systemPrompt: string; messages: readonly {role: "user"; content: string}[]};
export async function completeLocalChatReview(
  ctx: ReviewContext, signal?: AbortSignal, request: typeof fetch = globalThis.fetch,
) {
  signal?.throwIfAborted();
  const body = JSON.stringify({
    model: LOCAL_MODEL, stream: false, think: false, truncate: false,
    format: {
      type: "object", properties: {
        verdict: {type: "string", enum: ["PASS", "REWORK", "BLOCKED"]},
        reason: {type: "string"},
        answer_quote: {type: "string"},
      }, required: ["verdict", "reason"], additionalProperties: false,
    },
    messages: [{role: "system", content: ctx.systemPrompt}, ...ctx.messages.map(({role,content})=>({role,content}))],
    options: {temperature: 0, num_ctx: localContextFor(LOCAL_MODEL,8192), num_predict: 1200},
  });
  const timeout = AbortSignal.timeout(45_000);
  admitModelRequest(currentModelRequestScope(), randomUUID(), {provider: LOCAL_PROVIDER, model: LOCAL_MODEL}, "http");
  let response: Response;
  try {
    const init: RequestInit & {dispatcher: Agent} = {
      method: "POST", redirect: "error", dispatcher: localDispatcher,
      signal: signal ? AbortSignal.any([signal,timeout]) : timeout,
      headers: {"Content-Type":"application/json",...localPriorityHeaders("critical")}, body,
    };
    response = await request("http://127.0.0.1:11434/api/chat", init);
  } catch {
    signal?.throwIfAborted();
    throw Object.assign(new Error(timeout.aborted ? "Локальная Ollama не успела ответить." : "Нет соединения с локальной Ollama."),
      {code:timeout.aborted ? "OLLAMA_TIMEOUT" : "OLLAMA_UNREACHABLE"});
  }
  if (!response.ok) {
    await response.body?.cancel().catch(()=>{});
    throw Object.assign(new Error("Локальная Ollama: HTTP " + response.status), {status:response.status});
  }
  const result = await response.json() as {done?:boolean;done_reason?:string;message?:{content?:unknown}} | null;
  if (result?.done !== true || result.done_reason !== "stop") {
    return {content: [], stopReason: result?.done_reason === "length" ? "length" : "aborted"};
  }
  const content = result.message?.content;
  return {stopReason: "stop", content: typeof content === "string" ? [{type:"text",text:content}] : []};
}
