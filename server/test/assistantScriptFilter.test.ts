import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assistantScriptTools } from "../src/runtime/assistantChatScripts.js";

const scope = (root: string) => ({
  root, workspace: { name: "W", cwd: root, branch: null }, projects: () => [], unavailable: false,
});

describe("taskflow_script: жёсткая фильтрация файлов", () => {
  it("grep возвращает только совпадения и не пропускает секретные файлы", async () => {
    const root = await mkdtemp(join(tmpdir(), "tf-script-filter-"));
    try {
      await mkdir(join(root, "logs"));
      const big = Array.from({ length: 5000 }, (_, i) => i === 2500 ? "NEEDLE found here" : `line ${i} filler filler filler`).join("\n");
      await writeFile(join(root, "logs/big.log"), big);
      await writeFile(join(root, "logs/secret-token.txt"), "NEEDLE secret\n");
      const tool = assistantScriptTools([], scope(root))[0] as any;
      const result = await tool.execute("g", { operation: "grep", path: "logs", pattern: "NEEDLE" });
      const text = result.content[0].text;
      expect(text.length).toBeLessThanOrEqual(1100);
      expect(JSON.parse(text)).toMatchObject({
        operation: "grep", total: 1,
        items: [{ path: "logs/big.log", line: 2501, text: "NEEDLE found here" }],
      });
      await expect(tool.execute("x", { operation: "grep", path: "../", pattern: "x" })).rejects.toThrow("вне доступной");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("grep с context возвращает точные строки и объединяет пересекающиеся диапазоны", async () => {
    const root = await mkdtemp(join(tmpdir(), "tf-script-context-"));
    try {
      const long = "  " + "x".repeat(300) + " NEEDLE";
      const code = ["first", "  before", long, "  between", "NEEDLE second", "  after", "last"];
      await writeFile(join(root, "View.swift"), code.join("\n"));
      await writeFile(join(root, "secret-token.swift"), "NEEDLE private");
      const tool = assistantScriptTools([], scope(root))[0] as any;
      expect(tool.parameters.properties.context).toBeDefined();
      const result = await tool.execute("g", { operation: "grep", path: ".", glob:"*.swift", pattern: "NEEDLE", context: 1, limit: 3 });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed).toMatchObject({operation:"grep",total:2,shown:1,truncated:false,items:[{
        path:"View.swift",start_line:2,end_line:6,match_lines:[3,5],text:code.slice(1,6).join("\n"),
      }]});
      expect(result.content[0].text).not.toContain("private");
    } finally { await rm(root,{recursive:true,force:true}); }
  });

  it("grep с context не обрезает код посередине и явно сообщает о непоместившемся блоке", async () => {
    const root = await mkdtemp(join(tmpdir(), "tf-script-context-cap-"));
    try {
      const lines = ["NEEDLE " + "x".repeat(5000), "next", "NEEDLE small"];
      await writeFile(join(root, "Code.ts"), lines.join("\n"));
      const tool = assistantScriptTools([], scope(root))[0] as any;
      const result = await tool.execute("g", {operation:"grep",path:".",pattern:"NEEDLE",context:0,limit:3});
      expect(result.content[0].text.length).toBeLessThanOrEqual(1100);
      const expanded = await tool.execute("g2", {operation:"grep",path:".",pattern:"NEEDLE",context:1,limit:3});
      const parsed = JSON.parse(expanded.content[0].text);
      expect(expanded.content[0].text.length).toBeLessThanOrEqual(3800);
      expect(parsed).toMatchObject({operation:"grep",total:2,truncated:true,items:[{path:"Code.ts",start_line:1,end_line:3,match_lines:[1,3],omitted:true}]});
      expect(parsed.items[0].text).toBeUndefined();
      await expect(tool.execute("invalid", {operation:"grep",path:".",pattern:"NEEDLE",context:31})).rejects.toThrow("context");
    } finally { await rm(root,{recursive:true,force:true}); }
  });

  it("jq_file фильтрует большой JSON по пути без чтения файла в контекст", async () => {
    const root = await mkdtemp(join(tmpdir(), "tf-script-filter-"));
    try {
      const items = Array.from({ length: 2000 }, (_, i) => ({ id: i, keep: i === 1000, text: "x".repeat(100) }));
      await writeFile(join(root, "data.json"), JSON.stringify({ items }));
      const tool = assistantScriptTools([], scope(root))[0] as any;
      const result = await tool.execute("j", {
        operation: "jq_file", path: "data.json",
        program: ".items | map(select(.keep)) | map({id, length: (.text | length)})",
      });
      const text = result.content[0].text;
      expect(text.length).toBeLessThanOrEqual(1100);
      expect(JSON.parse(text)).toMatchObject({ operation: "jq_file", total: 1, items: [{ id: 1000, length: 100 }] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
