import {localPriorityHeaders,type OllamaPriority} from "./ollamaProfile.js";
import {assertModelNotRetired} from "../runtime/modelRetirement.js";
// Разовый запрос к обычной модели ролей (MiniMax-M3 и её цепочка) через тот же ModelRuntime, что
// и у ролей, — без локальной Ollama. Нужен фоновым помощникам вроде подготовки плана (владелец
// 07.10.2026: «убери локальную модель, поставь наш MiniMax, чтобы быстро»). Модель берётся из
// цепочки роли «аналитик» с учётом лимитов, то есть при лимите MiniMax сам уйдёт на запасную.
import crypto from "node:crypto";
import { loadRoleRouting } from "../roleRouting.js";
import { parseModelRef } from "./attemptModel.js";

const TIMEOUT_MS = 90_000;

export async function callRuntimeModel(opts: { systemPrompt: string; userPrompt: string; maxTokens?: number; modelRef?: string; sessionId?: string; localPriority?:OllamaPriority }): Promise<string> {
  const { getModelRuntime } = await import("../runtime/PiRuntimeAdapter.js");
  const { pickStartModel } = await import("../runtime/providerFailover.js");
  // Явная модель — запасной путь, когда локальная Ollama отвечает 503
  // (поручение владельца 12.10.2026). Без неё берётся цепочка роли «аналитик».
  const ref = opts.modelRef || pickStartModel(loadRoleRouting(), "analyst");
  const { provider, id } = parseModelRef(ref);
  assertModelNotRetired(provider,id);
  const rt: any = await getModelRuntime();
  const model = rt.getModel?.(provider, id) ?? ((await rt.getAvailable?.()) ?? []).find((m: any) => m.id === id);
  if (!model) throw new Error(`Модель ${ref} недоступна в рантайме.`);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const answer = await rt.completeSimple(
      model,
      { systemPrompt: opts.systemPrompt, messages: [{ role: "user", content: opts.userPrompt, timestamp: Date.now() }] },
      // `sessionId` уходит провайдеру заголовком `x-opencode-session`. Без него
      // шлюз opencode отвечает 400 MissingSessionID, и запросы без сессии —
      // наблюдатель памяти, фоновые помощники — молча не работали (30.11.2026).
      { maxTokens: opts.maxTokens ?? 4096, signal: ac.signal, sessionId: opts.sessionId ?? crypto.randomUUID(), ...(provider==="ollama"?{headers:localPriorityHeaders(opts.localPriority??"interactive")}: {}) },
    );
    if (answer?.stopReason === "error") throw new Error(String(answer.errorMessage ?? "Модель ответила ошибкой."));
    const text = (answer?.content ?? []).filter((c: any) => c?.type === "text").map((c: any) => c.text).join("").trim();
    if (!text) throw new Error("Модель вернула пустой ответ.");
    return text;
  } finally {
    clearTimeout(timer);
  }
}
