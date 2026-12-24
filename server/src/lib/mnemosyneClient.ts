// Совместимые имена для существующих потребителей; транспорт только AgentMemory.
// Старые банки Mnemosyne не читаются и не мигрируются (владелец 28.11.2026).
import { agentMemoryRequest, agentMemorySave, agentMemorySearch, type AgentMemoryHit } from "./agentMemoryClient.js";
export type { AgentMemoryHit };
import { randomUUID } from "node:crypto";
export interface MnemosyneHit {
  id: string;
  content: string;
  source?: string;
  scope?: string;
  importance?: number;
  score?: number;
  timestamp?: string;
  truncated?: boolean;
}

export interface MnemosyneRememberResult {
  status?: string;
  id?: string;
  memory_id?: string;
  duplicate?: boolean;
  similar_to?: string;
  [key: string]: unknown;
}


const projectFor = (bank = "team") => `taskflow:memory:${bank}`;
export async function mnemoRemember(input: {content:string;importance?:number;source?:string;scope?:string;veracity?:string;metadata?:Record<string,unknown>;bank?:string}): Promise<MnemosyneRememberResult> {
  const identity = String(input.metadata?.memory_id ?? randomUUID());
  const chunk = String(input.metadata?.chunk_no ?? 0);
  const type = input.source === "preference" ? "preference" : input.source === "insight" ? "workflow" : "fact";
  const id = await agentMemorySave(input.content, projectFor(input.bank), `taskflow:memory:${identity}:${chunk}`, type);
  return {id,memory_id:id,status:"saved"};
}
export async function mnemoRecall(query:string,limit=8,bank?:string): Promise<MnemosyneHit[]> {
  return agentMemorySearch(projectFor(bank),query,limit);
}
export async function mnemoGet(id:string,bank?:string): Promise<{content:string;[key:string]:unknown}> {
  const {memory} = await agentMemoryRequest(`/memories/${encodeURIComponent(id)}`);
  if (memory?.project !== projectFor(bank)) throw new Error("Запись вне области памяти TaskFlow");
  return {content:memory.content};
}
export async function mnemoForget(id:string,bank?:string): Promise<unknown> {
  await mnemoGet(id,bank);
  return agentMemoryRequest("/forget",{memoryId:id});
}
export async function mnemoAlive(): Promise<{ok:boolean;detail:string}> {
  try { await agentMemoryRequest("/health"); return {ok:true,detail:"AgentMemory на связи"}; }
  catch(e) { return {ok:false,detail:e instanceof Error ? e.message : String(e)}; }
}

/**
 * Smart-поиск Memory (владелец 29.11.2026: «граф и хронология пустые, а
 * smart-search находит лучше»). Отдаёт те же связи `mnemo_id`, что и обычный
 * `/search`, поэтому строки TaskFlow находятся тем же справочником
 * `agentmemory_memory_links`; `title` из ответа — короткий заголовок записи.
 */
export async function mnemoSmartSearch(query: string, limit = 8, bank?: string): Promise<MnemosyneHit[]> {
  const data = await agentMemoryRequest("/smart-search", {query, project: projectFor(bank), limit});
  if (!Array.isArray(data.results)) throw new Error("AgentMemory: неверный ответ smart-search");
  return data.results
    .map((r: any) => ({
      id: String(r.obsId ?? r.id ?? ""),
      content: String(r.title ?? r.content ?? ""),
      score: typeof r.score === "number" ? r.score : undefined,
      timestamp: String(r.timestamp ?? ""),
    }))
    .filter((r: MnemosyneHit) => r.id);
}
