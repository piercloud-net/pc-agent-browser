#!/usr/bin/env node
// tools/bundle.mjs -- the release artifact: ONE plain-ESM .mjs file, node builtins
// only, no dependency tree, no build dependency either.
//
// Why a bundler at all: the rule is that a consumer vendors ONE file byte for byte
// (the consumer's browser role copies a single driver.mjs into the zone, and its
// pinned node predates nothing the sources use). The sources are TypeScript and are
// run directly by node's type stripping in this repo; the artifact must be plain JS
// that any node runs, so the types come off HERE, with node's own stripper
// (module.stripTypeScriptTypes) rather than a transpiler this repo would then depend
// on. There is nothing to compile beyond that: the modules are concatenated in
// dependency order and their relative imports disappear with them.
//
// Deterministic: the same sources and the same version give the same bytes, so a
// release digest can be re-derived by anyone who has the tag.
//
// usage: node tools/bundle.mjs [--out <file>] [--quiet]
import { stripTypeScriptTypes } from "node:module";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

// Dependency order: a module may only use what an earlier one defined. browser.ts is
// last of the engine because it is the consumer of everything above it; conformance.ts
// is the build answering questions about itself, and never reaches a browser.
const MODULES = [
  "src/config.ts",
  "src/log.ts",
  "src/url.ts",
  "src/memory.ts",
  "src/jars.ts",
  "src/share.ts",
  "src/downloads.ts",
  "src/webauthn.ts",
  "src/second.ts",
  "src/ops.ts",
  "src/atoms.ts",
  "src/browser.ts",
  "src/conformance.ts",
];

const root = resolve(dirname(new URL(import.meta.url).pathname), "..");
const outIndex = process.argv.indexOf("--out");
const out = outIndex === -1 ? resolve(root, "dist/driver.mjs") : resolve(process.argv[outIndex + 1]);
const quiet = process.argv.includes("--quiet");
const version = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).version;

