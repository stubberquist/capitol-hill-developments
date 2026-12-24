#!/usr/bin/env node
// Daily health check for the live site.
//
// Loads the deployed page in headless Chrome over the DevTools Protocol and reports
// anything actually broken: console errors, uncaught exceptions, failed requests, dead
// data sources, and the load timings.
//
// It reads the real console (Log.entryAdded) on purpose. An earlier version of this check
// only hooked window.onerror and fetch failures, and so reported a clean "errors: []" for
// weeks while a Content-Security-Policy rule blocked the PWA icon on every single load —
// CSP violations are reported to the console, not raised as script errors.
//
// EXIT CODES — deliberately distinct, because a cron that cannot tell them apart is worse
// than no cron. Conflating them once meant a MODULE_NOT_FOUND (wrong working directory)
// looked exactly like a dead site.
//   0  clean
//   1  the SITE has a problem — investigate the app
//   2  the CHECK could not run — investigate the checker, the site is unknown
//   3  UPSTREAM only — a City data source is down at the source, confirmed by querying it
//      directly, and the site is handling it. Nothing to fix here; still worth knowing.
//
// Exit 3 exists because SDOT published its street-use layer empty from 2026-10-02 for days,
// and every morning exited 1 for an outage nobody here could fix. While that lasted, a
// second, real failure would have changed nothing about the exit code — it would only have
// added a line to a list that was already red. A source only counts as upstream when the
// direct query agrees; if the City's API answers fine and the page still calls it
// unavailable, that is the site's bug and stays exit 1.
//
//   node health-check.mjs [url]
//
// Requires Google Chrome and Node 22+ (uses the built-in WebSocket).

import { spawn } from "child_process";
import { readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const URL_ = process.argv[2] || "https://stubberquist.github.io/capitol-hill-developments/";
const CHROME = process.env.CHROME_PATH
  || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
// Whole run must finish inside this. Without it a hung CDP call blocks forever: cdp.send
// never rejects, so `node health-check.mjs "gopher://nope/"` sat silently until killed and
// left six Chrome processes behind. In CI that burns the entire job timeout and reports
// nothing at all.
// 240 s since 2026-11-16: a retried Bellevue pass can add a minute to a normal ~60-90 s run.
const RUN_BUDGET_MS = 240_000;

// Anything the page is expected to have once it has settled. A zero here means a data
// source went away even if nothing threw.
const EXPECT = {
  permits: 5000,        // Seattle Socrata
  nonMhaZones: 500,     // live zoning layer
  pendingRezones: 500,  // proposed rezone layer
  cards: 1,             // grid actually rendered
  // Street activity is fetched fire-and-forget with errors swallowed, so a permanently
  // broken SDOT feed would otherwise report CLEAN forever. It sits around 270.
  streetActivity: 100,
  // The Stalled filter went from 28 results to zero on 2026-09-01 when SDCI nulled the
  // expiresdate column, and this check said CLEAN for three weeks because nothing asserted
  // on it. Stalled now has three independent signals and sits in the hundreds; a floor of
  // 10 catches it collapsing without tripping on ordinary week-to-week drift.
  stalled: 10,
  // ...and that is exactly how the second blanking (2026-10-25) got past it: with three
  // signals, losing the lapsed one took Stalled from 898 to 722, nowhere near 10. So the
  // lapsed signal gets its own floor. It sat at 177+ before; 20 is a collapse detector.
  lapsed: 20,
  dormant: 10,
  // Certificates of occupancy. This join is what stops 52 finished, occupied buildings from
  // showing up on the Stalled list, and it is a separate dataset that can go the way
  // expiresdate did — so it gets its own floor rather than being invisible if it empties.
  // 1,897 of the app's permits carry one; 500 leaves plenty of room for ordinary drift.
  cofo: 500,
  // Addresses with a trade or electrical permit in the last year, among issued projects —
  // the construction-heartbeat join. Measured ~250; a collapse to near zero would make every
  // issued project read "No trade permits in 12 mo", which is exactly the kind of confident,
  // silent wrong answer this list exists to catch.
  activity: 50,
};

// Largest number of distinct addresses any one site may span. The site index unions
// permits through SDCI development ids transitively, so one bad or shared id in a future
// refresh would chain unrelated projects into a single card. Largest real span today: 13
// (a townhouse row on two parallel streets). Ids are shape-checked in the app as well; this
// catches whatever gets past that.
const MAX_SITE_ADDRESSES = 40;

// Floors for the map and analytics probes. These ran for weeks and their results went
// straight into the JSON output without ever being compared to anything: `mapState` was
// referenced exactly twice outside its own assignment — at its declaration and in the final
// print — so a map rendering ZERO markers reported CLEAN. That is the third time this shape
// has bitten the project (the dead Stalled filter, the watermarked CARTO tiles), and the
// first where the probe already existed and its answer was simply discarded.
// Markers sit around 5,900 and charts at 17; these are collapse detectors, not drift alarms.
const EXPECT_MAP = { markers: 1000, sites: 1000, drawn: 1 };
const EXPECT_ANALYTICS = { charts: 8 };

// How stale the embedded data may get before it counts as a failure. REZONE_FETCHED and
// DR_FETCHED are baked in by the weekly refresh workflow and were read off the live page every
// morning without ever being checked against the clock — so if the schedule stopped firing
// (GitHub disables workflows after ~60 days of repo inactivity, or a YAML edit breaks the
// trigger) the embedded index would quietly freeze while this reported CLEAN indefinitely.
// 10 days gives the weekly refresh a missed run plus slack before it complains.
const MAX_DATA_AGE_DAYS = 10;
// Months the newest market-data month may trail the current Seattle month. See the market check.
const MAX_MARKET_MONTHS_BEHIND = 3;

// Direct queries to each optional source, used only when the page reports it unavailable or
// unsettled. `match` attributes console errors and failed requests to the source.
const socrataCount = id => `https://data.seattle.gov/resource/${id}.json?$select=count(*)%20as%20n`;
// SDOT's records in force today, with the page's own filter. The whole layer (~600k rows,
// mostly historic) only proves SDOT published *something*: on 2026-10-26 the page found 16
// street-work projects against a normal ~280 while the layer was nowhere near empty, and
// that was blamed on the site. 839 were active on 2026-11-02; under 300 is a partial layer.
const seattleToday = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date());
const sdotCount = where => "https://services.arcgis.com/ZOyb2t4B0UYuYNYH/arcgis/rest/services/SU_Permit_Data_Model_Relationships/FeatureServer/2/query?where=" +
  encodeURIComponent(where) + "&returnCountOnly=true&f=json";
