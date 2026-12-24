import type { Api, Model, SimpleStreamOptions, TranscriptContext } from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import db from "../db.js";
import { currentModelRequestScope } from "./chatModelRequests.js";
import { configuredTaskFlowChatGPTPlanAuth } from '../lib/taskflowChatGPTPlanAuth.js';

export const chatGPTPlanProvider = 'chatgpt-plan';
const noCredential = 'taskflow-chatgpt-plan-internal-placeholder';
const unsupported = new Set([
  'background','conversation','max_output_tokens','max_tool_calls','metadata','moderation','multi_agent',
  'prompt','prompt_cache_retention','prompt_cache_options','safety_identifier','temperature','top_logprobs',
  'top_p','truncation','user','previous_response_id','service_tier',
]);

export function shapePlanRequest(payload: unknown): Record<string, unknown> {
  if (typeof payload !== 'object' || !payload || Array.isArray(payload)) throw new Error('Неверный запрос ChatGPT');
  const body = Object.fromEntries(Object.entries(payload).filter(([k]) => !unsupported.has(k)));
  if (!Array.isArray(body.input)) throw new Error('Нет контекста ChatGPT');
  body.input = body.input.map(item => item && typeof item === 'object' && item.role === 'system'
    ? { ...item, role: 'developer' } : item);
  if (Array.isArray(body.tools) && body.tools.some(t => !['function','custom'].includes(t?.type)))
    throw new Error('Этот инструмент не поддерживается подпиской ChatGPT');
  return { ...body, store:false, stream:true };
}

function requireExplicitOwnerChoice(modelId: string): void {
  const scope = currentModelRequestScope();
  if (scope?.purpose !== 'role' || !db.prepare(
    "SELECT 1 FROM chat_messages m JOIN users u ON u.id=m.from_user_id " +
    "JOIN chats c ON c.id=m.chat_id JOIN chat_members cm ON cm.chat_id=c.id AND cm.member_id=u.id " +
    "WHERE m.id=? AND c.id=? AND m.model=? AND u.type='human' AND u.role='owner' " +
    "AND (SELECT COUNT(*) FROM chat_members WHERE chat_id=c.id)=2 AND EXISTS(SELECT 1 FROM chat_members x JOIN users a ON a.id=x.member_id WHERE x.chat_id=c.id AND a.type='ai') AND c.task_id IS NULL AND (c.room_kind IS NULL OR c.room_kind IN ('personal','dm')) " +
    "AND c.closed_at IS NULL AND c.archived_at IS NULL"
  ).get(scope.messageId,scope.chatId,chatGPTPlanProvider + '/' + modelId)) {
    throw new Error('Подписка ChatGPT доступна в личном чате владельца при явном выборе модели.');
  }
}

type State = { signature?: string; pending?: Promise<void> };
const states = new WeakMap<ModelRuntime, State>();

/** Register a separate model namespace only for models the linked subscription
 * actually lists. Never replace the old Codex or paid OpenAI credentials. */
export async function syncTaskFlowChatGPTPlanProvider(rt: ModelRuntime): Promise<void> {
  const auth = configuredTaskFlowChatGPTPlanAuth();
  if (!auth) return;
  let state = states.get(rt);
  if (!state) { state = {}; states.set(rt,state); }
  if (state.pending) return state.pending;
  const current = state;
  current.pending = (async () => {
    if (!(await auth.connected())) {
      if (current.signature) { rt.unregisterProvider(chatGPTPlanProvider); current.signature = undefined; }
      return;
    }
    const ids = await auth.modelIDs();
    const builtIn = rt.getProvider('openai');
    if (!builtIn?.streamSimple) return;
    const known = rt.getModels() as readonly Model<Api>[];
    const matched = ids.flatMap(id => {
      const m = known.find(v => v.id === id && v.provider === 'openai') ??
        known.find(v => v.id === id && v.provider === 'openai-codex');
      return m ? [m] : [];
    });
    const signature = matched.map(m => m.id).sort().join('\n');
    if (!signature) {
      if (current.signature) { rt.unregisterProvider(chatGPTPlanProvider); current.signature = undefined; }
      return;
    }
    if (signature === current.signature) return;
    rt.registerProvider(chatGPTPlanProvider,{
      name:'ChatGPT · подписка',baseUrl:'https://api.openai.com/v1',api:'openai-responses',apiKey:noCredential,
      models:matched.map(m => ({
        id:m.id,name:m.name,input:m.input,contextWindow:m.contextWindow,maxTokens:m.maxTokens,
        reasoning:m.reasoning,thinkingLevelMap:m.thinkingLevelMap,cost:{input:0,output:0,cacheRead:0,cacheWrite:0},
        compat:{ supportsDeveloperRole:true,supportsMidConvoSystemMessages:false,supportsToolSearch:false,
          supportsAdditionalTools:false,supportsLongCacheRetention:false,supportsMaxOutputTokens:false },
      })),
      streamSimple(model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) {
        const send = options?.fetch ?? fetch;
        return builtIn.streamSimple!(model,context,{
          ...options,apiKey:noCredential,cacheRetention:'none',
          fetch:(input,init) => {
            requireExplicitOwnerChoice(model.id);
            return auth.responsesFetch(input,init,send);
          },
          onPayload:async (payload,m) => shapePlanRequest((await options?.onPayload?.(payload,m)) ?? payload),
        });
      },
    });
    current.signature = signature;
  })().catch(() => { /* Keep the established catalogue on a transient OpenAI failure. */ })
    .finally(() => { current.pending = undefined; });
  return current.pending;
}
