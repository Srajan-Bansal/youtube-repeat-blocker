// Unit tests for background.js (retention pruning + toolbar badge).
const { test } = require("node:test");
const assert = require("node:assert/strict");
const vm = require("vm");
const { read, sleep, DAY } = require("../helpers");

function loadBackground(store) {
  const hooks = { installed: [], startup: [], message: [] };
  const badge = {};
  const chrome = {
    storage: {
      local: {
        get: async (keys) => JSON.parse(JSON.stringify(Object.fromEntries(keys.map((k) => [k, store[k]])))),
        set: async (o) => Object.assign(store, JSON.parse(JSON.stringify(o))),
      },
    },
    runtime: {
      onInstalled: { addListener: (f) => hooks.installed.push(f) },
      onStartup: { addListener: (f) => hooks.startup.push(f) },
      onMessage: { addListener: (f) => hooks.message.push(f) },
    },
    action: {
      setBadgeText: ({ text, tabId }) => (badge[tabId] = text),
      setBadgeBackgroundColor: () => {},
    },
  };
  vm.runInNewContext(read("background.js"), { chrome, Date, Object });
  return { hooks, badge };
}

test("on browser startup, entries older than the retention period are removed", async () => {
  const now = Date.now();
  const store = {
    settings: { retentionDays: 30 },
    videoCounts: { recent: { lastSeen: now - 10 * DAY }, old: { lastSeen: now - 40 * DAY } },
  };
  const { hooks } = loadBackground(store);
  hooks.startup.forEach((f) => f());
  await sleep(20);
  assert.deepEqual(Object.keys(store.videoCounts), ["recent"]);
});

test("retention defaults to 30 days and also runs on install", async () => {
  const now = Date.now();
  const store = { videoCounts: { a: { lastSeen: now - 29 * DAY }, b: { lastSeen: now - 31 * DAY } } };
  const { hooks } = loadBackground(store);
  hooks.installed.forEach((f) => f());
  await sleep(20);
  assert.deepEqual(Object.keys(store.videoCounts), ["a"]);
});

test("badge shows the filtered count per tab and clears at 0", () => {
  const { hooks, badge } = loadBackground({});
  hooks.message.forEach((f) => f({ type: "updateBadge", filteredCount: 4 }, { tab: { id: 7 } }));
  assert.equal(badge[7], "4");
  hooks.message.forEach((f) => f({ type: "updateBadge", filteredCount: 0 }, { tab: { id: 7 } }));
  assert.equal(badge[7], "");
});
