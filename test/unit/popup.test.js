// Unit tests for popup.js (runs in jsdom).
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { openPopup, entry, sleep } = require("../helpers");

describe("isFiltered (same rules as the YouTube page)", () => {
  let isFiltered;
  test("setup", async () => {
    const p = await openPopup();
    isFiltered = p.window.isFiltered;
    assert.equal(typeof isFiltered, "function");
  });

  const s = (x = {}) => ({ threshold: 2, ...x });

  test("count at/above threshold is filtered, below is not", () => {
    assert.equal(isFiltered(entry(2, "a", "c", { contentType: "video" }), s()), true);
    assert.equal(isFiltered(entry(1, "a", "c", { contentType: "video" }), s()), false);
  });

  test("clicked is never filtered by threshold", () => {
    assert.equal(isFiltered(entry(9, "a", "c", { clicked: true }), s()), false);
  });

  test("protected types are not filtered by default", () => {
    for (const t of ["live", "upcoming", "premiere", "playlist"]) {
      assert.equal(isFiltered(entry(9, "a", "c", { contentType: t }), s()), false, t);
    }
    assert.equal(isFiltered(entry(9, "a", "c", { subscribed: true }), s()), false);
  });

  test("protected types are filtered when protection is turned off", () => {
    const off = s({ protectLive: false, protectUpcoming: false, protectPremiere: false, protectPlaylist: false, protectSubscribed: false });
    for (const t of ["live", "upcoming", "premiere", "playlist"]) {
      assert.equal(isFiltered(entry(9, "a", "c", { contentType: t }), off), true, t);
    }
    assert.equal(isFiltered(entry(9, "a", "c", { subscribed: true }), off), true);
  });

  test("old entries without a type: 'Mix – …' titles count as playlists", () => {
    assert.equal(isFiltered(entry(2, "Mix – ZAYN, Taylor Swift - I Don’t Wanna Live Forever", "VEVO"), s()), false);
    assert.equal(isFiltered(entry(2, "Mix - Electronic music", "Enigma"), s()), false);
    assert.equal(isFiltered(entry(2, "Mixing tutorial for beginners", "X"), s()), true);
  });

  test("blocked keyword / channel are filtered regardless of count and protection", () => {
    assert.equal(isFiltered(entry(0, "Crypto news", "X", { contentType: "live" }), s({ blockedKeywords: ["crypto"] })), true);
    assert.equal(isFiltered(entry(0, "a", "Bad Chan"), s({ blockedChannels: ["@bad chan"] })), true);
  });

  test("filtering disabled: nothing is filtered", () => {
    assert.equal(isFiltered(entry(9, "Crypto", "c"), s({ enabled: false, blockedKeywords: ["crypto"] })), false);
  });
});

describe("dashboard", () => {
  const store = () => ({
    settings: { threshold: 2, blockedKeywords: ["crypto"] },
    videoCounts: {
      m1: entry(2, "Mix – ZAYN, Taylor Swift - I Don’t Wanna Live Forever (Fifty Shades Darker)", "FiftyShadesVEVO"),
      m2: entry(2, "Mix – Electronic music", "Enigma", { contentType: "playlist" }),
      v1: entry(2, "turning 21 in paris", "Candela Gallo", { contentType: "video" }),
      s1: entry(5, "Sub video", "Sub Chan", { contentType: "video", subscribed: true }),
      k1: entry(1, "Crypto news", "X", { contentType: "video" }),
      l1: entry(9, "Live now", "L", { contentType: "live" }),
    },
  });

  test("Top Ignored lists only videos that are really hidden (no Mixes)", async () => {
    const p = await openPopup(store());
    const t = p.listTitles();
    assert.deepEqual([...t].sort(), ["Crypto news", "turning 21 in paris"]);
    assert.equal(p.text("#stat-filtered"), "2");
    assert.equal(p.text("#stat-tracked"), "6");
    assert.equal(p.text("#analytics-total"), "2");
    p.close();
  });

  test("turning off 'Playlists & Mixes' protection lists the Mixes", async () => {
    const p = await openPopup(store());
    const c = p.document.getElementById("s-protect-playlist");
    c.checked = false;
    c.dispatchEvent(new p.window.Event("change"));
    await sleep(150);
    assert.equal(p.listTitles().filter((x) => x.startsWith("Mix")).length, 2);
    assert.equal(p.store.settings.protectPlaylist, false);
    p.close();
  });

  test("titles link to the video in a new tab", async () => {
    const p = await openPopup(store());
    const a = p.document.querySelector("#video-list a.video-title");
    assert.match(a.getAttribute("href"), /^https:\/\/www\.youtube\.com\/watch\?v=/);
    assert.equal(a.getAttribute("target"), "_blank");
    p.close();
  });

  test("entries with no title don't crash the popup and get backfilled", async () => {
    const s = { settings: { threshold: 2 }, videoCounts: { abcdefghijk: { count: 5, clicked: false, lastSeen: Date.now() } } };
    const p = await openPopup(s, {
      fetchImpl: async () => ({ ok: true, json: async () => ({ title: "Recovered title", author_name: "Recovered Chan" }) }),
    });
    await sleep(200);
    assert.equal(p.store.videoCounts.abcdefghijk.title, "Recovered title");
    assert.deepEqual(p.listTitles(), ["Recovered title"]);
    p.close();
  });

  test("Unfilter marks the video clicked", async () => {
    const p = await openPopup(store());
    p.document.querySelector('.unfilter-btn[data-id="v1"]').click();
    await sleep(150);
    assert.equal(p.store.videoCounts.v1.clicked, true);
    assert.ok(!p.listTitles().includes("turning 21 in paris"));
    p.close();
  });

  test("Reset All Counts empties the data", async () => {
    const p = await openPopup(store());
    p.document.getElementById("reset-btn").click();
    await sleep(150);
    assert.deepEqual(p.store.videoCounts, {});
    p.close();
  });
});

