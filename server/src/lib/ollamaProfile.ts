// Single profile for the user's resident Qwen. Other selected models keep their
// requested context. This changes runner capacity, not prompt or output budgets.
export const OLLAMA_QWEN_MODEL="qwen3.5:9b";
export const OLLAMA_QWEN_CONTEXT=65_536;
export type OllamaPriority="critical"|"interactive"|"background";
export const OLLAMA_PRIORITY_HEADER="x-taskflow-ollama-priority";
export function isProfiledQwen(model:unknown):boolean {
  return typeof model==="string"&&model.toLowerCase()===OLLAMA_QWEN_MODEL;
}
export function localContextFor(model:string, fallback:number):number {
  return isProfiledQwen(model)?OLLAMA_QWEN_CONTEXT:fallback;
}
export function localPriorityHeaders(priority:OllamaPriority):Record<string,string>{
  return {[OLLAMA_PRIORITY_HEADER]:priority};
}
