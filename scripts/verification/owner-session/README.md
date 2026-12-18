# Verify owner session recovery

Run these checks manually from a trusted Linux checkout. They use synthetic
records and loopback services. No provider account or public preview is needed.
Use Node 24 with the workspace dependencies, Playwright Chromium or system
Chromium, and the Z3 version in `mise.toml`. Choose a private temporary
directory outside a Git repository that supports owner-only files and atomic
rename. The cache rejects state kept in a checkout.

The root type check imports compiled declarations from both CI and the CLI.
On a fresh checkout, run `pnpm exec turbo run typecheck:root` to build or
restore both before checking the verification scripts. Running the package
script directly assumes those declarations already exist.

From the repository root, build the production modules before testing them.

```sh
pnpm exec turbo run build --filter=./apps/cli
suite=scripts/verification/owner-session
for seed in 1213153871 41912 726381
do
  node "$suite/cache.mts" "$seed" || exit 1
done
node "$suite/provider.mts"
node "$suite/endpoints.mts"
node "$suite/mutation.mts"
bash scripts/checks/state-machine.sh .agents/skills/verify-owner-session
```

| Check | Expected behavior |
| --- | --- |
| Cache | Valid provider selections survive a fresh read. Wrong keys, scopes, malformed settings, corrupted ciphertext and unsafe files cannot restore a session. Interrupted replacement leaves the old or new complete record. |
| Provider | Independent Node processes exercise the real encrypted cache and MCP session manager. An injected sign-in adapter reads a loopback HTTP emulator. Refusals, timeout, outage, expiry, deletion and another project produce zero credential prompts. The emulator never receives the test token. |
| Browser | Chromium runs HoBo's generated page against the actual packet handler. The test transport drops headers or bodies and interrupts requests before processing. A recovered approval must reach the application once. A lost production receipt must never trigger another dispatch. |
| Mutation | All baseline suites pass before the runner mutates individual guards in memory. A missing target, import error, surviving mutation or failed baseline fails the run. Fast-check also changes fields on recovery requests. |
| Formal | The [model checks](../../../.agents/skills/verify-owner-session/VERIFY.md) list bounds, counterexamples, solver controls and assumptions. |

Run these checks offline and outside CI/CD. A failing seed can be replayed by
passing its integer to the corresponding runner. The browser test simulates
the portal. Its result does not establish access to a live ChatGPT gateway.
A provider may revoke a session, and replacement of the private host or loss
of its key may make a record permanently unusable. These tests cannot recover
a session that was never saved or establish power-loss durability.
