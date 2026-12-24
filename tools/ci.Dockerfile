# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# ci.Dockerfile -- the container this repo's gate runs in.
#
# The platform's one CI runner re-execs itself inside this image. It is only the container runtime, never
# a second CI implementation. Nothing of this repository is copied in: the runner mounts a committed
# snapshot read-only, and every phase runs --network none.
#
# Node is the version the consumer's image ships, by index digest, so the checks run on the node that
# runs the artifact. The checks need git, node and python3; the runner itself needs bash, git, jq and python3.
FROM node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS ci

RUN printf '#!/bin/sh\nexit 101\n' > /usr/sbin/policy-rc.d \
 && chmod 0755 /usr/sbin/policy-rc.d \
 && apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git jq python3 \
 && rm -rf /var/lib/apt/lists/*

# Sanity: a missing tool fails the build, not a job.
RUN node --version | grep -qx v22.23.3 && git --version >/dev/null && jq --version >/dev/null && python3 --version >/dev/null