const UPSTREAM = {
  street:   { match: ["SU_Permit_Data_Model_Relationships"], floorKey: "streetActivity",
              urls: [sdotCount("1=1"),
                     { url: sdotCount("PERMIT_TYPE_ALIAS IN ('Construction and Storage Containers','ROW Construction Permit','Shoring') " +
                         `AND PERMIT_STATUS='Issued' AND USE_START_DATE <= TIMESTAMP '${seattleToday} 23:59:59' AND USE_END_DATE >= TIMESTAMP '${seattleToday} 00:00:00'`),
                       min: 300, what: "active construction records (normally ~800)" }] },
  landuse:  { match: ["ht3q-kdvx"], urls: [socrataCount("ht3q-kdvx")] },
  cofo:     { match: ["axkr-2p68"], floorKey: "cofo", urls: [socrataCount("axkr-2p68")] },
  activity: { match: ["c87v-5hwh", "c4tj-daue"], floorKey: "activity",
              urls: [socrataCount("c87v-5hwh"), socrataCount("c4tj-daue")] },
  // Not a separate source: a column of the permits dataset that SDCI has twice published
  // empty for every row. Probed only when the lapsed floor fails.
  expiry:   { match: [], floorKey: "lapsed", empty: "SDCI's expiresdate column is empty for every permit",
              urls: [`${socrataCount("76t5-zqzr")}&$where=expiresdate%20IS%20NOT%20NULL`] },
};
// Resolves to a reason string when the source itself is down, or null when it answers with
// records. Empty counts as down: that is the failure SDOT actually had.
async function upstreamDown(key) {
  for (const u of UPSTREAM[key].urls) {
    const url = u.url || u;
    const host = new URL(url).host;
    try {
      // A single 8 s timeout used to count as proof the source was down, so a slow ArcGIS
      // could hide a real page bug as exit 3 (2026-11-15 refresh run: "confirmed upstream:
      // services1.arcgis.com did not answer (timed out)" while the freshness probes to the same
      // host answered). One slower retry first; only a host that misses both is "not answering".
      const r = await fetch(url, { signal: AbortSignal.timeout(8000) })
        .catch(e => e.name === "TimeoutError" ? fetch(url, { signal: AbortSignal.timeout(20000) }) : Promise.reject(e));
      if (!r.ok) return `HTTP ${r.status} from ${host}`;
      const j = await r.json();
      if (j.error) return `ArcGIS error ${j.error.code ?? ""} ${j.error.message ?? ""}`.trim();
      const n = Number(j.count ?? j[0]?.n);
      if (!Number.isFinite(n)) return `unreadable count from ${host}`;
      const name = UPSTREAM[key].name || (url.includes("arcgis") ? "SDOT street-use layer" : url.match(/resource\/([\w-]+)/)[1]);
      if (n === 0) return UPSTREAM[key].empty || `${name} has 0 records`;
      if (u.min && n < u.min) return `${name} has only ${n.toLocaleString()} ${u.what}`;
    } catch (e) { return `${host} did not answer (${e.name === "TimeoutError" ? "timed out" : e.message})`; }
  }
  return null;
}

// Everything that needs tearing down, whatever way we exit.
let chrome = null;
let profileDir = null;

function cleanup() {
  try { chrome?.kill("SIGKILL"); } catch {}
  try { if (profileDir) rmSync(profileDir, { recursive: true, force: true }); } catch {}
}
process.on("exit", cleanup);
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { cleanup(); process.exit(2); });

const startedAt = Date.now();
const watchdog = setTimeout(async () => {
  // A run that ran out of time because the PAGE locked up is a site failure, not a checker one.
  const frozen = await pageFrozen().catch(() => null);
  if (frozen) reportFrozen(frozen, "the run's time budget ran out");
  console.error(`health-check: exceeded ${RUN_BUDGET_MS}ms budget — treating as CHECK FAILURE`);
  cleanup();
  process.exit(2);
}, RUN_BUDGET_MS);
watchdog.unref();

// ── Frozen page ───────────────────────────────────────────────────────────────
// A page whose own script locks up its main thread (an endless loop, a runaway redraw) stops
// answering the DevTools protocol, so every probe after that just times out. Until 2026-12
// that ended as "the check could not run" (exit 2): a CDP timeout or the watchdog fired, the
// workflow retried once, warned, stayed green and opened nothing. The one failure that takes
// the page down for every reader was the one failure this check could not report.
// So when a call times out, ask two things. Does Chrome itself still answer? Its HTTP endpoint
// is served by the browser process, not the page. And does the page answer a trivial
// evaluate? That queues behind whatever the page's main thread is doing, so a page that is
// merely busy answers within seconds and a frozen one never does. Chrome up and page silent is
// a frozen page: a SITE problem (exit 1). Anything else stays a checker failure (exit 2).
const FREEZE_PROBE_MS = 15_000;
let cdpPort = null, pageCrashed = false;
async function pageFrozen() {
  if (pageCrashed) return "the page crashed: Chrome's renderer process for it died (often the page running out of memory)";
  if (!cdp || !cdpPort) return null;
  const browserUp = await fetch(`http://127.0.0.1:${cdpPort}/json/version`, { signal: AbortSignal.timeout(5000) })
    .then(r => r.ok, () => false);
  if (!browserUp) return null;
  const pageUp = await Promise.race([
    // A rejection that is not our own timeout (socket closed, target gone) proves nothing either way.
    cdp.send("Runtime.evaluate", { expression: "1", returnByValue: true }).then(() => true, () => null),
    new Promise(r => setTimeout(() => r(false), FREEZE_PROBE_MS)),
  ]);
  if (pageUp !== false) return null;
  return `the page froze: its main thread did not answer a trivial script for ${FREEZE_PROBE_MS / 1000} s while Chrome itself was running (an endless loop or runaway work in the page's own script)`;
}
// Printed in the same shape as a normal failing run, so the workflow's issue step (which copies
// everything from the ATTENTION line down) carries the reason.
function reportFrozen(reason, during) {
  console.log(JSON.stringify({ url: URL_, checkedAt: new Date().toISOString(),
    elapsedMs: Date.now() - startedAt, frozen: reason, during }, null, 1));
  console.log(`\nATTENTION — 1 site problem(s):\n  ${reason}. Found when ${during}.`);
  cleanup();
  process.exit(1);
}

function launch() {
  // Port 0 lets Chrome pick a free one and write it to DevToolsActivePort. The old scheme
  // was `9222 + Math.floor(process.uptime() * 1000) % 500`, which reads as 9222-9721 but
  // binds tighter than it looks: `%` beats `+`, and uptime at module load is 6-40ms, so five
  // consecutive runs produced 9228, 9229, 9230, 9230, 9232. Two concurrent runs collided,
  // and the loser's attach() then silently drove the winner's browser.
  profileDir = join(tmpdir(), `chd-health-${process.pid}-${Date.now()}`);
  chrome = spawn(CHROME, [
    "--headless", "--disable-gpu", "--no-sandbox",
    // A fresh profile fetches Chrome's certificate components in the background; when they land
    // mid-load the verifier is swapped and the request in flight dies (see browserBlip below).
    "--disable-component-update",
    "--remote-debugging-port=0", "--window-size=1400,1000",
    `--user-data-dir=${profileDir}`, "about:blank",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  return chrome;
}

// Chrome writes the port it actually bound here once it is listening.
async function resolvePort() {
  const portFile = join(profileDir, "DevToolsActivePort");
  for (let i = 0; i < 150; i++) {
    try {
      const first = readFileSync(portFile, "utf8").split("\n")[0].trim();
      if (first) return Number(first);
    } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error("Chrome never reported a debugging port");
}

// Per-call timeout on every CDP command. Without one a single unanswered message hangs the
// whole run silently, which is the failure mode the watchdog above exists to catch — but
// rejecting here means we get a named error instead of a mute timeout.
const CALL_TIMEOUT_MS = 30_000;

async function attach(port) {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (r.ok) break;
    } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = targets.find(t => t.type === "page");
  if (!page) throw new Error("no page target in Chrome");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map(), listeners = [];
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { res, rej, timer } = pending.get(m.id); pending.delete(m.id);
      clearTimeout(timer);
      m.error ? rej(new Error(m.error.message)) : res(m.result);
    } else if (m.method) listeners.forEach(f => f(m));
  };
  return {
    send: (method, params = {}) => new Promise((res, rej) => {
      const i = ++id;
      const timer = setTimeout(() => {
        pending.delete(i);
        rej(new Error(`CDP timeout after ${CALL_TIMEOUT_MS}ms: ${method}`));
      }, CALL_TIMEOUT_MS);
      pending.set(i, { res, rej, timer });
      ws.send(JSON.stringify({ id: i, method, params }));
    }),
    on: f => listeners.push(f),
    close: () => { try { ws.close(); } catch {} },
  };
}

