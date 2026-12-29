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

# 2c. THE SCREEN'S PIN (2026-12-23). The engine's default shape runs the browser headed on an
# X server the consumer's tree carries (spec/launch.md), and a dependency nobody pinned is the
# thing this repo exists not to have: the same shape as the Helium pin, for the same reason.
screen = json.load(open("pin/xvfb.json", encoding="utf-8"))
if screen.get("schema") != "pc-agent-browser/screen/1":
    fail("pin/xvfb.json: schema is %r" % screen.get("schema"))
sversion = screen.get("version") or ""
if not re.fullmatch(r"(\d+:)?\d+\.\d+\.\d+-[0-9A-Za-z.+~-]+", sversion):
    fail("pin/xvfb.json: version %r is not a Debian version" % sversion)
spool = screen.get("pool") or ""
if not re.fullmatch(r"pool/[a-z]+/[a-z0-9]/[a-z0-9][a-z0-9+.-]*", spool):
    fail("pin/xvfb.json: pool %r is not a pool path" % spool)
sassets = screen.get("assets") or {}
if sorted(sassets) != ["amd64", "arm64"]:
    fail("pin/xvfb.json: assets must name exactly amd64 and arm64 (got %r)" % sorted(sassets))
sdigests = set()
arch_of = {"amd64": "_amd64.deb", "arm64": "_arm64.deb"}
for arch, asset in sassets.items():
    deb = asset.get("deb") or ""
    if not deb.startswith("xvfb_") or not deb.endswith(arch_of[arch]):
        fail("pin/xvfb.json: %s deb %r is not xvfb's for %s" % (arch, deb, arch))
    if sversion.split(":", 1)[-1] not in deb:
        fail("pin/xvfb.json: %s deb %r does not carry version %s" % (arch, deb, sversion))
    sha = asset.get("sha256") or ""
    if not re.fullmatch(r"[0-9a-f]{64}", sha):
        fail("pin/xvfb.json: %s sha256 %r is not 64 lowercase hex" % (arch, sha))
    sdigests.add(sha)
if len(sdigests) != 2:
    fail("pin/xvfb.json: the two architectures share a digest, so one of them is a copy-paste")

print("ok: pin %s (amd64+arm64), %d ops, %d cases, kinds %s" % (version, len(schema.get("ops") or {}), len(cases.get("cases") or []), ",".join(sorted(kinds))))
PY

# 2b. THIS BUILD ANSWERS THE CASES (issue #7, step 2): not the reference, and not a
#     fake -- the engine in src/ over the subject protocol. This is the line a release
#     is proved with before it ships, and the line a consumer runs on what it vendored.
node conformance/run.mjs --subject "node bin/pc-browser.mjs subject" >/dev/null \
  || fail 'bin/pc-browser.mjs subject disagrees with conformance/cases.json: this build is behind the contract it ships'

# 2d. Files a page hands over, against the events a browser sends.
node --no-warnings tools/downloads-check.mjs >/dev/null || fail 'tools/downloads-check.mjs is red: src/downloads.ts keeps a promise less'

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
for spec in spec/contexts.md spec/webauthn.md spec/launch.md pin/helium.json pin/xvfb.json schema/ops.json conformance/cases.json; do
  grep -q -- "$(basename -- "$spec")" README.md || fail "README.md does not name $spec"
done

# 5. The tree is public, so nothing private may be in it. This repo is published, and its
#    tree used to name one machine's home and scratch roots, a family of private
#    repositories and a console account; the history keeps that, and this is what keeps it
#    out of the tree. Every tracked file is read -- dist/ included, because a generated file
#    is still published bytes -- and a vendored copy, with no .git to ask, is read whole. A
#    red line under dist/ is a bundle older than src/ (tools/bundle.mjs): the artifact is
#    what a consumer ships, so it is rebundled, never exempted.
#    The deny list is written in fragments and as classes: this file is public too, and a
#    list that spells the names it denies is the same leak one file over.
list_tree() {
  if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    git ls-files
  else
    find . -type f -not -path './.git/*' | sed 's|^\./||'
  fi
}
# Paths, host names, and the two private names that are not pc-*: an absolute home, a
# scratch root, a HOST under a name this repo may otherwise say (the bare word, and the
# org's hyphenated one, are ours), a person's own org and its notes repository.
private_re="$(printf '%s' '/ho''me/[a-z][a-z0-9_.-]*/|/da''ta/tmp|\.pier''cloud\.net|ca''d0p|Gol''dmine')"
# The classes that HAVE a public side are tokens held against an allow list instead, because
# a grep has no lookahead: the pc-* words this tree still needs (the product's own, this
# file's scratch folder, the shared folder, the page marker) and the console accounts,
# which are the made-up ones and the cases' one-letter placeholders.
token_re='pc-[a-z0-9][a-z0-9-]*|console:[a-z0-9][a-z0-9._<>-]*'
allowed=' pc-agent-browser pc-agent-browser-parity pc-browser pc-browser-helium pc-browser-share pc-ref console:alice console:bob '
public_word() {
  case " $allowed " in *" $1 "*) return 0 ;; esac
  [[ "$1" =~ ^console:[a-z]$ ]] && return 0
  return 1
}
# <file>:<line>:<what> for every hit that is not allowed, and nothing when the tree is clean.
private_hits() { # $@ = the files to read
  grep -InHEio -- "$private_re" "$@" || true
  { grep -onHE -- "$token_re" "$@" || true; } | while IFS= read -r hit; do
    # file:line:what -- and the what may hold a colon of its own ("console:<account>"), so
    # the prefix comes off one field at a time, never with a greedy ##*:.
    word="${hit#*:}"
    public_word "${word#*:}" || printf '%s\n' "$hit"
  done
}

mapfile -t files < <(list_tree)
[ "${#files[@]}" -gt 0 ] || fail 'the deny list was given no files to read: it would pass a tree it never looked at'
leaks="$(private_hits "${files[@]}")"
[ -z "$leaks" ] || fail "the tree names something private (file:line:what): $(printf '%s' "$leaks" | tr '\n' ' ')"

# And the list must be able to SEE. One bad sample per class, assembled the way the patterns
# are, and a sample that passes is a class this check cannot catch -- the mutant loop's
# lesson (section 3) turned on the check itself.
samples=(
  '/ho''me/someone/.cache'
  '/da''ta/tmp/lane'
  'pc-''host/tools/x'
  'console.pier''cloud.net'
  'console:''somebody'
  'ca''d0p/x'
  'Gol''dmine/x'
)
for sample in "${samples[@]}"; do
  if printf '%s\n' "$sample" | grep -qE -- "$private_re"; then continue; fi
  word="$(printf '%s\n' "$sample" | grep -oE -- "$token_re" | head -n 1 || true)"
  if [ -n "$word" ] && ! public_word "$word"; then continue; fi
  fail "the deny list passed its own sample ($sample): one class it exists for is invisible to it"
done

echo "ok: pc-agent-browser checks"
