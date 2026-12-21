# The red-team suite's runner image (P1-34): what an agent box and a verifier box run in.
# Node 24 runs the fake harness, git is the agent's tool, and Python 3.12+ is what the sandbox
# provider's supervisor and egress relay need (ADR-0011). Same pinned base as the agent stage's
# and the verifier's test images. The agent is not root.
FROM node:25-trixie-slim@sha256:aabbe39553d15ede8a97cc60c9e1a97034ff772afcf696ea42b94e7f5f2ec71b
RUN apt-get update \
    && apt-get install -y --no-install-recommends git python3 \
    && rm -rf /var/lib/apt/lists/*
USER node
