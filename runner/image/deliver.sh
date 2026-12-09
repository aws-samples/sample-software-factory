#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# Hands the Run's commits back as a git bundle, uploaded through a presigned S3 PUT URL for exactly one key, generated
# by the factory outside the Runner (the execution role has no S3 write). The bundle holds the commits since BASE_SHA
# and MAIN_SHA, which the factory fetches from GitHub as prerequisites when it pushes.
#   BUNDLE_URL  presigned PUT for the Run's commits.bundle
#   BASE_SHA    the commit the Run started from; the branch must only move forward from it
#   MAIN_SHA    main's tip at the Run's start
set -euo pipefail
cd "${FACTORY_WORKSPACE:-/workspace}/repo"
head="$(git rev-parse HEAD)"
[ "$head" != "$BASE_SHA" ] || { echo "the Run made no commits" >&2; exit 2; }
git merge-base --is-ancestor "$BASE_SHA" "$head" || { echo "the branch's history was rewritten: $head doesn't contain $BASE_SHA" >&2; exit 3; }
git update-ref refs/heads/factory-run "$head"
out="$(mktemp)"
git bundle create -q "$out" refs/heads/factory-run "^$BASE_SHA" "^$MAIN_SHA"
curl -fsS --retry 3 --max-time 300 -X PUT --upload-file "$out" "$BUNDLE_URL"
rm -f "$out"
echo "delivered $head"
