// Хук на вложения (владелец 21.11.2026): во фразу хода попадают готовые
// пути к файлам на диске, чтобы роль не искала их поиском заново.
import { describe, expect, it } from "vitest";
import { attachmentDiskHint } from "../src/lib/attachmentDiskHint.js";

const dir = "/srv/taskflow/uploads";

describe("attachmentDiskHint", () => {
  it("без вложений подсказка пустая", () => {
    expect(attachmentDiskHint([], dir)).toBe("");
  });

  it("один файл: имена, путь на диске и указание читать через read", () => {
    const hint = attachmentDiskHint(
      [{ file_name: "photo.jpg", stored_name: "4c6b5b8e-0206-4bcd-8a23-07ec8646e8a1.jpg" }],
      dir,
    );
    expect(hint).toContain("[вложения: photo.jpg]");
    expect(hint).toContain(`${dir}/4c6b5b8e-0206-4bcd-8a23-07ec8646e8a1.jpg`);
    expect(hint).toContain("read");
    expect(hint).toContain("памяти роли");
  });

  it("несколько файлов: каждая строка со своим путём", () => {
    const hint = attachmentDiskHint(
      [
        { file_name: "photo.jpg", stored_name: "aaa.jpg" },
        { file_name: "log.txt", stored_name: "bbb.txt" },
      ],
      dir,
    );
    expect(hint).toContain("[вложения: photo.jpg, log.txt]");
    expect(hint).toContain(`- photo.jpg → ${dir}/aaa.jpg`);
    expect(hint).toContain(`- log.txt → ${dir}/bbb.txt`);
  });
});
