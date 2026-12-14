// Unit tests for content.js (runs in jsdom, no browser window).
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { openYouTube, entry, sleep } = require("../helpers");
const { oldCard, lockupCard, bareCard } = require("../fixtures");

const ID = (c) => c.repeat(11); // "A" -> "AAAAAAAAAAA"

describe("reading video data from YouTube cards", () => {
  test("classic layout: title, channel and channel URL are saved", async () => {
    const p = await openYouTube({ cards: [oldCard(ID("A"), "Old layout video", "Old Chan", "oldchan")] });
    await p.flush();
    const e = p.store.videoCounts[ID("A")];
    assert.equal(e.title, "Old layout video");
    assert.equal(e.channelName, "Old Chan");
    assert.equal(e.channelUrl, "/@oldchan");
    assert.equal(e.count, 1);
    p.close();
  });

  test("new lockup layout: title, channel and channel URL are saved", async () => {
    const p = await openYouTube({ cards: [lockupCard(ID("B"), "New layout video", "New Chan", "newchan")] });
    await p.flush();
    const e = p.store.videoCounts[ID("B")];
    assert.equal(e.title, "New layout video");
    assert.equal(e.channelName, "New Chan");
    assert.equal(e.channelUrl, "/@newchan");
    p.close();
  });

  test("title that renders late is picked up and the sidebar card updated", async () => {
    const p = await openYouTube({
      store: { settings: { threshold: 2 }, videoCounts: { [ID("D")]: entry(5) } },
      cards: [bareCard(ID("D"))],
      oembed: () => null, // backfill unavailable: must come from the page
    });
    // YouTube fills the card in later
    const r = p.document.querySelector("ytd-rich-item-renderer");
    r.innerHTML = lockupCard(ID("D"), "Arrived later", "Late Chan", "late").replace(/^<ytd-rich-item-renderer>|<\/ytd-rich-item-renderer>$/g, "");
    await p.rescan();
    await p.flush();
    assert.equal(p.store.videoCounts[ID("D")].title, "Arrived later");
    assert.equal(p.store.videoCounts[ID("D")].channelName, "Late Chan");
    const card = p.cards().find((c) => c.id === ID("D"));
    assert.equal(card.title, "Arrived later");
    assert.equal(card.channel, "Late Chan");
    p.close();
  });

  test("entry saved without a title is filled in from YouTube oEmbed (no bare IDs)", async () => {
    const p = await openYouTube({
      store: { settings: { threshold: 2 }, videoCounts: { [ID("Z")]: entry(5) } },
      cards: [bareCard(ID("Z"))],
      oembed: (id) => ({ title: "Backfilled " + id, author_name: "Backfilled Chan", author_url: "https://www.youtube.com/@bf" }),
    });
    await sleep(100);
    await p.flush();
    assert.equal(p.store.videoCounts[ID("Z")].title, "Backfilled " + ID("Z"));
    assert.equal(p.store.videoCounts[ID("Z")].channelName, "Backfilled Chan");
    const card = p.cards()[0];
    assert.equal(card.title, "Backfilled " + ID("Z"));
    assert.notEqual(card.title, ID("Z"));
    p.close();
  });

  test("when no title can be found the card says 'Untitled video', not the ID", async () => {
    const p = await openYouTube({
      store: { settings: { threshold: 2 }, videoCounts: { [ID("Y")]: entry(5) } },
      cards: [bareCard(ID("Y"))],
      oembed: () => null,
    });
    await sleep(100);
    assert.equal(p.cards()[0].title, "Untitled video");
    p.close();
  });

  test("shorts / non-video cards are ignored", async () => {
    const shortCard = `<ytd-rich-item-renderer><a href="/shorts/abcdefghijk">short</a></ytd-rich-item-renderer>`;
    const p = await openYouTube({ cards: [shortCard] });
    await p.flush();
    assert.deepEqual(Object.keys(p.store.videoCounts || {}), []);
    p.close();
  });
});

