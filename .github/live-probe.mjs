// Throwaway: exercise PR 12's five features on the PR's page against live city data.
import puppeteer from "puppeteer-core";
const BASE = process.argv[2] || "http://127.0.0.1:8080/";
const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH, args: ["--no-sandbox"] });
const out = {};
const errs = [];
async function load(q) {
  const page = await browser.newPage();
  page.on("console", m => { if (m.type() === "error") errs.push(q + " :: " + m.text()); });
  page.on("pageerror", e => errs.push(q + " :: EXC " + e.message));
  await page.goto(BASE + q, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForFunction(`typeof allPermits!=="undefined" && allPermits.length>0 && document.querySelectorAll(".card").length>0`, { timeout: 120000 });
  await new Promise(r => setTimeout(r, 8000));
  return page;
}
const ev = (p, s) => p.evaluate(s);
try {
  // 1 Land use sent back
  let p = await load("?sentback=1");
  out.sentback = await ev(p, `({ permits: allPermits.length, sentBackMatches: allPermits.filter(isLuSentBack).length,
    cards: document.querySelectorAll(".card").length, srcLanduse: SOURCE_STATE.landuse, chips: document.getElementById("filter-chips").innerText.slice(0,200),
    note: (typeof sourceGridNoteHTML==="function" ? sourceGridNoteHTML() : "").replace(/<[^>]+>/g,"").slice(0,200),
    sample: [...document.querySelectorAll(".card")].slice(0,3).map(c=>c.innerText.slice(0,160)) })`);
  // 3 Review comparison in the details window
  out.review = await ev(p, `(() => { const ps = allPermits.filter(x => parseFloat(x.totaldaysplanreview)>0).slice(0,5);
    return ps.map(x => { openModal(x.permitnum); const t = document.getElementById("modal-body").innerText;
      const i = t.indexOf("Typical"); return { pn: x.permitnum, type: getPermitTypeLabel(x).label, days: x.totaldaysplanreview, line: i>=0 ? t.slice(i, i+220) : "(no comparison line)" }; }); })()`);
  out.reviewNorms = await ev(p, `[...reviewNorms().entries()].map(([k,v]) => k+": "+Math.round(v.days)+"d, "+(Math.round(v.rounds*10)/10)+" rounds")`);
  // 2 Shared watchlist link
  const pns = await ev(p, `allPermits.slice(0,3).map(x=>x.permitnum).concat(["0000000-XX"])`);
  await p.close();
  p = await load("?watch=" + encodeURIComponent(pns.join(",")));
  out.watch = await ev(p, `({ asked: ${JSON.stringify(pns)}, sharedSize: sharedWatch && sharedWatch.size, cards: document.querySelectorAll(".card").length,
    banner: (document.querySelector(".shared-banner")||document.getElementById("grid")).innerText.slice(0,300), chips: document.getElementById("filter-chips").innerText.slice(0,200) })`);
  await p.close();
  // 4 Recently occupied sort
  p = await load("?sort=occupied_desc");
  out.occupied = await ev(p, `({ sortValue: document.getElementById("sort-by").value, withCofo: allPermits.filter(x=>cofoFor(x)).length, cofoSrc: SOURCE_STATE.cofo,
    first: [...document.querySelectorAll(".card")].slice(0,6).map(c=>c.innerText.split("\\n").filter(l=>/occup|C of O|CofO/i.test(l)).join(" | ") || c.innerText.slice(0,100)) })`);
  await p.close();
  // 5 Closures starting soon
  p = await load("?nb=" + encodeURIComponent("Capitol Hill"));
  await p.waitForFunction(`streetSoonState==="ok"||streetSoonState==="failed"`, { timeout: 90000 }).catch(()=>{});
  await new Promise(r => setTimeout(r, 3000));
  out.soon = await ev(p, `({ nb: document.getElementById("filter-neighborhood").value, state: streetSoonState, street: SOURCE_STATE.street,
    known: STREET_SOON.size, located: STREET_SOON_PTS.size, box: (document.getElementById("soon-box")||document.querySelector(".soon-box")||{innerText:"(no box)"}).innerText.slice(0,600) })`);
  await p.close();
  // Bellevue: occupied sort hidden, review comparison off
  p = await load("?city=bellevue&sort=occupied_desc");
  out.bellevue = await ev(p, `({ permits: allPermits.length, sortValue: document.getElementById("sort-by").value,
    occupiedHidden: document.querySelector('#sort-by option[value="occupied_desc"]').hidden, cards: document.querySelectorAll(".card").length })`);
  await p.close();
} catch (e) { out.fatal = String(e && e.stack || e); }
out.errors = errs;
console.log(JSON.stringify(out, null, 1));
await browser.close();
