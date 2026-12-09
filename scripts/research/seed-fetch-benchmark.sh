#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# Benchmarks the core Lambda's seed fetch (#42) against public repos over anonymous HTTPS, and the alternatives to it.
#
#   scripts/research/seed-fetch-benchmark.sh owner/name [owner/name ...]
#
# For each repo it reproduces fetchSeed's git steps (src/adapters/github-app/github-app-adapter.ts) and measures each
# step's wall time, bytes received, disk used and peak memory:
#   today     init --bare, ls-remote, full fetch of the default branch, then the full bundle (a snapshot build) and the
#             delta bundle against `since` (a Run)
#   cache     a bare repo kept between Runs: an incremental fetch when it is `since` behind, the delta bundle from it,
#             and a fetch when nothing is new
#   blobless  --filter=blob:none, then the delta bundle (which needs the new commits' blobs)
#   shallow   --shallow-since=<since's date>, deepened until no shallow boundary commit is in the delta, then the bundle
# `since` stands for the Runner snapshot's commit: main's first-parent commit as of SINCE_HOURS (default 24) before its tip.
#
# Everything is downloaded into one new mktemp directory outside the repo and deleted at the end. Downloaded repos are
# untrusted: they are bare (no checkout), git runs with no system or global config, and nothing from them is executed.
# Results go to stdout as TSV: repo, scenario, step, wall seconds, CPU seconds (user + sys), received bytes, disk KiB,
# peak RSS KiB, note. Received bytes are the new pack's size for a fetch into an empty repo, else the size git's progress
# reports (a thin pack grows on disk when it is completed); for lazy fetches, the growth in pack files. Disk is the repo
# directory after the step. Peak RSS is the largest single git process's. git gets 2 threads, as on a 1024 MB Lambda,
# which reports 2 CPUs.
set -euo pipefail

SINCE_HOURS="${SINCE_HOURS:-24}"
ROOT="$(mktemp -d "${TMPDIR:-/tmp}/seed-bench.XXXXXX")"
trap 'rm -rf "$ROOT"' EXIT
trap 'exit 130' INT TERM
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 LC_ALL=C HOME="$ROOT"
# Keep every received pack as a pack (git unpacks fewer than 100 objects by default), so pack bytes measure what came in.
GIT=(git -c fetch.unpackLimit=1 -c core.hooksPath=/dev/null -c pack.threads=2)

case "$(uname)" in
  Darwin) TIME=(/usr/bin/time -l) ;;
  *) TIME=(/usr/bin/time -v) ;;
esac

# Total size in bytes of a repo's pack files.
pack_bytes() { find "$1/objects/pack" -name '*.pack' -exec stat -f %z {} + 2>/dev/null | awk '{s+=$1} END {print s+0}' || echo 0; }
[ "$(uname)" = Darwin ] || pack_bytes() { find "$1/objects/pack" -name '*.pack' -printf '%s\n' 2>/dev/null | awk '{s+=$1} END {print s+0}'; }
disk_kib() { du -sk "$1" | cut -f1; }

# measure <repo> <scenario> <step> <dir> <note> -- command...
# Runs the command with /usr/bin/time and prints one TSV row.
measure() {
  local repo="$1" scenario="$2" step="$3" dir="$4" note="$5"; shift 6
  local before after start end log rss cpu
  before="$(pack_bytes "$dir")"
  log="$(mktemp "$ROOT/time.XXXXXX")"
  local attempt
  for attempt in 1 2 3; do
    start="$(python3 -I -c 'import time; print(time.time())')"
    "${TIME[@]}" "$@" > "$log.out" 2> "$log" && break
    # A connection that failed outright measures nothing: try again, up to 3 times.
    if [ "$attempt" -lt 3 ] && grep -q "unable to access" "$log"; then sleep 5; continue; fi
    note="FAILED: $(grep -v -E '^ +[0-9]+ |^[A-Z].*:|real|user|sys' "$log" | tail -n 2 | tr '\n\t' '  ' | cut -c1-200) $note"
    break
  done
  end="$(python3 -I -c 'import time; print(time.time())')"
  after="$(pack_bytes "$dir")"
  # Bytes on the wire: the pack size git's progress reports. Thin packs grow when index-pack completes them on disk, so
  # pack growth overstates small fetches; it is the fallback only when git printed no size.
  local wire
  wire="$(tr '\r' '\n' < "$log" | awk '/Receiving objects: 100%.*done/ {
      for (i = 2; i <= NF; i++) if ($i ~ /^(bytes|KiB|MiB|GiB)/) { m = ($i ~ /^GiB/) ? 1073741824 : ($i ~ /^MiB/) ? 1048576 : ($i ~ /^KiB/) ? 1024 : 1; s += $(i-1) * m; seen = 1; break }
    } END { if (seen) printf "%d", s }')"
  case "$(uname)" in
    Darwin)
      rss="$(awk '/maximum resident set size/ {print int($1/1024)}' "$log")"
      cpu="$(awk '/ real .* user .* sys/ {printf "%.1f", $3 + $5}' "$log")" ;;
    *)
      rss="$(awk -F: '/Maximum resident set size/ {gsub(/ /,"",$2); print $2}' "$log")"
      cpu="$(awk -F: '/User time|System time/ {s += $2} END {printf "%.1f", s}' "$log")" ;;
  esac
  [ "$before" -gt 0 ] || [ "$after" -eq 0 ] || wire="$after"
  printf '%s\t%s\t%s\t%.1f\t%s\t%s\t%s\t%s\t%s\n' "$repo" "$scenario" "$step" "$(python3 -I -c "print($end - $start)")" "${cpu:-?}" "${wire:-$((after - before))}" "$(disk_kib "$dir")" "${rss:-?}" "$note"
  rm -f "$log" "$log.out"
}

