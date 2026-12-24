import puppeteer from "puppeteer-core";
const b = await puppeteer.launch({ executablePath: process.env.CHROME_PATH, args: ["--no-sandbox"] });
const shots = [];
for (const [city, scope, w] of [["seattle","",1440],["bellevue","",1440],["seattle","large",1440],["seattle","",390],["bellevue","",390]]) {
  const p = await b.newPage(); await p.setViewport({ width: w, height: 900, isMobile: w < 500 });
  const errs = []; p.on("pageerror", e => errs.push(String(e))); p.on("console", m => { if (m.type() === "error") errs.push(m.text() + " " + (m.location().url || "").slice(0, 400)); });
  p.on("response", r => { if (r.status() >= 400) errs.push(r.status() + " " + decodeURIComponent(r.url()).slice(0, 900)); });
  const t0 = Date.now();
  await p.goto(`http://localhost:8123/?view=analytics&city=${city}${scope ? "&scope=" + scope : ""}`, { waitUntil: "domcontentloaded" });
  await p.waitForFunction(() => document.querySelectorAll("#an-stats .an-stat").length >= 5 || /Could not/.test(document.getElementById("an-stats").textContent), { timeout: 60000 }).catch(e => errs.push("TIMEOUT"));
  const ms = Date.now() - t0;
  await new Promise(r => setTimeout(r, 2500));
  const o = await p.evaluate(() => ({
    sub: document.getElementById("header-subtitle").textContent,
    cards: [...document.querySelectorAll("#an-stats .an-stat")].map(e => e.innerText.replace(/\n+/g, " | ")),
    overflow: document.documentElement.scrollWidth - innerWidth,
    hidden: [...document.querySelectorAll(".an-chart-card")].filter(e => e.style.display === "none").map(e => e.id),
    descs: Object.fromEntries(["homes","pipeline","adu","nbhd"].map(k => [k, document.getElementById("desc-" + k).textContent])),
    charts: Object.fromEntries(Object.entries(anCharts).map(([k, c]) => [k, c.data.labels.length > 30 ? { last: c.data.labels.at(-1), n: c.data.labels.length, v: c.data.datasets.map(d => d.data.slice(-2)) }
      : { l: c.data.labels.join(","), v: c.data.datasets.map(d => (d.label || "") + ":" + d.data.map(x => x == null ? "-" : Math.round(x)).join(",")) }])) }));
  console.log("=====CASE", city, scope || "all", w, ms + "ms"); console.log(JSON.stringify(o, null, 1)); console.log("ERRS", errs.slice(0, 12));
  if (!scope) { const el = await p.$("#analytics-view"); shots.push([`${city}-${w}`, await el.screenshot({ type: "jpeg", quality: w < 500 ? 35 : 45, encoding: "base64" })]); }
  await p.close();
}
for (const [n, d] of shots) { console.log("=====SHOT " + n); for (let i = 0; i < d.length; i += 4000) console.log(d.slice(i, i + 4000)); console.log("=====ENDSHOT"); }
await b.close();
