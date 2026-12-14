// End-to-end tests: load the real, unpacked extension into a headless
// Chromium browser (Chrome or Edge) and run it on a fake youtube.com home page.
// These cover what jsdom can't: real layout (sidebar vs YouTube's navbar /
// chip bar) and that Chrome accepts the extension folder.
//
// Set BROWSER_PATH to choose the browser; otherwise Chrome/Edge are searched.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const puppeteer = require("puppeteer-core");
const { mockHtml } = require("../fixtures");
const { ROOT, sleep, entry } = require("../helpers");

const CANDIDATES = [
  process.env.BROWSER_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].filter(Boolean);
const browserPath = CANDIDATES.find((p) => fs.existsSync(p));

let browser;
let chipZ = 2100;

before(async () => {
  if (!browserPath) return;
  browser = await puppeteer.launch({
    executablePath: browserPath,
    headless: true,
    userDataDir: fs.mkdtempSync(path.join(os.tmpdir(), "ytf-e2e-")),
    args: [
      `--disable-extensions-except=${ROOT}`,
      `--load-extension=${ROOT}`,
      "--window-position=-32000,-32000",
      "--no-first-run",
    ],
  });
});

after(async () => {
  if (browser) await browser.close();
});

async function extensionWorker() {
  const t = await browser.waitForTarget((t) => t.type() === "service_worker", { timeout: 10000 });
  return t.worker();
}

// Open the fake home page; the real content script is injected by the browser.
async function openHome(store) {
  const worker = await extensionWorker();
  await worker.evaluate(async (s) => {
    await chrome.storage.local.clear();
    await chrome.storage.local.set(s);
  }, store);
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 900 });
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    const u = req.url();
    if (u === "https://www.youtube.com/") return req.respond({ contentType: "text/html", body: mockHtml(chipZ) });
    if (u.startsWith("https://www.youtube.com/oembed")) {
      return req.respond({ contentType: "application/json", body: JSON.stringify({ title: "Backfilled", author_name: "BF" }) });
    }
    if (u.startsWith("chrome-extension://")) return req.continue();
    return req.respond({ status: 404, body: "" });
  });
  await page.goto("https://www.youtube.com/");
  await page.waitForSelector("#ytf-sidebar", { timeout: 10000 });
  await sleep(1500);
  return page;
}

const rect = (page, sel) => page.$eval(sel, (el) => el.getBoundingClientRect().toJSON());
const hit = (page, r, sel) =>
  page.evaluate((x, y, sel) => !!document.elementFromPoint(x, y)?.closest(sel), r.x + r.width / 2, r.y + r.height / 2, sel);

const store = {
  settings: { threshold: 3 },
  videoCounts: { AAAAAAAAAAA: entry(5), BBBBBBBBBBB: entry(5) },
};

test("browser found", { skip: !browserPath && "no Chrome/Edge found (set BROWSER_PATH)" }, () => {
  assert.ok(browser);
});

test("browser loads the extension folder (manifest valid, service worker starts)", { skip: !browserPath }, async () => {
  const worker = await extensionWorker();
  const manifest = await worker.evaluate(() => chrome.runtime.getManifest());
  assert.equal(manifest.manifest_version, 3);
});

for (const z of [2100, 1000]) {
  const where = z > 2019 ? "above" : "below";
  test(`layout with YouTube chip bar ${where} the sidebar: nothing overlaps`, { skip: !browserPath }, async () => {
    chipZ = z;
    const page = await openHome(store);
    try {
      const side = await rect(page, "#ytf-sidebar");
      const mast = await rect(page, "#masthead-container");
      const chips = await rect(page, "#chips-wrapper");
      assert.ok(Math.abs(side.top - mast.bottom) < 1, "sidebar starts right below the navbar");
      assert.ok(chips.right <= side.left + 0.5, "chip bar ends before the sidebar");
      assert.ok(await hit(page, await rect(page, "#right-arrow"), "#right-arrow"), "chip bar scroll arrow is clickable");
      const toggle = await rect(page, ".ytf-sidebar-toggle");
      assert.ok(await hit(page, toggle, ".ytf-sidebar-toggle"), "sidebar collapse button is clickable");

      await page.mouse.click(toggle.x + toggle.width / 2, toggle.y + toggle.height / 2);
      await sleep(500);
      const side2 = await rect(page, "#ytf-sidebar");
      const chips2 = await rect(page, "#chips-wrapper");
      assert.ok(side2.width < 50, "collapsed");
      assert.ok(chips2.right <= side2.left + 0.5 && chips2.right > 1400, "chip bar widens when collapsed");
      const margin = await page.$eval("ytd-page-manager", (el) => getComputedStyle(el).marginRight);
      assert.equal(margin, "50px");
    } finally {
      await page.close();
    }
  });
}

test("sidebar width setting moves the feed and chip bar", { skip: !browserPath }, async () => {
  chipZ = 2100;
  const page = await openHome({ ...store, settings: { threshold: 3, sidebarWidth: 500 } });
  try {
    const side = await rect(page, "#ytf-sidebar");
    assert.equal(Math.round(side.width), 500);
    assert.equal(await page.$eval("ytd-page-manager", (el) => getComputedStyle(el).marginRight), "510px");
    assert.ok((await rect(page, "#chips-wrapper")).right <= side.left + 0.5);
  } finally {
    await page.close();
  }
});

test("real extension hides repeated videos and saves titles via chrome.storage", { skip: !browserPath }, async () => {
  const page = await openHome(store);
  try {
    const hidden = await page.$$eval("ytd-rich-item-renderer.ytf-hidden", (els) => els.map((e) => e.dataset.ytfVideoId).sort());
    assert.deepEqual(hidden, ["AAAAAAAAAAA", "BBBBBBBBBBB"]);
    await sleep(2500); // debounced save
    const worker = await extensionWorker();
    const vc = await worker.evaluate(async () => (await chrome.storage.local.get("videoCounts")).videoCounts);
    assert.equal(vc.AAAAAAAAAAA.title, "Old layout video");
    assert.equal(vc.BBBBBBBBBBB.channelName, "New Chan");
    const hrefs = await page.$$eval("#ytf-sidebar a.ytf-sidebar-title", (as) => as.map((a) => a.href));
    assert.ok(hrefs.length === 2 && hrefs.every((h) => h.startsWith("https://www.youtube.com/watch?v=")));
  } finally {
    await page.close();
  }
});