// Anything below this line that throws is a CHECK failure (exit 2), not a site failure —
// we never got far enough to judge the site. Site verdicts are computed at the very end.
let cdp;
try {
  launch();
  const port = await resolvePort();
  cdp = await attach(port);
  cdpPort = port;
} catch (e) {
  console.error("health-check: could not start or attach to Chrome —", e.message);
  process.exit(2);
}
// The comment above was only true of the try block: a CDP call below it that hung (e.g. a
// dropped Page.navigate → "CDP timeout after 30000ms") rejected the top-level await and Node
// exited 1, which CI reads as "the site is broken" — skipping the exit-2 retry and opening a
// failure issue whose body was just "see logs" (reproduced 2026-11-16). Calls that are meant
// to fail softly still .catch() locally; only an error nothing handled reaches these.
for (const ev of ["uncaughtException", "unhandledRejection"])
  process.on(ev, async e => {
    // A CDP call that timed out because the page froze is the site's failure, not the checker's.
    if (pageCrashed || /CDP timeout/.test(e?.message || "")) {
      const frozen = await pageFrozen().catch(() => null);
      if (frozen) reportFrozen(frozen, `a DevTools call failed (${e?.message || e})`);
    }
    console.error(`health-check: checker crashed (${ev}) — treating as CHECK FAILURE:`, e?.stack || e);
    cleanup();
    process.exit(2);
  });

await cdp.send("Page.enable");
await cdp.send("Runtime.enable");
await cdp.send("Network.enable");
await cdp.send("Log.enable");
// For Inspector.targetCrashed: a renderer that dies mid-run otherwise looks like CDP timeouts.
await cdp.send("Inspector.enable").catch(() => {});
cdp.on(m => { if (m.method === "Inspector.targetCrashed") pageCrashed = true; });
await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });

const consoleErrors = [], exceptions = [], netFailures = [];
const reqUrls = new Map();
// Basemap tiles are watched separately from everything else because they fail in a way
// nothing else here can see. In Aug 2026 CARTO began requiring an API key and started
// serving unauthenticated requests a real 200 OK PNG with "API KEY REQUIRED" watermarked
// across the image — no HTTP error, no console error, no failed request. This check
// reported CLEAN for days while the map was covered in watermarks, and a person had to
// notice. Anything that only breaks the pixels needs an assertion about the pixels.
const tileReqs = [];
cdp.on(m => {
  const p = m.params;
  if (m.method === "Log.entryAdded" && p.entry.level === "error")
    consoleErrors.push(p.entry.url && !p.entry.text.includes(p.entry.url) ? `${p.entry.text} (${p.entry.url})` : p.entry.text);
  if (m.method === "Network.requestWillBeSent") reqUrls.set(p.requestId, p.request.url);
  if (m.method === "Runtime.exceptionThrown")
    exceptions.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text);
  if (m.method === "Network.loadingFailed")
    netFailures.push(`${p.type}: ${p.errorText || p.blockedReason || "failed"} — ${reqUrls.get(p.requestId) || "unknown url"}`);
  if (m.method === "Network.requestWillBeSent" && p.request.url.includes("basemaps.cartocdn.com"))
    tileReqs.push({ url: p.request.url, id: p.requestId, status: null });
  if (m.method === "Network.responseReceived" && p.response.url.includes("basemaps.cartocdn.com")) {
    const r = tileReqs.find(t => t.id === p.requestId);
    if (r) r.status = p.response.status;
  }
});

const evaluate = async expr => {
  const r = await cdp.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })
    .catch(async e => {
      // Most probes .catch() their own failures and carry on, so a frozen page has to be
      // recognised here, at the first timeout, or the run just times out probe after probe.
      if (pageCrashed || /CDP timeout/.test(e.message)) {
        const frozen = await pageFrozen().catch(() => null);
        if (frozen) reportFrozen(frozen, "a probe of the page timed out");
      }
      throw e;
    });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || "eval failed");
  return r.result.value;
};

const t0 = Date.now();
await cdp.send("Page.navigate", { url: URL_ });
let interactive = null;
for (let i = 0; i < 900; i++) {
  await new Promise(r => setTimeout(r, 100));
  const ok = await evaluate(
    `(typeof allPermits!=="undefined" && allPermits && allPermits.length>0 && document.querySelectorAll(".card").length>0)`
  ).catch(() => false);
  if (ok) { interactive = Date.now() - t0; break; }
}

// Exercise map and analytics too — a grid-only check misses most of the app.
let mapState = null, analyticsState = null, uiState = null;
// Text that should never reach a reader. Free-text descriptions are stripped first: an
// applicant is allowed to write "undefined" in one.
const BAD_TEXT = `(el => { if (!el) return null; const c = el.cloneNode(true);
  c.querySelectorAll(".card-desc,.modal-desc,.rp-desc,canvas").forEach(n => n.remove());
  const m = c.textContent.match(/.{0,30}(undefined|NaN|\\bnull\\b).{0,30}/); return m ? m[0].trim() : null; })`;
if (interactive) {
  // Click one thing. Until 2026-12-01 this file never did, and builds with the details
  // window throwing on every open, or every card address reading "undefined", exited 0.
  uiState = await evaluate(`(() => {
    const out = { gridBad: ${BAD_TEXT}(document.getElementById("grid-view")),
      blankAddresses: [...document.querySelectorAll("#grid-view .card-address")].filter(e => !e.textContent.trim()).length };
    const btn = document.querySelector("#grid-view .card-details");
    if (!btn) return out;
    out.pn = btn.dataset.pn;
    btn.click();
    const bd = document.getElementById("modal-backdrop"), body = document.getElementById("modal-body");
    out.modalOpen = bd.classList.contains("open");
    out.modalHasPermit = body.textContent.includes(out.pn);
    out.modalBad = ${BAD_TEXT}(body);
    out.focusInModal = bd.contains(document.activeElement);
    body.querySelector(".modal-close")?.click();
    out.modalClosed = !bd.classList.contains("open");
    return out;
  })()`).catch(e => ({ error: String(e.message || e) }));

  await evaluate(`(()=>{setView("map");return true})()`).catch(() => {});
  for (let i = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 200));
    if (await evaluate(`(typeof map!=="undefined"&&!!map&&markers.length>0)`).catch(() => false)) break;
  }
  await new Promise(r => setTimeout(r, 2500));
  mapState = await evaluate(`({ markers: markers.length,
    drawn: document.querySelectorAll("#map .leaflet-marker-icon, #map path.leaflet-interactive, #map canvas").length,
    sites: new Set(getFilteredList().filter(p=>p.latitude&&p.longitude).map(p=>p.latitude+","+p.longitude)).size })`).catch(() => null);

  await evaluate(`(()=>{setView("analytics");return true})()`).catch(() => {});
  // Polls, like every other wait in this file. It used to be a flat 9 s sleep, which was
  // harmless while nothing asserted on the result — and became a false-alarm generator the
  // moment a chart-count floor was added, on a path that also got slower when chart.js moved
  // to on-demand loading. Measured 1.0-1.5 s to all 13 charts (17 since 2026-12-24, 15 without the two metro series); this allows 25 s, and settles
  // for a moment after the last chart so a late one isn't counted mid-construction.
  for (let i = 0; i < 125; i++) {
    const st = await evaluate(`({ n: Object.keys(anCharts).length,
      failed: (document.getElementById("an-stats")?.textContent||"").includes("unavailable") })`).catch(() => null);
    if (st && (st.failed || st.n >= 15)) break;
    await new Promise(r => setTimeout(r, 200));
  }
  await new Promise(r => setTimeout(r, 500));
  analyticsState = await evaluate(`({ charts: Object.keys(anCharts).length,
    unavailable: (document.getElementById("an-stats")?.textContent||"").includes("Charts unavailable"),
    // .num, not .value — renderAnalytics emits <span class="num">. The old selector matched
    // nothing and reported null on every run since it shipped.
    bad: ${BAD_TEXT}(document.getElementById("analytics-view")),
    ytdUnits: document.querySelector("#an-stats .an-stat .num")?.textContent || null })`).catch(() => null);
}

