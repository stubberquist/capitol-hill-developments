#!/usr/bin/env bash
# Refreshes the market data embedded in index.html:
#   - Zillow ZORI (rent index) + ZHVI (home value index), Seattle + Bellevue
#   - FRED 30-year mortgage rate (monthly average of the weekly series)
#   - FRED/Census metro population (Seattle-Tacoma-Bellevue MSA, annual)
#   - FRED/BLS metro nonfarm jobs and FRED/Census metro homes permitted (same MSA, monthly)
# The Zillow source CSVs are too large to fetch in the browser (~5MB / ~90MB),
# so the series are baked in as a small constant.
# Run weekly by .github/workflows/refresh-sip.yml; Zillow updates monthly.

# pipefail matters here: the Zillow fetches pipe curl into grep, and without it a failed
# curl is masked by grep's exit status and the script marches on with an empty CSV.
set -eo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HTML="$SCRIPT_DIR/index.html"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# A stalled socket is not an HTTP error, so -f never sees it. ZHVI gets its own ceiling:
# the file is ~94 MB (measured 2026-09-21), which downloads in under 2s here but has to
# survive a slow shared runner, so 120s would be a real risk of failing a healthy fetch.
CURL_TIMEOUTS="--connect-timeout 15 --max-time 120"
CURL_TIMEOUTS_BIG="--connect-timeout 15 --max-time 600"

# Retries, added 2026-12-23. The 2026-12-20 refresh lost the whole market data step to one
# FRED request: Zillow and the mortgage series came down fine, then the population fetch
# (STWPOP) got an HTTP error back and curl exited 22. FRED had been slowing for a week first
# (each FRED request took ~0.2 s on 12-07, 8-10 s on 12-14 and 12-20). --retry-all-errors
# retries an HTTP error or a dropped connection as well as a timeout. --retry-max-time keeps a
# source that stays down from eating the job's 30-minute limit (it stops starting new tries
# after 3 minutes; ZHVI's single 600 s transfer is already past that, so it gets no retry).
# -S prints curl's own error line (with the HTTP status) on failure; plain -s hid it, which
# is why the 12-20 log only said "exit 22".
CURL_RETRY="--retry 3 --retry-delay 15 --retry-max-time 180 --retry-all-errors"
# A plain, honest client name, so a server that throttles anonymous scripts sees what this is.
CURL_UA="capitol-hill-developments-refresh/1.0 (+https://github.com/stubberquist/capitol-hill-developments)"

fetch() {  # fetch URL [extra curl options...] -> stdout
  local url="$1"; shift
  curl -sSf -A "$CURL_UA" $CURL_RETRY "$@" "$url"
}

ZORI_URL="https://files.zillowstatic.com/research/public_csvs/zori/City_zori_uc_sfrcondomfr_sm_month.csv"
ZHVI_URL="https://files.zillowstatic.com/research/public_csvs/zhvi/City_zhvi_uc_sfrcondo_tier_0.33_0.67_sm_sa_month.csv"
MORTGAGE_URL="https://fred.stlouisfed.org/graph/fredgraph.csv?id=MORTGAGE30US"
POP_URL="https://fred.stlouisfed.org/graph/fredgraph.csv?id=STWPOP"
JOBS_URL="https://fred.stlouisfed.org/graph/fredgraph.csv?id=SEAT653NA"
METRO_HOMES_URL="https://fred.stlouisfed.org/graph/fredgraph.csv?id=SEAT653BPPRIV"

