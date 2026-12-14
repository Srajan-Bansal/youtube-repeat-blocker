// Shared helpers: run the real extension scripts inside jsdom with a fake
// chrome.* API, so tests need no browser window.
const fs = require("fs");
const path = require("path");
const { JSDOM } = require("jsdom");
const { mockHtml } = require("./fixtures");

const ROOT = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

// In-memory chrome.storage.local + onChanged, shared by everything in a test.
function createChrome(initialStore = {}) {
  const store = clone(initialStore);
  const listeners = [];
  const messages = [];
  const get = (keys, cb) => {
    const ks = keys == null ? Object.keys(store) : Array.isArray(keys) ? keys : [keys];
    const out = {};
    for (const k of ks) if (k in store) out[k] = clone(store[k]);
    const p = new Promise((r) => setTimeout(() => r(out), 1));
    if (cb) p.then(cb);
    return p;
  };
  const set = (obj, cb) => {
    const changes = {};
    for (const [k, v] of Object.entries(obj)) {
      changes[k] = { oldValue: clone(store[k]), newValue: clone(v) };
      store[k] = clone(v);
    }
    const p = new Promise((r) => setTimeout(r, 1)).then(() => {
      listeners.forEach((l) => l(clone(changes), "local"));
    });
    if (cb) p.then(cb);
    return p;
  };
  const chrome = {
    runtime: {
      id: "test-extension",
      lastError: null,
      sendMessage: (m, cb) => { messages.push(m); if (cb) cb(); },
    },
    storage: { local: { get, set }, onChanged: { addListener: (l) => listeners.push(l) } },
  };
  return { chrome, store, messages, set };
}

// Load content.js into a fake YouTube page.
//   cards:  HTML of the feed cards (defaults to the full fixture set)
//   url:    page URL (home by default)
//   oembed: function(videoId) -> {title, author_name, author_url} | null
async function openYouTube({ store = {}, cards, url = "https://www.youtube.com/", oembed } = {}) {
  const dom = new JSDOM(mockHtml(2100, cards), {
    url,
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const c = createChrome(store);
  window.chrome = c.chrome;
  const fetchCalls = [];
  window.fetch = async (u) => {
    fetchCalls.push(u);
    const id = new URL(new URL(u).searchParams.get("url")).searchParams.get("v");
    const data = oembed ? oembed(id) : null;
    return { ok: !!data, status: data ? 200 : 404, json: async () => data };
  };
  const style = window.document.createElement("style");
  style.textContent = read("styles.css");
  window.document.head.appendChild(style);
  window.eval(read("content.js"));
  await sleep(900); // initial page-change debounce + first feed poll
  const page = {
    window,
    document: window.document,
    chrome: c,
    store: c.store,
    fetchCalls,
    // Force the debounced save to run now.
    async flush() {
      window.dispatchEvent(new window.Event("pagehide"));
      await sleep(30);
    },
    // Wait for a mutation-triggered scan to finish.
    async rescan() {
      await sleep(800);
    },
    hiddenIds() {
      return [...window.document.querySelectorAll("ytd-rich-item-renderer.ytf-hidden")]
        .map((r) => r.dataset.ytfVideoId)
        .sort();
    },
    cards() {
      return [...window.document.querySelectorAll("#ytf-sidebar .ytf-sidebar-card")].map((card) => ({
        id: card.dataset.videoId,
        title: card.querySelector(".ytf-sidebar-title").textContent,
        channel: card.querySelector(".ytf-sidebar-channel").textContent,
        titleHref: card.querySelector("a.ytf-sidebar-title")?.getAttribute("href"),
        thumbHref: card.querySelector("a.ytf-sidebar-thumb-link")?.getAttribute("href"),
        reason: card.querySelector(".ytf-sidebar-count").textContent,
      }));
    },
    // Simulate the popup (or another tab) changing settings.
    async setSettings(patch) {
      await c.set({ settings: { ...(c.store.settings || {}), ...patch } });
      await sleep(400);
    },
    close() {
      window.close();
    },
  };
  return page;
}

// Load popup.html + popup.js in jsdom.
async function openPopup(store = {}, { fetchImpl } = {}) {
  const html = read("popup.html").replace(/<script[^>]*src="popup.js"[^>]*><\/script>/, "");
  const dom = new JSDOM(html, { url: "chrome-extension://test/popup.html", runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  const c = createChrome(store);
  window.chrome = c.chrome;
  window.fetch = fetchImpl || (async () => ({ ok: false, status: 404, json: async () => null }));
  window.confirm = () => true;
  window.eval(read("popup.js"));
  await sleep(150);
  return {
    window,
    document: window.document,
    store: c.store,
    listTitles: () =>
      [...window.document.querySelectorAll("#video-list .video-title")].map((a) => a.textContent),
    text: (sel) => window.document.querySelector(sel).textContent,
    close: () => window.close(),
  };
}

const DAY = 24 * 60 * 60 * 1000;
function entry(count, title = "", channelName = "", extra = {}) {
  const now = Date.now();
  return { count, title, channelName, firstSeen: now - DAY, lastSeen: now - DAY, clicked: false, ...extra };
}

module.exports = { openYouTube, openPopup, createChrome, entry, sleep, read, DAY, ROOT };
