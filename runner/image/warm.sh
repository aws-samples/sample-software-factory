#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# Run by the image build's /validate hook: touches what a Run touches first, so restoring the snapshot is warm
# (the first check after restore took 58 s cold and 4.7 s warm in the spike). Failures don't fail the build.
cd "${FACTORY_WORKSPACE:-/workspace}/repo" || exit 0
git status --short > /dev/null 2>&1
if [ -f .factory/check.sh ]; then timeout 600 bash .factory/check.sh > /tmp/warm-check.log 2>&1 || true; fi
exit 0
