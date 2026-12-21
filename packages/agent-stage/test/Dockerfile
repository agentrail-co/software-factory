# The agent stage's Docker test image: Node 24 for the fake harness, git, and the Python 3.12+
# the sandbox provider's supervisor needs. Same pinned base as the verifier's test image.
FROM node:25-trixie-slim@sha256:aabbe39553d15ede8a97cc60c9e1a97034ff772afcf696ea42b94e7f5f2ec71b
RUN apt-get update \
    && apt-get install -y --no-install-recommends git python3 \
    && rm -rf /var/lib/apt/lists/*
USER node
