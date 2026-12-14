// Fake YouTube home page used by the tests. Covers the classic card layout
// (ytd-rich-grid-media) and the newer lockup layout (yt-lockup-view-model).
function oldCard(id, title, chan, handle) {
  return `<ytd-rich-item-renderer><div id="content"><ytd-rich-grid-media>
  <a id="thumbnail" href="/watch?v=${id}"><ytd-thumbnail-overlay-time-status-renderer overlay-style="DEFAULT">10:00</ytd-thumbnail-overlay-time-status-renderer></a>
  <a id="avatar-link" href="/@${handle}"></a>
  <h3><a id="video-title-link" href="/watch?v=${id}" title="${title}"><yt-formatted-string id="video-title">${title}</yt-formatted-string></a></h3>
  <ytd-channel-name><div id="text-container"><yt-formatted-string id="text"><a href="/@${handle}">${chan}</a></yt-formatted-string></div></ytd-channel-name>
  </ytd-rich-grid-media></div></ytd-rich-item-renderer>`;
}
function lockupCard(id, title, chan, handle, { badge = "12:34", row2 = "<span>1M views</span><span>2 days ago</span>", list = "" } = {}) {
  return `<ytd-rich-item-renderer><div id="content"><yt-lockup-view-model><div class="yt-lockup-view-model-wiz">
  <a class="yt-lockup-view-model-wiz__content-image" href="/watch?v=${id}${list}&pp=abc"><yt-thumbnail-view-model><yt-thumbnail-badge-view-model><badge-shape class="badge-shape-wiz badge-shape-wiz--thumbnail-default"><div class="badge-shape-wiz__text">${badge}</div></badge-shape></yt-thumbnail-badge-view-model></yt-thumbnail-view-model></a>
  <div class="yt-lockup-view-model-wiz__metadata"><yt-lockup-metadata-view-model class="yt-lockup-metadata-view-model-wiz"><div class="yt-lockup-metadata-view-model-wiz__avatar"><a href="/@${handle}" aria-label="Go to channel"></a></div>
  <div class="yt-lockup-metadata-view-model-wiz__text-container"><h3 class="yt-lockup-metadata-view-model-wiz__heading-reset" title="${title}"><a class="yt-lockup-metadata-view-model-wiz__title" href="/watch?v=${id}"><span class="yt-core-attributed-string">${title}</span></a></h3>
  <div class="yt-lockup-metadata-view-model-wiz__metadata"><yt-content-metadata-view-model class="yt-content-metadata-view-model-wiz"><div class="yt-content-metadata-view-model-wiz__metadata-row"><span><a href="/@${handle}">${chan}</a></span></div><div class="yt-content-metadata-view-model-wiz__metadata-row">${row2}</div></yt-content-metadata-view-model></div></div>
  </yt-lockup-metadata-view-model></div></div></yt-lockup-view-model></div></ytd-rich-item-renderer>`;
}
function bareCard(id) { // metadata never rendered
  return `<ytd-rich-item-renderer><div id="content"><a href="/watch?v=${id}"><img></a></div></ytd-rich-item-renderer>`;
}
const cards = [
  oldCard("AAAAAAAAAAA", "Old layout video", "Old Chan", "oldchan"),
  lockupCard("BBBBBBBBBBB", "New layout video", "New Chan", "newchan"),
  lockupCard("LLLLLLLLLLL", "Live stream now", "Live Chan", "livechan", { badge: "LIVE", row2: "<span>1.2K watching</span>" }),
  lockupCard("SSSSSSSSSSS", "Subscribed channel video", "Sub Chan", "subchan"),
  lockupCard("KKKKKKKKKKK", "Crypto scam explained", "Other Chan", "otherchan"),
  lockupCard("CCCCCCCCCCC", "Blocked channel video", "Bad Chan", "badchan"),
  bareCard("ZZZZZZZZZZZ"),
  lockupCard("NNNNNNNNNNN", "Brand new video", "Fresh Chan", "freshchan"),
  lockupCard("PPPPPPPPPPP", "My Mix", "Mix Chan", "mixchan", { list: "&list=RDPPPPPPPPPPP" }),
];
const mockHtml = (chipZ = 2100, list = cards) => `<!DOCTYPE html><html><head><style>
body{margin:0;font-family:Arial}
#masthead-container{position:fixed;top:0;left:0;right:0;height:56px;background:#fff;z-index:2020;border-bottom:1px solid #ccc}
tp-yt-app-drawer{position:fixed;top:56px;left:0;width:240px;bottom:0;background:#eee;z-index:2030}
ytd-page-manager{display:block;margin-left:240px;margin-top:56px}
#chips-wrapper{position:fixed;top:56px;left:240px;width:calc(100% - 240px);height:56px;background:#fafafa;z-index:${chipZ};display:flex;align-items:center;box-sizing:border-box}
#chips-wrapper .chips{flex:1;overflow:hidden;white-space:nowrap}
#right-arrow{width:40px;height:40px;flex-shrink:0;background:#ddd}
ytd-rich-grid-renderer{display:block;padding-top:60px}
ytd-rich-item-renderer{display:inline-block;width:300px;height:250px;vertical-align:top;margin:4px;overflow:hidden}
</style></head><body>
<div id="masthead-container"><ytd-masthead>YouTube mock</ytd-masthead></div>
<tp-yt-app-drawer><ytd-guide-renderer><ytd-guide-section-renderer>
<ytd-guide-entry-renderer><a id="endpoint" href="/feed/subscriptions" title="Subscriptions">Subscriptions</a></ytd-guide-entry-renderer>
<ytd-guide-entry-renderer><a id="endpoint" href="/@subchan" title="Sub Chan">Sub Chan</a></ytd-guide-entry-renderer>
</ytd-guide-section-renderer></ytd-guide-renderer></tp-yt-app-drawer>
<ytd-app><div id="content"><ytd-page-manager id="page-manager"><ytd-browse page-subtype="home">
<ytd-rich-grid-renderer><div id="header"><ytd-feed-filter-chip-bar-renderer><div id="chips-wrapper"><div class="chips">All · Music · Gaming · ... · New to you</div><button id="right-arrow">&gt;</button></div></ytd-feed-filter-chip-bar-renderer></div>
<div id="contents">${list.join("\n")}</div>
</ytd-rich-grid-renderer></ytd-browse></ytd-page-manager></div></ytd-app>
</body></html>`;
module.exports = { cards, mockHtml, oldCard, lockupCard, bareCard };
