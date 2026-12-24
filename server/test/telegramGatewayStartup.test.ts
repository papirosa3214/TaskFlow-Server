// Шлюз бота обязан подниматься. Красный до правки: журнал (`log`) был объявлен
// `const` НИЖЕ вызова `await loadCredentials()`, который в него пишет, — шлюз
// падал с «Cannot access 'log' before initialization», systemd перезапускал его
// каждые 5 секунд, и бот молча не отвечал вовсе.
import { spawn } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("запуск шлюза Telegram", () => {
  it("стартует и сообщает о настройках, не падая на объявлении журнала", async () => {
    const gateway = path.resolve("integrations/telegram-gateway/gateway.mjs");
    const child = spawn(process.execPath, [gateway], {
      env: {
        ...process.env,
        TASKFLOW_TELEGRAM_BOT_ID: "42",
        TELEGRAM_API_BASE: "http://127.0.0.1:9",
        TASKFLOW_API_URL: "http://127.0.0.1:9",
        TASKFLOW_VAULT_GET: "/nonexistent/vault-get.py",
        TELEGRAM_BOT_TOKEN: "",
        TASKFLOW_TELEGRAM_INTEGRATION_SECRET: "",
        TASKFLOW_TELEGRAM_BOOTSTRAP_SECRET: "",
        TASKFLOW_TELEGRAM_STREAM: "off",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (chunk) => (out += String(chunk)));
    child.stderr.on("data", (chunk) => (out += String(chunk)));
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    child.kill("SIGTERM");
    expect(out).not.toMatch(/Cannot access 'log' before initialization/);
    expect(out).toMatch(/credentials_missing|credentials_ready/);
  }, 25_000);
});