// The certificate and trade/electrical joins are fired in the background and repaint when
// they land. The map and analytics waits above usually cover them, but a slow Socrata
// shouldn't be able to report an empty index as a data failure, so wait for each explicitly
// rather than relying on that margin.
if (interactive) {
  for (let i = 0; i < 60; i++) {
    if (await evaluate(`(typeof COFO_INDEX!=="undefined" && Object.keys(COFO_INDEX).length>0)`).catch(() => false)) break;
    await new Promise(r => setTimeout(r, 250));
  }
  // Same for the trade/electrical join, which starts alongside it.
  for (let i = 0; i < 60; i++) {
    if (await evaluate(`(typeof activityLoaded!=="undefined" && activityLoaded)`).catch(() => false)) break;
    await new Promise(r => setTimeout(r, 250));
  }
  // And street activity. The streetActivity floor never had a wait of its own: it was
  // covered by accident, by the ~11.5 s of fixed sleeps above that happened to run before
  // `data` was read. When the analytics sleep became a poll (~1.5 s), that slack vanished,
  // and SDOT's ArcGIS query — measured at 9.2 s on a cold result cache — started losing the
  // race: a local run reported "streetActivity = 0" with SDOT answering in 0.04 s moments
  // later. Speeding up one wait silently broke an assertion that leaned on it, so every
  // background source now gets an explicit wait of its own.
  for (let i = 0; i < 100; i++) {
    if (await evaluate(`(typeof STREET_ACTIVITY!=="undefined" && Object.keys(STREET_ACTIVITY).length>0)`).catch(() => false)) break;
    await new Promise(r => setTimeout(r, 250));
  }
  // The general rule the three waits above were special cases of: nothing is read until
  // every background source has finished, one way or the other. Land use had no wait at all
  // and settled only ~2.5 s before the read on incidental slack; a 503 held for 9 s left it
  // "loading" at read time and the checker printed CLEAN (demonstrated 2026-09-28). A source
  // still loading after this wait is now itself a problem, below.
  // 40 s, longer than the page's own 30 s background-fetch timeout (BG_FETCH_TIMEOUT_MS), so
  // a hung source is read as the "unavailable" the page turns it into, not raced against it.
  for (let i = 0; i < 160; i++) {
    if (await evaluate(`(typeof SOURCE_STATE!=="undefined" && Object.values(SOURCE_STATE).every(s => s !== "loading"))`).catch(() => false)) break;
    await new Promise(r => setTimeout(r, 250));
  }
  // The zoning and rezone floors had no wait of their own either — they start after the
  // permit fetch and were protected only by the map and analytics waits. Both fall back to
  // [] on failure, so this always terminates and the floors still catch an empty layer.
  for (let i = 0; i < 80; i++) {
    if (await evaluate(`(typeof nonMhaZones!=="undefined" && nonMhaZones!==null && typeof pendingRezones!=="undefined" && pendingRezones!==null)`).catch(() => false)) break;
    await new Promise(r => setTimeout(r, 250));
  }
  // Basemap tiles: non-200 detection skipped any tile still unanswered, and they were only
  // answered because of the map's 2.5 s sleep. Wait for the responses explicitly; any still
  // unanswered after this are reported rather than skipped.
  for (let i = 0; i < 40 && tileReqs.some(t => t.status === null); i++)
    await new Promise(r => setTimeout(r, 250));
}

const data = interactive ? await evaluate(`({
  permits: allPermits.length,
  duplicatePermitNums: allPermits.length - new Set(allPermits.map(p=>p.permitnum)).size,
  nonMhaZones: (typeof nonMhaZones!=="undefined" && nonMhaZones) ? nonMhaZones.length : 0,
  pendingRezones: (typeof pendingRezones!=="undefined" && pendingRezones) ? pendingRezones.length : 0,
  streetActivity: typeof STREET_ACTIVITY!=="undefined" ? Object.keys(STREET_ACTIVITY).length : 0,
  stalled: typeof isStalled==="function" ? allPermits.filter(isStalled).length : 0,
  lapsed: typeof permitLapsed==="function" ? allPermits.filter(p => permitLapsed(p)).length : 0,
  dormant: typeof isDormant==="function" ? allPermits.filter(isDormant).length : 0,
  cofo: typeof hasCofO==="function" ? allPermits.filter(hasCofO).length : 0,
  activity: typeof ACTIVITY!=="undefined" ? ACTIVITY.size : 0,
  sources: typeof SOURCE_STATE!=="undefined" ? { ...SOURCE_STATE } : null,
  sourcesLoading: typeof SOURCE_STATE!=="undefined" ? Object.keys(SOURCE_STATE).filter(k => SOURCE_STATE[k] === "loading") : [],
  sourceReasons: typeof SOURCE_REASON!=="undefined" ? { ...SOURCE_REASON } : null,
  // Does the page actually TELL the user? Read off the Flags option, which is where a user
  // reaching for street work would look.
  streetNoticeShown: /unavailable/i.test(document.querySelector('#ms-flags input[value="street"]')?.closest(".ms-option")?.textContent || ""),
  maxSiteAddresses: typeof SITE_ADDRS!=="undefined"
    ? (ensureSiteIndex(), Math.max(0, ...[...SITE_ADDRS.values()].map(a => a.size))) : 0,
  cards: document.querySelectorAll(".card").length,
  // Replaced by the second-visit reading below; the first visit can't see this bug.
  changedSinceVisit: null,
  rezoneFetched: typeof REZONE_FETCHED!=="undefined" ? REZONE_FETCHED : null,
  drFetched: typeof DR_FETCHED!=="undefined" ? DR_FETCHED : null,
  drProposals: typeof DR_INDEX!=="undefined" ? Object.keys(DR_INDEX).length : null,
  // Market data has no date constant of its own; the refresh stamps its comment line instead.
  // (Backslashes doubled: this is inside a template literal, which would eat single ones.)
  marketFetched: ([...document.scripts].map(s => s.text).join(" ")
    .match(/Market data \\(Zillow ZORI\\/ZHVI \\+ FRED, pre-fetched (\\d{4}-\\d{2}-\\d{2})\\)/) || [])[1] || null,
  marketThrough: typeof MARKET_DATA!=="undefined" && MARKET_DATA?.months?.length
    ? MARKET_DATA.months[MARKET_DATA.months.length - 1] : null,
  // The endpoints the deployed page actually reads, for the freshness probes below.
  endpoints: {
    seattle:  typeof API!=="undefined" ? API : null,
    bellevue: typeof BELLEVUE_API!=="undefined" ? BELLEVUE_API : null,
    street:   typeof STREET_USE_URL!=="undefined" ? STREET_USE_URL : null,
  },
})`).catch(() => null) : null;

// Read the key out of the DEPLOYED page rather than hardcoding it here — one source of
// truth, and it means this also catches the key being removed or mangled in a refresh.
const cartoKey = await evaluate(`typeof CARTO_KEY !== "undefined" ? CARTO_KEY : null`).catch(() => null);

