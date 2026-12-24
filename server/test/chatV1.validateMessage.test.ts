// Чистое ядро сообщений чата v1 (валидатор wire-формата).
//
// Тесты на настоящем validateMessage: проверяется приём wire-сообщения,
// провенанс origin, сохранность markdown-текста и data, отказ на битых числах,
// полях и дублях идентификаторов. Текст на проводе существует одной формой —
// markdown в `content`; чужое поле `render_blocks` не принимается в значение
// и не проникает дальше валидатора. Ничего не запускает, в БД и runtime не
// ходит: валидатор — чистая функция над входным значением.

import { describe, expect, it } from "vitest";
import type { TextBlockV1 } from "../src/lib/chatV1/blockTypes.js";
import { validateMessage } from "../src/lib/chatV1/validateMessage.js";
import { expectNoRenderBlocks } from "./chatV1.wireShape.js";

type Json = Record<string, unknown>;

function textBlock(id: string, over: Json = {}): Json {
  return {
    block_id: id,
    type: "text",
    revision: 1,
    status: "complete",
    format: "markdown",
    content: "Привет, **мир**",
    ...over,
  };
}

function validMessage(over: Json = {}): Json {
  return {
    schema_version: 1,
    conversation_id: "conv-1",
    message_id: "msg-1",
    revision: 1,
    event_seq: 0,
    role: "user",
    status: "complete",
    origin: { kind: "owner", run_id: null, input_message_id: null },
    blocks: [textBlock("b-1")],
    ...over,
  };
}

/** Путь поля из списка issues: полный текст не сравниваем, важна адресность. */
function paths(issues: string[]): string {
  return issues.join("\n");
}

function expectIssueAt(issues: string[], path: string): void {
  expect(issues.length, `ожидалась хотя бы одна issue для ${path}`).toBeGreaterThan(0);
  expect(paths(issues), `нет issue по пути ${path}`).toContain(path);
}

