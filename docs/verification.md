# Verification — pc-agent-browser

The platform's merge helper reads this file at `main` before it gates a PR into `main`. The blocks at the end are the
declaration it parses: one `key:` line at column 0, then one `  - <entry>` line per entry, or
`key: none`. `live-surface-paths` ends at its own `end-live-surface-paths` line. Nothing above the
blocks is read by the tooling.

## 1. What gates a change here on GitHub

Nothing. Measured 2026-12-24: no workflow, no ruleset, no branch protection on `main`.

## 2. What this repository is

The engine, its cases and its pins. A consumer vendors a tagged release by commit and sha256
(`README.md`, "Releases"), so a merge to `main` alone reaches no one: the live surface is empty. **A tag
is the release**, and a consumer proves it when it takes it.

| job | what it proves |
| --- | --- |
| `check` | `tools/check.sh`: the cases, the pins, the schema, and that nothing private is named in this public tree |
| `bundle` | `dist/driver.mjs` is byte for byte what `src/` gives, it answers the cases, and `SHA256SUMS` matches |

No job starts a browser or reaches the network. The cases that need a browser are the consumer's to run.
Both jobs run in `tools/ci.Dockerfile`: the node version the consumer ships, by digest, with git, jq and
python3.

## 3. Review

A change is reviewed by its own PR note. A change to the gate itself (`tools/ci-jobs.sh`,
`tools/ci.Dockerfile`, `tools/ci-image-inputs`, `tools/ci-selection-map.json` or this file) gets all
three readers (functional, red team, trust), because it decides what every other change's evidence means.

## 4. The blocks

ci-workflow: none
gate-explicit-jobs: none
dispatch-required-paths: none
generated-pins: none
live-surface-paths: none
end-live-surface-paths
absorb-sensitive-paths:
  - src/**
  - dist/**
  - bin/**
  - pin/**
  - schema/**
  - conformance/**
  - spec/**
  - README.md
  - SHA256SUMS
  - package.json
  - renovate.json
  - docs/**
ci-image-inputs:
  - tools/ci-image-inputs
  - tools/ci.Dockerfile
ci-implementation-paths:
  - docs/verification.md
required-contexts: none
main-ruleset:
  - create
setup-extras: none
