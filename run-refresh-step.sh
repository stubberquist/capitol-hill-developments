#!/usr/bin/env bash
# Runs one of the weekly refresh scripts so that its failure costs only its own data.
#
# The weekly refresh used to be all-or-nothing: each script was its own workflow step, and the
# first one to abort (the design-review library down, Zillow slow, a City API stalling) skipped
# every step after it. One outage at the document library meant no market data, no rezone index
# and no What's New page that week either, though none of them depend on it.
#
# Now each script runs through this wrapper. On success its changes stand. On failure the files
# the refresh writes are put back exactly as they were before this script ran (a script that died
# halfway can't leave a half-written constant behind), the failure is recorded, and the job
# carries on with the next script. The workflow fails the run at the end if anything was
# recorded, so the usual "Weekly data refresh failed" issue still opens, naming what failed,
# after the parts that worked have shipped.
#
#   bash run-refresh-step.sh "Design proposal index" refresh-dr-index.sh
#
# Failures are appended to $REFRESH_FAILURES (default: $RUNNER_TEMP/refresh-failures).

set -u

LABEL="$1"
SCRIPT="$2"
FAILURES="${REFRESH_FAILURES:-${RUNNER_TEMP:-/tmp}/refresh-failures}"
DIR="$(cd "$(dirname "$0")" && pwd)"
FILES=(index.html whats-new.html feed.xml)

BAK="$(mktemp -d)"
trap 'rm -rf "$BAK"' EXIT
for f in "${FILES[@]}"; do
  if [ -f "$DIR/$f" ]; then cp -p "$DIR/$f" "$BAK/$f"; fi
done

bash "$DIR/$SCRIPT"
CODE=$?
if [ "$CODE" -eq 0 ]; then exit 0; fi

for f in "${FILES[@]}"; do
  if [ -f "$BAK/$f" ]; then cp -p "$BAK/$f" "$DIR/$f"; fi
done
echo "::error::$LABEL failed (exit $CODE). Its data keeps last week's values; the other refresh steps carry on."
echo "$LABEL ($SCRIPT, exit $CODE)" >> "$FAILURES"
exit 0
