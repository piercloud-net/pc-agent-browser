# Conformance

One file of cases (`cases.json`), one **runner contract**, no shared code.

```
conformance/
  cases.json      the cases: input, expectation, and what a runner must supply
  run.mjs         the REFERENCE runner: the executable form of spec/*.md.
                  Not an import for either consumer -- a consumer writes its own
                  runner in its own language and compares against the same file.
```

## The runner contract

A runner is one executable per consumer (`conformance/runner.mjs` on the slice,
`conformance/runner.py` on the laptop). For each case in `cases.json` it:

1. **Dispatches on `kind`.** The table below is closed: an unknown `kind` is a
   runner that is behind the contract, and it must fail, not skip.
2. **Supplies its own implementation's output** for the parts the case does not
   carry (`ops-table`: the consumer's op table) and **reads its own
   implementation** for the parts it does (`lru`: the real selector).
3. **Compares** with `expect` / `cases[].expect`, field by field, refusing a
   missing field as loudly as a wrong one. Object key order is not significant;
   array order is.
4. **Exits non-zero** on the first difference, printing `<case id>: <what>` and
   both values.

A runner skips a case only when the case carries `"requires": "browser"` and it
was not invoked with `--live`. Nothing else is skippable.

## Kinds

| kind | runner supplies | the case pins |
| --- | --- | --- |
| `ops-table` | its own `{ op: [arg, …] }` table | every op `schema/ops.json` marks `required` exists with the schema's args; every op the implementation exposes is in the schema. An op marked `planned` may be absent (that is how the contract lands before the code). |
| `lru` | `selectDisposals({rows, pages, maxContexts, lastContext})` → `{dispose: [name…], refused: "" | tag}` | the order (`spec/contexts.md`, "Least-recently-used disposal"), the tie-break, held rows, a jar with a page, and the last-context refusal |
| `ledger-row` | `normaliseRow(input)` → the row it writes | the field set, and `used` falling back to `born` (and the `orderKey` the LRU rule sorts by) |
| `webauthn-options` | its option map builder | the exact map (`spec/webauthn.md`), key for key |
| `webauthn-credential` | `toCredential(input)` → the `WebAuthn.addCredential` payload | standard base64 (not url-safe), PKCS#8, `signCount = max(stored, floor) + 1` |
| `url-scheme` | its own `checkUrl(raw)` → `{url}` or `{why: tag}` | the allowed schemes and the refusal tags. The sentence is the implementation's; the tag is the contract. |
| `reply-shape` | its own line handler → `{id?, ok, kind?}` | not-JSON and unknown-op are refusals that name their class; a reply echoes the id |
| `memory-gate` | `gate({high, current, headroom})` → `allowed`/`refused` | the slice's own bound: headroom under `memory.high`, and "a reading you do not have never refuses work" |

## What is deliberately NOT here

* No case that needs a real site: the ephemeral web is not a test fixture.
* No case that asserts a CDP method exists: that is the pin's job
  (`pin/helium.json`) and the live probe's.
* No shared library: two runners, two languages, one file of cases. If a runner
  ever needs code from this repo to run, the contract has grown into an
  implementation and the ruling behind this repo (README) says to stop.
