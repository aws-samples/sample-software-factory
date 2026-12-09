#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# Sets branch protection on a Target repo's `main` so GitHub, as well as the factory's core, refuses any update of
# `main` to a commit that hasn't passed the independent check (ADR-0019).
#
# Prepared for one Target repo and NOT applied. Applying it changes how the live factory merges, so a
# human runs it, after the workflow (independent-check.yml) is on `main` and the registry entry names the check.
#
#   scripts/independent-check/protect-main.sh owner/name             # prints what it would set; writes nothing
#   scripts/independent-check/protect-main.sh owner/name --apply     # sets it
#
# Set FACTORY_APP_ID to the factory's GitHub App ID to also require `factory/verify` from that App (ADR-0004). Leave it
# unset if people merge PRs the factory never verified, such as their own: GitHub would block those too.
#
# What it sets:
# - The required check `independent-check`, only from GitHub Actions (App ID 15368), so neither the factory's App nor
#   anything else can satisfy it with a check run of the same name.
# - No required PR reviews, and no "up to date" rule: the factory moves `main` with a fast-forward of the ref, not a PR
#   merge, and its merge lane already tests each PR on today's `main`.
# - No force pushes and no deletion of `main`. Admins aren't held to it, so the owner can still repair `main`.
#
# The PUT replaces the branch's whole protection, so the script shows the current protection first. GitHub refuses
# branch protection on a private repo owned by a free personal account (HTTP 403); there the core's gate is the only
# one (ADR-0004).
set -euo pipefail

REPO="${1:?usage: protect-main.sh owner/name [--apply]}"
APPLY="${2:-}"
GITHUB_ACTIONS_APP_ID=15368

if ! [[ "$REPO" =~ ^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$ ]]; then
  echo "usage: $0 [owner/name] [--apply]" >&2
  exit 2
fi
if [[ -n "${FACTORY_APP_ID:-}" ]] && ! [[ "$FACTORY_APP_ID" =~ ^[0-9]+$ ]]; then
  echo "FACTORY_APP_ID must be the App's numeric ID" >&2
  exit 2
fi

checks="{\"context\":\"independent-check\",\"app_id\":${GITHUB_ACTIONS_APP_ID}}"
if [[ -n "${FACTORY_APP_ID:-}" ]]; then
  checks="${checks},{\"context\":\"factory/verify\",\"app_id\":${FACTORY_APP_ID}}"
fi

body=$(cat <<JSON
{
  "required_status_checks": { "strict": false, "checks": [${checks}] },
  "enforce_admins": false,
  "required_pull_request_reviews": null,
  "restrictions": null,
  "allow_force_pushes": false,
  "allow_deletions": false
}
JSON
)

echo "Current protection of ${REPO} main (404: none):"
gh api "repos/${REPO}/branches/main/protection" || true
echo
echo "Protection to set:"
echo "$body"

if [[ "$APPLY" != "--apply" ]]; then
  echo
  echo "Dry run: nothing was written. Pass --apply to set it."
  exit 0
fi

echo "$body" | gh api --method PUT "repos/${REPO}/branches/main/protection" --input -
echo "Set. GitHub now refuses any update of ${REPO} main to a commit without a passing independent-check from GitHub Actions."