// ── Second visit: "changed since your last visit" ────────────────────────────
// This assertion was added on 2026-09-14 and read on the first load of a brand-new profile,
// where there is no previous visit, so `watchStatusPrev` is empty and the answer is 0 no
// matter what the code does. It could never have failed. The bug it was written for only
// shows on the NEXT visit: the first load writes a status baseline, the second compares
// against it. So load the page again in the same profile — after the first load's joins have
// settled (the waits above), since that's when its baseline is final — and assert there.
// Demonstrated 2026-09-28: re-injecting the original bug reads 0 on the first load and 123 on
// the second; without the bug the second reads 0, so this doesn't false-alarm.
let secondVisit = null;
if (interactive && data) {
  await cdp.send("Page.navigate", { url: "about:blank" }).catch(() => {});
  await new Promise(r => setTimeout(r, 300));
  await cdp.send("Page.navigate", { url: URL_ }).catch(() => {});
  let ok = false;
  for (let i = 0; i < 600; i++) {
    await new Promise(r => setTimeout(r, 100));
    ok = await evaluate(`(location.href.startsWith("http") && typeof allPermits!=="undefined" && allPermits.length>0 && document.querySelectorAll(".card").length>0)`).catch(() => false);
    if (ok) break;
  }
  if (ok) {
    for (let i = 0; i < 160; i++) {
      if (await evaluate(`Object.values(SOURCE_STATE).every(s => s !== "loading")`).catch(() => false)) break;
      await new Promise(r => setTimeout(r, 250));
    }
    secondVisit = await evaluate(`({ changed: Object.keys(watchChanges).length, sources: { ...SOURCE_STATE } })`).catch(() => null);
  }
  data.changedSinceVisit = secondVisit ? secondVisit.changed : null;
}

// ── Bellevue view ────────────────────────────────────────────────────────────
// Everything above loads Seattle. Nothing loaded Bellevue, and both of the week of 2026-11-09's
// headline problems sat in it unseen: the layer the page read had been frozen for seven weeks,
// and for two months every finished Bellevue project (3,451 of 5,130) was labelled Cancelled
// with nothing in the view Completed. Last, so the city switch can't disturb the Seattle
// readings or the second-visit baseline.
let bellevue = null;
// Two attempts: on 2026-11-16 the first run's Bellevue view never loaded while ArcGIS answered
// a direct count in 0.15 s and a re-run a few minutes later was clean — a slow 4.5 MB page at
// ArcGIS, not a site bug. A page that fails twice in a row is still reported.
let bellevueAttempts = 0;
while (interactive && data && !bellevue && bellevueAttempts < 2) {
  bellevueAttempts++;
  const netMark = netFailures.length, consoleMark = consoleErrors.length;
  await cdp.send("Page.navigate", { url: "about:blank" }).catch(() => {});
  await new Promise(r => setTimeout(r, 300));
  const u = new URL(URL_); u.searchParams.set("city", "bellevue"); u.searchParams.set("view", "grid");
  await cdp.send("Page.navigate", { url: u.href }).catch(() => {});
  for (let i = 0; i < 600; i++) {
    await new Promise(r => setTimeout(r, 100));
    if (await evaluate(`(location.href.startsWith("http") && typeof allPermits!=="undefined" && allPermits.length>0 && allPermits[0]._city==="bellevue" && document.querySelectorAll(".card").length>0)`).catch(() => false)) {
      // The field-gap check is two small counts fired after the permits land; give it a moment
      // to answer and repaint before the notice is read.
      for (let j = 0; j < 40; j++) {
        if (await evaluate(`(typeof bellevueGapsSettled!=="undefined" && bellevueGapsSettled)`).catch(() => true)) break;
        await new Promise(r => setTimeout(r, 250));
      }
      await new Promise(r => setTimeout(r, 300));
      bellevue = await evaluate(`(() => {
        const t = {}; for (const p of allPermits) { const k = getStatus(p); t[k] = (t[k] || 0) + 1; }
        return { permits: allPermits.length, complete: t.complete || 0, other: t.other || 0,
                 gaps: typeof BELLEVUE_GAPS!=="undefined" ? { ...BELLEVUE_GAPS } : null,
                 notice: document.querySelector("#grid-view .source-note")?.textContent || "" };
      })()`).catch(() => null);
      break;
    }
  }
  // A first attempt abandoned for a retry leaves the requests it was waiting on as aborted
  // failures; they belong to the attempt that was given up on, not to the site.
  if (!bellevue && bellevueAttempts < 2) {
    for (const [arr, mark] of [[netFailures, netMark], [consoleErrors, consoleMark]])
      for (let i = arr.length - 1; i >= mark; i--) if (/arcgis/i.test(arr[i])) arr.splice(i, 1);
  }
}

cdp.close();
cleanup();

// ── Basemap tile check ───────────────────────────────────────────────────────
// Deliberately NOT an absolute byte-size band: keyed tiles measured 2,349-5,787 bytes
// across four tiles at different zooms, so any fixed threshold would either miss the
// watermark or fire on a legitimately busy tile. Instead compare the same tile fetched
// with and without the key. CARTO serves different bytes to authenticated and
// unauthenticated callers, so identical responses mean our key is not being honoured —
// which is exactly the state that produced watermarked tiles.
const TILE_PROBE = "https://a.basemaps.cartocdn.com/dark_all/12/655/1425.png";
let basemap = { keyPresent: !!cartoKey, checked: false };
try {
  const sha = async (url) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const { createHash } = await import("crypto");
    return { hash: createHash("sha256").update(buf).digest("hex").slice(0, 16), bytes: buf.length,
             // Full 4-byte signature. This checked bytes 1-3 ("PNG") but not byte 0 (0x89),
             // so a body that happened to carry those three characters would pass.
             isPng: buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47 };
  };
  const keyed = cartoKey ? await sha(`${TILE_PROBE}?key=${cartoKey}`) : null;
  const unkeyed = await sha(TILE_PROBE);
  basemap = {
    keyPresent: !!cartoKey, checked: true,
    keyedBytes: keyed?.bytes ?? null, unkeyedBytes: unkeyed.bytes,
    keyedIsPng: keyed?.isPng ?? null,
    // Differing responses = the key is doing something = we are not being watermarked.
    keyHonoured: keyed ? keyed.hash !== unkeyed.hash : false,
  };
} catch (e) {
  basemap = { keyPresent: !!cartoKey, checked: false, error: e.message };
}

