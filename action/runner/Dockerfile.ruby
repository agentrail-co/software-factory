# Starter verifier (gates-only) runner image for Ruby repositories.
# Includes Ruby 3.4 (with Bundler), Python 3.13 (required by the verifier process wrapper),
# and git. Gems with native extensions need their build tools and -dev libraries added to the
# apt-get line below (for example `build-essential` and `libpq-dev` for the `pg` gem), plus
# the matching runtime libraries.
# Note: this image is for offline verification gates (`factory baseline`, `factory gate run`),
# not live agent runs (which also need the agent CLI; see `action/runner/Dockerfile.agent`).
#
# Build from your repository root using the image tag written into `.factory/runners/default.yaml`
# (typically `<repo>-factory-runner:latest`). Add a `.dockerignore` excluding `.git` and
# `vendor/bundle` so Docker does not upload them in the build context:
#   docker build -f action/runner/Dockerfile.ruby -t <repo>-factory-runner:latest .
FROM ruby:4.0-slim@sha256:a8dbaa17068941812c9eeee3cfccf8ee4e46ca862eb70edf12659bc261b49f57 AS ruby

FROM python:3.15-slim@sha256:0f67aa500f18586fe4e9bb124c4431661e28e5254fddab76027fc8b8fc751b8a
COPY --from=ruby /usr/local /usr/local
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates libyaml-0-2 && \
    rm -rf /var/lib/apt/lists/* && \
    mkdir -p /opt/bundle
ENV BUNDLE_PATH=/opt/bundle \
    BUNDLE_APP_CONFIG=/opt/bundle \
    BUNDLE_FROZEN=true \
    BUNDLE_SILENCE_ROOT_WARNING=1
# Pre-install gems outside the offline sandbox (uncomment for your repo; needs a committed
# Gemfile.lock). BUNDLE_FROZEN above makes the install fail rather than change the lockfile
# (the old `bundle install --frozen` flag is deprecated), and keeps `bundle exec` from
# trying to update it on the read-only root filesystem. The bind mount gives Bundler your
# Gemfile without copying your source into the image:
# RUN --mount=type=bind,source=.,target=/src \
#     cd /src && bundle install && chmod -R a+rX /opt/bundle
# Then run gates offline, e.g. `bundle exec rake test`. Gems live under /opt (world-readable)
# and writable state under /tmp, so the image works as uid 65534 with a read-only root
# filesystem.
ENV HOME=/tmp
USER 65534:65534
