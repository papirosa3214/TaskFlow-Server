// Запись секретов бота в хранилище (дефект D1 живой проверки 12.11.2026).
//
// Симптом был двойной: настоящий токен уходил АРГУМЕНТОМ процесса
// `vault-add.py` (виден любому в `ps`), а через stdin шло описание — то есть
// в хранилище ложился текст «Telegram bot … token» вместо секрета.
//
// Контракт `~/.claude/vault-add.py KEY "описание" [--update]`: значение — только
// stdin. Тест подменяет `spawn` и смотрит, что именно уехало аргументами и что
// легло на stdin.
import { describe, expect, it, vi } from "vitest";

type Recording = { args: string[]; stdin: string };
const calls: Recording[] = [];

vi.mock("node:child_process", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    spawn: (_cmd: string, args: string[]) => {
      const record: Recording = { args, stdin: "" };
      calls.push(record);
      const child: any = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { end: (value: string) => { record.stdin = value; } };
      queueMicrotask(() => child.emit("close", 0));
      return child;
    },
  };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, default: { ...actual.default ?? actual, existsSync: () => true } };
});

describe("секреты Telegram-бота в хранилище", () => {
  it("кладёт значение на stdin, а в аргументах оставляет только ключ и описание", async () => {
    const { storeBotSecrets } = await import("../src/lib/telegramBots.js");
    calls.length = 0;
    await storeBotSecrets("7000003", "123456:tok-secret-value", "integration-secret-value");
    const adds = calls.filter((call) => call.args.some((arg) => arg.endsWith("vault-add.py")));
    expect(adds).toHaveLength(2);
    expect(adds[0].stdin).toBe("123456:tok-secret-value");
    expect(adds[1].stdin).toBe("integration-secret-value");
    expect(adds[0].args).toEqual([expect.stringMatching(/vault-add\.py$/), "TASKFLOW_TG_BOT_7000003_TOKEN", "Telegram bot 7000003 token", "--update"]);
    expect(adds[1].args).toEqual([expect.stringMatching(/vault-add\.py$/), "TASKFLOW_TG_BOT_7000003_SECRET", "Telegram bot 7000003 integration secret", "--update"]);
    // Ни одного секрета в командной строке процесса.
    const argv = adds.map((call) => call.args.join(" ")).join(" ");
    expect(argv).not.toContain("123456:tok-secret-value");
    expect(argv).not.toContain("integration-secret-value");
  });
});