const uniq = a => [...new Set(a)];
const problems = [];
if (!interactive) problems.push("page never became interactive (no permits or no cards rendered)");
// A page that became interactive but whose probe threw is NOT the same as a page that never
// loaded, and it used to be treated as such: `data` is one large evaluate().catch(() => null),
// so a single throw inside it skipped every floor, the duplicate check and the
// changedSinceVisit ceiling in complete silence. Today every field is typeof-guarded and a
// throw is unlikely — but this file has grown three new probes in three weeks and the next
// one added without a guard is what makes it live.
if (interactive && !data) problems.push("the data probe threw — every EXPECT floor is unverified for this run");
if (data) {
  for (const [k, min] of Object.entries(EXPECT))
    if ((data[k] ?? 0) < min) problems.push(`${k} = ${data[k]} (expected >= ${min})`);
  if (data.duplicatePermitNums > 0) problems.push(`${data.duplicatePermitNums} duplicate permit numbers`);
  // Name any source the app itself judged unavailable, in the app's own terms — clearer at
  // 7:42am than inferring it from a floor like "streetActivity = 0".
  for (const [k, st] of Object.entries(data.sources || {}))
    if (st === "unavailable") problems.push(`${k} source unavailable (${data.sourceReasons?.[k] || "no reason given"})`);
  // And the point of recording it: when street data is down, the page must say so. Showing
  // an empty street-work filter with no explanation is the silent wrong answer this exists
  // to prevent.
  if (data.sources?.street === "unavailable" && !data.streetNoticeShown)
    problems.push("street-closure data is unavailable but the page does not tell the user");
  if (data.maxSiteAddresses > MAX_SITE_ADDRESSES)
    problems.push(`one site spans ${data.maxSiteAddresses} addresses (ceiling ${MAX_SITE_ADDRESSES}) — a development id is probably chaining unrelated projects into one card`);
  // Anything still "loading" after the settle wait never finished — neither succeeded nor
  // failed. That used to pass silently.
  for (const k of data.sourcesLoading || [])
    problems.push(`${k} source never settled — still loading when checked`);
  // Not an EXPECT key: those are floors ("at least N"), and this is a ceiling of zero. Read on
  // the second visit, a few seconds after the first, when nothing real can have changed.
  if (data.changedSinceVisit === null)
    problems.push("second visit could not be completed — changed-since-last-visit is unverified");
  else if (data.changedSinceVisit > 0)
    problems.push(`${data.changedSinceVisit} permits report as "changed since last visit" on a second visit seconds after the first — the status baseline is being written and compared at different points in the load`);

  // Embedded-data staleness. Absent or unparseable dates are a problem in their own right:
  // the constants are written by the refresh workflow, so a missing one means the bake step
  // changed shape or stopped running.
  // Market data joined this list 2026-12: it was the one baked constant nothing dated, so a
  // market refresh that failed every week would have left the charts frozen while this said
  // CLEAN. Since the weekly refresh now ships the scripts that worked when one fails, each
  // date can go stale on its own, so the message names the script rather than the workflow.
  for (const [k, label, script] of [["rezoneFetched", "rezone index", "refresh-rezone-index.sh"],
                                    ["drFetched", "design proposal index", "refresh-dr-index.sh"],
                                    ["marketFetched", "market data", "refresh-market-data.sh"]]) {
    const raw = data[k];
    const t = raw ? Date.parse(raw) : NaN;
    if (!Number.isFinite(t)) { problems.push(`${label}: no usable ${k} on the page (got ${JSON.stringify(raw)})`); continue; }
    const days = Math.floor((Date.now() - t) / 86400000);
    if (days > MAX_DATA_AGE_DAYS)
      problems.push(`${label} is ${days} days old (${raw}) — ${script} has not succeeded in the weekly refresh, or the workflow has stopped running`);
  }
  // 1,163 on 2026-11-19 (1,093 before -EG records were linked). The refresh refuses to bake fewer than 400, so a low count here means
  // the page lost the index (a bad merge, or the unpacker broke), not that Seattle has fewer.
  if (!(data.drProposals >= 400))
    problems.push(`design proposal index has ${data.drProposals} entries (expected >= 400) — cards have lost their Design Proposal links`);
}
// The map and analytics probes are separately catch(() => null)'d, so "the probe threw" and
// "the view is broken" both land here rather than vanishing.
// Bellevue shows ~5,100 permits, ~3,450 of them Completed. Collapse detectors, like the rest.
const EXPECT_BELLEVUE = { permits: 3000, complete: 1000 };
if (interactive && data) {
  if (!bellevue) problems.push("bellevue view never loaded (no permits or no cards rendered)");
  else for (const [k, min] of Object.entries(EXPECT_BELLEVUE))
    if ((bellevue[k] ?? 0) < min) problems.push(`bellevue ${k} = ${bellevue[k]} (expected >= ${min})`);
}

if (interactive && !mapState) problems.push("map probe returned nothing — the map view could not be measured");
else if (mapState) {
  for (const [k, min] of Object.entries(EXPECT_MAP))
    if ((mapState[k] ?? 0) < min) problems.push(`map ${k} = ${mapState[k]} (expected >= ${min})`);
}
if (interactive && !analyticsState) problems.push("analytics probe returned nothing — the analytics view could not be measured");
else if (analyticsState) {
  for (const [k, min] of Object.entries(EXPECT_ANALYTICS))
    if ((analyticsState[k] ?? 0) < min) problems.push(`analytics ${k} = ${analyticsState[k]} (expected >= ${min})`);
}
if (analyticsState?.unavailable) problems.push("analytics reports Chart.js unavailable");
if (analyticsState?.bad) problems.push(`analytics shows broken text: "${analyticsState.bad}"`);
if (interactive) {
  if (!uiState || uiState.error) problems.push(`details-window probe failed (${uiState?.error || "no result"})`);
  else {
    if (uiState.gridBad) problems.push(`a card shows broken text: "${uiState.gridBad}"`);
    if (uiState.blankAddresses) problems.push(`${uiState.blankAddresses} card(s) have a blank address`);
    if (!uiState.pn) problems.push("no card has a Details button");
    else if (!uiState.modalOpen || !uiState.modalHasPermit) problems.push(`clicking Details on ${uiState.pn} did not open its details window`);
    else {
      if (uiState.modalBad) problems.push(`the details window shows broken text: "${uiState.modalBad}"`);
      if (!uiState.focusInModal) problems.push("opening the details window did not move focus into it");
      if (!uiState.modalClosed) problems.push("the details window's close button did not close it");
    }
  }
}

// Basemap. Each of these fails silently in the browser, so they have to be asserted here.
// An exception in the probe used to vanish: this section only fed `problems` when
// `checked === true`, and `basemap.error` was written into the output JSON but never
// asserted on. A probe that threw — CDN edge refusing a bare Node fetch, a DNS blip, CARTO
// switching from watermarking to hard-rejecting — silently downgraded to "not checked" and
// the run still printed CLEAN. That is precisely the failure this whole check exists to
// prevent, one level removed: reporting healthy while the assertion never actually ran.
if (!basemap.checked)
  problems.push(`basemap probe could not run (${basemap.error || "unknown"}) — tile watermarking unverified`);
if (!basemap.keyPresent) problems.push("CARTO_KEY missing from the deployed page — basemap tiles will be watermarked");
else if (basemap.checked && !basemap.keyHonoured)
  problems.push("CARTO key is not changing the tile response — tiles are likely watermarked (or CARTO changed enforcement)");
if (basemap.checked && basemap.keyedIsPng === false) problems.push("CARTO returned a non-PNG for a keyed tile request");
if (interactive) {
  if (!tileReqs.length) problems.push("map view requested no basemap tiles at all");
  else {
    const unkeyedReqs = tileReqs.filter(t => !t.url.includes("key="));
    const badStatus = tileReqs.filter(t => t.status !== null && t.status !== 200);
    const unanswered = tileReqs.filter(t => t.status === null);
    if (unkeyedReqs.length) problems.push(`${unkeyedReqs.length} basemap tile request(s) sent without an API key`);
    if (badStatus.length) problems.push(`${badStatus.length} basemap tile request(s) returned non-200`);
    if (unanswered.length) problems.push(`${unanswered.length} basemap tile request(s) never answered`);
  }
}

// Which of the page's unavailable or unsettled sources are down at the source itself?
// Bellevue isn't one of the page's tracked sources (those are Seattle joins); it is that
// view's primary load. Probed, with the page's own filter, only when the Bellevue pass failed.
if (data?.endpoints?.bellevue)
  UPSTREAM.bellevue = {
    match: [new URL(data.endpoints.bellevue).pathname.split("/services/")[1]?.split("/")[0] || "Bellevue_Permits"],
    name: "Bellevue's permit layer", own: ["bellevue "],
    when: () => interactive && data && (!bellevue || bellevue.permits < EXPECT_BELLEVUE.permits),
    urls: [{ url: data.endpoints.bellevue + "?returnCountOnly=true&f=json&where=" +
               encodeURIComponent("VALUATION >= 1000000 OR PERMITTYPE IN ('BB','BM','BA','LD','BE','BC')"),
             min: EXPECT_BELLEVUE.permits, what: "permits matching the page's filter (normally ~5,100)" }] };
