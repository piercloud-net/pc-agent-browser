#!/usr/bin/env bash
# tools/ci-jobs.sh -- the CI JOB DEFINITIONS of this repository: the job lists and the job bodies. Nothing else.
#
# This file belongs to the TREE UNDER TEST. The platform's one CI runner
# SOURCES it from the candidate's tree. It must only declare and define: at the gate its lists are read
# from its TEXT, so every list is a column-0 literal, with no expansion and no top-level code.
#
#   ALL_JOBS            every job, in order. The gate's floor is main's list: a head may ADD a job, never
#                       drop one.
#   REQUIRED_JOBS       the ruleset contexts (docs/verification.md's required-contexts: block).
#   job_<name>()        one body per name.
#
# The runner gives a body repo_root (also its working directory), LOG_DIR and its readonly helpers. Every
# body runs in its own set -e subshell.
#
# WHAT THIS MEASURES: tools/check.sh (the cases, the pins, the schema, the names that must stay out of a
# public tree), and that the published artifact is the one these sources give. It starts no browser: the
# cases that need one are the consumer's to run.

# shellcheck shell=bash
# shellcheck disable=SC2034 # the lists are read by the runner.
PC_CI_JOBS_FORMAT=1

ALL_JOBS=(check bundle)
PARKED_JOBS=()
REQUIRED_JOBS=()
SKIPPABLE_JOBS=()
GATE_EXPLICIT_JOBS=()
NATIVE_ONLY_JOB=""
CONTAINER_DOCKER_JOB=""
CONTAINER_NETNS_JOBS=()
CONTAINER_UNPRIV_JOBS=()

job_check() {
  tools/check.sh
}

# tools/release.sh writes dist/ and SHA256SUMS; this job writes nothing and compares.
job_bundle() {
  local out
  out="$(mktemp -d)" || { echo "FAIL: no scratch folder"; return 1; }
  node tools/bundle.mjs --quiet --out "$out/driver.mjs" || { echo "FAIL: tools/bundle.mjs"; return 1; }
  cmp "$out/driver.mjs" dist/driver.mjs ||
    { echo "FAIL: dist/driver.mjs is not what src/ gives; run tools/release.sh"; return 1; }
  node --check dist/driver.mjs || { echo "FAIL: dist/driver.mjs does not parse"; return 1; }
  node conformance/run.mjs --subject "node dist/driver.mjs subject" >/dev/null ||
    { echo "FAIL: dist/driver.mjs disagrees with the cases"; return 1; }
  sha256sum -c SHA256SUMS || { echo "FAIL: SHA256SUMS; run tools/release.sh"; return 1; }
  rm -rf -- "$out"
}
