# The agent stage's Docker test image: Node 24 for the fake harness, git, and the Python 3.12+
# the sandbox provider's supervisor needs. Same pinned base as the verifier's test image.
FROM node:26-trixie-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818
RUN apt-get update \
    && apt-get install -y --no-install-recommends git python3 \
    && rm -rf /var/lib/apt/lists/*
USER node