const upstream = {};   // key -> reason
for (const k of Object.keys(UPSTREAM)) {
  const st = data?.sources?.[k];
  // Probe when the page says the source is down or unsettled — or when its count fell
  // below its floor while the page called it fine, which is what an emptied column looks
  // like (the request succeeds; the field it needed is blank).
  const fk = UPSTREAM[k].floorKey;
  const belowFloor = !!(data && fk && fk in EXPECT && (data[fk] ?? 0) < EXPECT[fk]);
  if (st !== "unavailable" && !(data?.sourcesLoading || []).includes(k) && !belowFloor && !UPSTREAM[k].when?.()) continue;
  const why = await upstreamDown(k);
  if (why) upstream[k] = why;
}
// A background source that timed out on the first visit but loaded on the second (same run,
// about a minute later) is a slow City API, not a broken page. On 2026-11-12 one land-use
// chunk passed the page's 30 s limit and GitHub opened a "site broken" issue that closed itself
// the next day; the direct count probe can't see it, because a count answers fast while one
// heavy IN() query stalls. Down on both visits is still a site problem.
const transient = {};
for (const [k, st] of Object.entries(data?.sources || {})) {
  if (st !== "unavailable" || upstream[k] || !UPSTREAM[k]) continue;
  if (!/no answer after/.test(data.sourceReasons?.[k] || "")) continue;
  if (secondVisit?.sources?.[k] !== "ok") continue;
  transient[k] = "timed out on the first load, loaded on the second visit";
  const i = problems.findIndex(p => p.startsWith(`${k} source unavailable`));
  if (i >= 0) problems.splice(i, 1);
}
const abortOnly = new Set();
// The page's own background timeout aborts a request it gave up on (net::ERR_ABORTED) and
// carries on with what did answer — land use keeps the chunks that loaded. When the source still
// ended "ok", that abort, or a 5xx from the City on one chunk, is the page coping with a slow or
// flaky City API, not a failed request.
const handledFailure = s => s.includes("ERR_ABORTED") || /status of 5\d\d/.test(s);
for (const [k, st] of Object.entries(data?.sources || {})) {
  if (st !== "ok" || !UPSTREAM[k]) continue;
  const n = uniq([...netFailures, ...consoleErrors]).filter(f => handledFailure(f) && UPSTREAM[k].match.some(m => f.includes(m))).length;
  if (n) { transient[k] = `${n} request(s) timed out or failed at the City; the source loaded from the rest`; abortOnly.add(k); }
}
// Chrome's own plumbing, not the site: on 2026-11-23 a fresh profile swapped its certificate
// verifier while the page was loading, the document request died with ERR_CERT_VERIFIER_CHANGED,
// the visit carried on and every count was healthy — and "1 failed request(s)" turned a good
// weekly refresh red and opened an issue. Safe to excuse: a page that really failed to load
// still fails on "never became interactive", the second visit, and every data floor.
const browserBlip = s => /ERR_CERT_VERIFIER_CHANGED|ERR_NETWORK_CHANGED/.test(s);
const blips = uniq([...netFailures, ...consoleErrors]).filter(browserBlip).length;
if (blips) transient.browser = `${blips} request(s) interrupted by Chrome changing its certificate verifier or network`;
const fromUpstream = s => Object.keys(upstream).some(k => UPSTREAM[k].match.some(m => s.includes(m)));
const fromTransient = s => Object.keys(transient).some(k => UPSTREAM[k]?.match.some(m => s.includes(m))
  && (!abortOnly.has(k) || handledFailure(s)));
const siteConsole = uniq(consoleErrors).filter(s => !fromUpstream(s) && !fromTransient(s) && !browserBlip(s));
const siteNet = uniq(netFailures).filter(s => !fromUpstream(s) && !fromTransient(s) && !browserBlip(s));
if (siteConsole.length) problems.push(`${siteConsole.length} console error(s)`);
if (uniq(exceptions).length) problems.push(`${uniq(exceptions).length} uncaught exception(s)`);
if (siteNet.length) problems.push(`${siteNet.length} failed request(s)`);

// Move the problems a confirmed upstream outage fully explains out of `problems`. Only the
// source's own status line and its own floor qualify; "the page does not tell the user" and
// everything else stay site problems whatever the City is doing.
const upstreamProblems = [];
for (const [k, why] of Object.entries(upstream)) {
  const own = [`${k} source unavailable`, `${k} source never settled`, ...(UPSTREAM[k].own || [])];
  if (UPSTREAM[k].floorKey) own.push(`${UPSTREAM[k].floorKey} = `);
  for (let i = problems.length - 1; i >= 0; i--)
    if (own.some(o => problems[i].startsWith(o)))
      upstreamProblems.unshift(`${problems.splice(i, 1)[0]} — confirmed upstream: ${why}`);
}

// Market data that refreshed on time but whose newest month is old means Zillow (or FRED)
// stopped publishing a series the page needs — upstream, not the site. Zillow publishes a
// month about the middle of the next, so the newest month normally trails today by 1-2 months;
// a refresh just before publication day can make it 3. More than that is not a delay.
if (data?.marketThrough && Number.isFinite(Date.parse(data.marketFetched || ""))
    && (Date.now() - Date.parse(data.marketFetched)) / 86400000 <= MAX_DATA_AGE_DAYS) {
  const [my, mm] = String(data.marketThrough).split("-").map(Number);
  const [ty, tm] = seattleToday.split("-").map(Number);
  const behind = (ty * 12 + tm) - (my * 12 + mm);
  if (Number.isFinite(behind) && behind > MAX_MARKET_MONTHS_BEHIND)
    upstreamProblems.push(`market data (Zillow/FRED) is stale: newest month ${data.marketThrough}, ${behind} months behind (limit ${MAX_MARKET_MONTHS_BEHIND}) — a series the page needs has stopped publishing`);
}

// A source can also go stale while still answering: Bellevue's layer froze on 2026-09-16 with
// 443,126 rows while the City published to a new one, and every count above looked healthy
// for seven weeks. Each probe reads the newest date the page's own endpoint holds. Stale is
// upstream (exit 3). A probe that can't answer is only recorded — whether a source loads at
// all is the page status check's job, and a blip here mustn't read as a site failure.
// Thresholds clear normal gaps: SDCI's newest applieddate trails by a weekend (plus a holiday),
// Bellevue's by a couple of days, and SDOT republishes nightly.
const arcMax = (base, field) => base.replace(/\/query$/, "") + "/query?where=1%3D1&f=json&outStatistics=" +
  encodeURIComponent(JSON.stringify([{ statisticType: "max", onStatisticField: field, outStatisticFieldName: "m" }]));
const ep = data?.endpoints || {};
const FRESHNESS = [
  { label: "SDCI permits (76t5-zqzr)", maxDays: 5, base: ep.seattle,
    url: b => `${b}?$select=max(applieddate)%20as%20m`, read: j => Date.parse(j[0]?.m) },
  { label: "Bellevue permits", maxDays: 7, base: ep.bellevue,
    url: b => arcMax(b, "APPLIEDDATE"), read: j => j.features?.[0]?.attributes?.m },
  { label: "SDOT street-use layer", maxDays: 3, base: ep.street,
    url: b => b.replace(/\/query$/, "") + "?f=json", read: j => j.editingInfo?.lastEditDate },
];
const freshness = {};
for (const f of FRESHNESS) {
  if (!f.base) { freshness[f.label] = "endpoint not found on the page"; continue; }
  try {
    const r = await fetch(f.url(f.base), { signal: AbortSignal.timeout(8000) });
    const j = r.ok ? await r.json() : null;
    // An error BODY is the service itself answering "no" — a layer deleted or renamed, a field
    // dropped — and it will say so every day until someone acts. Unlike a timeout or a 503,
    // that is not a blip to shrug off.
    if (j?.error) {
      const why = `${j.error.code ?? ""} ${j.error.message ?? ""}`.trim();
      freshness[f.label] = `service error (${why})`;
      upstreamProblems.push(`${f.label}: the City's service answers with an error (${why}) — the layer may have moved`);
      continue;
    }
    const t = j ? f.read(j) : NaN;
    if (!Number.isFinite(t)) { freshness[f.label] = `no usable date (HTTP ${r.status})`; continue; }
    const days = Math.floor((Date.now() - t) / 86400000);
    const newest = new Date(t).toISOString().slice(0, 10);
    freshness[f.label] = `${newest} (${days} d)`;
    if (days > f.maxDays)
      upstreamProblems.push(`${f.label} is stale: newest record ${newest}, ${days} days old (limit ${f.maxDays})`);
  } catch (e) { freshness[f.label] = `did not answer (${e.name === "TimeoutError" ? "timed out" : e.message})`; }
}

