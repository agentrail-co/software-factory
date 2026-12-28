# The agent stage's Docker test image: Node 24 for the fake harness, git, and the Python 3.12+
# the sandbox provider's supervisor needs. Same pinned base as the verifier's test image.
FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
RUN apt-get update \
    && apt-get install -y --no-install-recommends git python3 \
    && rm -rf /var/lib/apt/lists/*
USER node
