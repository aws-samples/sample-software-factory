# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# One image for the factory's Lambdas (the core and the runner). The core needs the git binary, and carries the
# Runner snapshot's files (runner/image) for its snapshot builds.
# Built by `cdk deploy` (the human's machine needs Docker). Pin these base images by digest before production use.
FROM public.ecr.aws/docker/library/node:22-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src ./src
RUN npx esbuild src/lambda/core-handler.ts src/lambda/runner-handler.ts \
      --bundle --platform=node --target=node22 --format=esm --outdir=dist --out-extension:.js=.mjs \
      --banner:js="import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"

FROM public.ecr.aws/lambda/nodejs:22
RUN dnf install -y git-core && dnf clean all
COPY --from=build /src/dist/ ${LAMBDA_TASK_ROOT}/
COPY runner/image/ ${LAMBDA_TASK_ROOT}/runner-image/
# Lambda runs the function as its own non-root user whatever this says; this only keeps a local `docker run` off root.
USER nobody
CMD ["core-handler.handler"]
