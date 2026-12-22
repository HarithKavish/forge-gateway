// Runs PresenceRegistry against an in-memory stand-in for the Durable Object
// state, with a fake clock and a fake Forge, to pin down when the alarm asks
// Forge and when it stops. `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PresenceRegistry } from "../src/presence.ts";

const MIN = 60_000;

function harness() {
  let now = Date.UTC(2026, 11, 22, 10, 0, 0);
  const store = new Map();
  let alarmAt = null;
  const ctx = {
    storage: {
      get: async (k) => store.get(k),
      put: async (k, v) => void store.set(k, structuredClone(v)),
      getAlarm: async () => alarmAt,
      setAlarm: async (t) => void (alarmAt = t),
    },
    getWebSockets: () => [],
  };
  const forgeCalls = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    forgeCalls.push(body.sessionRefs);
    return Response.json({
      statuses: Object.fromEntries(body.sessionRefs.map((r) => [r, "active"])),
    });
  };
  const realNow = Date.now;
  Date.now = () => now;
  const reg = new PresenceRegistry(ctx, {
    FORGE_CALLBACK_URL: "https://forge.example",
    GATEWAY_SHARED_SECRET: "s",
  });
  const event = (sessionRef, state = "working") =>
    reg.fetch(
      new Request("https://do/events", {
        method: "POST",
        body: JSON.stringify({ sessionRef, workspaceId: "w1", state, timestamp: now }),
      }),
    );
  // Fires every due alarm until `until`, the way the runtime would.
  const runUntil = async (until) => {
    while (alarmAt !== null && alarmAt <= until) {
      now = alarmAt;
      alarmAt = null;
      await reg.alarm();
    }
    now = until;
  };
  return {
    reg, event, runUntil, forgeCalls, store,
    get now() { return now; },
    get alarmAt() { return alarmAt; },
    restore: () => void (Date.now = realNow),
  };
}

test("asks Forge every ~6 minutes while an agent is online", async () => {
  const h = harness();
  await h.event("s1");
  // Keep the session online for 30 minutes with an event every minute.
  for (let i = 1; i <= 30; i++) {
    await h.runUntil(h.now + MIN);
    await h.event("s1");
  }
  assert.ok(h.forgeCalls.length >= 4 && h.forgeCalls.length <= 6, `calls: ${h.forgeCalls.length}`);
  assert.deepEqual(h.forgeCalls.at(-1), ["s1"]);
  h.restore();
});

test("never asks Forge once nothing is online, and forgets old sessions", async () => {
  const h = harness();
  await h.event("s1");
  await h.runUntil(h.now + 10 * MIN); // goes offline after 90 s of silence
  const callsWhenIdle = h.forgeCalls.length;
  await h.runUntil(h.now + 24 * 60 * MIN);
  assert.equal(h.forgeCalls.length, callsWhenIdle, "no Forge calls while idle");
  assert.deepEqual(h.store.get("sessions"), {}, "forgotten after 6 hours offline");
  assert.equal(h.alarmAt, null, "alarm stops when there is nothing left");
  h.restore();
});

test("an idle registry wakes at most once per forgotten session", async () => {
  const h = harness();
  await h.event("s1", "stopped");
  let wakes = 0;
  const orig = h.reg.alarm.bind(h.reg);
  h.reg.alarm = async () => { wakes++; await orig(); };
  await h.runUntil(h.now + 24 * 60 * MIN);
  assert.ok(wakes <= 2, `wakes: ${wakes}`);
  assert.equal(h.forgeCalls.length, 0);
  h.restore();
});

test("a new event after a long idle brings the alarm forward", async () => {
  const h = harness();
  await h.event("old");
  await h.runUntil(h.now + 10 * MIN);
  assert.ok(h.alarmAt > h.now + 60 * MIN, "idle alarm is hours away");
  await h.event("s2");
  assert.ok(h.alarmAt <= h.now + 90_000, "back to the 90 s sweep");
  await h.runUntil(h.now + 2 * MIN);
  assert.deepEqual(h.forgeCalls.at(-1), ["s2"], "only the online session is checked");
  h.restore();
});