bench() {
  local repo="$1" url="https://github.com/$1.git" base="$ROOT/${1//\//_}"
  mkdir -p "$base"
  local branch
  local attempt
  for attempt in 1 2 3; do
    branch="$("${GIT[@]}" ls-remote --symref "$url" HEAD | awk '/^ref:/ {sub("refs/heads/","",$2); print $2}')" && [ -n "$branch" ] && break
    sleep 5
  done
  local ref="refs/heads/$branch" seed=refs/heads/factory-seed main=refs/remotes/origin/main

  # --- today: a fresh bare repo and a full fetch, every Run ---
  local a="$base/today"
  "${GIT[@]}" init --bare -q "$a"
  measure "$repo" today ls-remote "$a" "" -- "${GIT[@]}" -C "$a" ls-remote "$url" "$ref"
  measure "$repo" today "full fetch" "$a" "" -- "${GIT[@]}" -C "$a" fetch --progress --no-tags "$url" "+$ref:$seed" "+$ref:$main"
  local tip since tip_ct since_ct commits
  tip="$("${GIT[@]}" -C "$a" rev-parse "$main")"
  tip_ct="$("${GIT[@]}" -C "$a" log -1 --format=%ct "$tip")"
  since="$("${GIT[@]}" -C "$a" rev-list -1 --first-parent --before="$((tip_ct - SINCE_HOURS * 3600))" "$tip")"
  since_ct="$("${GIT[@]}" -C "$a" log -1 --format=%ct "$since")"
  commits="$("${GIT[@]}" -C "$a" rev-list --count "$tip" "^$since")"
  local objects
  objects="$("${GIT[@]}" -C "$a" count-objects -v | awk '/^in-pack/ {print $2}')"
  printf '%s\tinfo\t%s\t\t\t\t\t\tdefault branch %s, %s objects, since %s (%s commits behind)\n' "$repo" "$tip" "$branch" "$objects" "$since" "$commits"
  measure "$repo" today "full bundle (snapshot build)" "$a" "" -- "${GIT[@]}" -C "$a" bundle create -q "$a/full.bundle" "$seed" "$main"
  printf '%s\ttoday\tfull bundle size\t\t\t%s\t\t\t\n' "$repo" "$(wc -c < "$a/full.bundle" | tr -d ' ')"
  rm -f "$a/full.bundle"
  measure "$repo" today "delta bundle (Run)" "$a" "" -- "${GIT[@]}" -C "$a" bundle create -q "$a/delta.bundle" "$seed" "$main" "^$since"
  local delta_size
  delta_size="$(wc -c < "$a/delta.bundle" | tr -d ' ')"
  printf '%s\ttoday\tdelta bundle size\t\t\t%s\t\t\t\n' "$repo" "$delta_size"

  # --- cache: a bare repo that already holds `since` (copied locally from today's, not measured), then fetches ---
  local c="$base/cache"
  "${GIT[@]}" init --bare -q "$c"
  "${GIT[@]}" -C "$c" fetch -q --no-tags "file://$a" "$since:$main"
  rm -rf "$a"
  measure "$repo" cache "warm fetch, since behind" "$c" "$commits commits new" -- "${GIT[@]}" -C "$c" fetch --progress --no-tags "$url" "+$ref:$seed" "+$ref:$main"
  measure "$repo" cache "delta bundle" "$c" "" -- "${GIT[@]}" -C "$c" bundle create -q "$c/delta.bundle" "$seed" "$main" "^$since"
  printf '%s\tcache\tdelta bundle size\t\t\t%s\t\t\t%s\n' "$repo" "$(wc -c < "$c/delta.bundle" | tr -d ' ')" "today's is $delta_size"
  rm -f "$c/delta.bundle"
  measure "$repo" cache "warm fetch, nothing new" "$c" "" -- "${GIT[@]}" -C "$c" fetch --progress --no-tags "$url" "+$ref:$seed" "+$ref:$main"
  rm -rf "$c"

  # --- blobless: commits and trees for all history, blobs only on demand ---
  local b="$base/blobless"
  "${GIT[@]}" init --bare -q "$b"
  "${GIT[@]}" -C "$b" remote add origin "$url"
  measure "$repo" blobless "fetch --filter=blob:none" "$b" "" -- "${GIT[@]}" -C "$b" fetch --progress --no-tags --filter=blob:none origin "+$ref:$seed" "+$ref:$main"
  measure "$repo" blobless "delta bundle, no lazy fetch" "$b" "" -- env GIT_NO_LAZY_FETCH=1 "${GIT[@]}" -C "$b" bundle create -q "$b/delta.bundle" "$seed" "$main" "^$since"
  rm -f "$b/delta.bundle"
  measure "$repo" blobless "delta bundle, lazy fetch" "$b" "" -- "${GIT[@]}" -C "$b" bundle create -q "$b/delta.bundle" "$seed" "$main" "^$since"
  if [ -f "$b/delta.bundle" ]; then
    printf '%s\tblobless\tdelta bundle size\t\t\t%s\t\t\t%s\n' "$repo" "$(wc -c < "$b/delta.bundle" | tr -d ' ')" "today's is $delta_size"
  fi
  rm -rf "$b"

  # --- shallow: history back to since's date, deepened until the delta has no shallow boundary commit in it ---
  local s="$base/shallow" since_date
  since_date="$(python3 -I -c "import datetime; print(datetime.datetime.fromtimestamp($since_ct - 1, datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'))")"
  "${GIT[@]}" init --bare -q "$s"
  measure "$repo" shallow "fetch --shallow-since" "$s" "since $since_date" -- "${GIT[@]}" -C "$s" fetch --progress --no-tags --shallow-since="$since_date" "$url" "+$ref:$seed" "+$ref:$main"
  local rounds=0
  # Shallow boundary commits the delta would carry: their parents may be missing on the Runner, so the bundle is unsafe.
  unsafe() { [ -f "$s/shallow" ] || { echo 0; return; }; "${GIT[@]}" -C "$s" rev-list "$main" "^$since" 2>/dev/null | grep -c -F -x -f "$s/shallow" || true; }
  needs_deepen() { ! "${GIT[@]}" -C "$s" cat-file -e "$since^{commit}" 2>/dev/null || [ "$(unsafe)" -gt 0 ]; }
  while needs_deepen; do
    rounds=$((rounds + 1))
    [ "$rounds" -le 5 ] || break
    measure "$repo" shallow "deepen 50 (round $rounds)" "$s" "$(unsafe) boundary commits in the delta" -- "${GIT[@]}" -C "$s" fetch --progress --no-tags --deepen=50 "$url" "+$ref:$seed" "+$ref:$main"
  done
  measure "$repo" shallow "delta bundle" "$s" "after $rounds deepen rounds" -- "${GIT[@]}" -C "$s" bundle create -q "$s/delta.bundle" "$seed" "$main" "^$since"
  if [ -f "$s/delta.bundle" ]; then
    printf '%s\tshallow\tdelta bundle size\t\t\t%s\t\t\t%s\n' "$repo" "$(wc -c < "$s/delta.bundle" | tr -d ' ')" "today's is $delta_size"
  fi
  rm -rf "$base"
}

printf 'repo\tscenario\tstep\tseconds\tcpu_seconds\treceived_bytes\tdisk_kib\tpeak_rss_kib\tnote\n'
for repo in "$@"; do
  [[ "$repo" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || { echo "not owner/name: $repo" >&2; exit 2; }
  bench "$repo"
done
