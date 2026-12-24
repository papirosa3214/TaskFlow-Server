// Единственный транспорт TaskFlow к AgentMemory. Секрет остаётся на .110.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
export const agentMemoryApi = () => (process.env.AGENTMEMORY_API || "http://127.0.0.1:3111").replace(/\/$/, "");
export function agentMemorySecret(): string {
  if (process.env.AGENTMEMORY_SECRET) return process.env.AGENTMEMORY_SECRET.trim();
  const host = new URL(agentMemoryApi()).hostname;
  if (!["localhost", "127.0.0.1", "[::1]"].includes(host)) return "";
  try {
    const env = readFileSync(path.join(homedir(), ".agentmemory/.env"), "utf8");
    const line = env.split("\n").find(l => /^\s*(?:export\s+)?AGENTMEMORY_SECRET\s*=/.test(l));
    const value = line?.slice(line.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "");
    if (value && !value.startsWith("${")) return value;
  } catch { /* canonical secret below */ }
  try { return readFileSync(path.join(homedir(), ".agentmemory/secret"), "utf8").trim(); }
  catch { return ""; }
}
export async function agentMemoryRequest(route: string, body?: unknown, fetchImpl: typeof fetch = fetch): Promise<any> {
  const secret = agentMemorySecret();
  if (!secret) throw new Error("AgentMemory: не найден ключ подключения");
  const response = await fetchImpl(agentMemoryApi() + "/agentmemory" + route, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(120_000),
    ...(body === undefined ? {} : {body: JSON.stringify(body)}),
  });
  if (!response.ok) throw new Error(`AgentMemory ответил ${response.status}`);
  const data = await response.json() as any;
  if (data?.success === false || data?.error || data?.failures?.length) throw new Error("AgentMemory не выполнил операцию");
  return data;
}
export type AgentMemoryHit = {id:string; content:string; score?:number; timestamp?:string; importance?:number};
export async function agentMemorySearch(project: string, query: string, limit = 8, agentId = "*"): Promise<AgentMemoryHit[]> {
  const data = await agentMemoryRequest("/search", {query, project, agentId, limit, targetLayer:"memory", format:"full"});
  if (!Array.isArray(data.results)) throw new Error("AgentMemory: неверный ответ поиска");
  return data.results.map((r:any) => ({id:r.observation?.id ?? r.obsId ?? r.id, content:r.observation?.narrative ?? r.content ?? "", score:r.score, timestamp:String(r.observation?.timestamp ?? "")})).filter((r:AgentMemoryHit)=>r.id);
}
export async function agentMemorySave(content:string, project:string, agentId:string, type="fact"): Promise<string> {
  const data = await agentMemoryRequest("/remember", {content, project, agentId, type});
  const id = data.memory?.id;
  if (!id) throw new Error("AgentMemory: запись не подтверждена");
  return id;
}
