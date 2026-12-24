import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SecretSink } from "./secretInputStore.js";

/**
 * Доставка одноразового значения защищённому обработчику (10.12.2026).
 *
 * Правила, ради которых этот файл отдельный:
 *   - значение НЕ идёт в argv (его видно в `ps`), не пишется в журнал и не
 *     возвращается вызывающему;
 *   - пароль Bitwarden передаётся дочернему `bw` через отдельную переменную
 *     окружения ЭТОГО процесса (`--passwordenv`), а не через общий env сервера;
 *   - сессия Bitwarden (`BW_SESSION`) сохраняется в файл 0600 в домашней папке
 *     и тоже не печатается;
 *   - после доставки буфер значения затирается.
 */

const BW = process.env.BW_BIN || "bw";
const BW_CONFIG_DIR = path.join(os.homedir(), ".config", "Bitwarden CLI");
const BW_SESSION_FILE = process.env.BW_SESSION_FILE || path.join(os.homedir(), ".config", "taskflow", "bw-session");

export type SinkOutcome = { ok: true; summary: string } | { ok: false; error: string; retrySafe?: boolean };

function brokerUrl(): string {
  return process.env.TASKFLOW_SECRET_BROKER_URL || "http://127.0.0.1:28443";
}

function brokerToken(): string | null {
  const file = process.env.TASKFLOW_SECRET_BROKER_TOKEN_PATH ||
    path.join(os.homedir(), ".config", "taskflow", "secret-broker-owner.token");
  try {
    const token = fs.readFileSync(file, "utf8").trim();
    return token || null;
  } catch {
    return null;
  }
}

