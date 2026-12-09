#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# Brings the snapshot's checkout to the Run's starting point, from the Run's seed alone: no remote, no credential.
# The seed is a git bundle the factory fetched outside the Runner (a delta against the snapshot's commit, or empty when
# the snapshot already holds everything), fetched here through a short-lived presigned S3 GET URL.
#   SEED_URL   presigned GET for the seed bundle (optional: no seed when the snapshot already holds both tips)
#   BASE_SHA   the commit the Run starts from: the branch tip, or main's tip for a new branch
#   MAIN_SHA   main's tip at the Run's start; it becomes refs/remotes/origin/main, so rework can merge main in
#   BRANCH     the Ticket's branch, agent/<ticket>
#   CHECKOUT   the commit to check out (the PR head for Verify and review, else BASE_SHA)
set -euo pipefail
cd "${FACTORY_WORKSPACE:-/workspace}/repo"
sha='^[0-9a-f]{40}$'
for v in "$BASE_SHA" "$MAIN_SHA" "$CHECKOUT"; do [[ "$v" =~ $sha ]] || { echo "not a commit SHA: $v" >&2; exit 2; }; done
[[ "$BRANCH" =~ ^[A-Za-z0-9._/-]+$ && "$BRANCH" != *..* ]] || { echo "invalid branch $BRANCH" >&2; exit 2; }

if [ -n "${SEED_URL:-}" ]; then
  seed="$(mktemp)"
  curl -fsS --retry 3 --max-time 300 -o "$seed" "$SEED_URL"
  # Objects only: the refs are set below from the SHAs the factory recorded, never from what the bundle says.
  if [ -s "$seed" ]; then git bundle unbundle "$seed" > /dev/null; fi
  rm -f "$seed"
fi
for v in "$BASE_SHA" "$MAIN_SHA" "$CHECKOUT"; do git cat-file -e "$v^{commit}" || { echo "the seed doesn't hold $v" >&2; exit 3; }; done
git update-ref refs/remotes/origin/main "$MAIN_SHA"
git checkout -q -f -B "$BRANCH" "$CHECKOUT"
git clean -q -f -d
mkdir -p "${FACTORY_WORKSPACE:-/workspace}/out"
echo "prepared $BRANCH at $CHECKOUT (main $MAIN_SHA)"
