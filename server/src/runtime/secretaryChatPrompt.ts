import { hostname } from "node:os";
import { getSetting } from "../lib/serverSettings.js";

// The user turn carries facts. Persistent instructions are loaded from the role files.
export function roleChatInputData(values:{participants?:string;history?:string;userText?:string;team?:string;intent?:string},role:string):string {
 return JSON.stringify({
  participants:values.participants??"",history:values.history??"",message:values.userText??"",
  ...(values.team ? {team:values.team} : {}),
  ...(role === "secretary" ? {server_ip:process.env.TASKFLOW_SERVER_IP || "127.0.0.1",server_hostname:hostname()} : {}),
  ...(values.intent ? {intent_estimate:values.intent} : {}),
 },null,2);
}
export function chatRuntimeGuidanceEnabled(_role:string):boolean { return true; }

// Владелец 03.12.2026: сторожей топтания (ThrashGuard) и ритма статуса
// (StatusRhythmGuard) выключить полностью — их подсказки в чате мешают и на
// деле не ускоряют работу. Теперь это переключатели в «Подсказках и
// автозапусках»; дефолт остаётся выключенным.
export function thrashGuardEnabled(_role:string):boolean {
  try { return getSetting("hint_thrash_guard_enabled"); } catch { return false; }
}

export function statusRhythmGuardEnabled(_role:string):boolean {
  try { return getSetting("hint_status_rhythm_enabled"); } catch { return false; }
}

export function memoryConsultationEnabled():boolean {
  try { return getSetting("hint_memory_consultation_enabled"); } catch { return true; }
}