describe("settings form", () => {
  test("loads saved settings into the form", async () => {
    const p = await openPopup({ settings: { threshold: 7, sidebarPosition: "left", sidebarWidth: 420, theme: "dark", retentionDays: 10, protectLive: false } });
    const v = (id) => p.document.getElementById(id);
    assert.equal(v("s-threshold").value, "7");
    assert.equal(v("s-sidebar-position").value, "left");
    assert.equal(v("s-sidebar-width").value, "420");
    assert.equal(v("s-theme").value, "dark");
    assert.equal(v("s-retention").value, "10");
    assert.equal(v("s-protect-live").checked, false);
    assert.equal(v("s-protect-upcoming").checked, true);
    p.close();
  });

  test("out-of-range numbers are clamped when saved", async () => {
    const p = await openPopup({ settings: {} });
    const w = p.document.getElementById("s-sidebar-width");
    w.value = "5000";
    w.dispatchEvent(new p.window.Event("change"));
    await sleep(100);
    assert.equal(p.store.settings.sidebarWidth, 600);
    const r = p.document.getElementById("s-retention");
    r.value = "";
    r.dispatchEvent(new p.window.Event("change"));
    await sleep(100);
    assert.equal(p.store.settings.retentionDays, 30);
    p.close();
  });

  test("accent color: dragging only previews, picking saves", async () => {
    const p = await openPopup({ settings: {} });
    const c = p.document.getElementById("s-accent-color");
    c.value = "#123456";
    c.dispatchEvent(new p.window.Event("input"));
    await sleep(50);
    assert.equal(p.store.settings.accentColor, undefined);
    assert.equal(p.document.documentElement.style.getPropertyValue("--ytf-accent"), "#123456");
    c.dispatchEvent(new p.window.Event("change"));
    await sleep(100);
    assert.equal(p.store.settings.accentColor, "#123456");
    p.close();
  });

  test("block and unblock a channel and a keyword", async () => {
    const p = await openPopup({ settings: {} });
    const d = p.document;
    d.getElementById("block-channel-input").value = "Some Channel";
    d.getElementById("block-channel-btn").click();
    await sleep(150);
    d.getElementById("block-keyword-input").value = "spoiler";
    d.getElementById("block-keyword-btn").click();
    await sleep(150);
    assert.deepEqual(p.store.settings.blockedChannels, ["Some Channel"]);
    assert.deepEqual(p.store.settings.blockedKeywords, ["spoiler"]);
    d.querySelector('#blocked-list .blocked-remove').click();
    await sleep(150);
    assert.deepEqual(p.store.settings.blockedChannels, []);
    p.close();
  });

  test("names with quotes/HTML are escaped, not injected", async () => {
    const p = await openPopup({ settings: { blockedChannels: ['<img src=x onerror=alert(1)> "q"'] } });
    assert.equal(p.document.querySelector("#blocked-list img"), null);
    assert.equal(p.document.querySelector("#blocked-list .blocked-name").textContent, '<img src=x onerror=alert(1)> "q"');
    p.close();
  });
});
