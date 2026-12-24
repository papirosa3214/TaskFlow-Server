import { describe, it, expect } from "vitest";
import {
  factClaimNudge,
  newFactClaimState,
  observeProbe,
  unsourcedClaims,
} from "../src/runtime/factClaimGuard.js";

describe("страж «факт без источника»", () => {
  it("ловит выдуманный адрес, когда в ходе ничего не читали", () => {
    const state = newFactClaimState();
    const text = "curl -X POST http://192.0.2.110:3001/api/infra/installer/run";
    const claims = unsourcedClaims(text, state);
    expect(claims.map((c) => c.token)).toContain("192.0.2.110:3001");
    expect(factClaimNudge(text, state)).toContain("без проверки");
  });

  it("молчит, если этот адрес реально читали в этом ходе", () => {
    const state = newFactClaimState();
    // Живой ответ службы health содержит тот самый host:port — это и есть проверка.
    observeProbe(state, "bash", { command: "curl -s http://192.0.2.102:8791/health" },
      '{"ok":true,"running":null,"service":"http://192.0.2.102:8791"}');
    const claims = unsourcedClaims("Служба слушает http://192.0.2.102:8791/install/taskflow", state)
      .map((c) => c.token.toLowerCase());
    expect(claims).not.toContain("192.0.2.102:8791");
  });

  it("снимает вопрос, если в ответе назван источник", () => {
    const state = newFactClaimState();
    const text = "Порт 8791 — источник: /Users/taskflow/Library/Application Support/InfraPanelInstaller/installer.py";
    expect(unsourcedClaims(text, state)).toEqual([]);
  });

  it("ловит метку launchd без источника", () => {
    const state = newFactClaimState();
    const claims = unsourcedClaims("Служба com.maksim.app-installer в gui/501", state);
    expect(claims.some((c) => c.kind === "label")).toBe(true);
  });

  it("одна подсказка за ход, повторно не долбит", () => {
    const state = newFactClaimState();
    const text = "Маршрут http://10.0.0.5:8080/run";
    expect(factClaimNudge(text, state)).not.toBeNull();
    expect(factClaimNudge(text, state)).toBeNull();
  });

  it("обычный ответ без машинных фактов не трогает", () => {
    const state = newFactClaimState();
    expect(factClaimNudge("Сделал, проверка прошла: 11 файлов, 112 тестов зелёные.", state)).toBeNull();
  });

  it("имя файла, прочитанного в ходе, засчитывается как проверка метки", () => {
    const state = newFactClaimState();
    observeProbe(state, "read", { path: "/Users/taskflow/Library/LaunchAgents/com.maksim.app-installer.plist" }, "KeepAlive true");
    expect(unsourcedClaims("Агент com.maksim.app-installer запускает installer.py", state)).toEqual([]);
  });
});