describe("counting", () => {
  test("each video is counted once per page load", async () => {
    const p = await openYouTube({ cards: [lockupCard(ID("N"), "Fresh", "Fresh Chan", "fresh")] });
    // YouTube fires both events for one navigation
    p.document.dispatchEvent(new p.window.Event("yt-navigate-finish"));
    p.document.dispatchEvent(new p.window.Event("yt-page-data-updated"));
    await sleep(1200);
    await p.flush();
    assert.equal(p.store.videoCounts[ID("N")].count, 1);
    p.close();
  });

  test("a later navigation back to home counts again", async () => {
    const p = await openYouTube({ cards: [lockupCard(ID("N"), "Fresh", "Fresh Chan", "fresh")] });
    await sleep(3100); // past the duplicate-event window
    p.document.dispatchEvent(new p.window.Event("yt-navigate-finish"));
    await sleep(1200);
    await p.flush();
    assert.equal(p.store.videoCounts[ID("N")].count, 2);
    p.close();
  });

  test("a card recycled to a new video is tracked", async () => {
    const p = await openYouTube({ cards: [lockupCard(ID("N"), "First", "Chan", "chan")] });
    const r = p.document.querySelector("ytd-rich-item-renderer");
    r.innerHTML = lockupCard(ID("R"), "Recycled", "Chan", "chan").replace(/^<ytd-rich-item-renderer>|<\/ytd-rich-item-renderer>$/g, "");
    await p.rescan();
    await p.flush();
    assert.equal(p.store.videoCounts[ID("R")].title, "Recycled");
    assert.equal(r.dataset.ytfVideoId, ID("R"));
    p.close();
  });
});

describe("filtering rules", () => {
  const base = () => ({
    settings: { threshold: 3, blockedKeywords: ["crypto"], blockedChannels: ["Bad Chan"] },
    videoCounts: {
      [ID("A")]: entry(5), [ID("B")]: entry(5), [ID("L")]: entry(9), [ID("S")]: entry(9),
      [ID("Z")]: entry(5), [ID("P")]: entry(9),
    },
  });
  const oembed = () => ({ title: "Backfilled", author_name: "BF", author_url: "" });

  test("default settings: threshold, keyword and channel hide; live / subscribed / mix protected", async () => {
    const p = await openYouTube({ store: base(), oembed });
    assert.deepEqual(p.hiddenIds(), [ID("A"), ID("B"), ID("C"), ID("K"), ID("Z")]);
    p.close();
  });

  test("below the threshold nothing is hidden", async () => {
    const s = base();
    s.settings.threshold = 20;
    const p = await openYouTube({ store: s, oembed });
    assert.deepEqual(p.hiddenIds(), [ID("C"), ID("K")]); // only explicit blocks
    p.close();
  });

  test("a clicked video is never hidden", async () => {
    const s = base();
    s.videoCounts[ID("A")].clicked = true;
    const p = await openYouTube({ store: s, oembed });
    assert.ok(!p.hiddenIds().includes(ID("A")));
    p.close();
  });

  test("turning protections off hides live, subscribed and mix", async () => {
    const p = await openYouTube({ store: base(), oembed });
    await p.setSettings({ protectLive: false, protectSubscribed: false, protectPlaylist: false });
    const h = p.hiddenIds();
    for (const id of [ID("L"), ID("S"), ID("P")]) assert.ok(h.includes(id), id + " should be hidden");
    p.close();
  });

  test("upcoming and premiere are detected and protected", async () => {
    const cards = [
      lockupCard(ID("U"), "Stream soon", "Up Chan", "up", { badge: "UPCOMING", row2: "<span>Scheduled for 12/20/26</span>" }),
      lockupCard(ID("M"), "New premiere", "Pre Chan", "pre", { badge: "PREMIERE", row2: "<span>Premieres 12/20/26</span>" }),
    ];
    const p = await openYouTube({ store: { settings: { threshold: 2 }, videoCounts: { [ID("U")]: entry(9), [ID("M")]: entry(9) } }, cards });
    assert.deepEqual(p.hiddenIds(), []);
    await p.setSettings({ protectUpcoming: false, protectPremiere: false });
    assert.deepEqual(p.hiddenIds(), [ID("M"), ID("U")]);
    await p.flush();
    assert.equal(p.store.videoCounts[ID("U")].contentType, "upcoming");
    assert.equal(p.store.videoCounts[ID("M")].contentType, "premiere");
    p.close();
  });

  test("content type and subscribed flag are saved for the popup", async () => {
    const p = await openYouTube({ store: base(), oembed });
    await p.flush();
    const vc = p.store.videoCounts;
    assert.equal(vc[ID("P")].contentType, "playlist");
    assert.equal(vc[ID("L")].contentType, "live");
    assert.equal(vc[ID("B")].contentType, "video");
    assert.equal(vc[ID("S")].subscribed, true);
    assert.equal(!!vc[ID("B")].subscribed, false);
    p.close();
  });

  test("subscriptions learned from the guide are remembered", async () => {
    const p = await openYouTube({ store: base(), oembed });
    assert.ok(p.store.subscribedChannels.paths.includes("/@subchan"));
    p.close();
  });

  test("blocked channel matching is case-insensitive and accepts @handle", async () => {
    const s = base();
    s.settings.blockedChannels = ["@bad chan"];
    s.settings.blockedKeywords = ["CRYPTO"];
    const p = await openYouTube({ store: s, oembed });
    const h = p.hiddenIds();
    assert.ok(h.includes(ID("C")) && h.includes(ID("K")));
    p.close();
  });

  test("blocked channel / keyword override 'never filter' protection", async () => {
    const s = base();
    s.settings.blockedChannels = ["Live Chan"];
    const p = await openYouTube({ store: s, oembed });
    assert.ok(p.hiddenIds().includes(ID("L")));
    p.close();
  });

  test("'Enable filtering' off shows everything", async () => {
    const p = await openYouTube({ store: base(), oembed });
    await p.setSettings({ enabled: false });
    assert.deepEqual(p.hiddenIds(), []);
    await p.setSettings({ enabled: true });
    assert.ok(p.hiddenIds().length > 0);
    p.close();
  });
});

