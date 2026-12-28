# The factory-ci verifier image (examples/runners/factory-ci.yaml): Bun 1.4.5 and Node 24 on the
# verifier's Python 3.13 base (the sandbox's process wrapper needs Python 3.12+), with this
# workspace's dependencies installed at build time. The verifier sandbox has no network, so
# packages are fetched here, outside it, from the lockfile in the build context.
#
#   docker build -f action/runner/Dockerfile -t agentrail-factory-ci:bun1.4.5-node24 .
#
# Build it from the base revision's checkout. Only package manifests and bun.lock are read from
# the context; the sandbox gets the sources from the verifier's own checkout. Every base image is
# pinned by its multi-platform index digest (amd64 and arm64).
FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS bun
FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS node

FROM python:3.15-slim@sha256:0f67aa500f18586fe4e9bb124c4431661e28e5254fddab76027fc8b8fc751b8a
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN apt-get update && apt-get install -y --no-install-recommends git && \
    rm -rf /var/lib/apt/lists/*
RUN ln -s /usr/local/bin/bun /usr/local/bin/bunx && mkdir -p /opt/factory-ci
WORKDIR /opt/factory-ci
# Every package.json (root and workspaces) and bun.lock, then a frozen install with no scripts.
RUN --mount=type=bind,source=.,target=/context \
    cd /context && \
    find . -name package.json -not -path '*/node_modules/*' -not -path './.git/*' -print > /tmp/manifests && \
    echo ./bun.lock >> /tmp/manifests && \
    tar -cf - -T /tmp/manifests | tar -xf - -C /opt/factory-ci && \
    cd /opt/factory-ci && \
    HOME=/tmp bun install --frozen-lockfile --ignore-scripts && \
    rm -rf /tmp/manifests /tmp/.bun
ENV HOME=/tmp
USER 65534:65534
