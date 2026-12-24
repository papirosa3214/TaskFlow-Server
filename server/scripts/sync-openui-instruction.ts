/** Run from server/: tsx scripts/sync-openui-instruction.ts [--check]
 *
 *  Инструкция OpenUI больше не вставляется в SYSTEM.md ролей. Она живёт
 *  навыком `server/scripts/shared-skills/openui/`:
 *  - PROMPT.md — правила формата;
 *  - COMPONENTS.md — сигнатуры компонентов.
 *  Скрипт переписывает оба файла из реестра `openUIInstruction()`, чтобы навык
 *  не расходился с каталогом компонентов. `--check` только проверяет.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openUIInstruction } from "../src/lib/openUI.js";

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "shared-skills", "openui");
const check = process.argv.includes("--check");
const lines = openUIInstruction().trim().split("\n");
const componentStart = lines.findIndex((line) => /^[A-Z][A-Za-z]+\(/.test(line));
const tailStart = lines.findLastIndex((line) => line.includes("Ограда ```openui"));
if (componentStart < 0 || tailStart <= componentStart) throw new Error("Не удалось разобрать openUIInstruction(): нет списка компонентов");

const promptText = [
  ...lines.slice(0, componentStart),
  ...lines.slice(tailStart),
].join("\n").trim() + "\n\nКомпоненты и их сигнатуры — в `COMPONENTS.md`; примеры — в `examples/`.\n";
const componentsText = "# Компоненты OpenUI (сигнатуры)\n\n" +
  lines.slice(componentStart, tailStart).join("\n").trim() + "\n";

const targets: Array<[string, string]> = [
  [path.join(dir, "PROMPT.md"), promptText],
  [path.join(dir, "COMPONENTS.md"), componentsText],
];
const stale: string[] = [];
for (const [file, text] of targets) {
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  if (current === text) continue;
  stale.push(path.basename(file));
  if (!check) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}
console.log((check ? "расходится: " : "обновлено: ") + (stale.join(", ") || "—"));
if (check && stale.length) process.exitCode = 1;
