# HoBo.CI shared boundary

The generated protobuf JSON configuration is parsed by `parseConfiguration`; the
executable consumer tests are `../test/routing.test.ts`. Schema drift is checked
by schema-tools with the adjacent CUE valid/invalid fixture corpus.

Routing has no external service boundary. GitHub App, webhook, OIDC, dispatch and
JIT boundaries are inventoried in `../../../providers/ci/gh-actions/contracts`.

The `desired-policy.pact.json` contract exercises SDK authoring through the
generated parser. Runtime-owned usage, credits and lease fields are deliberately
excluded from that desired-policy schema; managed apply/auth must be verified by
the hosting package's server-side contract tests.

`ci-budget-routing.pact.json` pins the policy read/write boundary between the
Broker budget-fact bridge (`createCiBudgetRoutingBridge`) and the account
control API; `ci-budget-routing.consumer.test.ts` replays it against the typed
relay client.
