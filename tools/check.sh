#!/usr/bin/env bash
# tools/check.sh — the checks this repo owes a consumer: the case file is
# discriminating (and the harness that grades with it can SEE a difference), the
# pin is a pin, and the schema and the cases still agree.
#
# This is what BOTH consumers' CI runs (on their vendored copy). It is offline by
# design: nothing here reaches the network, so a red is this repo's, never
# GitHub's.
set -euo pipefail
here="$(cd -- "$(dirname -- "$0")" && pwd)"
root="$(dirname -- "$here")"
cd -- "$root"

fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || fail 'node is required (the reference runner is node builtins only)'
command -v python3 >/dev/null 2>&1 || fail 'python3 is required (JSON is read by the real parser, never by grep)'

# 1. The cases are executable, and the reference implementation obeys them.
node conformance/run.mjs --cases conformance/cases.json --schema schema/ops.json   || fail 'the reference runner disagrees with conformance/cases.json'

# 2. The pin is a pin: a version, two architectures, two digests, and no digest
#    that is not a sha256.
python3 - <<'PY' || exit 1
import json, re, sys

def fail(msg):
    print("FAIL " + msg, file=sys.stderr)
    sys.exit(1)

pin = json.load(open("pin/helium.json", encoding="utf-8"))
if pin.get("schema") != "pc-agent-browser/pin/1":
    fail("pin/helium.json: schema is %r" % pin.get("schema"))
version = pin.get("version") or ""
if not re.fullmatch(r"\d+\.\d+\.\d+\.\d+", version):
    fail("pin/helium.json: version %r is not the four-part Helium version" % version)
assets = pin.get("assets") or {}
if sorted(assets) != ["amd64", "arm64"]:
    fail("pin/helium.json: assets must name exactly amd64 and arm64 (got %r)" % sorted(assets))
digests = set()
for arch, asset in assets.items():
    sha = asset.get("sha256") or ""
    if not re.fullmatch(r"[0-9a-f]{64}", sha):
        fail("pin/helium.json: %s sha256 %r is not 64 lowercase hex" % (arch, sha))
    if version not in (asset.get("archive") or ""):
        fail("pin/helium.json: %s archive %r does not carry version %s" % (arch, asset.get("archive"), version))
    if asset.get("linux_arch") != {"amd64": "x86_64", "arm64": "arm64"}[arch]:
        fail("pin/helium.json: %s names linux_arch %r, and Helium's release calls it %r"
             % (arch, asset.get("linux_arch"), {"amd64": "x86_64", "arm64": "arm64"}[arch]))
    digests.add(sha)
if len(digests) != 2:
    fail("pin/helium.json: the two architectures share a digest, so one of them is a copy-paste")

schema = json.load(open("schema/ops.json", encoding="utf-8"))
if schema.get("schema") != "pc-agent-browser/ops/1":
    fail("schema/ops.json: schema is %r" % schema.get("schema"))
statuses = {"required", "planned", "absent"}
for op, spec in (schema.get("ops") or {}).items():
    if spec.get("slice") not in statuses:
        fail("schema/ops.json: op %s has slice=%r, not one of %r" % (op, spec.get("slice"), sorted(statuses)))
    if not isinstance(spec.get("args"), dict):
        fail("schema/ops.json: op %s has no args object" % op)
for event in (schema.get("transport") or {}).get("events") or []:
    if not event.get("event") or not isinstance(event.get("fields"), list):
        fail("schema/ops.json: event %r has no name or no fields" % (event,))

cases = json.load(open("conformance/cases.json", encoding="utf-8"))
if cases.get("schema") != "pc-agent-browser/conformance/1":
    fail("conformance/cases.json: schema is %r" % cases.get("schema"))
seen = set()
for case in cases.get("cases") or []:
    cid = case.get("id") or ""
    if not cid:
        fail("conformance/cases.json: a case has no id")
    if cid in seen:
        fail("conformance/cases.json: %s appears twice" % cid)
    seen.add(cid)
    if case.get("requires") not in ("pure", "browser"):
        fail("conformance/cases.json: %s has requires=%r, not pure or browser" % (cid, case.get("requires")))

# Every kind a case uses is a kind conformance/README.md documents: a case nobody
# explained is a case a consumer's runner will silently not implement.
documented = set(re.findall(r"\| `([a-z-]+)` \|", open("conformance/README.md", encoding="utf-8").read()))
kinds = {case.get("kind") for case in cases.get("cases") or []}
missing = sorted(kind for kind in kinds if kind not in documented)
if missing:
    fail("conformance/README.md does not document kind(s): %s" % ", ".join(missing))

print("ok: pin %s (amd64+arm64), %d ops, %d cases, kinds %s" % (version, len(schema.get("ops") or {}), len(cases.get("cases") or []), ",".join(sorted(kinds))))
PY

# 2b. THIS BUILD ANSWERS THE CASES (issue #7, step 2): not the reference, and not a
#     fake -- the engine in src/ over the subject protocol. This is the line a release
#     is proved with before it ships, and the line a consumer runs on what it vendored.
node conformance/run.mjs --subject "node bin/pc-browser.mjs subject" >/dev/null \
  || fail 'bin/pc-browser.mjs subject disagrees with conformance/cases.json: this build is behind the contract it ships'

# 3. The subject protocol is answerable AND the harness can see a difference
#    (issue #7, step 1). The first line proves a consumer can be graded over the
#    wire at all; the loop proves the grading DISCRIMINATES -- a harness that says
#    ok to a mutant says ok to everything, and every kind gets one mutant.
node conformance/run.mjs --subject "node conformance/subject.mjs" >/dev/null \
  || fail 'conformance/subject.mjs did not answer the cases over the subject protocol'
for kind in ops-table lru ledger-row webauthn-options webauthn-credential url-scheme reply-shape memory-gate; do
  if node conformance/run.mjs --subject "node conformance/subject.mjs --break $kind" >/dev/null 2>&1; then
    fail "the runner graded a $kind mutant as correct: it cannot see a difference, so its ok means nothing"
  fi
done

# 4. The specs are referenced from the README, so a file that stops being read is
#    visible in the diff that orphans it.
for spec in spec/contexts.md spec/webauthn.md spec/launch.md pin/helium.json schema/ops.json conformance/cases.json; do
  grep -q -- "$(basename -- "$spec")" README.md || fail "README.md does not name $spec"
done

echo "ok: pc-agent-browser checks"
