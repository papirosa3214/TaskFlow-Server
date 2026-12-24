import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createMcpStatusProbe,
  createVaultTokenReader,
  emptyMcpConnection,
} from "./mcpAdapter.js";

type ProbeStatus = {
  connected: boolean;
  toolCount: number;
  error?: string;
  url: string;
};

const saved = { ...process.env };

afterEach(() => {
  process.env = { ...saved };
});

describe("общий шаблон MCP-адаптеров", () => {
  it("пустое подключение закрывается без ошибки", async () => {
    const connection = emptyMcpConnection();
    expect(connection.tools).toEqual([]);
    await expect(connection.close()).resolves.toBeUndefined();
  });

  it("токен: прямой env важнее хранилища, сбой хранилища виден и не кешируется", async () => {
    const reader = createVaultTokenReader({
      envToken: "TEST_MCP_TOKEN",
      envVaultKey: "TEST_MCP_VAULT_KEY",
      defaultVaultKey: "test_mcp",
    });
    process.env.TEST_MCP_TOKEN = "from-env";
    process.env.TASKFLOW_VAULT_GET = "/bin/false";
    await expect(reader()).resolves.toBe("from-env");

    delete process.env.TEST_MCP_TOKEN;
    process.env.TEST_MCP_VAULT_KEY = "missing_key";
    await expect(reader()).rejects.toThrow(/хранилище не отдало ключ missing_key/);
  });

  it("снимок для «Интеграций» живёт в кеше и не врёт при смене адреса", async () => {
    let target = "http://a/mcp";
    let calls = 0;
    const probe = vi.fn(async () => {
      calls += 1;
      return emptyMcpConnection();
    });
    const status = createMcpStatusProbe<ProbeStatus>({
      target: () => target,
      probe,
      build: (url, fields) => ({ ...fields, url }),
    });

    const first = await status(60_000);
    const second = await status(60_000);
    expect(second).toBe(first);
    expect(calls).toBe(1);

    target = "http://b/mcp";
    const third = await status(60_000);
    expect(third.url).toBe("http://b/mcp");
    expect(calls).toBe(2);
  });

  it("сбой пробы не роняет экран: connected=false и причина в пределах 200 символов", async () => {
    const status = createMcpStatusProbe<ProbeStatus>({
      target: () => "http://a/mcp",
      probe: async () => {
        throw new Error("x".repeat(300));
      },
      build: (url, fields) => ({ ...fields, url }),
    });
    const row = await status(0);
    expect(row.connected).toBe(false);
    expect(row.toolCount).toBe(0);
    expect(row.error).toHaveLength(200);
  });
});
