# HoBo CI agent

`@hobo/ci-agent` is an optional agent for the [HoBo CI relay](../gh-actions/README.md).
It watches the pull requests waiting to merge, plans the order they should go
in, and resolves merge conflicts with a language model you configure. It is
off unless a repository adds an `agent` block to `.hobo/ci.json`.

The agent never merges anything. A resolution is an ordinary commit, on the
pull request's own branch or on a side branch, and it reaches the base branch
only through the repository's required checks and merge queue. No model output
is ever a merge condition.

Start a repository in `observe` or `suggest`, and check a real installation
with [`acceptance:live`](#run-it-on-its-own) before you turn on `apply`.
[How it is verified](#how-it-is-verified) lists what each suite covers.

## What it does

Each pass (once a minute by default), per connected repository:

1. **Observes the queue.** Entries already in GitHub's merge queue, followed
   by open, non-draft pull requests that carry the queue label (`hobo-queue`
   by default), in the order the label was applied. A labelled pull request
   based on another one's head branch is part of a stack and depends on it.
2. **Trial-merges** each entry against the base branch, and each pair of
   entries that changed a common path, with `git merge-tree`. Nothing is
   checked out and no ref moves.
3. **Plans the order.** Entries whose checks have started stay where they
   are. A stacked entry follows its parents. An entry that has waited
   `maxWaitMinutes` is taken before any younger one. Within those limits a
   priority label comes first, then the entry that conflicts with the fewest
   others, then the oldest. Entries that merge cleanly together are grouped
   into batches of up to `maxBatchSize`. An entry the merge queue ejected at
   its current commit is batched alone.
4. **Resolves conflicts with the base branch.** For a pull request that no
   longer merges, each conflicted file goes through three layers, cheapest
   first: a region resolved before, in a resolution whose required checks
   then passed, is reused as git's rerere would; with
   `resolution.structuredMerge`, [mergiraf](https://mergiraf.org) merges the
   file by its syntax; and the configured engine is asked for replacement
   text for each region that is left. The result is committed as a merge of
   the base branch into the pull request. The resolved file must still parse
   and must not declare a name twice before it is committed.
5. **Publishes**, as far as its mode allows.
6. **Reads the checks on what it published.** When the required checks fail
   on a resolution, the engine is asked once more (by default) with its
   earlier answer and what the checks reported, and the correction is pushed
   on top. Past that, or when the engine keeps its answer, it tells the pull
   request to resolve the conflict by hand. Checks that failed only for
   infrastructure (a timeout, a runner that did not start, a cancelled run,
   a status error) are not the code's fault: the agent waits for a re-run.
   In `apply`, a pull request whose head is the agent's commit is enqueued
   only once the checks pass on it.

| Mode | Plans and resolves | Pushes | Enqueues |
| --- | --- | --- | --- |
| `observe` | Yes, recorded in its journal only | Nothing | Nothing |
| `suggest` | Yes | The merge commit to `hobo-agent/resolve/<pr>-<sha>`, plus a comment on the pull request. The pull request branch is not touched. | Nothing |
| `apply` | Yes | The merge commit to the pull request's own branch (a fast-forward), plus a comment. A fork's branch is never pushed to; it gets the `suggest` treatment. | Labelled pull requests that merge cleanly, in planned order, up to `maxBatchSize` per pass. A commit is enqueued once: if the queue ejects it, a person re-enqueues it or pushes a new commit |

`apply` acts only when GitHub confirms that the base branch requires at least
one named status check, through a branch protection rule or an active
repository or organization ruleset. Without that confirmation (no rule, no
named checks, or a failed lookup) the pass behaves as `suggest`, and records
`ci.agent.ApplyWithheld` once a day.

In `apply`, two pull requests that conflict are never in the queue together:
the second waits until the first merges, then conflicts with the base branch
and is resolved there. A stacked pull request is neither resolved nor
enqueued until GitHub retargets it to the base branch.

With `queue.rollup: true` in `suggest` mode, the agent also merges the first
batch of waiting pull requests together onto `hobo-agent/rollup/<id>`,
resolving conflicts between them, and comments on each. It does not open a
pull request for that branch. Rollup cannot be combined with `apply`.

## Configure it

Add an `agent` block to `.hobo/ci.json` ([example](examples/ci.json)):

```json
{
  "agent": {
    "mode": "suggest",
    "engines": [
      { "id": "primary", "kind": "anthropic", "model": "claude-sonnet-5-5", "credential": "env:ANTHROPIC_API_KEY" },
      { "id": "fallback", "kind": "gateway", "model": "openai/gpt-5.1", "credential": "env:AI_GATEWAY_API_KEY" }
    ]
  }
}
```

`mode` and at least one engine are required. Everything else has a default.

**Engines** are tried in order; a later one is used only when an earlier one
fails to answer. An `anthropic` engine on a model that can decline a request by
policy (Claude Sonnet 5.5, Claude Opus 5.5, Claude Opus 5, Claude Fable 5.1
and 5.2) asks the API for server-side refusal fallback (`fallbacks:
"default"`): a decline in a category the API retries is answered by an earlier
model in the same call, and the journal still records the configured model. They are built on the [Vercel AI SDK](https://ai-sdk.dev)
(`ai` 7).

| `kind` | `model` | Package loaded |
| --- | --- | --- |
| `gateway` | An AI Gateway id such as `anthropic/claude-sonnet-5.5` | `ai` (bundled) |
| `openai` | An OpenAI model id | `@ai-sdk/openai` |
| `anthropic` | An Anthropic model id | `@ai-sdk/anthropic` |
| `google` | A Google model id | `@ai-sdk/google` |
| `openai-compatible` | Any id; requires an `https` `baseUrl` | `@ai-sdk/openai-compatible` |
| `harness` | `claude-code`, `codex`, `pi`, `opencode` or `grok-build` | `@ai-sdk/harness`, `@ai-sdk/sandbox-just-bash` and the runtime's adapter, such as `@ai-sdk/harness-claude-code` |

The provider packages are optional peer dependencies and are imported only
when an engine names them. A `harness` engine runs a coding-agent runtime
through the AI SDK harness agent with all of the runtime's built-in tools
switched off and an empty in-memory sandbox, so it sees the conflict text
and nothing else, like a model engine. The runtime must be installed on the
host and signs in on its own (Claude Code with `ANTHROPIC_API_KEY`, for
example); a harness entry takes no `credential`. `credential` is a reference, `env:NAME` or
`github-secret:NAME`, resolved from the relay process's environment. A key
written into the file is rejected, by this package and by the relay's
project-config parser. A referenced name that is not set stops startup.

### Host-managed inference

Both `startRelayWithAgentFromEnvironment` and `startAgentDaemonFromEnvironment`
accept the same optional `AgentEnginePorts` from `@hobo/ci-agent/ai-sdk`.
Keep the configuration file under host control. Where a repository supplies
a request, pass `trustedConfig` from an independent, owner-approved
`parseAgentConfig` call. Startup requires an exact match after defaults are
applied, including mode, budget, protected paths, commit identity, secrets
references, endpoints and ordered engines. No new wire fields are needed.

Use `authorizeEngine` to check a revocable grant. The entire chain must pass
before credential lookup, before each turn and before accepting the answer.
Each fallback needs its own authorization. For instance, this repository's
apply profile names Claude Code and a separately billed Anthropic fallback.
For subscription-only use, approve a single harness and inject a dedicated
runner. A queue grant confers no permission to publish reviews or deploy.

```ts
const ports: AgentEnginePorts = {
  trustedConfig,
  authorizeEngine: ({ kind, model }) =>
    kind === "harness" && model === "codex" && grant.active(),
  harnessRunner: async (id) => registry.resolve(id, {
    output: "json", tools: "none", sandbox: "empty", streaming: false,
    continuation: false, accounting: "tokens", login: "subscription",
    unattended: true,
  }),
}
```

The optional `queueProfile` on those ports adds an owner policy. Its version
1 contract uses role `queue`, a list of permitted `hosts` from `relay`, `daemon`
and `embedded`, `tools: "none"`, `maxMode`, a `publish` boolean, ceilings for
all five `budget` fields and an `engines` allowlist of exact `id`, `kind` and
`model` triples. Compose these limits from the applicable tenant, environment,
owner and task restrictions on the host. Keep the profile outside the
repository. Supply the separately parsed approved configuration,
a live engine grant and a bound runner for any harness. Each model API
requires an explicit named credential. For example, approving Claude Code
alone denies startup with the existing paid Anthropic fallback. Approve
both separately or remove the fallback in the owner and project files.

Use `resolveQueueProfile(request, trustedConfig, queueProfile, host)` from
`@hobo/ci-agent/ai-sdk` to inspect effective settings without endpoints or
credential references. A narrower approved request stays narrow. Any
excess, unsupported version, role mismatch or change to the approved
configuration stops startup before loading an engine. Nothing reorders or
drops a fallback, raises a budget or changes a mode. Disable publishing only
with `observe`. This grant cannot start reviews, issue writes or deployments.
Omit the host profile to restore legacy behavior with the original file.
A missing agent block and `hobo ci serve --no-agent` still bypass the agent.

Construct `registry` with `createHarnessRegistry()` and register trusted
`HarnessFactory` implementations in the host. Bind model, account, workspace
and allowed destinations in the factory. Its `authorize` checks those bindings
on every turn before `open`. A session streams text then one usage event.
Honor the signal while opening and streaming, terminate outstanding work
on abort and release resources on dispose. Do not advertise capabilities
without transport-level enforcement. The registry accepts only fresh
tool-free sessions with an empty workspace and reported token counts.
It caps assembled text at 1 MiB. The conflict engine checks the token limit
and validates the answer against the existing resolution contract.
For conflict runners combine `RESOLUTION_INSTRUCTIONS` and
`HARNESS_ANSWER_FORMAT` as instructions. Supply separate trusted instructions
when constructing a runner for another role.

| Host route | Credential and spend | Offline evidence |
| --- | --- | --- |
| Native Claude Code 2.1.348 | API key from the owner broker, separate Anthropic billing | Local protocol fixture plus process and budget tests |
| AI SDK Claude Code 1.0.184 | Runtime-managed, host must approve billing | Adapter loads, conflict contract with a double |
| AI SDK Codex 1.0.182 | Runtime can discover gateway, API or native credentials | Conflict double only, no subscription assurance |
| OpenCode and Pi 1.0.183 | Runtime-managed, subscriptions unverified | Conflict doubles only |
| Grok Build | Optional adapter absent, subscriptions unverified | Missing-peer diagnostic and injected double |
| AI SDK 7.0.169 gateway and model providers | Independently approved service keys and billing | Model construction and mock generation |
| OpenAI-compatible 3.0.90 | Approved HTTPS endpoint and optional named key | Intercepted local-model HTTP fixture |

The legacy SDK path requests no tools and creates an empty Just Bash
sandbox per turn. Native runtimes may require a different sandbox. A
successful import does not verify native execution or billing. Before
upgrading peers, run the registry, harness, AI SDK and resolution consumer
contract tests. Verify real identity, cancellation, tool isolation and spend
separately on an authorized host. To revert, stop and drain the host,
restore the original approved agent file and engine ports, then restart
with the same state directory. The journal format and queue policy are
unchanged. An absent agent block still starts the relay without the agent.

### Opt in to native Claude Code

Use `createClaudeCodeFactory` from `@hobo/ci-agent/ai-sdk` only on a trusted
POSIX worker with a pinned executable and private OS identity. Configure
the host with a single `harness` engine named `claude-code`. Keep the
existing AI SDK path for other installations. Register the native factory
in a dedicated registry and supply its runner through the engine ports.

```ts
const native = createClaudeCodeFactory({
  executable: approvedClaudeBinary,
  model: "claude-sonnet-5-5",
  authorize: signal => grant.check(signal),
  credential: signal => ownerBroker.resolve("owner://ANTHROPIC_API_KEY", signal),
  maxInputTokens: 16000,
  maxOutputTokens: 8000,
  timeoutMs: 30000,
})
const registry = createHarnessRegistry()
registry.register(native)
const ports: AgentEnginePorts = {
  trustedConfig,
  authorizeEngine: engine =>
    engine.kind === "harness" && engine.model === native.id && grant.active(),
  harnessRunner: async id => registry.resolve(id, native.capabilities),
}
```

The callback must check the same account, role, model and billing grant on
each invocation. Supply an owner-store broker scoped to that grant. Each
turn uses bare print mode, private temporary home and working directories,
no tools, and a single-use API key helper over a private Unix socket.
The runner supplies the key through the helper's output and sends the
prompt over stdin. It supports no subscription login, continuation, model
fallback or endpoint override. The host must isolate the executable,
restrict network egress and provide a short private temporary path.
Process groups cover descendants that remain in the group.

The default instructions cover conflict resolution. For code review,
construct a separate factory with trusted review `instructions` and apply
the review schema to the returned JSON. The runner requests an output cap,
checks reported input including cache creation and reads, and rejects
unknown usage, model changes and over-budget results. Reported usage
arrives after inference. Enforce hard spend limits independently at the
provider and set an overall deadline on the caller's abort signal.
Disable the native port and drain active turns before replacing the binary.

**Policy** (all optional):

| Setting | Default | Meaning |
| --- | --- | --- |
| `queue.label` | `hobo-queue` | Label that puts an open pull request in the agent's queue |
| `queue.maxDepth` | 20 | Entries considered per pass |
| `queue.maxBatchSize` | 4 | Entries per batch, and enqueued per pass |
| `queue.maxWaitMinutes` | 240 | After this wait an entry cannot be passed by younger work |
| `queue.priorityLabels` | none | Labels planned first, in the order listed |
| `queue.rollup` | `false` | Publish a combined candidate branch (`suggest` only) |
| `resolution.protectedPaths` | none added | Extra globs the agent never resolves |
| `resolution.maxConflictedFiles` | 5 | More than this abstains |
| `resolution.maxConflictRegions` | 20 | More than this abstains |
| `resolution.maxFileBytes` | 262144 | A larger conflicted file abstains |
| `resolution.minConfidence` | 0.8 | A region answered below this abstains |
| `resolution.contextLines` | 12 | Unconflicted lines shown around each region |
| `resolution.maxRepairs` | 1 | Corrected resolutions after the required checks fail on one (0 to 3) |
| `resolution.structuredMerge` | `false` | Try mergiraf on each conflicted file before any engine ([below](#structured-merge)) |
| `commit.name`, `commit.email` | `hobo-ci-agent`, `hobo-ci-agent@users.noreply.github.com` | Author and committer of the agent's commits |
| `commit.signingKey` | none | A reference (`env:NAME`) to an unencrypted ed25519 key that signs every commit |
| `budget.maxInputTokens` | 60000 | Estimated prompt size above this abstains |
| `budget.maxOutputTokens` | 8000 | Output limit per file |
| `budget.maxTokensPerDay` | 2000000 | Tokens per UTC day, across repositories |
| `budget.timeoutSeconds` | 120 | Per engine call |
| `budget.maxResolutionsPerTick` | 2 | Model-backed resolutions started per pass |

## Structured merge

With `resolution.structuredMerge: true`, each conflicted file is first given
to [mergiraf](https://mergiraf.org) (0.20 or newer), which merges by syntax
tree for the languages it supports. A file it merges with no conflict left,
within the size bounds, and that passes the same parse and duplicate-name
checks, needs no model; anything else falls back to git's regions and the
engine. Install `mergiraf` on the agent's host; the agent checks for it at
start-up and refuses to start without it. It runs in an empty directory with
only `PATH` set, so it reads no repository settings and keeps nothing between
merges. A repair never uses it: a repair corrects the regions the checks
rejected.

A structured merge settles the whole file, so its text can differ from
git's merge outside the conflict regions too. The commit message says which
files it merged and names it in the `Hobo-Agent-Engine` trailer.

## Sign its commits

With `commit.signingKey`, every commit the agent writes carries an SSH
signature, so a branch that requires signed commits accepts its pushes. The
key is an unencrypted ed25519 key, PKCS#8 PEM (`openssl genpkey -algorithm
ed25519`) or OpenSSH (`ssh-keygen -t ed25519 -N ""`), in the environment
variable the reference names. Ed25519 signatures are deterministic, so a
signed merge keeps the same commit id from pass to pass.

GitHub shows a commit as verified when the public key is registered as an SSH
signing key on the account whose email is `commit.email`. A GitHub App's bot
account cannot hold one, so use a machine user's email and key.

## Run it with the relay

With an `agent` block in `.hobo/ci.json`, `hobo ci serve` starts the agent
beside the relay. Put each referenced model credential in the environment:

```sh
ANTHROPIC_API_KEY=... hobo ci serve --environment local
```

The agent's journal and clones go under `<HOBO_HOME>/ci/serve/agent`.
`hobo ci serve --no-agent` serves the same project without it.

The container image and other hosts of the Node relay start it through this
package's entry instead of the relay's own:

```sh
HOBO_CI_AGENT_CONFIG=.hobo/ci.json \
HOBO_CI_AGENT_DIR=/var/lib/hobo-ci/agent \
ANTHROPIC_API_KEY=... \
node packages/internal/providers/ci/queue-agent/dist/relay-main.js
```

It reads the relay's usual `HOBO_CI_*` settings. Without
`HOBO_CI_AGENT_CONFIG`, or when that file has no `agent` block, it starts the
relay exactly as the relay's own entry does. `HOBO_CI_AGENT_DIR` holds the
agent's journal (`agent.sqlite`) and one bare clone per repository.
`HOBO_CI_AGENT_INTERVAL_SECONDS` sets the pass interval (60).
It starts only as the process's own entry: a bundle that includes this module,
such as `hobo-mcp`'s, is built with `HOBO_CI_RELEASE_BUILD=1` defined, and
`runsAsEntry` then never starts the relay.

The agent runs as a second worker beside the relay's tick. It never delays
job dispatch, one pass runs at a time, and shutdown waits for a pass in
flight. Each repository's pass is logged as `agent.pass` (counts only), each
engine that gave no answer as `agent.engine_failed` with the engine id, a
fixed reason (`http`, `timeout`, `malformed-answer`, `error`) and the HTTP
status (402 for an unpaid account, 401 for a bad key), and a failed pass as
`agent.tick_failed`. No log entry carries repository or model text.

The relay's GitHub App needs `contents: write` and `pull_requests: write` for
`suggest` and `apply` (the App manifest in `@hobo/ci-gh-actions` already
requests both), and `apply` needs the merge queue enabled on the base branch.
Git reaches GitHub with a short-lived installation token sent as a header on
each fetch and push; it is never written to the clone.

### Scheduled evidence

An embedded relay or daemon can pass an optional `evidence` scheduler
from `@hobo/ci-agent/relay`. No role starts from a repository setting,
including an existing `apply` grant. Start with an installation scoped to
metadata and pull requests (read only). Use a separate transport from any
publisher. The existing GitHub App transport fixes the origin and refuses
redirects. The evidence reader allows only pull list, detail and files GETs
for the connected repository, up to 2 MiB per response.

```ts
const evidence = createEvidenceScheduler({
  read: githubEvidenceRead(readOnlyApp),
  queueEnabled: () => false,
  schedules: {
    review: {
      intervalMs: 60000,
      enabled: connection => grants.canReview(connection),
      run: async ({ review }, signal) => {
        signal.throwIfAborted()
        preview({ number: review.number, files: review.files.length })
      },
    },
  },
})
```

Use the same convention for `stewardship`, `analytics` and `issues`.
Each grant is checked before dispatch. The scheduler grants no write
authority. Keep publication behind separate approval, revision checks
and durable reconciliation. A failed role cools down for its interval.
The relay tick bounds the schedule resolution. Each pass scans five open
pulls per due page with independent, role cursors. Supply `journalPath` in a private host directory
for SQLite persistence. A single scheduler owns that file. Pending hints
survive restart. Completed delivery hashes expire after seven days and
review digests after thirty days. Without a path all state is in memory.
No patch text, log body, credential or raw event goes into this journal.
For repository context, `collectRepositoryEvidence` requires Contents read.
It fetches commit and tree metadata for both reviewed revisions, with up to 32 GETs per pull. It returns paths and object IDs for known package manifests along changed paths, changed test files and the highest priority CODEOWNERS file. These references confer no approval authority. The collector never downloads blobs or checks out pull code. Treat an undefined result as unavailable evidence, including when trees are truncated or the request budget is exhausted.

For analytics, `collectWorkflowEvidence` additionally requires Actions read.
It links jobs to one head and run attempt, retaining timings and references
only. More than ten runs or 100 jobs per run marks evidence incomplete. Only stewardship receives incomplete or closed
observations. Draft and cross-repository pulls skip file reads. This path
does no checkout, workflow validation, workflow edits or model calls.
Changed revisions discard the capture. Missing patches, sensitive-looking
added lines and budget overruns withhold the review text. Apply any further
repository-specific data policy before sending content to a provider.

Hosts with a separate authenticated event endpoint can supply `events`
with the App's actor ID and a signature verifier over the original body.
Call `receive(event, body, signature)` on the scheduler to prioritize a pull
or request a rescan on the next tick. The verifier must authenticate the raw
bytes with a trusted webhook secret. Delivery bodies never supply diff
content or authorization. The scheduler coalesces notifications and ignores
the App's own events. Without that endpoint the existing workflow ingress
is unchanged and only periodic scans run. A signed check or workflow event pointing to one pull prioritizes that pull.
Stewardship rotates through two previously observed pulls per page in addition
to the open list. The SQLite journal retains their numbers across restarts.
On a closed or merged observation, use the optional `retired` callback to
discard local reminders. Make it idempotent by installation, repository,
pull number and revision. It grants no publishing permission. Pulls never
observed before closure require a separate historical backfill.

For an emergency pause return false from all grant callbacks, including
`queueEnabled` to also pause the existing queue. Stop the host to cancel
active evidence work. To downgrade, remove the scheduler port and restore
the original queue policy. Omitting `queueEnabled` enables legacy queue
behavior. Run the queue-agent evidence and relay tests for transport,
capture, scheduling and shutdown fixtures.

### Maintain an offline evidence journal

Stop the scheduler and revoke its grants. Use the trusted host’s
`maintainEvidenceJournal` from `@hobo/ci-agent/relay` with an existing private
absolute journal path, a verified connection and the host clock in milliseconds.
Never accept a journal path or an authorization decision from a model.

```ts
const report = maintainEvidenceJournal({
  path: approvedJournal,
  connection: { installationId, repository },
  action: "export",
  nowMs: Date.now(),
  check: request => ownerPolicy.checkMaintenance(request),
})
```

The synchronous policy must bind the path, exact repository spelling,
installation, operation and time to the operator’s permission. Return
`authorized`, `offline` and `revoked` as true and `held` as false only after
checking the current grant and legal holds. The host checks twice, including
immediately before commit. Keep hold decisions and tombstones outside the
journal. A missing decision or a policy change stops the operation.

- `export` returns counts and selected metadata, including pull numbers,
  times, digests and cursor positions. Thread snapshots stay private. An
  invalid row or more than 10,000 rows per category fails the export.
- `expire` removes acknowledged deliveries older than seven days and
  review receipts and thread checkpoints at thirty days. Pending
  deliveries, active tracking and cursors remain.
- `erase` removes all five categories for that connection, including
  pending work. Reconcile uncertain publications before erasing. Retain
  mutation receipts and exception records under the owner’s separate policy.

Repeat for every repository and private journal of the installation, including
preview copies. Before activating any restored backup, apply the independent
deletion register again. Require zero counts from a fresh export for every
erased connection and compare unaffected tenant counts. Keep a failed restore
offline. SQL deletion is logical. Separately retire encrypted volume keys,
WAL copies, backups and prior exports under the owner’s retention policy.

## Run it on its own

The agent also runs as a process of its own, beside any relay host: the box
worker, a container, or a machine next to a relay on Vercel. Vercel
Functions cannot host it, since the agent needs `git` and a disk. It needs
the GitHub App's credentials and the repositories to watch, not the relay's
store:

```sh
HOBO_CI_AGENT_CONFIG=.hobo/ci.json \
HOBO_CI_AGENT_DIR=/var/lib/hobo-ci/agent \
HOBO_CI_AGENT_REPOSITORIES=acme/api,acme/web \
HOBO_CI_GITHUB_APP_ID=123456 \
HOBO_CI_GITHUB_APP_KEY_FILE=/run/secrets/app.pem \
ANTHROPIC_API_KEY=... \
pnpm --filter @hobo/ci-agent agent
```

It looks up each repository's App installation, skips one the App is not
installed on, and drains a pass in flight on SIGTERM.

To check a real installation before trusting it, run one pass and exit:
`pnpm --filter @hobo/ci-agent acceptance:live` with the same settings and
`mode: "observe"`. It reads the queue and plans it, writes nothing to
GitHub, and exits non-zero if the pass fails.

## Embed it

To embed the agent in your own host, build it from parts:

```ts
import { createRelayAgent } from "@hobo/ci-agent/relay";
import { createConfiguredEngines, environmentCredentials } from "@hobo/ci-agent/ai-sdk";
import { parseAgentConfig } from "@hobo/ci-agent/config";

const config = parseAgentConfig(agentBlockJson);
const agent = createRelayAgent({
  config,
  connections,
  token: (installationId) => github.installationToken(installationId),
  stateDirectory: "/var/lib/hobo-ci/agent",
  engines: await createConfiguredEngines(config, { credential: environmentCredentials(process.env) }),
});
createRelayHost({ ...relayOptions, agent });
```

### Engineering role composition

Use `createEngineeringSchedules(host)` for optional review, stewardship,
analytics and issue handlers. Supply the returned schedule map to a trusted
host scheduler. Each entry defines its own interval, a live installation
grant and a cancellable handler. Omitted roles stay off. Keep the in-flight
limit and job deadlines in the host scheduler.

For each pinned pull snapshot, resolve the current installation, account,
policy, visibility, author, App, base and head through `host.target`.
Return no target when access is missing or ambiguous. The review runner
must be a fresh, tool-free session. Provide known finding IDs from the
current review thread to avoid repeated feedback.

For scheduler-managed reconciliation, set `review.verifyFixes` in place of
`review.known`. Pass the complete schedules to `createEvidenceScheduler`
with a private persistent `journalPath` owned by one scheduler. The verifier
receives the current evidence, previous thread snapshot and cancellation
signal. Return an empty array unless an independent check confirms a fix.
Each confirmation must identify the installation, repository, pull number,
prior head, current base and head, and outstanding finding ID. Never use the
review runner's own response to confirm a fix. The runner gets no thread
history. A recurring finding remains open even with a confirmation.

After proposals succeed and the target is rechecked, SQLite commits the
receipt and reviewed snapshot together. A snapshot retains base and head
hashes and up to 4,096 unresolved finding IDs per installation, repository
and pull for 30 days. Reads enforce expiry of both receipts and snapshots
even after an idle restart. The next receipt write prunes expired rows.
Overflow stops proposals. Abstention leaves the last
reviewed snapshot intact. Before migration or after expiry, reconcile
against existing publications at the proposal sink. Keep that sink idempotent
by marker so a crash between proposal and local commit can safely retry.
These records grant no GitHub write or thread-resolution authority.
Remove the verifier to return to host-managed finding IDs.

Stewardship reads the
queue, checks, ownership and reminder history. Analytics inspects supplied
workflow text as data and reports comparable job windows. Only the separate
issues role can propose an improvement. Supply measured windows for the
same workflow and job. Missing history, uncertain routing or small samples
must never be filled with invented measurements.

The `propose` callback receives a prepared intent after a second identity
and revision check. In a preview this callback records the action and digest
only. Production hosts must bind the intent digest to an approved operation
and call `engineeringOperationPorts(intent, hosts)` with the original prepared
object. Supply a publication host for reviews and readiness or an improvement
host for workflow issues. The returned `action` is the capability to request
for the `ci-publisher` operation role. Inline reviews use `publish-review`.
Readiness comments and improvement issues use `publish-issue` because both
require GitHub Issues permission. Each approval still binds the exact intent
digest, installation, policy, target and revision.

Pass the returned dispatch and lookup functions to `executeAgentOperation`
with a trusted journal, grant verifier and receipt verifier. Never expose
these functions to a model. Dispatch requires a reserved lease. Lookup
requires a reconciliation lease and never publishes. A mismatched role,
action or lease fails before GitHub access. To pause, revoke publication
grants and reconcile outstanding reservations before resuming.
Keep write credentials in the operation executor. Confirm current authority
there before dispatch and reconcile lost acknowledgements before retrying.
Never grant review, issue or approval rights from the queue's apply mode.
Pause roles by revoking their grants and cancelling their active signals.

## Guardrails

What the agent will not do, and where that is enforced:

- **It does not merge, approve, or push to the base branch.** It has no code
  path that calls a merge or review API. The workspace refuses any push that
  is not a fast-forward, and refuses branches owned by a merge queue
  (`gh-readonly-queue/`, `mergify/merge-queue/`, `gtmq_`).
- **A model cannot change a line git already merged.** The engine returns
  text for conflict regions only. The file is rebuilt from git's own merge
  output with those regions filled in, so everything outside a region is
  copied through. Only the opt-in structured merge, which is deterministic,
  settles a whole file.
- **The engine has no tools.** It is sent conflict text as one JSON document
  and returns structured text. It has no repository access, no network and no
  credentials. Pull request titles, descriptions and comments are never sent.
- **Some paths are never resolved**, whatever a repository configures:
  `.github/**`, `.hobo/**`, `CODEOWNERS`, and package-manager lockfiles. A
  conflict in one hands the whole merge to a person.
- **`apply` needs required checks.** Unreviewed model output only enters a
  pull request branch or the merge queue when the base branch is confirmed to
  require status checks; otherwise the pass only suggests.
- **A resolved file must still be well-formed.** A TypeScript, JavaScript,
  JSON or YAML file that parsed on both sides must parse after resolution,
  and a script must not declare a top-level name twice where neither side
  did. Otherwise the merge abstains. These are deterministic checks: a
  resolution that passes them can still be wrong.
- **A failed resolution is repaired at most `maxRepairs` times.** Check
  output reaches the engine as data, bounded and stripped of control
  characters, beside its earlier answer. A pull request branch someone else
  has pushed to since is never repaired.
- **It abstains rather than guesses.** Binary files, a delete against a
  modify, renames, mode changes, oversized files, too many files or regions,
  an answer below `minConfidence`, and replacement text that contains conflict
  markers, is far larger than the region, or repeats the settled line just
  before or after it all end the attempt. A second
  engine is never asked for a more confident answer to the same question.
- **One attempt per merge.** An attempt is keyed by the two commits and the
  policy. Its outcome is journalled, and the same pair is not tried again,
  including after a restart. Reaching the daily budget is the exception: that
  merge is retried the next day. A resolution whose push failed is published
  on a later pass without asking the model again.
- **Budgets hold across calls.** Each file with conflicts is its own model
  call, and an attempt reserves output tokens for every one of them before it
  starts. A fallback engine is only tried while the day's budget still covers
  a full attempt.
- **Reasons are fixed codes.** Journal entries, logs and errors never carry
  model output or repository text.

Each merge commit says in its message that it was written by an agent and has
not been reviewed, and carries `Hobo-Agent-Resolution` and `Hobo-Agent-Engine`
trailers.

## Merge queue behavior

- **Entries already in GitHub's merge queue are never reordered.** Moving
  one rebuilds every merge group behind it.
- **Peer conflicts wait.** A pull request that conflicts with one ahead of it
  is not queued with it; it is resolved against the base branch once that one
  merges. Rollup is the exception, on a branch of its own.
- **Batches are split by GitHub, not by the agent.** Each entry in GitHub's
  merge queue gets its own cumulative merge group, so a failure is attributed
  to one entry and ejects it. The agent's part is to notice the ejection,
  never re-add that commit, and batch the entry alone in its plan.
- **Speculation is GitHub's.** GitHub builds each entry's merge group on top
  of those ahead and sizes the concurrency. An adaptive window or a
  success-probability ordering, as in Uber's SubmitQueue, would need the
  agent to run builds itself. The agent orders by conflicts, priority and
  age, and never queues two entries that conflict.
- **No automatic revert.** The agent never writes the base branch, and every
  commit there passed the required checks in a merge group. A failure after
  merge is a gap in those checks, for a person to fix.
- **The required checks are the verification.** The agent's own checks are
  structural: parsing and duplicate names, not types or tests. `apply`
  confirms that the base branch requires at least one named check; whether
  those checks cover a change is the repository owner's decision.
- **A repair sees check summaries, not full logs.** Check-run titles,
  summaries and annotations are bounded and come with the same GraphQL
  query. Full logs would need another permission, can hold secrets a job
  printed, and put far more untrusted text in front of a model.

## Layout

| Path | What |
| --- | --- |
| [Core planner](../../../ci/agent/src/planner.ts) | The deterministic queue planner |
| [Core conflict](../../../ci/agent/src/conflict.ts) | Conflict-region parsing and file reassembly |
| [Core resolver](../../../ci/agent/src/resolver.ts) | Eligibility, recorded resolutions, budgets, engine fallback, answer checks |
| [Core structured-merge](../../../ci/agent/src/structured-merge.ts) | mergiraf as the structured merge |
| [Core agent](../../../ci/agent/src/agent.ts) | One pass: observe, plan, resolve, publish |
| `src/ai-sdk-engine.ts` | Engines over AI SDK models (`./ai-sdk`) |
| `src/harness-engine.ts` | Engines over coding-agent runtimes |
| [Core verify](../../../ci/agent/src/verify.ts) | Parse and duplicate-declaration checks of a resolved file |
| [Core signing](../../../ci/agent/src/signing.ts) | SSH commit signatures |
| [Core git-workspace](../../../ci/agent/src/git-workspace.ts) | Trial merge, commit and push with git plumbing (`./git`) |
| `src/github-queue.ts` | GitHub merge queue over GraphQL (`./github`) |
| [Core sqlite-journal](../../../ci/agent/src/sqlite-journal.ts) | The durable journal (`./sqlite`) |
| `src/relay.ts`, `src/relay-main.ts` | Composition with the relay (`./relay`) |
| `src/daemon-main.ts` | The agent on its own (`./daemon`) |
| [`data-models/`](../../../ci/agent/data-models/README.md) | Protobuf and CUE for every record |
| [`contracts/`](contracts/README.md) | Pacts for the GitHub and engine boundaries |
| `eval/` | The merge-conflict replay eval ([Compare engine settings](#compare-engine-settings)) |

## How it is verified

| Suite | What it covers |
| --- | --- |
| [Core tests](../../../ci/agent/test/) | Queue planning, conflict resolution, verification, journal, signing and Git workspace behavior |
| [Adapter tests](test/) | Relay and daemon behavior against temporary Git repositories, plus engine configuration and SDK integration |
| `contracts/github-schema.test.ts` | Every GraphQL operation the agent sends, validated against GitHub's published schema (vendored in `contracts/github-schema.graphql.gz`; `pnpm contracts:github-schema` refreshes it) |
| `contracts/*.consumer.test.ts` | The GitHub GraphQL adapter against its queue Pact, plus the AI SDK prompt and core resolver against the shared resolution engine Pact |
| `test/ai-sdk-engine.test.ts`, `test/harness-engine.test.ts` | The engines over the AI SDK's mock model and harness |
| `acceptance/` (`test:live`) | One pass with a real model against real `git`: an OpenAI-compatible server at `HOBO_CI_AGENT_LIVE_BASE_URL` (a local llama.cpp or Ollama server with an open-weights model costs nothing), or else the AI Gateway with `AI_GATEWAY_API_KEY`; `HOBO_CI_AGENT_LIVE_MODEL` picks the model |
| `test/emulated-github.test.ts` | The daemon and the relay agent, unchanged, against an emulated GitHub: [`emulate`](https://github.com/vercel-labs/emulate)'s GitHub API for the App installation lookup and token minting (the App's JWT is verified), pull requests, labels, comments, check runs with annotations and branch protection; a real git remote the agent fetches from and pushes to, mirrored into the emulator at the same object ids; and every GraphQL operation the agent sends executed against GitHub's published schema (`contracts/github-schema.graphql.gz`) over the emulator's state. It covers enqueueing clean work in label order, resolving a base conflict on the pull request branch, a repair from failing check annotations, enqueueing once the checks pass, required checks set by a ruleset alone, waiting without a repair when checks failed only for infrastructure (a timed-out run and a status `error`), and the `suggest` fallback without required checks. The emulator has no merge queue, timeline events, rulesets or commit statuses, and does not move a pull request's head on a push, so `test/support/emulated-github.ts` keeps those itself, as GitHub would report them through the same schema, and takes a pull request's head from its branch |
| `acceptance/live-github.live.test.ts` (`test:live`) | One `suggest` pass against a real GitHub repository at `HOBO_CI_AGENT_LIVE_GITHUB_REMOTE`, through git's own credentials, with a local model at `HOBO_CI_AGENT_LIVE_BASE_URL`. It pushes orphan scratch branches under `hobo-agent/live-test/`, lets the agent fetch them from GitHub and resolve their conflict, and reads the agent's merge commit back from `hobo-agent/resolve/…` on GitHub. It opens no pull request, so a queue entry's `refs/pull/<n>/head` is read from the head branch. It deletes the branches it pushed and the agent's result branch when it finishes |
| `acceptance:live` | One `observe` pass against a real GitHub installation |

## Test it

```sh
pnpm exec turbo run build --filter=@hobo/ci-agent...
pnpm --filter @hobo/ci-agent-core --filter @hobo/ci-agent test
```

The suites need `git` 2.38 or newer. `test` uses no network; `test:live`
calls the model:

```sh
AI_GATEWAY_API_KEY=... pnpm --filter @hobo/ci-agent test:live
HOBO_CI_AGENT_LIVE_BASE_URL=http://127.0.0.1:8080/v1 HOBO_CI_AGENT_LIVE_MODEL=qwen2.5-coder-3b \
  pnpm --filter @hobo/ci-agent test:live
```

With `HOBO_CI_AGENT_LIVE_GITHUB_REMOTE=https://github.com/<owner>/<repo>` as
well, the same run also makes a pass against that GitHub repository.

## Compare engine settings

`eval/replay-eval.mts` replays 30 real merge conflicts from HoBo's pull
request branches through `resolveConflicts` and `createAiSdkEngine`, with the
policy and budget that `.hobo/ci.json` gives, and grades each case against the
merge its author committed. Use it to compare an engine's model and effort on
cost per correct resolution before changing `.hobo/ci.json`.

`eval/cases.json` holds only commit identifiers; the runner re-derives each
conflict with `git merge-tree`. The cases were drawn from pull request merges
whose parents conflict in text files the agent would send to an engine, whose
committed result splits back into one text per region, with one case per set
of conflicted paths and ten from each size third, by a fixed seed. Fetch the
commits once:

```sh
git fetch --unshallow origin
git fetch origin '+refs/pull/*/head:refs/remotes/pr/*'
```

Each case ends as one of:

| Outcome | Meaning |
| --- | --- |
| `correct` | Applied, and every file equals the committed merge, ignoring trailing whitespace |
| `differs` | Applied, but a file differs; the file is kept under `differs/` for review, since it may be an equivalent resolution |
| `deferred` | The agent abstained and a person merges it |
| `error` | The engine call failed; not counted in the rates |

The stub variants cost nothing and set the floor a model has to beat:
`stub-ours` (always the pull request's side) is correct on 30% of cases and
`stub-theirs` on 3%. A Claude variant calls the Messages API with
`ANTHROPIC_API_KEY` and bills it: one pass is 58 calls, about $1–2 on
`claude-sonnet-5-5` and at most $4.64 at the 8,000-token output cap. With 30
cases and two repetitions, differences under about 13 points are noise.

```sh
pnpm --filter @hobo/ci-agent build
node --experimental-strip-types eval/replay-eval.mts --variant stub-ours
ANTHROPIC_API_KEY=... node --experimental-strip-types eval/replay-eval.mts \
  --variant sonnet-medium --model claude-sonnet-5-5 --effort medium --reps 2
```

`--via ant` signs in through the Claude Console's `ant` CLI instead of a key:
run `ant auth login` once, and each request sends the short-lived access token
from `ant auth print-credentials --access-token`. `--via gateway` sends the same requests through the AI Gateway with
`AI_GATEWAY_API_KEY` instead (the model becomes `anthropic/claude-sonnet-5.5`);
`providerOptions.anthropic.effort` passes through unchanged.

Results go to `eval/.tmp/runs/<variant>/`: `results.jsonl` (outcome, tokens,
thinking tokens, truncated calls and cost per case), `summary.json`, and the
differing files.

## Advisory publication

`reviewPublications` and `readinessPublication` construct comment intents from redacted review output or a readiness assessment. Render the complete proposed body for approval. The trusted host must verify current installation, bot ID, repository visibility, PR author, head and base, changed-line evidence, applicable grants, opt-out, cooldown and policy. Only explicitly allowed actions in suggest mode can write. Legacy apply grants no rights here.

Bind the installation ID as the decimal tenant, the returned GitHub resource as the target, and the action, revision, policy and intent digest to the approved runtime task. Compose `engineeringOperationPorts(intent, { publication })` with the runtime's `executeAgentOperation` and a durable store with conditional append. Only the runtime may call dispatch or lookup. Use distinct read and write credentials restricted to that installation and repository. Review comments require pull request write and readiness notes request issues write. A failed or uncertain dispatch must be reconciled through lookup after lease expiry. If no verifiable bot-owned receipt exists, hold for human reconciliation. Do not retry a POST.

Current policy is checked again after minting the write token. GitHub does not support an atomic PR-head precondition on general issue comments. The visible summary includes its revision and inline comments pin the reviewed commit. Resolved or moved findings never get re-opened automatically. The default relay does not enable these ports.

## Workflow improvement issues

`improvementProposal(scope, before, after)` evaluates a single matched job cohort. Supply the stable workflow and job identifiers and the applicable deterministic CI health signal when one exists. The issue omits private identifiers and logs. It includes run links, matched sample counts and latency percentiles. `verify-closure` is an advisory signal for an operator to verify an implemented fix. The adapter has no close or reopen action.

Use `engineeringOperationPorts(intent, { improvement })` with the same durable runtime approval and reconciliation flow. All detectors must share the installation tenant and fingerprint target. Enforce quotas in `reserveWindow` with a durable, atomic reservation keyed by installation, repository, budget window and operation digest. Keep issues disabled until the host provides this guarantee and a separate installation-scoped issues write token.

For a single writer host, open `openIssueLedger(path)` on a durable private
SQLite file and pass its `claimMutation` to all issue hosts. Close it after
the last in-flight operation drains. Multi-host writers need an equivalent
shared atomic insert-if-absent authority. The key binds the issue fingerprint
and prior acknowledged version, independent of the triggering detector or
run. Retain claims after timeouts, restarts and lost responses. A failed
lookup cannot authorize another create. Require manual reconciliation when
the target state remains uncertain. Preserve this ledger on downgrade.

When a fix lands, set `issues.observe` to return a `resolution` containing
the prior approved proposal and verified implementation time in epoch
milliseconds. Reconstruct that proposal from the original approved inputs
on restart. Bind `priorNumber` and `priorDigest` to the confirmed GitHub
receipt. Supply the original baseline and an equal-length window entirely
after the fix. The optional `issues.closure` host validates the active scope
and re-reads the open, unlocked thread before recommending human review.
The recommendation requires a different revision, lower p95, no median
regression and complete successful first attempts without runner fallback.
Owner edits or ambiguous matches halt the recommendation. Do not translate
a recommendation into an automatic close.

For updates, retain the acknowledged issue number and returned body digest. Set `priorNumber` and `priorDigest` from that record when preparing a new approval. A missing or modified thread, owner edit, ambiguous match, deterministic health issue or incomplete search stops publication. Rate limits and ambiguous writes require reconciliation. Verify owner overrides again when handling concurrent edits, as GitHub issue updates lack an atomic body precondition.

## Engineering pilot operator runbook

The provider defaults to no engineering publication. A pilot requires an authorized installation owner, a separate backup operator, a designated relay host, signed scope and prior approval for each effect. No pilot is selected by this package.

### Local rehearsal

From a clean checkout with repository tools and dependencies installed, run

```sh
pnpm --filter @hobo/ci-agent test test/pilot.test.ts test/publication.test.ts test/improvement.test.ts
```

Confirm that Vitest selects three test files. The fixtures use a synthetic repository, mock credentials and intercepted requests. A verifier callback simulates signature decisions. Before enrollment, separately verify the complete signed scope against the trusted release key and confirm that changing the owner invalidates the signature.

Verify an empty dashboard shows all roles unobserved. Check observe-only mode, a rejected signature, a paused window, a denied action, lost acknowledgment, quota exhaustion and a previous owner edit. Have a second operator repeat in an isolated checkout and retain redacted results and exact revision in the release record.

### Enrollment and staging

1. Record repository, installation, app and bot IDs, owner, backup, escalation channel, host, policy version, boundary for code and log retention, expiry, observation window and token, comment and issue limits. Pin the tested relay image and a different known-good rollback image by SHA-256. Keep this record and approval signatures outside the repository.
2. Restrict the GitHub App to this repository. Start with metadata, contents, pull requests, issues, checks and Actions read permissions as needed. Verify webhook signatures and ignore self-generated events. Keep signing material in the host credential store and mint short-lived installation tokens on demand. Never pass GitHub credentials into inference.
3. Supply a verifier of the complete signed `PilotScope` against a trusted release key. Refresh `PilotWindow` from the host’s durable quota ledger. Call `pilotPermissions` before scheduling and when rechecking publication. Its flags cap the existing policy. Intersect them with grants and approved roles. Reserve capacity atomically before spending. A new window requires a fresh observation.
4. Set only `observe` after enrollment. Keep comments and issues off while confirming queue isolation, redaction, both selected harnesses, independent review quality and matched measurement windows. Record exceptions and operator approvals. Enable `comments` and `issues` separately only after explicit authorization and the corresponding restricted app grants. Route each approved operation through the runtime store. Never give the pilot merge, branch or workflow editing rights.

### Monitoring and response

Feed ordered, deduplicated role observations for the active window into `pilotDashboard`. Use per-event deltas for writes and prevented duplicates. The resulting view shows latest role state, peak wait for an owner and queue lag, failure categories, write counts and quota use. Missing observations mean unknown health. Investigate transport errors through read-only reconciliation. Escalate missing scope, authorization errors, stalled queues or missing telemetry to the owner and backup before resuming.

On any unauthorized or stale publication, lost protection, unexplained duplicate or boundary breach, set the host pause flag and disable the schedules. Revoke write grants and stop issuing tokens. Drain or cancel outstanding work, preserve the sealed journal and reconcile in-flight effects. Rotate compromised app keys and webhook secrets, verify read-only connectivity, then revoke superseded credentials. Deploy the pinned rollback image with publication disabled and verify the ordinary queue still operates. Retire pilot-only app grants, schedules, temporary checkouts and expired evidence under the approved retention policy. Re-enrollment requires a fresh signed scope.
