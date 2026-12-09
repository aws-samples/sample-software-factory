#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# Runs the Task's agent: Claude Code on Bedrock, prompted on stdin (#13). Its AWS credentials are the MicroVM execution
# role's (from IMDS), which can invoke only this Task's inference profiles. No GitHub credential exists in the VM.
#   MODEL_ARN   the Task's application inference profile for the Run's model
#   MAX_TURNS   the Run's turn limit
#   MAIN_SHA    the base branch's tip as seeded (refs/remotes/origin/main); repo guidance is read from it
#   AWS_REGION  the profile's region
#
# The branch under work can't steer its own Run: Claude Code starts in bare mode (no CLAUDE.md discovery, hooks, skills,
# subagents or MCP servers from the checkout) and reads only user settings, and the repo's guidance (CLAUDE.md,
# AGENTS.md) is appended to its system prompt from MAIN_SHA, a commit the factory recorded outside the Runner.
set -euo pipefail
ws="${FACTORY_WORKSPACE:-/workspace}"
cd "$ws/repo"
[[ "${MAIN_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || { echo "not a commit SHA: ${MAIN_SHA:-}" >&2; exit 2; }
git cat-file -e "$MAIN_SHA^{commit}" 2> /dev/null || { echo "the seed doesn't hold $MAIN_SHA" >&2; exit 2; }
[[ "${MAX_TURNS:-}" =~ ^[1-9][0-9]*$ ]] || { echo "no turn limit" >&2; exit 2; }
[ -n "${MODEL_ARN:-}" ] || { echo "no inference profile" >&2; exit 2; }

# Bedrock, through the Task's profile only: every model alias Claude Code might reach for resolves to it.
export CLAUDE_CODE_USE_BEDROCK=1 AWS_REGION="${AWS_REGION:-us-west-2}"
export ANTHROPIC_MODEL="$MODEL_ARN" ANTHROPIC_DEFAULT_OPUS_MODEL="$MODEL_ARN" ANTHROPIC_DEFAULT_SONNET_MODEL="$MODEL_ARN" \
  ANTHROPIC_DEFAULT_HAIKU_MODEL="$MODEL_ARN" CLAUDE_CODE_SUBAGENT_MODEL="$MODEL_ARN"
# No traffic beyond Bedrock (the egress firewall would drop it anyway), and no CLAUDE.md from the checkout.
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1 DISABLE_AUTOUPDATER=1 \
  CLAUDE_CODE_DISABLE_CLAUDE_MDS=1

git config user.name "software-factory agent"
git config user.email "agent@software-factory.invalid"

# The repo's guidance, from the base branch as seeded. Outside the checkout, so nothing in it can be mistaken for it.
guidance="$ws/guidance.md"
{
  echo "# Repository guidance"
  echo
  echo "Read from the base branch at commit $MAIN_SHA, not from the branch you are working on. Follow it."
  for f in CLAUDE.md AGENTS.md; do
    if git cat-file -e "$MAIN_SHA:$f" 2> /dev/null; then
      printf '\n## %s\n\n' "$f"
      git show "$MAIN_SHA:$f" | head -c 100000
      echo
    fi
  done
} > "$guidance"

result="$ws/out/claude.json"
status=0
claude -p --bare --setting-sources user --strict-mcp-config \
  --append-system-prompt-file "$guidance" \
  --max-turns "$MAX_TURNS" --dangerously-skip-permissions --output-format json > "$result" || status=$?

# The agent's own verdict on itself decides nothing beyond failing the Run: the factory judges the work from outside.
subtype="$(jq -r '.subtype // empty' "$result" 2> /dev/null || true)"
is_error="$(jq -r '.is_error // false' "$result" 2> /dev/null || echo true)"
if [ "$subtype" = "error_max_turns" ]; then
  echo "Claude Code hit the Run's turn limit ($MAX_TURNS turns)" >&2
  exit 4
fi
if [ "$status" -ne 0 ] || [ "$is_error" != "false" ]; then
  echo "Claude Code failed (exit $status, ${subtype:-no result})" >&2
  exit $((status == 0 ? 1 : status))
fi
echo "agent done (${subtype:-success})"
