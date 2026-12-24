import { describe, expect, it } from "vitest";
import { looksBinary } from "../src/lib/ragflowClient.js";

describe("документ базы знаний: двоичный файл или текст", () => {
  it("markdown и обычный текст читаются как текст", () => {
    expect(looksBinary("---\ntitle: Документ\n---\n# Заголовок\nТекст на русском")).toBe(false);
    expect(looksBinary("")).toBe(false);
  });
  it("PDF, офисные файлы и нулевые байты — двоичные", () => {
    expect(looksBinary("%PDF-1.7\n%âãÏÓ")).toBe(true);
    expect(looksBinary("PK\u0003\u0004word/document.xml")).toBe(true);
    expect(looksBinary("abc\u0000def")).toBe(true);
    expect(looksBinary("�".repeat(30))).toBe(true);
  });
});