describe("sidebar", () => {
  const store = () => ({
    settings: { threshold: 2 },
    videoCounts: { [ID("A")]: entry(3), [ID("B")]: entry(7), [ID("N")]: entry(5, "", "", { lastSeen: 1 }) },
  });

  test("cards are real links (right-click / middle-click / new tab work)", async () => {
    const p = await openYouTube({ store: store() });
    const cards = p.cards();
    assert.ok(cards.length > 0);
    for (const c of cards) {
      assert.equal(c.titleHref, `https://www.youtube.com/watch?v=${c.id}`);
      assert.equal(c.thumbHref, c.titleHref);
    }
    p.close();
  });

  test("default sort is by count, highest first", async () => {
    const p = await openYouTube({ store: store() });
    // counts after this load: B=8, N=6, A=4
    assert.deepEqual(p.cards().map((c) => c.id), [ID("B"), ID("N"), ID("A")]);
    p.close();
  });

  test("sort by channel orders A to Z and is saved", async () => {
    const p = await openYouTube({ store: store() });
    const sel = p.document.querySelector(".ytf-sidebar-sort");
    sel.value = "channel";
    sel.dispatchEvent(new p.window.Event("change"));
    await sleep(500);
    assert.deepEqual(p.cards().map((c) => c.channel), ["Fresh Chan", "New Chan", "Old Chan"]);
    assert.equal(p.store.settings.sidebarSort, "channel");
    p.close();
  });

  test("search filters cards by title or channel", async () => {
    const p = await openYouTube({ store: store() });
    const input = p.document.querySelector(".ytf-sidebar-search");
    input.value = "old";
    input.dispatchEvent(new p.window.Event("input"));
    const visible = [...p.document.querySelectorAll(".ytf-sidebar-card")].filter((c) => c.style.display !== "none");
    assert.deepEqual(visible.map((c) => c.dataset.videoId), [ID("A")]);
    p.close();
  });

  test("Show button un-hides the video and saves it", async () => {
    const p = await openYouTube({ store: store() });
    p.document.querySelector(`.ytf-sidebar-card[data-video-id="${ID("A")}"] .ytf-sidebar-restore`).click();
    await p.flush();
    assert.equal(p.store.videoCounts[ID("A")].clicked, true);
    assert.ok(!p.hiddenIds().includes(ID("A")));
    assert.ok(!p.cards().some((c) => c.id === ID("A")));
    p.close();
  });

  test("middle-click on a sidebar link marks the video watched", async () => {
    const p = await openYouTube({ store: store() });
    const a = p.document.querySelector(`.ytf-sidebar-card[data-video-id="${ID("B")}"] a.ytf-sidebar-title`);
    a.dispatchEvent(new p.window.MouseEvent("auxclick", { bubbles: true, button: 1 }));
    await sleep(50);
    assert.equal(p.store.videoCounts[ID("B")].clicked, true);
    assert.ok(!p.cards().some((c) => c.id === ID("B")));
    p.close();
  });

  test("Ctrl+click on a feed video marks it watched", async () => {
    const p = await openYouTube({ store: store() });
    const a = p.document.querySelector(`a[href="/watch?v=${ID("N")}"]`);
    a.addEventListener("click", (e) => e.preventDefault()); // jsdom can't open tabs
    a.dispatchEvent(new p.window.MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
    await sleep(50);
    assert.equal(p.store.videoCounts[ID("N")].clicked, true);
    p.close();
  });

  test("opening a watch page (any way, e.g. new tab) marks the video watched", async () => {
    const p = await openYouTube({
      store: { videoCounts: { [ID("W")]: entry(5, "Some video", "Chan") } },
      url: `https://www.youtube.com/watch?v=${ID("W")}`,
    });
    assert.equal(p.store.videoCounts[ID("W")].clicked, true);
    assert.equal(p.document.getElementById("ytf-sidebar"), null); // no sidebar off the home page
    p.close();
  });

  test("sidebar thumbnails show a LIVE / UPCOMING / PREMIERE / MIX label", async () => {
    const cards = [
      lockupCard(ID("L"), "Live stream now", "Live Chan", "live", { badge: "LIVE", row2: "<span>1.2K watching</span>" }),
      lockupCard(ID("U"), "Stream soon", "Up Chan", "up", { badge: "UPCOMING", row2: "<span>Scheduled for 12/20/26</span>" }),
      lockupCard(ID("M"), "New premiere", "Pre Chan", "pre", { badge: "PREMIERE", row2: "<span>Premieres 12/20/26</span>" }),
      lockupCard(ID("P"), "My Mix", "Mix Chan", "mix", { list: "&list=RDPPPPPPPPPPP" }),
      lockupCard(ID("V"), "Normal video", "Chan", "chan"),
    ];
    const videoCounts = Object.fromEntries(["L", "U", "M", "P", "V"].map((c) => [ID(c), entry(9)]));
    const p = await openYouTube({
      store: {
        settings: { threshold: 2, protectLive: false, protectUpcoming: false, protectPremiere: false, protectPlaylist: false },
        videoCounts,
      },
      cards,
    });
    const label = (id) => {
      const b = p.document.querySelector(`.ytf-sidebar-card[data-video-id="${id}"] .ytf-sidebar-type`);
      return b.hidden ? null : { text: b.textContent, cls: b.className };
    };
    assert.deepEqual(label(ID("L")), { text: "LIVE", cls: "ytf-sidebar-type ytf-type-live" });
    assert.equal(label(ID("U")).text, "UPCOMING");
    assert.equal(label(ID("M")).text, "PREMIERE");
    assert.equal(label(ID("P")).text, "MIX");
    assert.equal(label(ID("V")), null, "normal videos have no label");
    p.close();
  });

  test("badge count is sent to the background", async () => {
    const p = await openYouTube({ store: store() });
    const last = p.chrome.messages.filter((m) => m.type === "updateBadge").pop();
    assert.equal(last.filteredCount, 3);
    p.close();
  });
});

describe("settings applied to the sidebar", () => {
  const store = () => ({ settings: { threshold: 2 }, videoCounts: { [ID("A")]: entry(5) } });
  const sidebar = (p) => p.document.getElementById("ytf-sidebar");

  test("position left", async () => {
    const p = await openYouTube({ store: store() });
    await p.setSettings({ sidebarPosition: "left" });
    assert.ok(sidebar(p).classList.contains("ytf-sidebar-left"));
    assert.ok(p.document.body.classList.contains("ytf-sidebar-left"));
    p.close();
  });

  test("width is applied and clamped to 280-600", async () => {
    const p = await openYouTube({ store: store() });
    await p.setSettings({ sidebarWidth: 500 });
    assert.equal(sidebar(p).style.width, "500px");
    await p.setSettings({ sidebarWidth: 9999 });
    assert.equal(sidebar(p).style.width, "600px");
    await p.setSettings({ sidebarWidth: "abc" });
    assert.equal(sidebar(p).style.width, "360px");
    p.close();
  });

  test("theme light / dark / auto", async () => {
    const p = await openYouTube({ store: store() });
    await p.setSettings({ theme: "dark" });
    assert.ok(sidebar(p).classList.contains("ytf-theme-dark"));
    await p.setSettings({ theme: "light" });
    assert.ok(sidebar(p).classList.contains("ytf-theme-light"));
    assert.ok(!sidebar(p).classList.contains("ytf-theme-dark"));
    await p.setSettings({ theme: "auto" });
    assert.ok(!sidebar(p).classList.contains("ytf-theme-light"));
    p.close();
  });

  test("accent color", async () => {
    const p = await openYouTube({ store: store() });
    await p.setSettings({ accentColor: "#00ff00" });
    assert.equal(sidebar(p).style.getPropertyValue("--ytf-accent"), "#00ff00");
    p.close();
  });

  test("auto-collapse on and off", async () => {
    const p = await openYouTube({ store: store() });
    await p.setSettings({ autoCollapse: true });
    assert.ok(sidebar(p).classList.contains("ytf-collapsed"));
    assert.ok(p.document.body.classList.contains("ytf-sidebar-collapsed"));
    await p.setSettings({ autoCollapse: false });
    assert.ok(!sidebar(p).classList.contains("ytf-collapsed"));
    assert.ok(p.document.body.classList.contains("ytf-sidebar-active"));
    p.close();
  });

  test("collapse button toggles and its arrow flips", async () => {
    const p = await openYouTube({ store: store() });
    const btn = p.document.querySelector(".ytf-sidebar-toggle");
    assert.equal(btn.textContent, "▶");
    btn.click();
    assert.ok(sidebar(p).classList.contains("ytf-collapsed"));
    assert.equal(btn.textContent, "◀");
    btn.click();
    assert.ok(!sidebar(p).classList.contains("ytf-collapsed"));
    p.close();
  });
});

describe("saving data safely", () => {
  test("popup 'Reset All Counts' is not undone by the page", async () => {
    const p = await openYouTube({ cards: [lockupCard(ID("N"), "Fresh", "Chan", "chan")] });
    // page has an unsaved count; popup resets meanwhile
    await p.chrome.set({ videoCounts: {} });
    await p.flush();
    assert.deepEqual(Object.keys(p.store.videoCounts).filter((k) => p.store.videoCounts[k].count > 1), []);
    p.close();
  });

  test("popup 'Unfilter' is adopted by the page and the video shown again", async () => {
    const p = await openYouTube({ store: { settings: { threshold: 2 }, videoCounts: { [ID("A")]: entry(5) } } });
    assert.ok(p.hiddenIds().includes(ID("A")));
    await p.flush();
    const vc = JSON.parse(JSON.stringify(p.store.videoCounts));
    vc[ID("A")].clicked = true;
    await p.chrome.set({ videoCounts: vc });
    await p.rescan();
    assert.ok(!p.hiddenIds().includes(ID("A")));
    await p.flush();
    assert.equal(p.store.videoCounts[ID("A")].clicked, true);
    p.close();
  });

  test("changes from another tab are merged, not overwritten", async () => {
    const p = await openYouTube({ cards: [lockupCard(ID("N"), "Fresh", "Chan", "chan")] });
    await p.chrome.set({ videoCounts: { [ID("X")]: entry(4, "Other tab video", "Chan") } });
    await p.flush();
    assert.ok(p.store.videoCounts[ID("X")], "other tab's entry kept");
    assert.ok(p.store.videoCounts[ID("N")], "this tab's entry saved");
    p.close();
  });
});
