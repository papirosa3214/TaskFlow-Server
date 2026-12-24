import { execFile } from "node:child_process";
import { promisify } from "node:util";

/**
 * Управление шлюзами ботов (схема: docs/2026-11-12-telegram-multi-bot-scheme.md).
 *
 * Один бот — один экземпляр юнита `taskflow-telegram-gateway@<bot_id>.service`.
 * Сервер — единственный, кто запускает и гасит шлюзы; шлюз только сообщает
 * факты. Всё через `systemctl --user`, без sudo: сервер и шлюзы живут под одним
 * пользователем.
 *
 * Выключатели (нужны тестам и стендам без systemd):
 *  • `TASKFLOW_GATEWAY_DISABLED=1` — управление не выполняется, ответ «disabled»;
 *  • `TASKFLOW_GATEWAY_SYSTEMCTL` — путь к подменному systemctl.
 */
const exec = promisify(execFile);

export type GatewayAction = "start" | "stop" | "restart";
export type GatewayState = "active" | "inactive" | "failed" | "unknown" | "disabled";

export const TELEGRAM_GATEWAY_UNIT = "taskflow-telegram-gateway";

export function gatewayUnitName(botId: string): string {
  return `${TELEGRAM_GATEWAY_UNIT}@${String(botId).trim()}.service`;
}

function systemctlPath(): string {
  return process.env.TASKFLOW_GATEWAY_SYSTEMCTL || "systemctl";
}

export function gatewayManagementEnabled(): boolean {
  return String(process.env.TASKFLOW_GATEWAY_DISABLED ?? "").trim() !== "1";
}

async function systemctl(args: string[]): Promise<{ ok: boolean; out: string; error: string | null }> {
  try {
    const result = await exec(systemctlPath(), ["--user", ...args], { timeout: 15_000 });
    return { ok: true, out: String(result.stdout ?? "").trim(), error: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, out: "", error: message.slice(0, 300) };
  }
}

/**
 * Запустить/остановить/перезапустить шлюз бота. Возвращает факт, а не бросает:
 * упавший шлюз не роняет сервер — он попадает в состояние бота и `last_error`.
 */
export async function controlGateway(botId: string, action: GatewayAction): Promise<{ state: GatewayState; error: string | null }> {
  if (!gatewayManagementEnabled()) return { state: "disabled", error: null };
  const unit = gatewayUnitName(botId);
  const verb = action === "start" ? "enable" : action;
  const args = action === "start" ? ["enable", "--now", unit] : [verb, unit];
  const result = await systemctl(args);
  if (!result.ok) return { state: "unknown", error: result.error };
  return { state: await gatewayState(botId), error: null };
}

/** Текущее состояние шлюза по systemd; `unknown` — спросить не удалось. */
export async function gatewayState(botId: string): Promise<GatewayState> {
  if (!gatewayManagementEnabled()) return "disabled";
  const result = await systemctl(["is-active", gatewayUnitName(botId)]);
  const value = result.out.split("\n")[0].trim();
  if (value === "active" || value === "inactive" || value === "failed") return value;
  return result.ok ? "unknown" : "unknown";
}

/**
 * Шлюз поднялся? Проверка через 3 с после `start` — как в схеме: systemd не
 * ждёт первого getUpdates, поэтому «enable --now» сам по себе ещё не живость.
 */
export async function waitGatewayReady(botId: string, timeoutMs = 6_000): Promise<{ state: GatewayState; error: string | null }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await gatewayState(botId);
    if (state === "active") return { state, error: null };
    if (state === "failed") return { state, error: "gateway_failed" };
    if (Date.now() >= deadline) return { state, error: null };
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}