function runBw(args: string[], env: Record<string, string>, timeoutMs = 45_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(BW, args, {
      timeout: timeoutMs,
      maxBuffer: 1_000_000,
      env: { ...process.env, ...env, BITWARDENCLI_APPDATA_DIR: BW_CONFIG_DIR },
    }, (error, stdout, stderr) => {
      const code = error && typeof (error as any).code === "number" ? (error as any).code : error ? 1 : 0;
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

/** Сообщения bw — без эха ввода; наружу отдаём только понятный код. */
function bwFailure(stderr: string): string {
  if (/two-step|2fa|two factor/i.test(stderr)) return "Нужен второй шаг входа (2FA); отключать защиту не нужно.";
  if (/username or password is incorrect|invalid/i.test(stderr)) return "Неверный логин или мастер-пароль.";
  if (/ENOTFOUND|EAI_AGAIN|network|connect/i.test(stderr)) return "Bitwarden недоступен по сети.";
  return "Bitwarden отклонил вход.";
}

export async function deliverSecret(sink: SecretSink, value: Buffer, operation?: {id:string;confirmed:boolean}): Promise<SinkOutcome> {
  try {
    switch (sink.kind) {
      case "fields": {
        const values = JSON.parse(value.toString("utf8")) as Record<string,string>;
        try {
          const items = [];
          for (const field of sink.fields) {
            if (field.sink.kind !== "broker_secret") return {ok:false,error:"Пакет поддерживает только атомарное сохранение в брокер.",retrySafe:true};
            items.push({id:field.sink.secret_id,name:field.sink.name,origin:field.sink.origin,header_name:"Authorization",value:values[field.id]});
          }
          return await putBrokerBatch(items, operation);
        } finally { for (const key of Object.keys(values)) delete values[key]; }
      }
      case "broker_secret":
        return await putBrokerBatch([{id:sink.secret_id,name:sink.name,origin:sink.origin,header_name:"Authorization",value:value.toString("utf8")}], operation);
      case "bitwarden_login":
        return await bitwardenLogin(sink.email, sink.server, value);
      case "bitwarden_unlock":
        return await bitwardenUnlock(value);
      default:
        return { ok: false, error: "Неизвестный получатель значения." };
    }
  } finally {
    value.fill(0);
  }
}

export async function brokerBatchCommitted(id:string): Promise<boolean | null> {
  const token=brokerToken();if(!token || !/^[a-f0-9]{32}$/.test(id))return null;
  try {
    const response=await fetch(`${brokerUrl()}/owner-api/secret-batches/${id}`,{headers:{authorization:`Bearer ${token}`},signal:AbortSignal.timeout(8000)});
    if(!response.ok)return null;
    const result=await response.json() as {committed?:unknown};
    return typeof result.committed === "boolean" ? result.committed : null;
  } catch {return null;}
}
async function putBrokerBatch(items: Array<{id:string;name:string;origin:string;header_name:string;value:string}>, operation?: {id:string;confirmed:boolean}): Promise<SinkOutcome> {
  const token=brokerToken();
  if (!token || !operation?.confirmed || !/^[a-f0-9]{32}$/.test(operation.id))
    return {ok:false,error:"Нужно подтверждение постоянного сохранения и настроенный брокер.",retrySafe:true};
  try {
    const response=await fetch(`${brokerUrl()}/owner-api/secret-batches/${operation.id}`,{method:"PUT",headers:{authorization:`Bearer ${token}`,"content-type":"application/json"},body:JSON.stringify({confirmed:true,items}),signal:AbortSignal.timeout(8000)});
    if(response.ok){ const result=await response.json() as {committed?:boolean};if(result.committed===true)return {ok:true,summary:"Все секреты сохранены атомарно."}; }
    if(response.status===422){
      const result=await response.json() as {rolled_back?:boolean};
      if(result.rolled_back===true)return {ok:false,error:"Сохранение отменено целиком; прежние секреты не изменены. Можно начать заново.",retrySafe:true};
    }
    if(response.status===400)return {ok:false,error:"Данные отклонены до сохранения. Можно начать заново.",retrySafe:true};
  } catch { /* Do not repeat a write after losing its response. */ }
  if(await brokerBatchCommitted(operation.id)===true)
    return {ok:true,summary:"Сохранение подтверждено квитанцией операции."};
  return {ok:false,error:"Исход сохранения не подтверждён. Повтор запрещён до проверки операции."};
}

async function bitwardenLogin(email: string, server: "EU" | "US", value: Buffer): Promise<SinkOutcome> {
  const serverUrl = server === "EU" ? "https://vault.bitwarden.eu" : "https://vault.bitwarden.com";
  const cfg = await runBw(["config", "server", serverUrl], {});
  if (cfg.code !== 0) return { ok: false, error: "Не удалось выбрать сервер Bitwarden." };

  // Значение уходит дочернему процессу переменной окружения и только ей.
  const env = { TF_BW_PASSWORD: value.toString("utf8") };
  const login = await runBw(["login", email, "--passwordenv", "TF_BW_PASSWORD", "--raw"], env, 60_000);
  if (login.code !== 0) return { ok: false, error: bwFailure(login.stderr), retrySafe: /invalid master password|invalid username or password|username or password is incorrect/i.test(login.stderr) };

  const session = login.stdout.trim();
  if (!session) return { ok: false, error: "Bitwarden не вернул сессию." };
  fs.mkdirSync(path.dirname(BW_SESSION_FILE), { recursive: true, mode: 0o700 });
  fs.writeFileSync(BW_SESSION_FILE, session, { mode: 0o600 });
  return { ok: true, summary: "Вход в Bitwarden выполнен, сессия сохранена (unlock при необходимости)." };
}

async function bitwardenUnlock(value: Buffer): Promise<SinkOutcome> {
  const env = { TF_BW_PASSWORD: value.toString("utf8") };
  const unlock = await runBw(["unlock", "--passwordenv", "TF_BW_PASSWORD", "--raw"], env, 60_000);
  if (unlock.code !== 0) return { ok: false, error: bwFailure(unlock.stderr), retrySafe: /invalid master password|invalid password|password is incorrect/i.test(unlock.stderr) };
  const session = unlock.stdout.trim();
  if (!session) return { ok: false, error: "Bitwarden не вернул сессию." };
  fs.mkdirSync(path.dirname(BW_SESSION_FILE), { recursive: true, mode: 0o700 });
  fs.writeFileSync(BW_SESSION_FILE, session, { mode: 0o600 });
  return { ok: true, summary: "Хранилище Bitwarden разблокировано, сессия сохранена." };
}

/** Read-only reconciliation: never treats unauthenticated as permission to resend. */
export async function confirmedBitwardenLogin(sink: SecretSink): Promise<boolean> {
  if (sink.kind !== "bitwarden_login") return false;
  const result = await runBw(["status"], {}, 10_000);
  if (result.code !== 0) return false;
  try {
    const status = JSON.parse(result.stdout);
    const expected = sink.server === "EU" ? "https://vault.bitwarden.eu" : "https://vault.bitwarden.com";
    return ["locked", "unlocked"].includes(status.status) &&
      status.serverUrl === expected && typeof status.userEmail === "string" &&
      status.userEmail.toLowerCase() === sink.email.toLowerCase();
  } catch { return false; }
}