// Fresh rows can still arrive with whole fields missing. Bellevue's layer, measured 2026-11-09:
// permits issued in August, 92 of 1,415 carry a VALUATION; issued since 09-08, 0 of 1,522; and
// no FINALEDDATE after 09-04 against ~1,200 a month before. Same two 45-day counts the page
// makes for its own notice — asked here directly, so the page's answer can be checked too.
// The 45-day counts take six weeks to notice a field that stops. From 2026-11-16 the layer kept
// inserting new permits but stopped updating existing ones: 0 completion dates on every weekday
// (35-82 a day before), nothing issued except on its application day, no values. So also two
// 6-day counts: permits still being issued (>= 100) with almost no completions (<= 5). Over
// 09-28 -> 11-23 that first fires on 11-20 and never earlier (lowest healthy count 120, and a
// holiday week keeps two working days in the window); a real closure drops issuance below 100.
// Floor lowered 100 -> 40 on 2026-12-01: Thanksgiving week issued 72 and silenced the rule on
// day 14 of the stall. Back-tested over 386 days, 20-60 fires on every stall day and no other.
// Each count gets one retry: a single 8 s timeout used to drop the Bellevue line entirely,
// which read as "the stall has cleared" (seen locally 11-25 and 11-29).
// Issuance floor removed 2026-12-14: the whole layer froze on 12-08, the 6-day issued count ran
// down to 0, and on 12-14 this check read CLEAN and the City-data issue closed on day 27 of the
// stall — a day before the 7-day staleness line could take over. Completions alone decide now:
// over 2025-11-10 -> 2026-11-16 the lowest healthy 6-day count is 139 (149 over New Year).
if (ep.bellevue) {
  const D = ms => new Date(ms).toISOString().slice(0, 10), since = D(Date.now() - 45 * 86400000);
  const recent = D(Date.now() - 6 * 86400000), today = D(Date.now());
  const again = f => f().catch(() => new Promise(r => setTimeout(r, 2000)).then(f));
  const stat = (where, stats) => again(() => fetch(ep.bellevue + "?f=json&where=" + encodeURIComponent(where) + "&outStatistics=" +
      encodeURIComponent(JSON.stringify(stats.map(([f, n]) => ({ statisticType: "count", onStatisticField: f, outStatisticFieldName: n })))),
      { signal: AbortSignal.timeout(8000) }).then(r => r.json()).then(j => j.features?.[0]?.attributes));
  try {
    const [issued, finaled, issued6, finaled6] = await Promise.all([
      stat(`ISSUEDDATE >= DATE '${since}'`, [["ObjectId", "n"], ["VALUATION", "val"]]),
      stat(`FINALEDDATE >= DATE '${since}' AND FINALEDDATE <= DATE '${today}'`, [["ObjectId", "n"]]),
      stat(`ISSUEDDATE >= DATE '${recent}'`, [["ObjectId", "n"]]),
      stat(`FINALEDDATE >= DATE '${recent}' AND FINALEDDATE <= DATE '${today}'`, [["ObjectId", "n"]]),
    ]);
    if (issued && issued.n >= 200) {
      const gaps = [];
      if (issued.val === 0) gaps.push(`no project values (0 of ${issued.n.toLocaleString()} permits issued in the last 45 days)`);
      if (!finaled || finaled.n === 0) gaps.push("no completion dates in the last 45 days");
      else if (finaled6 && finaled6.n <= 5) {
        // Named by the last date that did arrive, so the line reads the same every day it lasts.
        const newest = await again(() => fetch(arcMax(ep.bellevue, "FINALEDDATE").replace("where=1%3D1", "where=" + encodeURIComponent(`FINALEDDATE <= DATE '${today}'`)),
          { signal: AbortSignal.timeout(8000) }).then(r => r.json()).then(j => j.features?.[0]?.attributes?.m)).catch(() => null);
        // Wording unchanged while permits are still issued, so the issue's seen-line key holds.
        gaps.push(`no completion dates since ${Number.isFinite(newest) ? D(newest) : "last week"} ` + (issued6?.n >= 40
          ? `while still issuing permits (${finaled6.n} completed against ${issued6.n} issued in the last 6 days) — existing permits have stopped updating`
          : `(${finaled6.n} completed in the last 6 days) — the layer has stopped updating`));
      }
      freshness["Bellevue fields"] = gaps.length ? gaps.join("; ") : `values on ${issued.val} of ${issued.n} recent permits, ${finaled.n} recent completions`;
      if (gaps.length) {
        upstreamProblems.push(`Bellevue is publishing ${gaps.join(" and ")}`);
        if (bellevue && !/isn't publishing/i.test(bellevue.notice))
          problems.push("Bellevue is missing project values or completion dates but the page does not tell the user");
      } else if (bellevue && /isn't publishing/i.test(bellevue.notice))
        problems.push("the page says Bellevue isn't publishing values or completions, but the layer has both");
    } else freshness["Bellevue fields"] = "too few recent permits to judge";
  } catch (e) { freshness["Bellevue fields"] = `did not answer (${e.name === "TimeoutError" ? "timed out" : e.message})`; }
}

console.log(JSON.stringify({
  url: URL_,
  checkedAt: new Date().toISOString(),
  timeToInteractiveMs: interactive,
  data, map: mapState, analytics: analyticsState, ui: uiState,
  bellevue,
  basemap: { ...basemap, tileRequests: tileReqs.length,
             tilesKeyed: tileReqs.filter(t => t.url.includes("key=")).length },
  consoleErrors: uniq(consoleErrors).slice(0, 10),
  uncaughtExceptions: uniq(exceptions).slice(0, 10),
  networkFailures: uniq(netFailures).slice(0, 10),
  freshness,
  transient,
  bellevueAttempts,
  problems,
  upstream: upstreamProblems,
}, null, 1));

clearTimeout(watchdog);

// Note on the split: a page that loads but never populates is a SITE problem (exit 1) — the
// checker did its job and found the site wanting. Exit 2 is reserved for cases where we
// never got far enough to have an opinion at all: Chrome wouldn't start, CDP timed out, the
// watchdog fired. Those are handled above, before any site assertion runs.
if (upstreamProblems.length)
  console.log(`\nUPSTREAM — ${upstreamProblems.length} City data problem(s), confirmed at the source:\n  ` + upstreamProblems.join("\n  "));
if (problems.length) { console.log(`\nATTENTION — ${problems.length} site problem(s):\n  ` + problems.join("\n  ")); process.exit(1); }
if (upstreamProblems.length) { console.log("\nSite otherwise CLEAN."); process.exit(3); }
console.log("\nCLEAN — no console errors, no exceptions, no failed requests, all data sources populated.");
