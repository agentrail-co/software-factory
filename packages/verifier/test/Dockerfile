FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS node
FROM python:3.15-slim@sha256:0f67aa500f18586fe4e9bb124c4431661e28e5254fddab76027fc8b8fc751b8a
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN /usr/local/bin/node /usr/local/lib/node_modules/npm/bin/npm-cli.js install --prefix /opt/verifier --ignore-scripts vitest@4.1.0 && \
    pip install --no-cache-dir pytest==8.4.2
ENV PATH="/opt/verifier/node_modules/.bin:${PATH}"
USER 65534:65534
