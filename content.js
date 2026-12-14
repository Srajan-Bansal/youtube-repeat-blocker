(() => {
  const countedThisSession = new Set();
  let observer = null;
  let scanTimer = null;
  let initialScanTimer = null;
  let sidebarEl = null;
  let sidebarListEl = null;
  let sidebarCountEl = null;
  let collapsedBadgeEl = null;
  let currentSettings = {};
  let pageChangeTimer = null;
  let lastViewUrl = "";
  let lastViewAt = 0;

  // Video counts: in-memory cache + pending deltas that still have to be
  // written. Deltas are merged into whatever is in storage at flush time so
  // that changes made by the popup / other tabs / pruning are not overwritten.
  let cachedVideoCounts = null;
  let pending = {};
  let saveTimer = null;
  let lastWrittenJson = null;

  // Bumped whenever something changes that can affect a hide/show decision,
  // so unchanged renderers can be skipped on the (frequent) mutation scans.
  let stateVersion = 0;

  // Subscribed channels learned from YouTube's left guide.
  const subscribedPaths = new Set();
  const subscribedNames = new Set();

  const VIDEO_ID_RE = /^[\w-]{11}$/;
  const EMPTY_HTML = 'No filtered videos yet.<br>Reload a few times!';

  // --- Context check ---
  function isContextValid() {
    try {
      return !!chrome.runtime?.id;
    } catch {
      return false;
    }
  }

  // --- Debug logging ---
  function log(...args) {
    if (currentSettings.debug) console.log("[YT Feed Filter]", ...args);
  }

  // --- Helpers ---

  function isHomePage() {
    const path = location.pathname;
    return path === "/" || path === "/feed/recommended";
  }

  function textOf(el) {
    return (el?.textContent || "").replace(/\s+/g, " ").trim();
  }

  function videoIdFromHref(href) {
    if (!href) return null;
    try {
      const url = new URL(href, location.origin);
      if (url.pathname !== "/watch") return null;
      const id = url.searchParams.get("v");
      return id && VIDEO_ID_RE.test(id) ? id : null;
    } catch {
      return null;
    }
  }

  function normalizeChannelPath(href) {
    if (!href) return "";
    try {
      const url = new URL(href, location.origin);
      let path = decodeURIComponent(url.pathname).toLowerCase();
      // "/@name/videos" -> "/@name"
      const m = path.match(/^\/(@[^/]+|channel\/[^/]+|c\/[^/]+|user\/[^/]+)/);
      return m ? "/" + m[1] : "";
    } catch {
      return "";
    }
  }

  function extractVideoId(renderer) {
    const links = renderer.querySelectorAll('a[href*="/watch?"]');
    for (const link of links) {
      const id = videoIdFromHref(link.getAttribute("href"));
      if (id) return id;
    }
    return null;
  }

  // Supports both the classic layout (ytd-rich-grid-media, #video-title,
  // ytd-channel-name) and the newer "lockup" layout (yt-lockup-view-model,
  // yt-lockup-metadata-view-model, yt-content-metadata-view-model).
  function extractMetadata(renderer) {
    const titleCandidates = [
      () => renderer.querySelector("#video-title")?.getAttribute("title"),
      () => textOf(renderer.querySelector("#video-title")),
      () => renderer.querySelector("#video-title-link")?.getAttribute("title"),
      () => renderer.querySelector('h3[title]')?.getAttribute("title"),
      () => textOf(renderer.querySelector('[class*="lockup-metadata-view-model"][class*="__title"]')),
      () => textOf(renderer.querySelector("h3 a")),
      () => textOf(renderer.querySelector("h3")),
      () => renderer.querySelector('a[href*="/watch?"][title]')?.getAttribute("title"),
    ];
    let title = "";
    for (const fn of titleCandidates) {
      const v = (fn() || "").replace(/\s+/g, " ").trim();
      if (v) { title = v; break; }
    }

    const channelLinkSel = [
      "ytd-channel-name a",
      "#channel-name a",
      'yt-content-metadata-view-model a[href^="/@"]',
      'yt-content-metadata-view-model a[href^="/channel/"]',
      'yt-content-metadata-view-model a[href^="/c/"]',
      'yt-content-metadata-view-model a[href^="/user/"]',
      'a[href^="/@"]',
      'a[href^="/channel/"]',
      'a[href^="/c/"]',
      'a[href^="/user/"]',
      'a[href*="youtube.com/@"]',
      'a[href*="youtube.com/channel/"]',
    ].join(",");
    const channelLinks = Array.from(renderer.querySelectorAll(channelLinkSel));

    let channelName = textOf(renderer.querySelector("ytd-channel-name #text"));
    if (!channelName) {
      const withText = channelLinks.find((a) => textOf(a));
      channelName = textOf(withText);
    }
    if (!channelName) {
      // New layout without a channel link: first metadata row is the channel.
      const row = renderer.querySelector(
        '[class*="content-metadata-view-model"][class*="metadata-row"]'
      );
      const firstPart = row?.querySelector("span, a");
      channelName = textOf(firstPart || row).split("•")[0].trim();
    }

    let channelUrl = "";
    for (const a of channelLinks) {
      const p = normalizeChannelPath(a.getAttribute("href"));
      if (p) { channelUrl = p; break; }
    }

    return { title, channelName, channelUrl };
  }

  // --- Video counts storage ---

  function cloneCounts(obj) {
    return JSON.parse(JSON.stringify(obj || {}));
  }

  function applyDelta(target, id, d) {
    let e = target[id];
    if (!e) {
      if (d.onlyIfExists) return null;
      e = { count: 0, firstSeen: d.firstSeen || Date.now(), clicked: false };
    }
    e.count = (e.count || 0) + (d.inc || 0);
    if (d.lastSeen) e.lastSeen = Math.max(e.lastSeen || 0, d.lastSeen);
    if (d.title) e.title = d.title;
    if (d.channelName) e.channelName = d.channelName;
    if (d.channelUrl) e.channelUrl = d.channelUrl;
    if (d.clicked) e.clicked = true;
    if (d.contentType) e.contentType = d.contentType;
    if (d.subscribed !== undefined) e.subscribed = d.subscribed;
    if (e.title === undefined) e.title = "";
    if (e.channelName === undefined) e.channelName = "";
    target[id] = e;
    return e;
  }

  function mergePending(id, d) {
    const p = pending[id] || { inc: 0 };
    p.inc += d.inc || 0;
    for (const k of ["lastSeen", "firstSeen", "title", "channelName", "channelUrl"]) {
      if (d[k]) p[k] = d[k];
    }
    if (d.clicked) p.clicked = true;
    if (d.contentType) p.contentType = d.contentType;
    if (d.subscribed !== undefined) p.subscribed = d.subscribed;
    // A delta only stays "onlyIfExists" if every merged change was.
    p.onlyIfExists = (pending[id] ? pending[id].onlyIfExists : true) && !!d.onlyIfExists;
    pending[id] = p;
  }

  function recordChange(id, d, { immediate = false } = {}) {
    if (cachedVideoCounts) applyDelta(cachedVideoCounts, id, d);
    mergePending(id, d);
    if (immediate) {
      clearTimeout(saveTimer);
      saveTimer = null;
      return flushVideoCounts();
    }
    if (!saveTimer) saveTimer = setTimeout(flushVideoCounts, 2000);
    return Promise.resolve();
  }

  async function loadVideoCounts() {
    if (cachedVideoCounts) return cachedVideoCounts;
    if (!isContextValid()) return {};
    try {
      const { videoCounts = {} } = await chrome.storage.local.get("videoCounts");
      if (cachedVideoCounts) return cachedVideoCounts; // set while awaiting
      cachedVideoCounts = videoCounts;
      for (const [id, d] of Object.entries(pending)) applyDelta(cachedVideoCounts, id, d);
      return cachedVideoCounts;
    } catch {
      return {};
    }
  }

  async function flushVideoCounts() {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!Object.keys(pending).length || !isContextValid()) return;
    const batch = pending;
    pending = {};
    try {
      const { videoCounts: stored = {} } = await chrome.storage.local.get("videoCounts");
      for (const [id, d] of Object.entries(batch)) applyDelta(stored, id, d);
      // Re-apply anything recorded while we were awaiting.
      const merged = cloneCounts(stored);
      for (const [id, d] of Object.entries(pending)) applyDelta(merged, id, d);
      cachedVideoCounts = merged;
      lastWrittenJson = JSON.stringify(stored);
      await chrome.storage.local.set({ videoCounts: stored });
      log(`Saved ${Object.keys(stored).length} videos.`);
    } catch (e) {
      // Put the batch back so it is retried later.
      for (const [id, d] of Object.entries(batch)) mergePending(id, d);
      log("Save failed", e);
    }
  }

  window.addEventListener("pagehide", () => {
    flushVideoCounts();
  });

  // --- Subscriptions (from the left guide) ---

  function collectSubscriptions() {
    const entries = document.querySelectorAll(
      "ytd-guide-entry-renderer a#endpoint, ytd-guide-entry-renderer a[href]"
    );
    let added = false;
    for (const a of entries) {
      const path = normalizeChannelPath(a.getAttribute("href"));
      if (!path) continue;
      if (!subscribedPaths.has(path)) {
        subscribedPaths.add(path);
        added = true;
      }
      const name = (a.getAttribute("title") || textOf(a)).toLowerCase();
      if (name) subscribedNames.add(name);
    }
    if (added && isContextValid()) {
      try {
        chrome.storage.local.set({
          subscribedChannels: {
            paths: Array.from(subscribedPaths).slice(-3000),
            names: Array.from(subscribedNames).slice(-3000),
          },
        });
      } catch { }
    }
  }

  async function loadSubscriptions() {
    if (!isContextValid()) return;
    try {
      const { subscribedChannels } = await chrome.storage.local.get("subscribedChannels");
      for (const p of subscribedChannels?.paths || []) subscribedPaths.add(p);
      for (const n of subscribedChannels?.names || []) subscribedNames.add(n);
    } catch { }
  }

  // --- Renderer analysis ---

  function analyzeRenderer(renderer, meta) {
    const badgeEls = renderer.querySelectorAll(
      "ytd-badge-supported-renderer, badge-shape, [class*='badge-shape'], " +
      "ytd-thumbnail-overlay-time-status-renderer, yt-thumbnail-badge-view-model, " +
      "yt-thumbnail-overlay-badge-view-model"
    );
    const parts = [];
    for (const b of badgeEls) {
      parts.push(textOf(b).toLowerCase());
      const label = b.getAttribute("aria-label");
      if (label) parts.push(label.toLowerCase());
    }
    const badgeText = parts.join(" | ");

    const metaRowText = Array.from(
      renderer.querySelectorAll(
        "#metadata-line, [class*='content-metadata-view-model'][class*='metadata-row']"
      )
    )
      .map((el) => textOf(el).toLowerCase())
      .join(" | ");

    const overlayEl = renderer.querySelector("ytd-thumbnail-overlay-time-status-renderer");
    const overlayStyle = (overlayEl?.getAttribute("overlay-style") || "").toLowerCase();

    let contentType = "video";
    if (
      overlayStyle === "live" ||
      /\blive\b/.test(badgeText) ||
      /\bwatching\b/.test(metaRowText) ||
      renderer.querySelector(
        '.badge-style-type-live-now, .badge-style-type-live-now-alternate, [class*="badge-shape"][class*="live"]'
      )
    ) {
      contentType = "live";
    } else if (overlayStyle === "premiere" || /premiere/.test(badgeText) || /\bpremieres?\b/.test(metaRowText)) {
      contentType = "premiere";
    } else if (
      overlayStyle === "upcoming" ||
      /upcoming|scheduled/.test(badgeText) ||
      /scheduled for|\bwaiting\b/.test(metaRowText)
    ) {
      contentType = "upcoming";
    } else if (renderer.querySelector('a[href*="list="], a[href*="/playlist?"]')) {
      contentType = "playlist";
    }

    let subscribed = !!renderer.querySelector(
      'button[aria-label*="notification" i], .ytd-subscription-notification-toggle-button-renderer'
    );
    if (!subscribed && meta.channelUrl && subscribedPaths.has(meta.channelUrl)) subscribed = true;
    if (!subscribed && meta.channelName && subscribedNames.has(meta.channelName.toLowerCase())) {
      subscribed = true;
    }

    return { contentType, subscribed };
  }

  function isProtectedFromAnalysis(analysis, settings) {
    const { contentType, subscribed } = analysis;
    if (contentType === "upcoming" && settings.protectUpcoming !== false) return true;
    if (contentType === "live" && settings.protectLive !== false) return true;
    if (contentType === "premiere" && settings.protectPremiere !== false) return true;
    if (contentType === "playlist" && settings.protectPlaylist !== false) return true;
    if (settings.protectSubscribed !== false && subscribed) return true;
    return false;
  }

  function isKeywordBlocked(title, keywords) {
    if (!title || !keywords || keywords.length === 0) return false;
    const lower = title.toLowerCase();
    return keywords.some((kw) => kw && lower.includes(kw.toLowerCase()));
  }

  function isChannelBlocked(channelName, blockedChannels) {
    if (!channelName || !blockedChannels || blockedChannels.length === 0) return false;
    const lower = channelName.toLowerCase();
    return blockedChannels.some((b) => {
      const bl = (b || "").trim().toLowerCase();
      return bl && (lower === bl || lower === bl.replace(/^@/, ""));
    });
  }

  // --- Settings ---

  async function loadSettings() {
    if (!isContextValid()) return {};
    try {
      const { settings = {} } = await chrome.storage.local.get("settings");
      currentSettings = settings;
      return settings;
    } catch {
      return {};
    }
  }

  function getSidebarWidth(settings) {
    const w = parseInt(settings.sidebarWidth, 10);
    if (!Number.isFinite(w)) return 360;
    return Math.min(600, Math.max(280, w));
  }

  function setCollapsed(collapsed) {
    if (!sidebarEl) return;
    const pos = currentSettings.sidebarPosition === "left" ? "left" : "right";
    sidebarEl.classList.toggle("ytf-collapsed", collapsed);
    const visible = sidebarEl.style.display !== "none";
    document.body.classList.toggle("ytf-sidebar-collapsed", collapsed && visible);
    document.body.classList.toggle("ytf-sidebar-active", !collapsed && visible);
    const toggleBtn = sidebarEl.querySelector(".ytf-sidebar-toggle");
    if (toggleBtn) {
      // Arrow points in the direction the panel will move.
      const pointRight = collapsed ? pos === "left" : pos === "right";
      toggleBtn.textContent = pointRight ? "▶" : "◀";
      toggleBtn.title = collapsed ? "Expand sidebar" : "Collapse sidebar";
    }
    sidebarEl.style.width = collapsed ? "" : getSidebarWidth(currentSettings) + "px";
    updateLayout();
  }

  function applySidebarSettings(settings) {
    if (!sidebarEl) return;

    const pos = settings.sidebarPosition === "left" ? "left" : "right";
    sidebarEl.classList.toggle("ytf-sidebar-left", pos === "left");
    document.body.classList.toggle("ytf-sidebar-left", pos === "left");

    const theme = settings.theme || "auto";
    sidebarEl.classList.remove("ytf-theme-light", "ytf-theme-dark");
    if (theme === "light") sidebarEl.classList.add("ytf-theme-light");
    else if (theme === "dark") sidebarEl.classList.add("ytf-theme-dark");

    sidebarEl.style.setProperty("--ytf-accent", settings.accentColor || "#c62828");

    const sortSelect = sidebarEl.querySelector(".ytf-sidebar-sort");
    if (sortSelect) sortSelect.value = settings.sidebarSort || "count";

    let collapsed = sidebarEl.classList.contains("ytf-collapsed");
    if (!sidebarEl.dataset.userToggled) collapsed = !!settings.autoCollapse;
    setCollapsed(collapsed); // also applies width + toggle icon
  }

  // --- Layout: keep the sidebar out of YouTube's fixed bars and vice versa ---

  const constrainedEls = new Set();
  let layoutRaf = 0;

  function restoreConstrained(el) {
    const orig = el.__ytfOrigStyle;
    if (!orig) return;
    for (const [prop, [value, prio]] of Object.entries(orig)) {
      if (value) el.style.setProperty(prop, value, prio);
      else el.style.removeProperty(prop);
    }
    delete el.__ytfOrigStyle;
  }

  function restoreAllConstrained() {
    for (const el of constrainedEls) restoreConstrained(el);
    constrainedEls.clear();
  }

  function findFixedBars() {
    const found = new Set();
    const roots = document.querySelectorAll(
      "ytd-feed-filter-chip-bar-renderer, yt-chip-cloud-renderer, #chips-wrapper, #frosted-glass, ytd-rich-grid-renderer > #header"
    );
    for (const root of roots) {
      // The chip bar itself, one of its ancestors, or a descendant may be the
      // position:fixed element that spans the whole viewport width.
      let el = root;
      for (let i = 0; i < 6 && el && el !== document.body && el !== document.documentElement; i++) {
        if (el.id === "ytf-sidebar") break;
        if (getComputedStyle(el).position === "fixed") { found.add(el); break; }
        el = el.parentElement;
      }
      const inner = root.querySelector?.("#chips-wrapper, #chips-content");
      if (inner && getComputedStyle(inner).position === "fixed") found.add(inner);
    }
    return found;
  }

  function constrainFixedBar(el, sRect, left) {
    if (!el.__ytfOrigStyle) {
      el.__ytfOrigStyle = {};
      for (const prop of ["left", "right", "width", "max-width"]) {
        el.__ytfOrigStyle[prop] = [
          el.style.getPropertyValue(prop),
          el.style.getPropertyPriority(prop),
        ];
      }
    }
    // Measure the bar in its natural position.
    for (const [prop, [value, prio]] of Object.entries(el.__ytfOrigStyle)) {
      if (value) el.style.setProperty(prop, value, prio);
      else el.style.removeProperty(prop);
    }
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return;
    // Only bars that vertically share space with the sidebar matter.
    if (r.bottom <= sRect.top || r.top >= sRect.bottom) return;

    let newLeft = r.left;
    let newRight = r.right;
    if (left) newLeft = Math.max(r.left, sRect.right);
    else newRight = Math.min(r.right, sRect.left);
    if (newLeft === r.left && newRight === r.right) return;

    const width = Math.max(0, newRight - newLeft);
    el.style.setProperty("left", newLeft + "px", "important");
    el.style.setProperty("right", "auto", "important");
    el.style.setProperty("width", width + "px", "important");
    el.style.setProperty("max-width", width + "px", "important");
    constrainedEls.add(el);
  }

  function updateLayoutNow() {
    layoutRaf = 0;
    if (!sidebarEl || sidebarEl.style.display === "none" || !isHomePage()) {
      restoreAllConstrained();
      return;
    }

    // Sit directly below the masthead, whatever its height is.
    const mast =
      document.querySelector("#masthead-container") ||
      document.querySelector("ytd-masthead");
    let top = 56;
    if (mast) {
      const r = mast.getBoundingClientRect();
      if (r.height > 0) top = Math.max(0, Math.round(r.bottom));
      const z = parseInt(getComputedStyle(mast).zIndex, 10);
      // Stay below the masthead (so its menus/search suggestions win) but
      // above everything else in the page.
      sidebarEl.style.zIndex = Number.isFinite(z) && z > 1 ? String(z - 1) : "2019";
    }
    sidebarEl.style.top = top + "px";
    sidebarEl.style.height = `calc(100vh - ${top}px)`;

    const sRect = sidebarEl.getBoundingClientRect();
    document.documentElement.style.setProperty(
      "--ytf-space",
      Math.round(sRect.width) + 10 + "px"
    );

    const left = sidebarEl.classList.contains("ytf-sidebar-left");
    const bars = findFixedBars();
    for (const el of constrainedEls) {
      if (!bars.has(el)) {
        restoreConstrained(el);
        constrainedEls.delete(el);
      }
    }
    for (const el of bars) constrainFixedBar(el, sRect, left);
  }

  function updateLayout() {
    if (layoutRaf) return;
    layoutRaf = requestAnimationFrame(updateLayoutNow);
  }

  window.addEventListener("resize", updateLayout);
  let layoutResizeObserver = null;
  function observeLayout() {
    if (layoutResizeObserver || typeof ResizeObserver === "undefined") return;
    layoutResizeObserver = new ResizeObserver(() => updateLayout());
    if (sidebarEl) layoutResizeObserver.observe(sidebarEl);
    const pm = document.querySelector("ytd-page-manager");
    if (pm) layoutResizeObserver.observe(pm);
    const mast = document.querySelector("#masthead-container");
    if (mast) layoutResizeObserver.observe(mast);
  }

  // --- Sidebar sorting / search ---

  function sortSidebarCards(sortBy) {
    if (!sidebarListEl) return;
    const cards = Array.from(sidebarListEl.querySelectorAll(".ytf-sidebar-card"));
    if (cards.length === 0) return;

    cards.sort((a, b) => {
      switch (sortBy) {
        case "date":
          return (parseInt(b.dataset.lastSeen) || 0) - (parseInt(a.dataset.lastSeen) || 0);
        case "channel":
          return (a.dataset.channel || "").localeCompare(b.dataset.channel || "");
        case "count":
        default:
          return (parseInt(b.dataset.count) || 0) - (parseInt(a.dataset.count) || 0);
      }
    });

    for (const card of cards) sidebarListEl.appendChild(card);
  }

  function filterSidebarCards(query) {
    if (!sidebarListEl) return;
    const lower = (query || "").toLowerCase();
    sidebarListEl.querySelectorAll(".ytf-sidebar-card").forEach((card) => {
      if (!lower) {
        card.style.display = "";
        return;
      }
      const title = (card.dataset.title || "").toLowerCase();
      const channel = (card.dataset.channel || "").toLowerCase();
      card.style.display = title.includes(lower) || channel.includes(lower) ? "" : "none";
    });
  }

  // --- Sidebar ---

  function el(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function createSidebar() {
    if (sidebarEl) return;

    sidebarEl = el("div");
    sidebarEl.id = "ytf-sidebar";

    const header = el("div", "ytf-sidebar-header");
    const headerText = el("span", "ytf-sidebar-header-text", "Filtered (");
    sidebarCountEl = el("span", "", "0");
    sidebarCountEl.id = "ytf-sidebar-count";
    headerText.append(sidebarCountEl, ")");
    const toggleBtn = el("button", "ytf-sidebar-toggle", "▶");
    toggleBtn.type = "button";
    toggleBtn.title = "Collapse sidebar";
    header.append(headerText, toggleBtn);

    collapsedBadgeEl = el("div", "ytf-collapsed-badge", "0");
    collapsedBadgeEl.id = "ytf-collapsed-badge";

    const controls = el("div", "ytf-sidebar-controls");
    const searchWrap = el("div", "ytf-sidebar-search-wrap");
    const searchInput = el("input", "ytf-sidebar-search");
    searchInput.type = "text";
    searchInput.placeholder = "Search filtered videos...";
    const searchClear = el("button", "ytf-sidebar-search-clear", "×");
    searchClear.type = "button";
    searchClear.title = "Clear search";
    searchWrap.append(searchInput, searchClear);

    const sortSelect = el("select", "ytf-sidebar-sort");
    sortSelect.title = "Sort by";
    for (const [value, label] of [
      ["count", "Sort: Count"],
      ["date", "Sort: Recent"],
      ["channel", "Sort: Channel"],
    ]) {
      const opt = el("option", "", label);
      opt.value = value;
      sortSelect.append(opt);
    }
    sortSelect.value = currentSettings.sidebarSort || "count";
    controls.append(searchWrap, sortSelect);

    sidebarListEl = el("div", "ytf-sidebar-list");
    const empty = el("div", "ytf-sidebar-empty");
    empty.innerHTML = EMPTY_HTML;
    sidebarListEl.append(empty);

    sidebarEl.append(header, collapsedBadgeEl, controls, sidebarListEl);
    document.body.appendChild(sidebarEl);

    toggleBtn.addEventListener("click", () => {
      sidebarEl.dataset.userToggled = "true";
      setCollapsed(!sidebarEl.classList.contains("ytf-collapsed"));
    });
    // Clicking the collapsed badge also expands.
    collapsedBadgeEl.addEventListener("click", () => {
      sidebarEl.dataset.userToggled = "true";
      setCollapsed(false);
    });

    sortSelect.addEventListener("change", () => {
      const sortBy = sortSelect.value;
      sortSidebarCards(sortBy);
      currentSettings = { ...currentSettings, sidebarSort: sortBy };
      if (!isContextValid()) return;
      chrome.storage.local.get("settings", ({ settings = {} }) => {
        settings.sidebarSort = sortBy;
        chrome.storage.local.set({ settings });
      });
    });

    searchInput.addEventListener("input", () => {
      filterSidebarCards(searchInput.value);
      searchClear.style.display = searchInput.value ? "block" : "none";
    });

    searchClear.addEventListener("click", () => {
      searchInput.value = "";
      filterSidebarCards("");
      searchClear.style.display = "none";
      searchInput.focus();
    });

    applySidebarSettings(currentSettings);
    observeLayout();
    if (layoutResizeObserver) layoutResizeObserver.observe(sidebarEl);
    log("Sidebar created");
  }

  function showSidebar() {
    if (!sidebarEl) createSidebar();
    sidebarEl.style.display = "";
    setCollapsed(sidebarEl.classList.contains("ytf-collapsed"));
  }

  function hideSidebar() {
    if (sidebarEl) sidebarEl.style.display = "none";
    document.body.classList.remove("ytf-sidebar-active", "ytf-sidebar-collapsed");
    restoreAllConstrained();
  }

  function watchUrl(videoId) {
    return `https://www.youtube.com/watch?v=${videoId}`;
  }

  // Label shown on the sidebar thumbnail for special content.
  const TYPE_BADGES = {
    live: { text: "LIVE", title: "Live stream" },
    upcoming: { text: "UPCOMING", title: "Scheduled live stream" },
    premiere: { text: "PREMIERE", title: "Premiere" },
    playlist: { text: "MIX", title: "Mix / playlist" },
  };

  function fillCard(card, videoId, entry, reasonText, contentType) {
    const type = contentType || entry?.contentType || card.dataset.type || "video";
    card.dataset.type = type;
    const badge = card.querySelector(".ytf-sidebar-type");
    const info = TYPE_BADGES[type];
    if (badge) {
      badge.className = "ytf-sidebar-type" + (info ? " ytf-type-" + type : "");
      badge.textContent = info ? info.text : "";
      badge.title = info ? info.title : "";
      badge.hidden = !info;
    }

    const title = entry?.title || "Loading title…";
    const channel = entry?.channelName || (entry?.title ? "Unknown channel" : "");
    const countNum = typeof entry?.count === "number" ? entry.count : 0;

    card.dataset.count = countNum;
    card.dataset.lastSeen = entry?.lastSeen || 0;
    card.dataset.channel = entry?.channelName || "";
    card.dataset.title = entry?.title || "";

    const titleEl = card.querySelector(".ytf-sidebar-title");
    titleEl.textContent = title;
    titleEl.title = entry?.title || "";
    titleEl.classList.toggle("ytf-pending", !entry?.title);

    const channelEl = card.querySelector(".ytf-sidebar-channel");
    channelEl.textContent = channel;
    if (entry?.channelUrl) channelEl.href = "https://www.youtube.com" + entry.channelUrl;
    else channelEl.removeAttribute("href");

    card.querySelector(".ytf-sidebar-count").textContent = reasonText;
  }

  function createCard(videoId) {
    const card = el("div", "ytf-sidebar-card");
    card.dataset.videoId = videoId;

    // Real links so middle-click / Ctrl+click / right-click "Open in new tab" work.
    const thumbLink = el("a", "ytf-sidebar-thumb-link");
    thumbLink.href = watchUrl(videoId);
    const img = el("img", "ytf-sidebar-thumb");
    img.alt = "";
    img.loading = "lazy";
    img.src = `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;
    img.addEventListener("error", () => {
      if (!img.dataset.fallback) {
        img.dataset.fallback = "1";
        img.src = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
      }
    });
    const typeBadge = el("span", "ytf-sidebar-type");
    typeBadge.hidden = true;
    thumbLink.append(img, typeBadge);

    const info = el("div", "ytf-sidebar-info");
    const titleLink = el("a", "ytf-sidebar-title");
    titleLink.href = watchUrl(videoId);
    const channelLink = el("a", "ytf-sidebar-channel");
    info.append(titleLink, channelLink);

    const bottom = el("div", "ytf-sidebar-bottom");
    const count = el("span", "ytf-sidebar-count");
    const restore = el("button", "ytf-sidebar-restore", "Show");
    restore.type = "button";
    restore.title = "Stop filtering this video";
    bottom.append(count, restore);

    card.append(thumbLink, info, bottom);

    restore.addEventListener("click", () => {
      recordChange(videoId, { clicked: true, onlyIfExists: true });
      stateVersion++;
      for (const r of findRenderersByVideoId(videoId)) r.classList.remove("ytf-hidden");
      card.remove();
      updateSidebarCount();
      ensureEmptyMessage();
      sendBadge();
    });

    // Plain left click: save the "clicked" state before the page unloads.
    for (const link of [thumbLink, titleLink]) {
      link.addEventListener("click", (e) => {
        if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        e.stopPropagation();
        recordChange(videoId, { clicked: true, onlyIfExists: true }, { immediate: true })
          .finally(() => {
            location.assign(watchUrl(videoId));
          });
      });
    }

    return card;
  }

  function upsertSidebarCard(videoId, entry, reasonText, contentType) {
    if (!sidebarListEl) return false;
    const emptyMsg = sidebarListEl.querySelector(".ytf-sidebar-empty");
    if (emptyMsg) emptyMsg.remove();

    let card = sidebarListEl.querySelector(`.ytf-sidebar-card[data-video-id="${videoId}"]`);
    const isNew = !card;
    if (isNew) card = createCard(videoId);
    fillCard(card, videoId, entry, reasonText, contentType);
    if (isNew) {
      sidebarListEl.appendChild(card);
      updateSidebarCount();
      const searchInput = sidebarEl?.querySelector(".ytf-sidebar-search");
      if (searchInput && searchInput.value) filterSidebarCards(searchInput.value);
    }
    if (!entry?.title || !entry?.channelName) backfillMetadata(videoId);
    return isNew;
  }

  function removeFromSidebar(videoId) {
    if (!sidebarListEl) return;
    const card = sidebarListEl.querySelector(`.ytf-sidebar-card[data-video-id="${videoId}"]`);
    if (card) {
      card.remove();
      updateSidebarCount();
      ensureEmptyMessage();
    }
  }

  function ensureEmptyMessage() {
    if (!sidebarListEl) return;
    if (!sidebarListEl.querySelector(".ytf-sidebar-card, .ytf-sidebar-empty")) {
      const empty = el("div", "ytf-sidebar-empty");
      empty.innerHTML = EMPTY_HTML;
      sidebarListEl.append(empty);
    }
  }

  function updateSidebarCount() {
    const count = sidebarListEl
      ? sidebarListEl.querySelectorAll(".ytf-sidebar-card").length
      : 0;
    if (sidebarCountEl) sidebarCountEl.textContent = count;
    if (collapsedBadgeEl) collapsedBadgeEl.textContent = count;
  }

  function clearSidebar() {
    if (!sidebarListEl) return;
    sidebarListEl.textContent = "";
    ensureEmptyMessage();
    updateSidebarCount();
  }

  function findRenderersByVideoId(videoId) {
    return Array.from(
      document.querySelectorAll(`ytd-rich-item-renderer[data-ytf-video-id="${videoId}"]`)
    );
  }

  // --- Metadata backfill (for entries saved without title/channel) ---

  const backfillInFlight = new Set();
  const backfillFailed = new Set();

  async function backfillMetadata(videoId) {
    if (backfillInFlight.has(videoId) || backfillFailed.has(videoId)) return;
    backfillInFlight.add(videoId);
    try {
      const res = await fetch(
        `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(watchUrl(videoId))}`,
        { credentials: "omit" }
      );
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      const d = {
        title: (data.title || "").trim(),
        channelName: (data.author_name || "").trim(),
        channelUrl: normalizeChannelPath(data.author_url || ""),
        onlyIfExists: true,
      };
      if (!d.title && !d.channelName) throw new Error("empty");
      // Don't overwrite fields that the page already provided.
      const existing = cachedVideoCounts?.[videoId];
      if (existing?.title) delete d.title;
      if (existing?.channelName) delete d.channelName;
      if (existing?.channelUrl) delete d.channelUrl;
      recordChange(videoId, d);
      const card = sidebarListEl?.querySelector(`.ytf-sidebar-card[data-video-id="${videoId}"]`);
      const entry = cachedVideoCounts?.[videoId];
      if (card && entry) {
        fillCard(card, videoId, entry, card.querySelector(".ytf-sidebar-count").textContent);
      }
      // Channel / keyword rules may now apply.
      stateVersion++;
      scheduleScan();
    } catch {
      backfillFailed.add(videoId);
      const card = sidebarListEl?.querySelector(`.ytf-sidebar-card[data-video-id="${videoId}"]`);
      const titleEl = card?.querySelector(".ytf-sidebar-title.ytf-pending");
      if (titleEl) {
        titleEl.textContent = "Untitled video";
        titleEl.classList.remove("ytf-pending");
      }
    } finally {
      backfillInFlight.delete(videoId);
    }
  }

  // --- Badge ---

  function sendBadge() {
    if (!isContextValid()) return;
    const filteredCount = isHomePage()
      ? document.querySelectorAll("ytd-rich-item-renderer.ytf-hidden").length
      : 0;
    try {
      chrome.runtime.sendMessage({ type: "updateBadge", filteredCount }, () => {
        void chrome.runtime.lastError;
      });
    } catch { }
  }

  // --- Core scan ---

  let scanning = false;
  let scanAgain = false;

  async function scanFeed() {
    if (!isHomePage() || !isContextValid()) return;
    if (scanning) { scanAgain = true; return; }
    scanning = true;
    try {
      collectSubscriptions();
      await loadVideoCounts();
      const videoCounts = cachedVideoCounts || {};
      const settings = currentSettings;

      const threshold = parseInt(settings.threshold, 10) || 3;
      const enabled = settings.enabled !== false;
      const blockedChannels = settings.blockedChannels || [];
      const blockedKeywords = settings.blockedKeywords || [];
      const now = Date.now();

      const renderers = document.querySelectorAll("ytd-rich-item-renderer");
      let cardsAdded = false;
      let changed = false;

      for (const renderer of renderers) {
        const videoId = extractVideoId(renderer);
        if (!videoId) {
          // Recycled into a non-video item (ad, short, post) or not rendered yet.
          if (renderer.dataset.ytfVideoId) {
            delete renderer.dataset.ytfVideoId;
            delete renderer.dataset.ytfState;
            renderer.classList.remove("ytf-hidden");
          }
          continue;
        }

        const meta = extractMetadata(renderer);
        const isNewForRenderer = renderer.dataset.ytfVideoId !== videoId;
        if (isNewForRenderer) {
          renderer.dataset.ytfVideoId = videoId;
          delete renderer.dataset.ytfState;
        }

        if (!countedThisSession.has(videoId)) {
          countedThisSession.add(videoId);
          recordChange(videoId, { inc: 1, lastSeen: now, firstSeen: now, ...meta });
          log(`Video "${meta.title}" (${videoId}) counted`);
        } else {
          // Metadata often renders after the renderer is first added; keep
          // the stored entry up to date so we never show a bare ID.
          const e = videoCounts[videoId];
          if (
            e &&
            ((meta.title && meta.title !== e.title) ||
              (meta.channelName && meta.channelName !== e.channelName) ||
              (meta.channelUrl && meta.channelUrl !== e.channelUrl))
          ) {
            recordChange(videoId, {
              title: meta.title,
              channelName: meta.channelName,
              channelUrl: meta.channelUrl,
              onlyIfExists: true,
            });
            delete renderer.dataset.ytfState;
          }
        }

        const entry = (cachedVideoCounts || videoCounts)[videoId];
        const stateKey = `${stateVersion}|${videoId}|${entry?.count}|${meta.title ? 1 : 0}${meta.channelName ? 1 : 0}`;
        if (renderer.dataset.ytfState === stateKey) continue;
        renderer.dataset.ytfState = stateKey;
        changed = true;

        const channelName = meta.channelName || entry?.channelName || "";
        const title = meta.title || entry?.title || "";

        const analysis = analyzeRenderer(renderer, {
          channelName,
          channelUrl: meta.channelUrl || entry?.channelUrl || "",
        });
        const protected_ = isProtectedFromAnalysis(analysis, settings);

        // Remember the type so the popup can apply the same "Never filter" rules.
        if (
          entry &&
          (entry.contentType !== analysis.contentType || !!entry.subscribed !== analysis.subscribed)
        ) {
          recordChange(videoId, {
            contentType: analysis.contentType,
            subscribed: analysis.subscribed,
            onlyIfExists: true,
          });
        }

        const thresholdHit = enabled && entry && entry.count >= threshold && !entry.clicked;
        const channelBlocked = enabled && isChannelBlocked(channelName, blockedChannels);
        const keywordBlocked = enabled && isKeywordBlocked(title, blockedKeywords);

        // Explicit blocks (keyword/channel) override content protection.
        const shouldHide = keywordBlocked || channelBlocked || (thresholdHit && !protected_);

        if (shouldHide) {
          renderer.classList.add("ytf-hidden");
          const reasonText = keywordBlocked
            ? "blocked: keyword"
            : channelBlocked
              ? "blocked: channel"
              : `seen ${entry?.count}x`;
          if (upsertSidebarCard(videoId, entry, reasonText, analysis.contentType)) cardsAdded = true;
        } else {
          renderer.classList.remove("ytf-hidden");
          removeFromSidebar(videoId);
        }
      }

      if (cardsAdded) sortSidebarCards(settings.sidebarSort || "count");
      if (changed) sendBadge();
      updateLayout();
    } catch (e) {
      if (String(e?.message).includes("Extension context invalidated")) {
        stopObserver();
      } else {
        console.error("[YT Feed Filter]", e);
      }
    } finally {
      scanning = false;
      if (scanAgain) {
        scanAgain = false;
        scheduleScan();
      }
    }
  }

  function scheduleScan(delay = 300) {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(() => scanFeed(), delay);
  }

  // Re-evaluate everything without counting again (settings/data changed).
  function rescanAll() {
    stateVersion++;
    document.querySelectorAll("ytd-rich-item-renderer.ytf-hidden").forEach((r) => {
      r.classList.remove("ytf-hidden");
    });
    clearSidebar();
    scanFeed();
  }

  // --- Observer ---

  function startObserver() {
    if (observer) observer.disconnect();
    const target =
      document.querySelector("ytd-page-manager") ||
      document.querySelector("#content") ||
      document.body;
    observer = new MutationObserver(() => scheduleScan(400));
    observer.observe(target, { childList: true, subtree: true });
    observeLayout();
  }

  function stopObserver() {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
  }

  function waitForFeedAndScan() {
    clearInterval(initialScanTimer);
    let attempts = 0;
    initialScanTimer = setInterval(() => {
      attempts++;
      const count = document.querySelectorAll("ytd-rich-item-renderer").length;
      if (count > 0 || attempts >= 30) {
        clearInterval(initialScanTimer);
        scanFeed();
        startObserver();
      }
    }, 500);
  }

  // --- Watching a video (any way: click, new tab, right-click) = engaged ---

  function markCurrentWatchPage() {
    const id = videoIdFromHref(location.href);
    if (id) recordChange(id, { clicked: true, onlyIfExists: true }, { immediate: true });
  }

  // --- Page change ---

  async function onPageChange() {
    const url = location.href;
    // yt-navigate-finish and yt-page-data-updated (and our initial call) all
    // fire for the same navigation; only treat it as a new page view once,
    // otherwise every video gets counted twice per load.
    const isNewView = url !== lastViewUrl || Date.now() - lastViewAt > 3000;
    lastViewUrl = url;
    lastViewAt = Date.now();

    if (isNewView) {
      countedThisSession.clear();
      stopObserver();
      clearInterval(initialScanTimer);
      await flushVideoCounts();
      cachedVideoCounts = null;
    }

    await loadSettings();
    markCurrentWatchPage();

    if (isHomePage()) {
      if (isNewView) {
        stateVersion++;
        document.querySelectorAll("ytd-rich-item-renderer").forEach((r) => {
          delete r.dataset.ytfVideoId;
          delete r.dataset.ytfState;
          r.classList.remove("ytf-hidden");
        });
        clearSidebar();
      }
      showSidebar();
      applySidebarSettings(currentSettings);
      if (isNewView) waitForFeedAndScan();
      else scheduleScan(100);
    } else {
      stopObserver();
      hideSidebar();
      sendBadge();
    }
  }

  function debouncedPageChange() {
    clearTimeout(pageChangeTimer);
    pageChangeTimer = setTimeout(() => onPageChange(), 50);
  }

  document.addEventListener("yt-navigate-finish", debouncedPageChange);
  document.addEventListener("yt-page-data-updated", debouncedPageChange);
  window.addEventListener("popstate", debouncedPageChange);

  Promise.all([loadSettings(), loadSubscriptions()]).then(() => {
    if (isHomePage()) createSidebar();
    debouncedPageChange();
  });

  // --- Click detection (left, middle and modified clicks on video links) ---

  function onLinkActivated(e) {
    if (e.type === "auxclick" && e.button !== 1) return;
    const link = e.target.closest?.('a[href*="/watch?"]');
    if (!link) return;
    const videoId = videoIdFromHref(link.getAttribute("href"));
    if (!videoId) return;
    const opensElsewhere = e.type === "auxclick" || e.ctrlKey || e.metaKey || e.shiftKey;
    recordChange(videoId, { clicked: true, onlyIfExists: true }, { immediate: true });
    if (opensElsewhere) {
      // The current page stays; update the grid/sidebar right away.
      stateVersion++;
      for (const r of findRenderersByVideoId(videoId)) r.classList.remove("ytf-hidden");
      removeFromSidebar(videoId);
    }
  }

  document.addEventListener("click", onLinkActivated, true);
  document.addEventListener("auxclick", onLinkActivated, true);

  // --- React to storage changes ---

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area && area !== "local") return;
    if (!isContextValid()) return;
    if (changes.settings) {
      currentSettings = changes.settings.newValue || {};
      if (isHomePage() && sidebarEl) {
        applySidebarSettings(currentSettings);
        rescanAll();
      }
    }
    if (changes.videoCounts) {
      const newValue = changes.videoCounts.newValue || {};
      if (lastWrittenJson !== null && JSON.stringify(newValue) === lastWrittenJson) {
        return; // our own write
      }
      // Written by the popup, another tab or the pruner: adopt it, then
      // re-apply our not-yet-saved changes on top.
      cachedVideoCounts = cloneCounts(newValue);
      for (const [id, d] of Object.entries(pending)) applyDelta(cachedVideoCounts, id, d);
      if (isHomePage() && sidebarEl) rescanAll();
    }
  });
})();
