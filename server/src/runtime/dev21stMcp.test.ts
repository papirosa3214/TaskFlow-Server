import { describe, expect, it } from "vitest";
import { DEV21ST_PREFIX, dev21stRoleAllowed, dev21stUrl } from "./dev21stMcp.js";
import { isOnDemandOperation } from "./roleToolCatalog.js";

// 21st.dev — библиотека компонентов для ролей, которые пишут интерфейсы
// (владелец 11.12.2026). Проверяем границы: кому доступно, какой адрес и что
// инструменты не висят в каждом запросе.
describe("21st MCP", () => {
  it("инструменты необязательные: грузятся по требованию", () => {
    expect(isOnDemandOperation(DEV21ST_PREFIX + "find")).toBe(true);
  });

  it("адрес по умолчанию — hosted MCP 21st", () => {
    const saved = process.env.TASKFLOW_21ST_MCP_URL;
    delete process.env.TASKFLOW_21ST_MCP_URL;
    expect(dev21stUrl()).toBe("https://21st.dev/api/mcp");
    process.env.TASKFLOW_21ST_MCP_URL = "http://127.0.0.1:9999/mcp";
    expect(dev21stUrl()).toBe("http://127.0.0.1:9999/mcp");
    if (saved === undefined) delete process.env.TASKFLOW_21ST_MCP_URL;
    else process.env.TASKFLOW_21ST_MCP_URL = saved;
  });

  it("доступно ролям, которые пишут интерфейсы, и не всем остальным", () => {
    for (const role of ["secretary", "builder", "designer", "architect"]) {
      expect(dev21stRoleAllowed(role)).toBe(true);
    }
    for (const role of ["analyst", "researcher", "qa"]) {
      expect(dev21stRoleAllowed(role)).toBe(false);
    }
  });
});
