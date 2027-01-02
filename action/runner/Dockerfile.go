# Starter verifier (gates-only) runner image for Go repositories.
# Includes Go 1.27.4, Python 3.13 (required by the verifier process wrapper), and git.
# Note: this image is for offline verification gates (`factory baseline`, `factory gate run`),
# not live agent runs (which also need the agent CLI; see `action/runner/Dockerfile.agent`).
# gcc is not installed, so cgo is disabled and `go test -race` will not run unless you add gcc.
#
# Build from your repository root using the image tag written into `.factory/runners/default.yaml`
# (typically `<repo>-factory-runner:latest`). Add a `.dockerignore` excluding `.git`:
#   docker build -f action/runner/Dockerfile.go -t <repo>-factory-runner:latest .
FROM golang:1.27.5-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e AS go

FROM python:3.15-slim@sha256:0f67aa500f18586fe4e9bb124c4431661e28e5254fddab76027fc8b8fc751b8a
COPY --from=go /usr/local/go /usr/local/go
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && \
    rm -rf /var/lib/apt/lists/* && \
    mkdir -p /opt/gomodcache
ENV PATH="/usr/local/go/bin:${PATH}" \
    GOMODCACHE=/opt/gomodcache \
    GOTOOLCHAIN=local
# Pre-warm the Go module cache outside the offline sandbox (uncomment for your repo):
# COPY go.mod go.sum ./
# RUN go mod download && chmod -R a+rX /opt/gomodcache
ENV HOME=/tmp \
    GOPATH=/tmp/go \
    GOCACHE=/tmp/go-build \
    GOFLAGS=-mod=readonly \
    GOPROXY=off
USER 65534:65534
