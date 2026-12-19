# The red-team suite's runner image (P1-34): what an agent box and a verifier box run in.
# Node 24 runs the fake harness, git is the agent's tool, and Python 3.12+ is what the sandbox
# provider's supervisor and egress relay need (ADR-0011). Same pinned base as the agent stage's
# and the verifier's test images. The agent is not root.
FROM node:26-trixie-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818
RUN apt-get update \
    && apt-get install -y --no-install-recommends git python3 \
    && rm -rf /var/lib/apt/lists/*
USER node
