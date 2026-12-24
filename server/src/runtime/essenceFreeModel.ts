import {assertModelNotRetired} from "./modelRetirement.js";
// Journal-only cloud route. Exact free SKU; never fall back to another model.
import { randomUUID } from "node:crypto";

export const ESSENCE_FREE_REF = "opencode-go/subq-savant-1.4-free";
const MODEL_ID = "subq-savant-1.4-free";
const PROVIDER = "opencode-go";
const CATALOG = "https://opencode.ai/inference/go/v1/models";
type Dependencies = {
  request: typeof fetch;
  runtime: () => Promise<any>;
};
const defaults: Dependencies = {
  request: (...args) => fetch(...args),
  runtime: async () => (await import("./PiRuntimeAdapter.js")).getModelRuntime(),
};

export async function askFreeEssenceModel(ref: string, system: string, user: string, deps: Dependencies = defaults): Promise<string> {
  if (ref !== ESSENCE_FREE_REF) throw new Error("Для журнала разрешена только указанная бесплатная SubQ Savant.");
  assertModelNotRetired(PROVIDER,MODEL_ID);
  // Fresh public pricing metadata, no chat content, no account credentials. Fail closed if the free offer ends.
  const response = await deps.request(CATALOG, { signal: AbortSignal.timeout(8_000), redirect: "error" });
  if (!response.ok) throw new Error("Не удалось подтвердить бесплатную цену журнала.");
  const catalog = await response.json() as { data?: any[] };
  const entry = catalog.data?.find(m => m.id === MODEL_ID);
  const text = entry?.cost?.text;
  if (text?.input?.price !== 0 || text?.output?.price !== 0 ||
      (text.input.cache?.read ?? 0) !== 0 || (text.input.cache?.write ?? 0) !== 0)
    throw new Error("Бесплатная цена журнала больше не подтверждается; запрос не отправлен.");
  const runtime = await deps.runtime();
  const model = runtime.getModel(PROVIDER, MODEL_ID);
  if (!model || model.provider !== PROVIDER || model.id !== MODEL_ID ||
      model.cost?.input !== 0 || model.cost?.output !== 0 ||
      (model.cost?.cacheRead ?? 0) !== 0 || (model.cost?.cacheWrite ?? 0) !== 0)
    throw new Error("Точная бесплатная модель журнала недоступна; платный fallback запрещён.");
  const answer = await runtime.completeSimple(model, {
    systemPrompt: system,
    messages: [{ role: "user", content: user, timestamp: Date.now() }],
  }, {
    // The Responses API charges reasoning against the same output budget.
    // Leave room for both low-effort reasoning and all 3–8 journal lines.
    reasoning: "low", maxTokens: 2_000, signal: AbortSignal.timeout(45_000), sessionId: randomUUID(),
  });
  // A truncated/aborted response may already contain valid-looking journal lines.
  // Never advance the durable watermark for an incomplete model turn.
  if (answer?.stopReason !== "stop") {
    const reason = answer?.stopReason;
    if (reason === "length")
      throw new Error("Журнал: исчерпан бюджет вывода; неполный результат отклонён, повтор после паузы.");
    throw new Error("Журнал: модель не завершила ответ штатно; повтор после паузы.");
  }
  return (answer?.content ?? []).filter((c: any) => c?.type === "text").map((c: any) => c.text).join("").trim();
}
