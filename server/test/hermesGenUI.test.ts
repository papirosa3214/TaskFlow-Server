import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { readGenUIBoard, renderHermesGenUI, verifiedHermesBoard } from "../src/lib/hermesGenUI.js";
import { historyBlocksV1 } from "../src/lib/chatV1/historyBlocksV1.js";

const tag = '::blocks{id="52740fff"}';
const snapshot = [
  {type:"kpis",items:[{label:"Проверок",value:6}]},
  {type:"table",caption:"Шаги",columns:[{id:"name",label:"Шаг"},{id:"state",label:"Статус"}],
   rows:[{cells:{name:{text:"Проверка"},state:{text:"Готово"}}}]},
  {type:"callout",title:"Важное",text:"Короткая подсказка",url:"https://private.invalid"},
];

describe("Hermes GenUI display", () => {
  it("uses the v1 widget and table renderer and keeps prose in order", () => {
    const rendered = renderHermesGenUI("До\n\n" + tag + "\n\nПосле",()=>snapshot);
    expect(rendered).not.toContain(tag);
    const blocks = historyBlocksV1(rendered);
    expect(blocks.map(b=>b.type)).toEqual(["text","widget","text","widget","text"]);
    expect(blocks[1]).toMatchObject({component:"metrics",props:{items:[{label:"Проверок",value:"6"}]}});
    expect(blocks[2]).toMatchObject({type:"text",text_blocks:expect.arrayContaining([expect.objectContaining({type:"table"})])});
    expect(blocks[3]).toMatchObject({component:"card",props:{title:"Важное",subtitle:"Короткая подсказка"}});
    expect(rendered).not.toContain("private.invalid");
  });

  it("leaves code examples alone, avoids duplicate boards, and refuses an unknown reference", () => {
    const load = vi.fn(()=>snapshot);
    const fenced = "\x60\x60\x60md\n"+tag+"\n\x60\x60\x60";
    expect(renderHermesGenUI(fenced,load)).toBe(fenced);
    expect(load).not.toHaveBeenCalled();
    const duplicate = renderHermesGenUI(tag+"\n"+tag,load);
    expect(duplicate).toContain("уже показана выше");
    expect(load).toHaveBeenCalledTimes(1);
    expect(renderHermesGenUI(tag,()=>null)).toContain("недоступна");
    expect(renderHermesGenUI(tag,()=>[{type:"form",action:"private"}])).not.toContain("private");
  });

  it("keeps the original TaskFlow checklist index", () => {
    const checklist = '\x60\x60\x60widget\n{"type":"checklist","items":[{"text":"Раз"}]}\n\x60\x60\x60';
    const blocks = historyBlocksV1(renderHermesGenUI(tag+"\n"+checklist,()=>snapshot));
    expect(blocks.filter(b=>b.type==="widget")).toEqual([expect.objectContaining({component:"checklist",widget_index:0})]);
  });

  it("only opens a board produced by the admitted native session", () => {
    const db = new Database(":memory:");
    try {
      db.exec("CREATE TABLE sessions(id,source,profile_name,title); CREATE TABLE session_admissions(request_id,target_session_id); CREATE TABLE messages(session_id,role,tool_name,content)");
      db.prepare("INSERT INTO sessions VALUES (?,?,?,?)").run("mine","local","default","TaskFlow · Гермес 4d7688d33e59");
      db.prepare("INSERT INTO sessions VALUES (?,?,?,?)").run("other","local","default","TaskFlow · Гермес 230ec9ceaa99");
      db.exec("INSERT INTO session_admissions VALUES ('allowed','mine'), ('unrelated','other')");
      db.prepare("INSERT INTO messages VALUES (?,?,?,?)").run("mine","tool","show_blocks","Drawn. Put this in your reply:\n"+tag);
      expect(verifiedHermesBoard(db,"allowed","52740fff")).toBe(true);
      expect(verifiedHermesBoard(db,"unrelated","52740fff")).toBe(false);
      expect(verifiedHermesBoard(db,"missing","52740fff")).toBe(false);
      expect(verifiedHermesBoard(db,"allowed","../foo")).toBe(false);
    } finally { db.close(); }
  });

  it("reads only regular small JSON board files", () => {
    const root=mkdtempSync(join(tmpdir(),"genui-board-test-"));
    try {
      writeFileSync(join(root,"52740fff.json"),JSON.stringify(snapshot));
      symlinkSync(join(root,"52740fff.json"),join(root,"11111111.json"));
      writeFileSync(join(root,"22222222.json"),Buffer.alloc(262145));
      expect(readGenUIBoard(root,"52740fff")).toEqual(snapshot);
      expect(readGenUIBoard(root,"11111111")).toBeNull();
      expect(readGenUIBoard(root,"22222222")).toBeNull();
    } finally { rmSync(root,{recursive:true,force:true}); }
  });
});
