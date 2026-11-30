"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

test("S1 queued hashchange keeps its own URLs and the current hash", () => {
  const source = readFileSync(path.join(__dirname, "fixture.html"), "utf8");
  const script = source.match(/<script>([\s\S]*?)<\/script>/)[1];
  const handlers = new Map();
  const buttons = { a: {}, b: {}, trace: {} };
  const context = {
    URL,
    crypto: { randomUUID: () => "fixture-document" },
    document: {
      addEventListener() {},
      getElementById: id => buttons[id],
    },
    location: { hash: "#B" },
    performance: { now: () => 10 },
    window: { addEventListener: (name, listener) => handlers.set(name, listener) },
  };
  runInNewContext(script, context, { filename: "fixture.html" });
  const first = { oldURL: "http://localhost/#B", newURL: "http://localhost/#A" };
  const second = { oldURL: first.newURL, newURL: first.oldURL };
  handlers.get("hashchange")(first);
  handlers.get("hashchange")(second);

  const entries = Array.from(context.window.stageS1.records);
  assert.deepEqual(entries.map(record => [record.seq, record.name, record.hash, record.currentHash]), [
    [1, "hashchange", "#A", "#B"],
    [2, "hashchange", "#B", "#B"],
  ]);
  assert.deepEqual(entries.map(record => [record.oldURL, record.newURL]), [
    [first.oldURL, first.newURL],
    [second.oldURL, second.newURL],
  ]);
});
