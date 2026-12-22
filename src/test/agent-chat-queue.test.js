// SPDX-License-Identifier: AGPL-3.0-or-later
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { Chat } from "../../agent/core/ui/chat.ts";
import { env } from "../../agent/core/ui/dom.ts";

env.win = globalThis;

function setup({ steer } = {}) {
  const started = [], listeners = new Set(), released = [];
  let key = "A", seq = 0;
  const emit = (ev) => { for (const listen of listeners) listen(ev); };
  const session = {
    sessionId: "agent-1", backend: "custom", supportsSteering: !!steer, steer, supportsImages: false,
    currentMode: () => undefined, close: async () => {}, cancel: async () => {},
    on: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    async prompt(input) {
      const turn = "turn-" + (started.length + 1);
      const done = Promise.withResolvers();
      started.push({ turn, input, done });
      emit({ t: "turn_start", turn });
      await done.promise;
    },
  };
  const host = {
    captureTurn: () => ({ key, token: key + "-" + ++seq, label: key, filePath: key }),
    releaseTurn: token => released.push(token),
    runtime: { start: async () => session },
    getSettings: () => ({ backend: "custom", model: {}, mode: {}, effort: {}, auth: {}, titleSource: "question" }),
    prepareSession: async () => ({ cwd: "/tmp", brief: "", env: {} }),
    paperContext: async () => [],
    describeContext: () => ({ text: "", images: [] }),
    appendEvent: async (_session, batch) => batch.offset + 1,
  };
  const chat = new Chat({
    host, onChange() {}, turnEnded() {}, setupFailed() {}, sessionChanged() {}, shownChanged() {},
    blockReason: () => null, expand: async s => s,
  });
  const finish = (index) => emit({ t: "turn_end", turn: started[index].turn, stop: "end_turn" });
  return { chat, started, released, finish, switchTarget: k => { key = k; } };
}

test("a cross-page follow-up starts even if IPC delivers the end event after the prompt result", async () => {
  const { chat, started, switchTarget, finish } = setup();
  assert.equal(chat.send("A", []), true);
  await delay(0);
  switchTarget("B");
  assert.equal(chat.send("B", []), true);
  started[0].done.resolve();
  await delay(0);
  assert.equal(started.length, 1);
  finish(0);
  await delay(0);
  assert.equal(started[1].input.target.label, "B");
  finish(1);
  started[1].done.resolve();
  await delay(0);
  await chat.dispose();
});

test("different target cannot steer and ambiguous acknowledgement cannot replay the edit", async () => {
  let attempts = 0;
  const { chat, started, switchTarget, finish } = setup({ steer: async () => { attempts++; throw new Error("response lost"); } });
  chat.send("initial", []);
  await delay(0);
  chat.send("add", []);
  await delay(0);
  assert.equal(attempts, 1);
  assert.equal(chat.queued.length, 0);
  switchTarget("B");
  chat.send("new page", []);
  assert.equal(attempts, 1);
  finish(0);
  started[0].done.resolve();
  await delay(0);
  assert.equal(started[1].input.target.label, "B");
  finish(1);
  started[1].done.resolve();
  await delay(0);
  await chat.dispose();
});

test("retry from a different canvas is refused even when the original message had no reference chips", async () => {
  const { chat, started, switchTarget, finish, released } = setup();
  chat.send("A", []);
  await delay(0);
  finish(0);
  started[0].done.resolve();
  await delay(0);
  switchTarget("B");
  chat.retry(started[0].turn);
  await delay(0);
  assert.equal(started.length, 1);
  assert.deepEqual(released, ["A-1", "B-2"]);
  await chat.dispose();
});