echo "Fetching Zillow ZORI (rent index)..."
fetch "$ZORI_URL" $CURL_TIMEOUTS | grep -E '^RegionID|"?(Seattle|Bellevue)"?,city,WA' > "$TMP/zori.csv"
echo "Fetching Zillow ZHVI (home values, ~90MB streamed)..."
fetch "$ZHVI_URL" $CURL_TIMEOUTS_BIG | grep -E '^RegionID|"?(Seattle|Bellevue)"?,city,WA' > "$TMP/zhvi.csv"
echo "Fetching FRED 30-yr mortgage rate..."
fetch "$MORTGAGE_URL" $CURL_TIMEOUTS > "$TMP/mortgage.csv"
# Metro population is an annual series that changes once a year, so it is the one source
# that may fail without costing the week: on failure the population already embedded in
# index.html is kept, and the rent, home value and mortgage series still update. An empty
# file tells the Python step to carry it forward.
echo "Fetching FRED metro population (STWPOP)..."
if ! fetch "$POP_URL" $CURL_TIMEOUTS > "$TMP/pop.csv"; then
  echo "::warning::FRED population (STWPOP) fetch failed after retries; keeping the population already embedded"
  : > "$TMP/pop.csv"
fi
# Same treatment for the two metro series: they are background to the page's own numbers, so
# losing one for a week must not hold back the rest.
echo "Fetching FRED metro jobs (SEAT653NA)..."
if ! fetch "$JOBS_URL" $CURL_TIMEOUTS > "$TMP/jobs.csv"; then
  echo "::warning::FRED metro jobs (SEAT653NA) fetch failed after retries; keeping the series already embedded"
  : > "$TMP/jobs.csv"
fi
echo "Fetching FRED metro homes permitted (SEAT653BPPRIV)..."
if ! fetch "$METRO_HOMES_URL" $CURL_TIMEOUTS > "$TMP/metro-homes.csv"; then
  echo "::warning::FRED metro homes permitted (SEAT653BPPRIV) fetch failed after retries; keeping the series already embedded"
  : > "$TMP/metro-homes.csv"
fi

DATE=$(date +%Y-%m-%d)

python3 - "$HTML" "$DATE" "$TMP/zori.csv" "$TMP/zhvi.csv" "$TMP/mortgage.csv" "$TMP/pop.csv" "$TMP/jobs.csv" "$TMP/metro-homes.csv" << 'PYEOF'
import sys, re, csv, json
from collections import defaultdict

html_path, date, zori_path, zhvi_path, mortgage_path, pop_path, jobs_path, metro_path = sys.argv[1:9]
MONTHS_KEPT = 120  # 10 years

def load_series(path):
    with open(path) as f:
        rows = list(csv.reader(f))
    dates = rows[0][8:]
    out = {}
    for r in rows[1:]:
        if r[2] in ("Seattle", "Bellevue") and r[3] == "city" and r[5] == "WA":
            out[r[2].lower()] = dict(zip(dates, r[8:]))
    if set(out) != {"seattle", "bellevue"}:
        sys.exit(f"ERROR: expected Seattle+Bellevue rows in {path}, got {sorted(out)}")
    return out

def load_fred(path):
    """FRED CSV: observation_date,VALUE — returns [(date, float)] skipping blanks."""
    with open(path) as f:
        rows = list(csv.reader(f))
    if not rows or rows[0][0] != "observation_date":
        sys.exit(f"ERROR: unexpected FRED CSV header in {path}: {rows[:1]}")
    return [(r[0], float(r[1])) for r in rows[1:] if len(r) >= 2 and r[1] not in ("", ".")]

rent, home = load_series(zori_path), load_series(zhvi_path)

# Months where all four series have values, most recent MONTHS_KEPT
common = sorted(
    m for m in set(rent["seattle"]) & set(rent["bellevue"]) & set(home["seattle"]) & set(home["bellevue"])
    if rent["seattle"][m] and rent["bellevue"][m] and home["seattle"][m] and home["bellevue"][m]
)[-MONTHS_KEPT:]
if len(common) < 24:
    sys.exit(f"ERROR: only {len(common)} usable months — refusing to embed")

# Mortgage rate: monthly average of the weekly series, aligned to the Zillow months
by_month = defaultdict(list)
for d, v in load_fred(mortgage_path):
    by_month[d[:7]].append(v)
