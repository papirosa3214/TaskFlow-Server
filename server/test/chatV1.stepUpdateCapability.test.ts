import { expect, it } from "vitest";
import db from "../src/db.js";
import { addClient, broadcastToUsers, removeClient } from "../src/ws.js";

it("sends step revisions only to capability-bearing sockets, retaining ordinary frames for old sockets", () => {
  db.exec("CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, status TEXT)");
  function socket() {
    const received: string[] = [];
    return { received, readyState: 1, send: (frame: string) => received.push(JSON.parse(frame).event.type) };
  }
  const old = socket(), capable = socket(), other = socket();
  addClient("owner-fixture", old);
  addClient("owner-fixture", capable, null, true);
  addClient("unrelated-fixture", other, null, true);
  try {
    for (const type of ["block.start", "block.update", "block.complete"]) {
      broadcastToUsers(["owner-fixture"], {type:"chats:v1:event",chat_id:"fixture-chat",event:{type}});
    }
    expect(old.received).toEqual(["block.start", "block.complete"]);
    expect(capable.received).toEqual(["block.start", "block.update", "block.complete"]);
    expect(other.received).toEqual([]);
  } finally {
    removeClient("owner-fixture", old);
    removeClient("owner-fixture", capable);
    removeClient("unrelated-fixture", other);
  }
});
