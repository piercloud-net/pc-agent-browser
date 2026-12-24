# Conformance

One file of cases (`cases.json`), one **runner contract**, and a **subject
protocol** so the same cases grade any implementation, in any language, over one
wire.

```
conformance/
  cases.json      the cases: input, expectation, and what a runner must supply
  run.mjs         the REFERENCE runner: the executable form of spec/*.md, with two
                  arms -- the reference implementation in this process, or any
                  implementation over the subject protocol (--subject "<cmd>").
  reference.mjs   the pure rules both arms answer from (nothing imports this
                  outside this repo).
  subject.mjs     the reference SUBJECT: the protocol's own worked example, with a
                  --break <kind> arm that answers one kind wrong on purpose, so
                  "the harness can see a difference" is a check and not a claim.
```

A consumer can go two ways, and both are graded by this file: write its own runner
(the runner contract below), or expose the subject protocol and let `run.mjs
--subject` grade it. The second way is why the cases can outlive the code they
were written against: issue #7 makes this repo the implementation, and a subject
is how a consumer installs a release and then *proves* it -- without a second
runner to keep in step.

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

## Subjects (the `--subject` arm)

A **subject** is one process that answers the cases it is asked, over its stdio:

```
request  (one JSON line)   {"id": "<case id>", "kind": "<kind>", ...the case's input}
answer   (one JSON line)   {"id": "<case id>", "ok": true, "answer": <the answer>}
refusal                    {"id": "<case id>", "ok": false, "error": "<one sentence>"}
```

* **The expectation is never sent.** `run.mjs` strips `expect` from every row
  before the request goes out, so a subject cannot pass by echoing the answer.
* **`id` is the case id** and is echoed. Answers may come in any order; a case
  with no answer is a failure that names the case, not a skip.
* **One answer per case**, shaped per kind:

| kind | the request carries | the answer is |
| --- | --- | --- |
| `ops-table` | `schema` | `{"ops": {op: [arg, …]}}` — the subject's own table |
| `lru` | `input` | `{"dispose": [name…], "refused": "" or a tag}` |
| `ledger-row` | `input` | the row the subject writes (`name, agent, born, used, hold, orderKey`) |
| `webauthn-options` | nothing | the option map, key for key |
| `webauthn-credential` | `input` | the `WebAuthn.addCredential` payload |
| `url-scheme` | `cases: [{in}]` | one row per input: `{"ok": true, "url"}` or `{"ok": false, "why": tag}` |
| `reply-shape` | `cases: [{in}]` | one row per input: `{"id"?, "ok", "kind"?}` (a string `in` is the raw line) |
| `memory-gate` | `cases: [{high, current, headroom}]` | one row per input: `"allowed"` or `"refused"` |

* **The envelope is closed.** A line that is not JSON, an unknown `kind`, or a
  missing answer each fail the run: a subject that answers less than it was asked
  is behind the contract, not "mostly there".
* **Exit 0.** A subject that dies, or stops answering past `--timeout` (ms,
  default 60000), fails with its last stderr lines in the message.
* `conformance/subject.mjs` is the worked example; `tools/check.sh` runs it
  through the protocol, then runs one `--break <kind>` mutant per kind and
  requires every one of them to be a red.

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
* No runner for a consumer: `run.mjs` is this repo's own, and a consumer either
  writes its own (the runner contract) or speaks the subject protocol. Grading a
  consumer must never mean running the consumer's code in this repo's process.
