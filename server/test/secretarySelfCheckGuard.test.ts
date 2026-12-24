import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SecretarySelfCheckGuard } from "../src/runtime/secretarySelfCheckGuard.js";

const end = (toolCallId: string, toolName: string, args: unknown, result: unknown, isError = false) => ({
  toolCallId,
  toolName,
  args,
  result,
  isError,
});

const text = (value: string) => ({ content: [{ type: "text", text: value }] });

describe("мягкие хуки самопроверки secretary", () => {
  it("предупреждает на втором подряд точном повторе и не повторяет предупреждение", () => {
    const guard = new SecretarySelfCheckGuard();
    const args = { command: "sed -n '270985,271205p' server/dev-server.log" };
    expect(guard.observe(end("1", "bash", args, text("одни записи")))).toBeNull();
    const nudge = guard.observe(end("2", "bash", args, text("те же записи")));
    expect(nudge).toContain("точный повтор");
    expect(nudge).toContain("не блокирует");
    expect(guard.firedCount).toBe(1);
    expect(guard.observe(end("3", "bash", args, text("те же записи")))).toBeNull();
  });

  it("не считает повтором другой вызов или повтор файла после успешного изменения", () => {
    const guard = new SecretarySelfCheckGuard();
    guard.observe(end("1", "read", { path: "a.ts" }, text("a")));
    expect(guard.observe(end("2", "read", { path: "b.ts" }, text("b")))).toBeNull();
    guard.observe(end("3", "edit", { path: "a.ts" }, text("ok")));
    expect(guard.observe(end("4", "read", { path: "a.ts" }, text("новый текст")))).toBeNull();
    expect(guard.firedCount).toBe(0);
  });

  it("после трёх разных проверок одной цели с одинаковым результатом советует сменить гипотезу", () => {
    const guard = new SecretarySelfCheckGuard();
    expect(guard.observe(end("1", "read", { path: "server/src/a.ts" }, text("нет кода")))).toBeNull();
    expect(guard.observe(end("2", "grep", { pattern: "Foo", path: "server/src/a.ts" }, text("нет кода")))).toBeNull();
    const nudge = guard.observe(end("3", "bash", { command: "cat server/src/a.ts" }, text("нет кода")));
    expect(nudge?.toLowerCase()).toContain("три проверки");
    expect(nudge).toContain("результат не изменился");
    expect(nudge).toContain("Смени гипотезу");
  });

  it("различающиеся результаты и различающиеся цели не образуют серию без продвижения", () => {
    const guard = new SecretarySelfCheckGuard();
    guard.observe(end("1", "read", { path: "a.ts" }, text("a")));
    guard.observe(end("2", "grep", { pattern: "x", path: "a.ts" }, text("b")));
    expect(guard.observe(end("3", "read", { path: "b.ts" }, text("b")))).toBeNull();
    expect(guard.firedCount).toBe(0);
  });

  it("пишет файл в workspace и обрывает серию чтений без результата", () => {
    const guard = new SecretarySelfCheckGuard();
    guard.observe(end("1", "read", { path: "a.ts" }, text("a")));
    expect(guard.observe(end("2", "grep", { pattern: "x", path: "a.ts" }, text("a")))).toBeNull();
    guard.observe(end("3", "write", { path: "report.md" }, text("ok")));
    expect(guard.observe(end("4", "read", { path: "a.ts" }, text("a")))).toBeNull();
    expect(guard.observe(end("5", "grep", { pattern: "x", path: "a.ts" }, text("a")))).toBeNull();
    expect(guard.firedCount).toBe(0);
  });

  it("после двух последовательных отказов доступа предлагает источник или вопрос владельцу", () => {
    const guard = new SecretarySelfCheckGuard();
    const denied = { error: "Permission denied", name: "EACCES" };
    expect(guard.observe(end("1", "read", { path: "/phone/crash.ips" }, denied, true))).toBeNull();
    const nudge = guard.observe(end("2", "bash", { command: "idevice_id -l" }, { error: "нет доступа к устройству" }, true));
    expect(nudge?.toLowerCase()).toContain("два отказа доступа");
    expect(nudge).toContain("источник");
    expect(nudge).toContain("спроси владельца");
    expect(nudge).toContain("не блокирует");
  });

  it("успешный вызов сбрасывает серию отказов; сообщение об ошибке в обычном тексте — не отказ", () => {
    const guard = new SecretarySelfCheckGuard();
    guard.observe(end("1", "read", {path:"a"}, { error: "EACCES: permission denied" }, true));
    guard.observe(end("2", "read", {path:"b"}, text("ok")));
    guard.observe(end("3", "read", {path:"c"}, { error: "EACCES: permission denied" }, true));
    expect(guard.firedCount).toBe(0);
    guard.observe(end("4", "read", {path:"d"}, text("EACCES: permission denied в журнале")));
    guard.observe(end("5", "read", {path:"e"}, { error: "EACCES: permission denied" }, true));
    expect(guard.firedCount).toBe(0);
  });

  it("не хранит секреты и не шумит после предупреждения в пределах трёх шагов", () => {
    const guard = new SecretarySelfCheckGuard();
    const secret = "sk-super-secret-token";
    guard.observe(end("1", "read", { path: "a" }, text(secret)));
    guard.observe(end("2", "read", { path: "a" }, text(secret)));
    expect(JSON.stringify(guard)).not.toContain(secret);
    guard.observe(end("3", "read", { path: "a" }, text(secret)));
    expect(guard.observe(end("4", "read", { path: "a" }, text(secret)))).toBeNull();
  });
});
