import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  zipEntryNames,
  cacheStore,
  cached,
  clearClawhubCache,
  parseSkillRef,
  skillFolderName,
  skillRoot,
  toCatalogItem,
} from "./clawhub.js";

describe("ClawHub: разбор ссылки и имён", () => {
  it("owner/slug разбирается, @ и пробелы снимаются", () => {
    expect(parseSkillRef(" @pskoett/self-improving-agent ")).toEqual({
      owner: "pskoett",
      slug: "self-improving-agent",
    });
  });

  it("без owner и с обходом пути — 422", () => {
    expect(() => parseSkillRef("self-improving-agent")).toThrow();
    expect(() => parseSkillRef("owner/../../etc")).toThrow();
    expect(() => parseSkillRef("owner/slug/extra")).toThrow();
  });

  it("имя папки навыка — только [a-z0-9-], без ведущих дефисов", () => {
    expect(skillFolderName("self-improving-agent")).toBe("self-improving-agent");
    expect(skillFolderName("../Evil Name/../x")).toBe("evil-name-x");
    expect(skillFolderName("slug", "My Skill")).toBe("my-skill");
    expect(() => skillFolderName("slug", "ЖЖ")).toThrow();
  });

  it("корень навыка: SKILL.md в корне или в единственной вложенной папке", () => {
    expect(skillRoot(["SKILL.md", "scripts/run.py"])).toBe("");
    expect(skillRoot(["my-skill/SKILL.md", "my-skill/a.md"])).toBe("my-skill");
    expect(skillRoot(["a/SKILL.md", "b/SKILL.md"])).toBeNull();
    expect(skillRoot(["readme.md"])).toBeNull();
  });
});

describe("ClawHub: элемент каталога", () => {
  it("из поиска берёт ownerHandle и число загрузок", () => {
    const item = toCatalogItem(
      {
        slug: "self-improving-agent",
        displayName: "Self Improving Agent",
        downloads: 492992,
        native: { ownerHandle: "pskoett", skill: { summary: "learns from mistakes" } },
      },
      "search",
    );
    expect(item).toMatchObject({
      ref: "pskoett/self-improving-agent",
      owner: "pskoett",
      downloads: 492992,
      summary: "learns from mistakes",
      url: "https://clawhub.ai/pskoett/skills/self-improving-agent",
    });
  });

  it("без владельца элемент не попадает в каталог", () => {
    expect(toCatalogItem({ slug: "x", native: {} }, "search")).toBeNull();
  });
});

describe("ClawHub: кэш", () => {
  it("живёт 10 минут и протухает", () => {
    clearClawhubCache();
    cacheStore("search:a", [1], 1000);
    expect(cached("search:a", 1000 + 60_000)).toEqual([1]);
    expect(cached("search:a", 1000 + 11 * 60_000)).toBeUndefined();
  });
});

describe("ClawHub: разбор ZIP", () => {
  it("читает имена файлов архива, собранного zip", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clawhub-test-"));
    try {
      fs.mkdirSync(path.join(dir, "my-skill"), { recursive: true });
      fs.writeFileSync(path.join(dir, "my-skill", "SKILL.md"), "---\nname: x\n---\n");
      fs.writeFileSync(path.join(dir, "my-skill", "run.py"), "print(1)\n");
      execFileSync("zip", ["-qr", "skill.zip", "my-skill"], { cwd: dir });
      const names = zipEntryNames(new Uint8Array(fs.readFileSync(path.join(dir, "skill.zip"))));
      expect(names).toContain("my-skill/SKILL.md");
      expect(skillRoot(names)).toBe("my-skill");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("битый архив — 502", () => {
    expect(() => zipEntryNames(new Uint8Array([1, 2, 3]))).toThrow();
  });
});