describe("validateMessage v1 — приём wire-сообщения", () => {
  it("принимает сообщение со смешанными блоками text + неизвестный и сохраняет их как есть", () => {
    const unknown: Json = {
      block_id: "b-2",
      type: "chart",
      revision: 3,
      status: "streaming",
      data: { spec: { mark: "bar", values: [{ x: "A", y: 3 }] }, title: null },
    };
    const result = validateMessage(validMessage({ blocks: [textBlock("b-1"), unknown] }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.blocks).toHaveLength(2);
    expect(result.value.blocks[0]).toEqual(textBlock("b-1"));
    expect(result.value.blocks[1]).toEqual(unknown);
    expect(result.value.schema_version).toBe(1);
    expect(result.value.origin).toEqual({ kind: "owner", run_id: null, input_message_id: null });
    expectNoRenderBlocks(result.value, "проверенное сообщение");
  });

  it("сохраняет глубокий data неизвестного блока без потерь и исполнения", () => {
    const deep = {
      block_id: "b-9",
      type: "timeline_extra",
      revision: 1,
      status: "complete",
      data: {
        nodes: [{ id: 1, label: "старт", meta: { tag: null, flags: [true, false] } }],
        marker: { nested: { deeper: ["a", 2, null] } },
      },
    };
    const result = validateMessage(validMessage({ blocks: [deep] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.blocks[0]).toEqual(deep);
  });

  it("не меняет markdown-содержимое text-блока", () => {
    const content = "## Итог\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n> цитата — «кавычки» 100%";
    const result = validateMessage(validMessage({ blocks: [textBlock("b-1", { content })] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const block = result.value.blocks[0] as TextBlockV1;
    expect(block.type).toBe("text");
    expect(block.content).toBe(content);
    expect(block.format).toBe("markdown");
  });

  it("у двух сообщений с одинаковым текстом разные блоки остаются разными", () => {
    const first = textBlock("b-a", { content: "один" });
    const second = textBlock("b-b", { content: "другой" });

    const a = validateMessage(validMessage({ message_id: "msg-a", blocks: [first] }));
    const b = validateMessage(validMessage({ message_id: "msg-b", blocks: [second] }));
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;

    expect(a.value.message_id).not.toBe(b.value.message_id);
    expect(a.value.blocks[0].block_id).not.toBe(b.value.blocks[0].block_id);
    expect(a.value.blocks[0]).toEqual(first);
    expect(b.value.blocks[0]).toEqual(second);
    expect(a.value.blocks[0]).not.toEqual(b.value.blocks[0]);
  });

  it("принимает непустые идентификаторы как есть, включая пробелы внутри", () => {
    const result = validateMessage(
      validMessage({ conversation_id: " conv 1 ", message_id: "msg 1" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.conversation_id).toBe(" conv 1 ");
    expect(result.value.message_id).toBe("msg 1");
  });

  it("игнорирует дополнительные поля сообщения и блока", () => {
    const result = validateMessage(
      validMessage({
        extra_top: { anything: true },
        blocks: [textBlock("b-1", { server_html: "<b>x</b>" })],
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.blocks[0]).toEqual(textBlock("b-1"));
    expect("extra_top" in result.value).toBe(false);
  });
});

describe("validateMessage v1 — провенанс origin", () => {
  it("owner принимается только с ролью user", () => {
    expect(validateMessage(validMessage()).ok).toBe(true);

    const bad = validateMessage(validMessage({ role: "assistant" }));
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expectIssueAt(bad.issues, "origin.kind");
  });

  it("assistant идёт с ролью assistant", () => {
    const good = validateMessage(
      validMessage({
        role: "assistant",
        origin: { kind: "assistant", run_id: "run-1", input_message_id: "msg-0" },
      }),
    );
    expect(good.ok).toBe(true);

    const bad = validateMessage(
      validMessage({
        role: "system",
        origin: { kind: "assistant", run_id: null, input_message_id: null },
      }),
    );
    expect(bad.ok).toBe(false);
  });

  it("internal идёт с ролью system, tool — с ролью tool", () => {
    expect(
      validateMessage(
        validMessage({
          role: "system",
          origin: { kind: "internal", run_id: null, input_message_id: null },
        }),
      ).ok,
    ).toBe(true);
    expect(
      validateMessage(
        validMessage({
          role: "tool",
          origin: { kind: "tool", run_id: null, input_message_id: null },
        }),
      ).ok,
    ).toBe(true);

    expect(
      validateMessage(
        validMessage({
          role: "assistant",
          origin: { kind: "internal", run_id: null, input_message_id: null },
        }),
      ).ok,
    ).toBe(false);
    expect(
      validateMessage(
        validMessage({
          role: "user",
          origin: { kind: "tool", run_id: null, input_message_id: null },
        }),
      ).ok,
    ).toBe(false);
  });

  it("legacy допускает любую валидную роль", () => {
    for (const role of ["user", "assistant", "system", "tool"]) {
      const result = validateMessage(
        validMessage({
          role,
          origin: { kind: "legacy", run_id: null, input_message_id: "old-1" },
        }),
      );
      expect(result.ok, `legacy + ${role}`).toBe(true);
    }
  });

  it("требует nullable-поля origin присутствующими и строковыми", () => {
    const missing = validateMessage(
      validMessage({ origin: { kind: "owner", input_message_id: null } }),
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) expectIssueAt(missing.issues, "origin.run_id");

    const wrongType = validateMessage(
      validMessage({ origin: { kind: "owner", run_id: 7, input_message_id: null } }),
    );
    expect(wrongType.ok).toBe(false);
    if (!wrongType.ok) expectIssueAt(wrongType.issues, "origin.run_id");

    const blank = validateMessage(
      validMessage({ origin: { kind: "owner", run_id: "   ", input_message_id: null } }),
    );
    expect(blank.ok).toBe(false);
    if (!blank.ok) expectIssueAt(blank.issues, "origin.run_id");

    const unknownKind = validateMessage(
      validMessage({ origin: { kind: "robot", run_id: null, input_message_id: null } }),
    );
    expect(unknownKind.ok).toBe(false);
    if (!unknownKind.ok) expectIssueAt(unknownKind.issues, "origin.kind");
  });
});

describe("validateMessage v1 — схема и обязательные скаляры", () => {
  it("schema_version 2 отвергается", () => {
    const result = validateMessage(validMessage({ schema_version: 2 }));
    expect(result.ok).toBe(false);
    if (!result.ok) expectIssueAt(result.issues, "schema_version");
  });

  it("отсутствующий или неверный schema_version отвергается", () => {
    const absent = validMessage();
    delete absent.schema_version;
    expect(validateMessage(absent).ok).toBe(false);
    expect(validateMessage(validMessage({ schema_version: "1" })).ok).toBe(false);
    expect(validateMessage(validMessage({ schema_version: null })).ok).toBe(false);
  });

  it("отсутствующие и null-скаляры отвергаются с путём поля", () => {
    const cases: Array<[string, string[]]> = [];
    const missingConversation = validMessage();
    delete missingConversation.conversation_id;
    cases.push(["conversation_id", [missingConversation]]);
    const missingMessage = validMessage();
    delete missingMessage.message_id;
    cases.push(["message_id", [missingMessage]]);
    const missingRevision = validMessage();
    delete missingRevision.revision;
    cases.push(["revision", [missingRevision]]);
    const missingSeq = validMessage();
    delete missingSeq.event_seq;
    cases.push(["event_seq", [missingSeq]]);

    for (const [path, inputs] of cases) {
      for (const input of inputs) {
        const result = validateMessage(input);
        expect(result.ok, path).toBe(false);
        if (!result.ok) expectIssueAt(result.issues, path);
      }
    }

    for (const field of ["conversation_id", "message_id", "revision", "event_seq", "role", "status", "origin", "blocks"]) {
      const result = validateMessage(validMessage({ [field]: null }));
      expect(result.ok, `${field}=null`).toBe(false);
      if (!result.ok) expectIssueAt(result.issues, field);
    }
  });

  it("пустые и whitespace-only идентификаторы отвергаются", () => {
    for (const value of ["", "   ", "\n\t"]) {
      const conv = validateMessage(validMessage({ conversation_id: value }));
      expect(conv.ok).toBe(false);
      if (!conv.ok) expectIssueAt(conv.issues, "conversation_id");

      const msg = validateMessage(validMessage({ message_id: value }));
      expect(msg.ok).toBe(false);
      if (!msg.ok) expectIssueAt(msg.issues, "message_id");
    }
  });

  it("неизвестные role и status отвергаются", () => {
    const role = validateMessage(validMessage({ role: "developer" }));
    expect(role.ok).toBe(false);
    if (!role.ok) expectIssueAt(role.issues, "role");

    const status = validateMessage(validMessage({ status: "pending" }));
    expect(status.ok).toBe(false);
    if (!status.ok) expectIssueAt(status.issues, "status");
  });

  it("принимает все статусы сообщения, включая error и cancelled", () => {
    for (const status of ["streaming", "complete", "error", "cancelled"]) {
      expect(validateMessage(validMessage({ status })).ok, status).toBe(true);
    }
  });

  it("вход не-объект отвергается", () => {
    for (const input of [null, undefined, 42, "msg", [], [{ ...validMessage() }]]) {
      expect(validateMessage(input).ok).toBe(false);
    }
  });
});

describe("validateMessage v1 — числа", () => {
  it("дробные revision/event_seq отвергаются", () => {
    const revision = validateMessage(validMessage({ revision: 1.5 }));
    expect(revision.ok).toBe(false);
    if (!revision.ok) expectIssueAt(revision.issues, "revision");

    const seq = validateMessage(validMessage({ event_seq: 0.25 }));
    expect(seq.ok).toBe(false);
    if (!seq.ok) expectIssueAt(seq.issues, "event_seq");

    const block = validateMessage(validMessage({ blocks: [textBlock("b-1", { revision: 2.5 })] }));
    expect(block.ok).toBe(false);
    if (!block.ok) expectIssueAt(block.issues, "blocks[0].revision");
  });

  it("NaN и Infinity отвергаются", () => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(validateMessage(validMessage({ revision: value })).ok, String(value)).toBe(false);
      expect(validateMessage(validMessage({ event_seq: value })).ok, String(value)).toBe(false);
      expect(
        validateMessage(validMessage({ blocks: [textBlock("b-1", { revision: value })] })).ok,
      ).toBe(false);
    }
  });

  it("нижние границы: revision>=1, event_seq>=0, block revision>=1", () => {
    expect(validateMessage(validMessage({ revision: 0 })).ok).toBe(false);
    expect(validateMessage(validMessage({ revision: -1 })).ok).toBe(false);
    expect(validateMessage(validMessage({ event_seq: -1 })).ok).toBe(false);
    expect(validateMessage(validMessage({ event_seq: 0 })).ok).toBe(true);
    expect(
      validateMessage(validMessage({ blocks: [textBlock("b-1", { revision: 0 })] })).ok,
    ).toBe(false);
  });

  it("числа сверх безопасного целого JS отвергаются", () => {
    const unsafe = 9007199254740992;
    expect(validateMessage(validMessage({ revision: unsafe })).ok).toBe(false);
    expect(validateMessage(validMessage({ event_seq: unsafe })).ok).toBe(false);
    expect(
      validateMessage(validMessage({ blocks: [textBlock("b-1", { revision: unsafe })] })).ok,
    ).toBe(false);
    expect(validateMessage(validMessage({ revision: 9007199254740991 })).ok).toBe(true);
  });
});

describe("validateMessage v1 — блоки", () => {
  it("дубли block_id внутри сообщения отвергаются", () => {
    const result = validateMessage(
      validMessage({ blocks: [textBlock("b-1"), textBlock("b-1", { content: "второй" })] }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expectIssueAt(result.issues, "blocks[1].block_id");
  });

  it("одинаковые block_id в разных сообщениях допустимы", () => {
    expect(validateMessage(validMessage({ message_id: "m1" })).ok).toBe(true);
    expect(validateMessage(validMessage({ message_id: "m2" })).ok).toBe(true);
  });

  it("битый обязательный каркас блока отвергается по пути блока", () => {
    const blanks = [
      [{ block_id: "  " }, "blocks[0].block_id"],
      [{ block_id: 5 }, "blocks[0].block_id"],
      [{ type: "" }, "blocks[0].type"],
      [{ status: "pending" }, "blocks[0].status"],
      [{ revision: undefined }, "blocks[0].revision"],
    ] as Array<[Json, string]>;
    for (const [over, path] of blanks) {
      const result = validateMessage(validMessage({ blocks: [textBlock("b-1", over)] }));
      expect(result.ok, path).toBe(false);
      if (!result.ok) expectIssueAt(result.issues, path);
    }
    expect(validateMessage(validMessage({ blocks: "nope" })).ok).toBe(false);
    expect(validateMessage(validMessage({ blocks: [null] })).ok).toBe(false);
  });

  it("битый payload известного text-блока отвергается с путём поля", () => {
    const cases: Array<[Json, string]> = [
      [{ format: "html" }, "blocks[0].format"],
      [{ format: undefined }, "blocks[0].format"],
      [{ content: 42 }, "blocks[0].content"],
      [{ content: undefined }, "blocks[0].content"],
    ];
    for (const [over, path] of cases) {
      const result = validateMessage(validMessage({ blocks: [textBlock("b-1", over)] }));
      expect(result.ok, path).toBe(false);
      if (!result.ok) expectIssueAt(result.issues, path);
    }
  });

  it("пустой text допустим", () => {
    const result = validateMessage(validMessage({ blocks: [textBlock("b-1", { content: "" })] }));
    expect(result.ok).toBe(true);
  });

  it("чужое поле render_blocks отбрасывается: второй формы текста в значении нет", () => {
    const result = validateMessage(
      validMessage({
        blocks: [
          textBlock("b-1", {
            render_blocks: [{ type: "doc", doc: { type: "doc", content: [] }, chars: 12 }],
          }),
        ],
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const block = result.value.blocks[0] as TextBlockV1;
    expect(Object.keys(block).sort()).toEqual([
      "block_id",
      "content",
      "format",
      "revision",
      "status",
      "type",
    ]);
    expect(block).not.toHaveProperty("render_blocks");
    expect(block.content).toBe("Привет, **мир**");
    expectNoRenderBlocks(result.value, "сообщение с чужим render_blocks");
  });

  it("неизвестный блок без data (или с не-объектом) отвергается", () => {
    const noData = validateMessage(
      validMessage({ blocks: [{ block_id: "b-2", type: "chart", revision: 1, status: "complete" }] }),
    );
    expect(noData.ok).toBe(false);
    if (!noData.ok) expectIssueAt(noData.issues, "blocks[0].data");

    const badData = validateMessage(
      validMessage({
        blocks: [{ block_id: "b-2", type: "chart", revision: 1, status: "complete", data: [1, 2] }],
      }),
    );
    expect(badData.ok).toBe(false);
    if (!badData.ok) expectIssueAt(badData.issues, "blocks[0].data");
  });

  it("нечисловое/нестроковое в data (JSON-несериализуемое) отвергается", () => {
    const badData = validateMessage(
      validMessage({
        blocks: [
          { block_id: "b-2", type: "chart", revision: 1, status: "complete", data: { v: Number.NaN } },
        ],
      }),
    );
    expect(badData.ok).toBe(false);
    if (!badData.ok) expectIssueAt(badData.issues, "blocks[0].data");
  });
});

describe("validateMessage v1 — блок widget (ARCHITECTURE-v1 §3)", () => {
  const widget = (over: Json = {}): Json => ({
    block_id: "b-2",
    type: "widget",
    revision: 2,
    status: "complete",
    component: "metrics",
    props: { type: "metrics", title: "Продажи", rows: [1, 2] },
    widget_index: 0,
    ...over,
  });

  it("принимает widget с непустым component и JSON-объектом props", () => {
    const result = validateMessage(validMessage({ blocks: [textBlock("b-1"), widget()] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const block = result.value.blocks[1];
    expect(Object.keys(block).sort()).toEqual([
      "block_id",
      "component",
      "props",
      "revision",
      "status",
      "type",
      "widget_index",
    ]);
    expect(block).toMatchObject({
      block_id: "b-2",
      type: "widget",
      revision: 2,
      status: "complete",
      component: "metrics",
    });
    expect((block as { props: unknown }).props).toEqual({
      type: "metrics",
      title: "Продажи",
      rows: [1, 2],
    });
    expectNoRenderBlocks(result.value, "сообщение с виджетом");
  });

  it("отвергает widget без непустого component", () => {
    const cases: Array<[Json, string]> = [
      [{ component: undefined }, "blocks[1].component"],
      [{ component: "" }, "blocks[1].component"],
      [{ component: "   " }, "blocks[1].component"],
      [{ component: 42 }, "blocks[1].component"],
    ];
    for (const [over, path] of cases) {
      const result = validateMessage(validMessage({ blocks: [textBlock("b-1"), widget(over)] }));
      expect(result.ok, path).toBe(false);
      if (!result.ok) expectIssueAt(result.issues, path);
    }
  });

  it("отвергает widget без JSON-объекта props", () => {
    const cases: Array<[Json, string]> = [
      [{ props: undefined }, "blocks[1].props"],
      [{ props: null }, "blocks[1].props"],
      [{ props: "{}" }, "blocks[1].props"],
      [{ props: [1, 2] }, "blocks[1].props"],
    ];
    for (const [over, path] of cases) {
      const result = validateMessage(validMessage({ blocks: [textBlock("b-1"), widget(over)] }));
      expect(result.ok, path).toBe(false);
      if (!result.ok) expectIssueAt(result.issues, path);
    }
    // Пустой JSON-объект — всё равно JSON-объект, блок принимается.
    expect(validateMessage(validMessage({ blocks: [textBlock("b-1"), widget({ props: {} })] })).ok).toBe(true);
  });

  it("чужое поле data у widget отбрасывается, props остаются единственной нагрузкой", () => {
    const result = validateMessage(
      validMessage({ blocks: [textBlock("b-1"), widget({ data: { text_blocks: [{ t: "a" }] } })] }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.blocks[1]).not.toHaveProperty("data");
    expect(JSON.stringify(result.value.blocks[1])).not.toContain("text_blocks");
  });
});

describe("validateMessage v1 — JSON payload remains safe", () => {
  const payloadMessage = (data: unknown) => validMessage({
    blocks: [{ block_id: "b-unknown", type: "future", revision: 1, status: "complete", data }],
  });

  it("rejects circular payloads without throwing", () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const result = validateMessage(payloadMessage(cycle));
    expect(result.ok).toBe(false);
    if (!result.ok) expectIssueAt(result.issues, "blocks[0].data");
  });

  it("rejects non-JSON class instances instead of silently accepting them", () => {
    for (const data of [new Date(0), new Map(), { value: new Date(0) }]) {
      expect(validateMessage(payloadMessage(data)).ok).toBe(false);
    }
  });

  it("accepts a deep valid payload without recursive stack overflow", () => {
    let data: Record<string, unknown> = { value: "leaf" };
    for (let i = 0; i < 6000; i++) data = { child: data };
    const result = validateMessage(payloadMessage(data));
    expect(result.ok).toBe(true);
    if (result.ok) expect((result.value.blocks[0] as { data: unknown }).data).toBe(data);
  });

  it("accepts repeated references in an acyclic JSON-shaped payload", () => {
    const shared = { text: "same object, no cycle" };
    expect(validateMessage(payloadMessage({ a: shared, b: shared })).ok).toBe(true);
  });
});

describe("validateMessage v1 — блок html (ARCHITECTURE-v1 §3)", () => {
  const page = "<h1>Отчёт</h1>\n<p># не заголовок и **не жирный**</p>";
  const html = (over: Json = {}): Json => ({
    block_id: "b-2",
    type: "html",
    revision: 2,
    status: "complete",
    html: page,
    ...over,
  });

  it("принимает html с непустой разметкой и сохраняет её как есть", () => {
    const result = validateMessage(validMessage({ blocks: [textBlock("b-1"), html()] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const block = result.value.blocks[1];
    expect(Object.keys(block).sort()).toEqual([
      "block_id",
      "html",
      "revision",
      "status",
      "type",
    ]);
    expect(block).toMatchObject({ block_id: "b-2", type: "html", revision: 2, status: "complete" });
    expect((block as { html: string }).html).toBe(page);
    expectNoRenderBlocks(result.value, "сообщение с html");
  });

  it("отвергает html без непустой разметки", () => {
    const cases: Array<[Json, string]> = [
      [{ html: undefined }, "blocks[1].html"],
      [{ html: "" }, "blocks[1].html"],
      [{ html: "   \n " }, "blocks[1].html"],
      [{ html: 42 }, "blocks[1].html"],
    ];
    for (const [over, path] of cases) {
      const result = validateMessage(validMessage({ blocks: [textBlock("b-1"), html(over)] }));
      expect(result.ok, path).toBe(false);
      if (!result.ok) expectIssueAt(result.issues, path);
    }
  });

  it("чужое поле data у html отбрасывается, html остаётся единственной нагрузкой", () => {
    const result = validateMessage(
      validMessage({ blocks: [textBlock("b-1"), html({ data: { text_blocks: [{ t: "a" }] } })] }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.blocks[1]).not.toHaveProperty("data");
    expect(JSON.stringify(result.value.blocks[1])).not.toContain("text_blocks");
  });
});