months = [m[:7] for m in common]
missing = [m for m in months if m not in by_month]
if missing:
    sys.exit(f"ERROR: mortgage series missing months {missing[:5]} — refusing to embed")
mortgage = [round(sum(by_month[m]) / len(by_month[m]), 2) for m in months]

with open(html_path) as f:
    html = f.read()

# Metro population: annual, thousands -> persons. An empty file means the fetch failed after
# retries (see the shell above): carry the embedded population forward rather than lose the week.
import os
m = re.search(r'^const MARKET_DATA = (\{.*\});$', html, re.M)
prev = json.loads(m.group(1)) if m else {}
if os.path.getsize(pop_path) == 0:
    pop = prev.get("pop")
    if not pop or len(pop.get("years", [])) < 12:
        sys.exit("ERROR: population fetch failed and index.html has no usable population to keep")
    print(f"Population: fetch failed, kept the embedded series (through {pop['years'][-1]})")
else:
    pop_rows = load_fred(pop_path)
    if len(pop_rows) < 12:
        sys.exit(f"ERROR: only {len(pop_rows)} population rows — refusing to embed")
    pop_rows = pop_rows[-12:]  # 12 years -> 11 growth bars, chart keeps the last 10
    pop = {"years": [int(d[:4]) for d, _ in pop_rows], "value": [round(v * 1000) for _, v in pop_rows]}

def metro_series(path, name, scale, keep):
    """Monthly metro series, or the embedded copy if the fetch failed or came back unusable.
    None (first run, nothing embedded yet) hides the chart rather than failing the refresh."""
    if os.path.getsize(path) > 0:
        rows = load_fred(path)[-keep:]
        if len(rows) >= 36:
            return {"months": [d[:7] for d, _ in rows], "value": [round(v * scale) for _, v in rows]}
        print(f"::warning::{name}: only {len(rows)} usable rows, keeping the embedded series")
    return prev.get(name)

jobs = metro_series(jobs_path, "jobs", 1000, MONTHS_KEPT)
metro_homes = metro_series(metro_path, "metroHomes", 1, MONTHS_KEPT + 11)  # +11: each point sums 12 months

data = {
    "months": months,
    "rent": {c: [round(float(rent[c][m])) for m in common] for c in ("seattle", "bellevue")},
    "home": {c: [round(float(home[c][m])) for m in common] for c in ("seattle", "bellevue")},
    "mortgage": mortgage,
    "pop": pop,
}
if jobs:
    data["jobs"] = jobs
if metro_homes:
    data["metroHomes"] = metro_homes

# Escape "<" (as the JS string escape backslash-u003c) so nothing can break out of
# the script tag when the data is embedded in HTML.
new_const = "const MARKET_DATA = " + json.dumps(data, separators=(",", ":")).replace("<", "\\u003c") + ";"
new_comment = f"// ── Market data (Zillow ZORI/ZHVI + FRED, pre-fetched {date}) ──"

html, n = re.subn(
    # `.*` rather than `[^;]+`: the constant is emitted as one line, so `.*` spans it
    # exactly and stops at the newline. The old "anything but a semicolon" form was the
    # same shape that broke refresh-sip-index.sh once an address contained one. Market
    # data is only numbers and ISO months so it could not actually break here — this is
    # for consistency, so the next reader doesn't have to work out why one script was
    # safe and the other wasn't.
    r'// ── Market data \(Zillow ZORI/ZHVI[^)]*\) ──\nconst MARKET_DATA = \{.*\};',
    lambda m: new_comment + "\n" + new_const,
    html,
)
if n != 1:
    sys.exit(f"ERROR: expected exactly 1 MARKET_DATA replacement, made {n}")

with open(html_path, "w") as f:
    f.write(html)

print(f"Done — {len(common)} months x 4 series + mortgage + population written to index.html (through {common[-1][:7]})")
for name, series in (("metro jobs", jobs), ("metro homes permitted", metro_homes)):
    print(f"{name}: " + (f"through {series['months'][-1]}" if series else "not available"))
PYEOF
