import { beforeAll, expect, it } from "vitest";
import db, { migrate } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { ensureTaskArtifactFolder } from "../src/lib/taskArtifactFolder.js";
import { journalFoldersForListing } from "../src/routes/journalFolders.js";

beforeAll(() => { migrate(); runMigrations(); });

it("marks linked task artifact folders without using names or changing their parent", () => {
  const parent = Number(db.prepare("INSERT INTO journal_folders(name) VALUES(?)").run("Контейнер").lastInsertRowid);
  const manual = Number(db.prepare("INSERT INTO journal_folders(name,parent_id) VALUES(?,?)").run("Одинаковое имя",parent).lastInsertRowid);
  db.prepare("INSERT INTO tasks(id,title) VALUES(?,?)").run("task-folder-test","Одинаковое имя");
  expect(db.prepare("SELECT artifact_folder_id FROM tasks WHERE id=?").get("task-folder-test"))
    .toMatchObject({artifact_folder_id:null});
  const automatic = ensureTaskArtifactFolder("task-folder-test");
  expect(ensureTaskArtifactFolder("task-folder-test")).toBe(automatic);
  const folders = journalFoldersForListing();
  expect(folders.find(f => f.id === automatic)).toMatchObject({parent_id:null,is_task_artifact:true});
  expect(folders.find(f => f.id === manual)).toMatchObject({parent_id:parent,is_task_artifact:false});
});
