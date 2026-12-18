# @hobo/ci-guard

Production package for [HOBO-586](https://linear.app/quickdeploy-ai/issue/HOBO-586). Promotes
[HOBO-6](https://linear.app/quickdeploy-ai/document/hobo-6-proof-record-archived-a30edc507e67) CI fabric contract.

## Surface

- `createHoboCiFabricContract()` / `parseCiFabricContract(JsonValue)` / `validateCiFabricContract(contract, workflows)`
- `loadWorkflowFiles()` reads committed `.github/workflows/*.yml`; `loadLaneFiles()` reads the pull request lanes in
  `scripts/ci/lanes/*.{sh,json}` (see [`docs/ci/lanes.md`](../../docs/ci/lanes.md)). The guard, secret scan,
  `agent:check` and affected Turbo checks must live in lanes that run on `pull_request`, and `hobo-ci.yml` must run
  them with `scripts/ci/ci-lanes.mts run`, itself or in a local workflow it calls with `uses: ./.github/workflows/…`
  (such as `lane-bucket.yml`).
- `runExampleFixture()` parameterized over `examples/*` with append-only `e2e.*` JSONL events
- CLIs: `bin/assert-ci-contract.ts`, `bin/run-example-fixture.ts`
- Labels: `hobo/e2e`, `hobo/e2e-quarantine`

## Signed local runs

`hobo-ci.yml` may skip a covered lane when the route job verified a signed local run of it
(`scripts/ci/local-attest.mts`, "Signed local runs" in
[`packages/internal/ci/core/RUNNER-QUEUE.md`](../../packages/internal/ci/core/RUNNER-QUEUE.md)). The contract holds that to two rules: the
route job checks out `scripts/ci/verify-attestation.mts` (`workflow.pr-gate.attestation-unverified`),
and the pr-gate reads the route job's own result before it accepts a skipped job
(`workflow.pr-gate.attestation-route-result`).

## Verification

```bash
pnpm --filter @hobo/ci-guard test
node --import ./scripts/lib/ts-loader.mts tools/ci-guard/bin/assert-ci-contract.ts
node --import ./scripts/lib/ts-loader.mts tools/ci-guard/bin/run-example-fixture.ts \
  --fixture examples/hello-bindle --phase deploy-and-assert --run-id local-dev
```

Sandbox cloud remains **simulate mode** — not proof of real provider deployment.

The contract and pact parse tests read fields of parsed JSON as own properties only and set fields in mutated drafts by name, so an inherited member such as `constructor` never stands in for a missing field.
