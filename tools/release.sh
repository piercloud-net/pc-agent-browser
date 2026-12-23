#!/usr/bin/env bash
# tools/release.sh — the artifact a tag points at, and the sums that name it.
#
# What ships in a release, and what a consumer may pin:
#
#   dist/driver.mjs        the engine, ONE file, plain ESM, node builtins only (tools/bundle.mjs)
#   conformance/cases.json the cases both sides run
#   schema/ops.json        the wire
#   pin/helium.json        the browser pin
#   pin/xvfb.json          the screen's pin (the X server a consumer's tree carries, spec/launch.md)
#   SHA256SUMS             the sha256 of the four above, in this order
#
# It is NOT signed, and that is a decision with a reason (2026-12-23): the platform's
# signer is pc-mint, and pc-mint signs pc-tenant's release MANIFEST under a key that is
# born inside its guest — it verifies against an initrd gate and image/trust/release.pub.pem,
# which is a different object from a browser archive, and it is reachable only from the
# cut host. Rather than invent a second signing story here, a consumer pins this release
# the way pc-tenant already pins every other archive it carries: the tag, the commit, and
# the sha256 of the bytes (.pc-archive-sha256). When pc-mint grows an archive verb, this
# is the one place that changes.
#
# Deterministic: the bundle is byte-stable for a given tree, so anyone with the tag can
# re-derive SHA256SUMS and compare.
set -euo pipefail
here="$(cd -- "$(dirname -- "$0")" && pwd)"
root="$(dirname -- "$here")"
cd -- "$root"

fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }

printf '== the checks\n' >&2
tools/check.sh >/dev/null || fail 'tools/check.sh is red: nothing is published from a red tree'

printf '== the bundle\n' >&2
node tools/bundle.mjs
node --check dist/driver.mjs || fail 'the bundle does not parse'

printf '== the bundle as a subject (the cases, against the artifact itself)\n' >&2
node conformance/run.mjs --subject "node dist/driver.mjs subject" >/dev/null || fail 'the artifact disagrees with the cases'

printf '== SHA256SUMS\n' >&2
sha256sum dist/driver.mjs conformance/cases.json schema/ops.json pin/helium.json pin/xvfb.json > SHA256SUMS
sha256sum -c SHA256SUMS >/dev/null || fail 'SHA256SUMS does not check out'

version="$(node -p 'require("./package.json").version')"
printf 'ok: pc-browser %s — dist/driver.mjs (%s bytes)\n' "$version" "$(stat -c %s dist/driver.mjs)"
cat SHA256SUMS
