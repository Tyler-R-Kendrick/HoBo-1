import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = process.env.BROKER_REQUEST_VERIFY_REPO ?? fileURLToPath(new URL("../../../..", import.meta.url));
const cue = process.env.HOBO_CUE_BIN ?? join(repo, ".tools/cue/v0.18.0/cue");
const schema = readFileSync(join(repo, "packages/internal/economics/broker/data-models/yard_placement.cue"), "utf8");
const dir = mkdtempSync(join(tmpdir(), "hobo-request-schema-mutants-"));
const yard = { request_id: "y", selection_mode: "compatible", requested_shape: { regions: [], require: [], prefer: [], properties_json: "{}" }, bindle_manifest_hash: "h", bindle_requirements_hash: "h", allow_generation_requested: false };
const valid = { schema_version: "hobo.bindle-deployment-request/v1", request_id: "r", bindle_name: "b", manifest_hash: "h", yard, objective: "ok", spend_estimate_usd: 0, owner_tenant_id: "t", bindle_requirements: {}, request_digest: `sha256:${"0".repeat(64)}` };
const cases = [
  { name: "estimate", definition: "BindleDeploymentRequest", value: { ...valid, spend_estimate_usd: -1 }, before: "spend_estimate_usd:  number & >=0", after: "spend_estimate_usd:  number" },
  { name: "selection", definition: "YardPlacementRequest", value: { ...yard, selection_mode: "invalid" }, before: 'selection_mode:             "exact" | "compatible" | "compatible-or-generate"', after: 'selection_mode:             "exact" | "compatible" | "compatible-or-generate" | "invalid"' },
  { name: "yard-residency", definition: "YardShape", value: { ...yard.requested_shape, residency: [""] }, before: "residency?: [...#PlacementNonblank]", after: "residency?: [...string]" },
  { name: "yard-id", definition: "YardPlacementRequest", value: { ...yard, requested_yard_id: "" }, before: "#YardIdNonblank:    #PlacementNonblank", after: "#YardIdNonblank:    string" },
  { name: "bindle-lists", definition: "BindleRequirements", value: { require: null }, before: "#BindleRequirements: {\n\trequire?: [...#PlacementNonblank]", after: "#BindleRequirements: {\n\trequire?: null | [...#PlacementNonblank]" },
  { name: "bindle-labels", definition: "BindleRequirements", value: { canonical_labels: [{ key: "k", value: null }] }, before: "#PlacementLabelEntry: {\n\tkey:   string\n\tvalue: string", after: "#PlacementLabelEntry: {\n\tkey:   string\n\tvalue: string | null" },
  { name: "camp", definition: "CampPlacementInput", value: { selection_mode: "compatible", layout: { env_type: "a/b" } }, before: 'env_type?: #CampNonblank & !~"/"', after: "env_type?: #CampNonblank" },
] as const;
function vet(source: string, definition: string, value: unknown): ReturnType<typeof spawnSync> {
  const schemaPath = join(dir, "schema.cue");
  const dataPath = join(dir, "request.json");
  writeFileSync(schemaPath, source);
  writeFileSync(dataPath, JSON.stringify(value));
  return spawnSync(cue, ["vet", "-c", "-d", `#${definition}`, schemaPath, dataPath], { encoding: "utf8", timeout: 30_000 });
}
try {
  const control = vet(schema, "BindleDeploymentRequest", valid);
  if (control.status !== 0) throw new Error(`valid control failed: ${control.stderr}`);
  for (const test of cases) {
    if (schema.split(test.before).length !== 2) throw new Error(`${test.name}: mutation target changed`);
    const baseline = vet(schema, test.definition, test.value);
    if (baseline.error || baseline.status !== 1) throw new Error(`${test.name}: expected a CUE validation refusal: ${baseline.stderr}`);
    const mutant = vet(schema.replace(test.before, test.after), test.definition, test.value);
    if (mutant.error || mutant.status !== 0) throw new Error(`${test.name}: weakened schema did not accept the witness: ${mutant.stderr}`);
    process.stdout.write(`${test.name}: invalid input rejected; weakened schema accepted it\n`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