const LOCAL_IMPORT = /^\s*import\s+(?:[^"']*?\sfrom\s+)?["'](\.{1,2}\/[^"']+)["'];?\s*$/;
const NODE_IMPORT = /^\s*import\s+(\{[^}]*\}|\*\s+as\s+[\w$]+|[A-Za-z_$][\w$]*)\s+from\s+["'](node:[^"']+)["'];?\s*$/;
const REEXPORT = /^\s*export\s+(?:\*|\{[^}]*\})\s+from\s+["']([^"']+)["'];?\s*$/;
const TOP_LEVEL = /^(?:export\s+)?(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/;

// One import line per node: module, whoever wrote it: two modules importing from
// node:fs must not declare readFileSync twice in the one flat scope.
const nodeImports = new Map(); // "node:fs" -> { named: [..], other: [default|star] }
const bodies = [];
const declared = new Map(); // name -> module that declared it
const problems = [];

for (const name of MODULES) {
  const source = readFileSync(resolve(root, name), "utf8");
  let js;
  try {
    js = stripTypeScriptTypes(source, { mode: "strip" });
  } catch (error) {
    problems.push(`${name}: type stripping failed: ${error.message}`);
    continue;
  }
  const kept = [];
  for (const line of js.split("\n")) {
    if (line.startsWith("#!")) continue; // a shebang is only legal on line 1: the artifact writes its own
    if (line.trim() === "") {
      kept.push("");
      continue;
    }
    const local = LOCAL_IMPORT.exec(line);
    if (local) continue; // concatenated: the definitions are above it in the artifact
    const reexport = REEXPORT.exec(line);
    if (reexport) {
      if (reexport[1].startsWith(".")) continue;
      nodeImports.set(reexport[1], nodeImports.get(reexport[1]) ?? { named: [], other: [] });
      continue;
    }
    const node = NODE_IMPORT.exec(line);
    if (node) {
      const clause = node[1].trim();
      const specifier = node[2];
      const entry = nodeImports.get(specifier) ?? { named: [], other: [] };
      if (clause.startsWith("{")) {
        for (const part of clause.slice(1, -1).split(",")) {
          const binding = part.trim();
          if (binding !== "" && !entry.named.includes(binding)) entry.named.push(binding);
        }
      } else if (!entry.other.includes(clause)) {
        entry.other.push(clause);
      }
      nodeImports.set(specifier, entry);
      continue;
    }
    const declaredHere = TOP_LEVEL.exec(line);
    if (declaredHere) {
      const symbol = declaredHere[1];
      const previous = declared.get(symbol);
      if (previous) problems.push(`${name}: declares ${symbol}, which ${previous} already declared (one flat scope after bundling)`);
      else declared.set(symbol, name);
    }
    kept.push(line);
  }
  // Collapse the blank runs the stripper leaves where types were.
  bodies.push(`// ---- ${name} ${"-".repeat(Math.max(3, 66 - name.length))}\n` + kept.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n");
}

if (problems.length > 0) {
  for (const problem of problems) process.stderr.write(`bundle: ${problem}\n`);
  process.exit(1);
}

const header = [
  "#!/usr/bin/env node",
  `// pc-browser ${version} -- the agent browser, one file, node builtins only.`,
  "//",
  "//   node pc-browser.mjs           the driver: the JSON-lines wire schema/ops.json",
  "//                                 describes (ops/1) on stdin/stdout. What the slice's",
  "//                                 agent daemon speaks over a pipe, and what the laptop's",
  "//                                 own session launches.",
  "//   node pc-browser.mjs subject   answer the shared contract's conformance cases",
  "//                                 about THIS build (nothing is launched).",
  "//",
  "// GENERATED by pc-agent-browser tools/bundle.mjs -- do not edit this file. Its",
  "// sources are src/*.ts in the same tag; the release's SHA256SUMS names these bytes.",
  "// Bundled from: " + MODULES.join(" "),
  "",
  [...nodeImports.entries()]
    .map(([specifier, entry]) => {
      const parts = [...entry.other];
      if (entry.named.length > 0) parts.push("{ " + entry.named.join(", ") + " }");
      return "import " + parts.join(", ") + " from \"" + specifier + "\";";
    })
    .join("\n"),
  "",
].join("\n");

// The entry point: the driver by default (so a role that has always run
// `node driver.mjs` keeps running it unchanged), `subject` when asked a question.
const footer = [
  "",
  "// ---- entry " + "-".repeat(58),
  "const __mode = process.argv[2] ?? \"\";",
  "const __entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : \"\";",
  "if (import.meta.url === __entry) {",
  "  if (__mode === \"subject\") {",
  "    const lines = createInterface({ input: process.stdin });",
  "    lines.on(\"line\", (line) => {",
  "      if (line.trim() === \"\") return;",
  "      let request;",
  "      try {",
  "        request = JSON.parse(line);",
  "      } catch {",
  "        process.stdout.write(JSON.stringify({ id: null, ok: false, error: \"not JSON\" }) + \"\\n\");",
  "        return;",
  "      }",
  "      try {",
  "        process.stdout.write(JSON.stringify({ id: request.id, ok: true, answer: answer(request) }) + \"\\n\");",
  "      } catch (error) {",
  "        process.stdout.write(JSON.stringify({ id: request.id, ok: false, error: String(error?.message ?? error) }) + \"\\n\");",
  "      }",
  "    });",
  "  } else if (__mode === \"\" || __mode === \"driver\") {",
  "    main();",
  "  } else {",
  "    process.stderr.write(\"usage: pc-browser driver | subject\\n\");",
  "    process.exitCode = 2;",
  "  }",
  "}",
  "",
].join("\n");

const artifact = header + "\n" + bodies.join("\n") + footer;
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, artifact, { mode: 0o755 });
if (!quiet) {
  const bytes = Buffer.byteLength(artifact);
  process.stderr.write(`bundle: ${out} (${bytes} bytes, ${artifact.split("\n").length} lines, pc-browser ${version})\n`);
}
