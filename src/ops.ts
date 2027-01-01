// The ops this browser answers, and the args each one takes: the vocabulary
// schema/ops.json pins, written down ONCE, here, so the conformance case `ops.table`
// can be answered by the implementation itself. A second table in a test is the copy
// that goes stale, which is why the subject reads this one and `bin/pc-browser.mjs
// subject` refuses to answer when it and the engine's OPS disagree.
//
// spec/launch.md and spec/contexts.md say what each op does; this file only says what
// it is called and what it takes.
export const OP_ARGS: Record<string, string[]> = {
  status: [],
  start: [],
  navigate: ["url"],
  back: [],
  snapshot: [],
  click: ["ref"],
  type: ["text"],
  key: ["key"],
  scroll: [],
  mouse: ["type", "x", "y"],
  insert: ["text"],
  screenshot: [],
  screencast: [],
  cdp: [],
  forget: ["context"],
  stop: [],
  context: ["name"],
  // passkey: ["action"] arrives with the ceremony itself (issue #7, step 6), in the
  // same commit that flips it from "planned" to "required" in schema/ops.json: this
  // table describes what THIS build answers, and the subject refuses to answer about
  // an op the engine does not have.
};
