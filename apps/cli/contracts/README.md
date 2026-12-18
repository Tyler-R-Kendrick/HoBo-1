# Product CLI contracts

`hobo-composition-boundary.pact.json` pins the existing product composition
boundary. `ci-cli.pact.json` adds the account CI consumer: policy read, bound App
installation discovery, and isolated repository connection with bearer headers,
generated protobuf JSON and the current policy revision in `If-Match`.
`test/ci-command.test.ts` executes every interaction through the real CLI and
exported relay client and checks the complete request sequence. These are
hand-authored consumer expectations, not captured or provider-verified traffic.
The corresponding HTTP provider suite remains in
`../../../packages/internal/providers/ci/gh-actions/contracts/hosted-control-boundary.pact.json` and its provider
tests. The CLI adds no new server endpoint or response shape.

`ci-github-device.pact.json` pins the GitHub device-code and pending-token HTTP
interactions. `test/ci-github-connect.test.ts` executes these requests and also
exercises disabled flow, backoff, denial, and relay installation polling. The
relay OAuth start remains covered by `@hobo/ci-gh-actions`' OAuth-session tests.
GitHub is an external provider and does not verify this consumer fixture; live
App registration, settings changes, and installation remain release checks.

`relay-owner-login.pact.json` pins HoBo's sign-in to an already configured CI
relay: the device start, a pending and a confirmed poll, an installation token,
the 15-minute account credential, the refusal of a long-lived entry and of an
expired session, with the generated `relay_owner_login.proto` JSON of
`@hobo/ci-gh-actions` (constrained by its `relay_owner_login.cue`).
`test/relay-owner-session.test.ts` replays every interaction against the real
client, session holder, `hobo login --relay` and `relay_login`, and checks each
request HoBo sent against the pact. The provider side verifies the same file
against the composed stateless relay in
`../../../apps/relay/contracts/relay-owner-login.provider.test.ts`. GitHub's device
flow and a live owner confirmation remain release checks.

`test/ci-runs.test.ts` exercises the GitHub REST contract of `hobo ci list`,
`inspect`, `logs`, `grep` and `rerun`: the exact `api.github.com` paths and
query parameters, the installation token of HoBo's GitHub App minted once per
command from `github-app://owner/name`, job logs followed through GitHub's
redirect without that token, bounded JSON and log parsing, current commit
resolution through Git, retry admission and new-attempt fencing, and the
`HOBO_CI_GITHUB_APP_NEEDED` refusal without an owner store session. It uses a
fetch seam; live GitHub assignment, logs, and reruns remain release checks.

`ci-insights-github.pact.json` pins the GitHub REST reads `hobo ci signals`
and `hobo ci diagnose` make with an installation token of HoBo's GitHub App
on the repository: the repository, the run list, one attempt's jobs, a job's
log (a redirect, then a download sent without the token) and its annotations
through the distinct check-run ID from `check_run_url`, with the fields the
insight reports read.
`test/ci-insights.test.ts` executes every interaction in order through
`runCiInsights`. GitHub does not verify this
consumer fixture; a read against a live repository remains a release check.

`e2e/ci.test.ts` additionally exercises the built executable over real HTTPS to
the production hosted control plane and native PostgreSQL journal. Restart and
lost-response cases verify idempotent recovery after a durable commit. GitHub App
identity is emulated; provider assignment remains a separate live acceptance.
The account HTTP client bounds responses to 2 MiB and rejects invalid UTF-8;
its consumer contract covers these failures without logging credentials.

TypeScript protects the command integration. `data-models/composition.proto`
owns the generated persisted CI link; `composition.cue` constrains its HTTPS
origin, account and repository. Checked-in valid/invalid fixtures run through the
package schema gate and reject insecure origins, malformed identities and embedded
credentials. Credentials stay outside the link. Relay writes
continue through the existing durable account/setup commands and projections;
the CLI does not introduce a parallel event journal or read model.

`vercel-git-deploy.pact.json` pins the Vercel REST requests of a git-source
deployment and of non-secret project configuration: the environment-variable
read, a `plain` create for one environment, a value edit, and Create Deployment
with a `gitSource` for preview (no `target`), for production pinned to a commit,
in the token's own scope, and refused with "Project not found".
`test/vercel-git-deploy.test.ts` replays it through `pactBackedTransport`
(`@hobo/testing-core`) with a lifecycle over the three recorded listings (the setting
absent, as asked, and under an older value), compares each request the client
sent with the recorded one, and requires zero fidelity violations and zero
unmatched calls. It is a hand-authored consumer expectation checked against
Vercel's REST reference: not captured traffic, and not verified by Vercel. The
project-create, conflict, refusal and redaction cases use a scripted transport
in the same file.

`hobo ci deploy` adds no endpoint to that pact: `test/ci-relay-deploy.test.ts`
drives the real CLI against the real relay declaration
(`../../../apps/relay/src/bindle.ts`) and the same pact-backed transport, and
checks the request sequence, the outputs, and that a second run writes nothing.
Its dry-run record is `data-models/vercel_git_deployment.proto`
(`VercelGitDeploymentPlan`), constrained by `vercel_git_deployment.cue` with
valid fixtures that are the command's own output and invalid ones for a
secret-named setting, a credentialed value, an implied or unknown target, a
slug scope, another git host, a short sha, no requests and a path off the API.
