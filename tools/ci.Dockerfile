# syntax=docker/dockerfile:1
# ci.Dockerfile -- the container this repo's gate runs in.
#
# The platform's one CI runner re-execs itself inside this image. It is only the container runtime, never
# a second CI implementation. Nothing of this repository is copied in: the runner mounts a committed
# snapshot read-only, and every phase runs --network none.
#
# Node is the version the consumer's image ships, by index digest, so the checks run on the node that
# runs the artifact. The checks need git, node and python3; the runner itself needs bash, git, jq and python3.
FROM node:22.23.3-bookworm-slim@sha256:3ed98443660ff48413b5af19ecefce3b9d50845a901a43420d47cc63a9fddbe9 AS ci

RUN printf '#!/bin/sh\nexit 101\n' > /usr/sbin/policy-rc.d \
 && chmod 0755 /usr/sbin/policy-rc.d \
 && apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git jq python3 \
 && rm -rf /var/lib/apt/lists/*

# Sanity: a missing tool fails the build, not a job.
RUN node --version | grep -qx v22.23.3 && git --version >/dev/null && jq --version >/dev/null && python3 --version >/dev/null
