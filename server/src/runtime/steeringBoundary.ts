import {STEERING_REFUSAL} from "./serverRefusal.js";
/** SDK drains steering after a tool batch. Defer not-yet-started calls so
 * the next model request can reconsider them with the new user message.
 * Every original toolCall still receives a result; no transcript holes.
 * External CLI sessions expose no Agent hooks and are intentionally untouched.
 *
 * Служебные подсказки сервера (taskflow_server_guidance) кладутся в очередь
 * агента, но вызовы НЕ снимают (владелец 29.11.2026): подсказка должна просто
 * добавиться в следующий запрос, а не прерывать уже начатую очередь. Раньше
 * каждый инфо-напоминание рвало пачку вызовов ответом «Действие не начато» —
 * отсюда большинство «ошибок» в статистике хода. Снимает вызовы только
 * уточнение владельца посреди хода (session.getSteeringMessages()).
 */
export function installSteeringBoundary(session: any): void {
 const agent=session.agent;
 if(!agent || typeof session.getSteeringMessages!=="function")return;
 if(installed.has(agent))return;
 installed.add(agent);
 const pendingRefusal=()=>session.getSteeringMessages().length?STEERING_REFUSAL:null;
 const before=agent.beforeToolCall;
 agent.toolExecution="sequential";
 agent.beforeToolCall=async (...args:any[])=>{
  const pending=pendingRefusal();
  if(pending)return {block:true,reason:pending};
  const result=await before?.apply(agent,args);
  // A message may arrive while an existing async access/extension hook runs.
  const arrived=pendingRefusal();
  if(!result?.block && arrived)return {block:true,reason:arrived};
  return result;
 };
}
const installed=new WeakSet<object>();
