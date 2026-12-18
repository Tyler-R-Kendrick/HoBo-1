import { fileURLToPath } from "node:url";
import { controlledVitestMutants, occurrences, replaceEvery } from "../../../../scripts/checks/mutation-harness.mts";

const repo = process.env.BROKER_CAMP_VERIFY_REPO ?? fileURLToPath(new URL("../../../..", import.meta.url));
const cases: readonly (readonly [string, string, string, string, string, string])[] = [
  [
    "environment",
    "src/yard-placement/request-boundary.ts",
    "layout: campLayout(wire.camp.layout),",
    "layout: campLayout(undefined),",
    "test/yard-camp-binding.test.ts",
    "preserves the Camp layout"
  ],
  [
    "parent",
    "src/yard-placement/deploy.ts",
    "if (!campId.startsWith(prefix)) return undefined;",
    "if (!campId.startsWith(prefix)) return campId;",
    "test/yard-camp-binding.test.ts",
    "refuses a foreign or malformed"
  ],
  [
    "explicit",
    "src/yard-placement/deploy.ts",
    "if (request.camp?.campId) {",
    "if (false && request.camp?.campId) {",
    "test/yard-camp-binding.test.ts",
    "keeps an explicit Camp"
  ],
  [
    "snapshot",
    "src/yard-placement/deploy.ts",
    "request = parseBindleDeploymentRequest(cloneAsJson(request));",
    "/* mutation: use caller input directly */",
    "test/yard-camp-binding.test.ts",
    "keeps the captured environment"
  ],
  [
    "quote-preflight",
    "src/yard-placement/deploy.ts",
    "\tif (selectOrGenerateCamp(request, input.yardId) === undefined)\n\t\treturn {\n\t\t\tcode: \"camp-yard-mismatch\",\n\t\t\terror: \"requested Camp is not a direct child of the selected Yard\",\n\t\t};\n",
    "",
    "test/yard-camp-binding.test.ts",
    "refuses to quote a Camp outside"
  ],
  [
    "generation-preflight",
    "src/yard-placement/deploy.ts",
    "\t\tif (\n\t\t\tselectOrGenerateCamp(request, genDecision.plan.expectedYardId) ===\n\t\t\tundefined\n\t\t) {\n\t\t\tappend(\n\t\t\t\tyardEvent(YARD_EVENTS.PlacementRejected, {\n\t\t\t\t\trequestId: request.requestId,\n\t\t\t\t\tcode: \"camp-yard-mismatch\",\n\t\t\t\t\treasonCodes: [\"camp-yard-mismatch\"],\n\t\t\t\t\tmessage: \"requested Camp is not a direct child of the planned Yard\",\n\t\t\t\t}),\n\t\t\t);\n\t\t\treturn rejectResult(\n\t\t\t\tfoldState,\n\t\t\t\temitted,\n\t\t\t\t\"placement\",\n\t\t\t\t\"camp-yard-mismatch\",\n\t\t\t\t\"requested Camp is not a direct child of the planned Yard\",\n\t\t\t);\n\t\t}\n",
    "",
    "test/yard-event-store-folds.test.ts",
    "foreign-camp-before-generation"
  ]
];
await controlledVitestMutants({
  repo,
  prefix: "hobo-camp-mutants-",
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
