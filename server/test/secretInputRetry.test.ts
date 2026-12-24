import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { createSecretInputStore, SECRET_INPUT_SCHEMA } from "../src/lib/secretInputStore.js";

it("creates one fresh empty envelope only after known rejection", () => {
 const db = new Database(":memory:");
 try {
  db.exec(SECRET_INPUT_SCHEMA);
  const store = createSecretInputStore(db);
  const request = store.create({ownerId:"owner",chatId:"chat",purpose:"login",label:"Password",sink:{kind:"bitwarden_unlock"}});
  expect(store.retry(request.id)).toBeNull();
  store.claim(request.id);
  expect(store.get(request.id)?.result).toBe("processing");
  store.finish(request.id,"failed","retry_safe");
  const replacement = store.retry(request.id)!;
  expect(replacement.id).not.toBe(request.id);
  expect(replacement.state).toBe("pending");
  expect(replacement.result).toBeNull();
  expect(replacement.sink).toEqual(request.sink);
  expect(store.retry(request.id)).toBeNull();
 } finally { db.close(); }
});
it("forbids fresh envelopes for unknown or successful outcomes", () => {
 const db = new Database(":memory:");
 try {
  db.exec(SECRET_INPUT_SCHEMA);
  const store = createSecretInputStore(db);
  for (const state of ["failed","used"] as const) {
   const request = store.create({ownerId:"owner",chatId:"chat",purpose:"login",label:"Password",sink:{kind:"bitwarden_unlock"}});
   store.claim(request.id);
   store.finish(request.id,state,"outcome_unknown");
   expect(store.retry(request.id)).toBeNull();
  }
 } finally { db.close(); }
});
