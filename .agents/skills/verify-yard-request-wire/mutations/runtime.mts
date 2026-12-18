import { fileURLToPath } from "node:url";
import { controlledVitestMutants, occurrences, replaceEvery } from "../../../../scripts/checks/mutation-harness.mts";

const repo = process.env.BROKER_WIRE_VERIFY_REPO ?? fileURLToPath(new URL("../../../..", import.meta.url));
const cases: readonly (readonly [string, string, string, string, string, string])[] = [
  [
    "unknown",
    "src/yard-placement/wire.ts",
    "if (!Buffer.from(withUnknown).equals(Buffer.from(withoutUnknown)))",
    "if (false && !Buffer.from(withUnknown).equals(Buffer.from(withoutUnknown)))",
    "test/yard-request-wire.test.ts",
    "refuses unknown root"
  ],
  [
    "duplicate-labels",
    "src/yard-placement/request-boundary.ts",
    "if (labels.has(key)) throw new TypeError(\"duplicate placement label\");",
    "",
    "test/yard-request-wire.test.ts",
    "rejects incomplete or ambiguous value encodings"
  ],
  [
    "property-text",
    "src/yard-placement/wire.ts",
    "!isJsonObject(properties) ||\n\t\tJSON.stringify(properties) !== propertiesJson",
    "!isJsonObject(properties)",
    "test/yard-request-wire.test.ts",
    "rejects incomplete or ambiguous value encodings"
  ],
  [
    "residency",
    "src/yard-placement/residency.ts",
    "\t\t\tparseYardResidencyTag(entry);",
    "\t\t\t/* omit preflight */",
    "test/yard-request-wire.test.ts",
    "refuses invalid residency even when the digest matches"
  ],
  [
    "canonical",
    "src/yard-placement/wire.ts",
    "!canonicalLists(json) || ",
    "",
    "test/yard-request-wire.test.ts",
    "refuses noncanonical wire fields"
  ],
  [
    "digest",
    "src/yard-placement/wire.ts",
    "contentHashOf(request) !== wire.request_digest",
    "false",
    "test/yard-request-wire.test.ts",
    "refuses old, incomplete"
  ]
];
await controlledVitestMutants({
  repo,
  prefix: "hobo-wire-mutants-",
  source: "packages/internal/economics/broker",
  scratchName: "broker",
  config: fileURLToPath(new URL("../models/vitest.config.mts", import.meta.url)),
  cases: cases.map(([name, file, before, after, test, pattern]) => ({
    name, file, test, pattern,
    mutate: (original) => {
      if (occurrences(original, before) !== 1) throw new Error(`${name}: expected exactly one source match`);
      return replaceEvery(original, before, after);
    },
  })),
});
