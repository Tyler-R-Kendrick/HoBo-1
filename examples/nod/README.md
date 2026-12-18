# Chat with your own Nod assistant

Deploy [Nod](https://nod.n8n.io/), n8n’s personal assistant, as a single
[HoBo Bindle](src/bindle.ts). Open the native Nod interface and try asking it
to turn some meeting notes into a checklist. The model runs on your CPU.
You don’t need a hosted model account.

This local edition can chat and work with files. Its browser and workspace
have no network access, so web research, connected apps, external sites and
hosted models are unavailable. The sign-in page listens only on this machine’s
loopback interface. Use synthetic data when trying it out.

## Choose a model before buying hosting

For this local edition, start with the bundled CPU model on a host that
meets the requirements below. It needs no model account and a first reply
can take several minutes. For a future hosted pilot, verify an owner’s
eligible plan and a successful native Nod model check before approving
hosting. If a plan is ineligible, review a separately billed API option
the owner chooses or use the local edition. Keep the managed purchase
pending when neither path fits.

| Path | What the owner does | Evidence |
| --- | --- | --- |
| Existing ChatGPT plan | Use **Settings → Models** in Nod and sign in. Nod documents a **Callback URL** field in Nod for a hosted server when the browser return page does not load. | Upstream documents Plus or Pro eligibility. HoBo remote verification and elapsed time are pending. |
| Owner-funded API model | Enter the owner’s key directly in **Settings → Models** in Nod. Check the selected model, paid quota, data terms and spending limits with the provider. | Upstream documents API-key connection and Nod Usage. No paid connection was exercised here. |
| Sponsor-funded allowance | Review an offer only after terms and provider approval are verified. | Paper estimate only. No funded connection is offered. |

The [Nod model connection](https://nod.n8n.io/docs/connect/models/) and
[spending](https://nod.n8n.io/docs/use/spending/) docs were checked on
December 16, 2026. Connection support in those docs is upstream evidence.
HoBo does not use it as a live readiness result.

For a paper budget, assume ten owners, twenty turns per owner, 4,000 input
tokens and 1,000 output tokens per turn. That is 800,000 input and 200,000
output tokens. At the [Gemini 3.8 Flash paid rates](https://ai.google.dev/gemini-api/docs/pricing#gemini-3.8-flash)
published on December 16, 2026, the cohort estimate is USD 1.35 through
December 31 and USD 2.70 from January 1, 2027. It uses standard text rates,
with no additional model attempts, caching, tools, or host costs. Count
thinking tokens within the output assumption. Verify current rates before
using these assumptions to compare plans.

Any future pilot allowance needs its own approval, per-owner authentication,
a request and cost limit, an expiry, and a way to revoke unused capacity.
Resolve provider terms and quota enforcement before use. An owner can choose
their own plan separately when the allowance ends.

## Start the assistant

Use a single-owner Linux amd64 machine with Docker Engine 28 or newer,
Compose v2, Git, tar, Node 24, pnpm 10.33.4 and a `hobo` CLI with local
container support. Allow 50 GB of free disk for the model, images and
builds. We recommend 16 GB RAM and at least four CPU cores. Keep port
4312 free.

1. Get the Bindle from the HoBo repository. If you already have the
   checkout, start at its root and skip the first two lines. The installed
   CLI handles deployment. This example also imports the workspace’s
   `@hobo/bindles` library, so install and build its dependencies once.

   ```sh
   git clone --depth 1 https://github.com/Hobo-Labs/HoBo.git
   cd HoBo
   pnpm --filter hobo-design --filter '@hobo/example-nod...' install --frozen-lockfile --ignore-scripts
   pnpm exec turbo run build --filter=@hobo/example-nod
   cd examples/nod
   ```

   Review the [local services](local.compose.json) and
   [preparation script](prepare.mts). The restricted runtime proxy needs
   the host Docker socket. Docker administrators can access this installation,
   including its credentials. Use a dedicated host you control.
2. Connect your [owner store](../../docs/development/agent-tooling.md) for
   the absolute path to this directory, using HoBo MCP’s
   `choose_secret_store` with family `cd`. Sign in through your private
   owner channel. The store holds the sign-in token, database password
   and encryption key for this project.
3. Run these commands from `examples/nod`. Use the same HoBo home and
   project directory for every command.

   ```sh
   export HOBO_HOME="${HOBO_HOME:-$HOME/.hobo}"
   node prepare.mts --approve-local --home "$HOBO_HOME"
   hobo doctor
   hobo up
   ```

   Preparation fetches the pinned Nod source, verifies the model and proxy,
   builds three images and records approval outside the project. You don’t
   need a separate Nod checkout, n8n installation or HoBo CD setup.
   The script prints the name of the sign-in entry. HoBo starts the services,
   creates the owner entries on first deployment and waits for readiness.
   Recheck the files and repeat preparation if the approved assets change.

4. Open [Nod on this computer](http://127.0.0.1:4312/). Copy the value of
   the printed sign-in entry from your owner store into Nod’s access form.
   Keep it out of chat and the terminal. Finish onboarding with the local
   **Qwen3.5-2B** model. You can skip connecting accounts.
5. Ask “Which meeting is earlier, Friday at 4 pm or Friday at 2 pm?”
   Expect 2 pm. Reload the page and check that the conversation persists.
   The first answer can take several minutes on CPU. This small model can make
   mistakes. Review answers before relying on them.

Run `hobo down` in the same directory to stop the services. The five named
volumes keep conversations, files, installed tools and browser data.
Run `hobo up` again to resume. Keep backups of the volumes and your original
owner entries together. A different project path identifies a new installation.
If credentials are missing, reconnect the same store and recover the original
entries from its history.

To preview local storage before pausing or deleting an installation, run
`node examples/nod/src/teardown-preview.mts pause` or
`node examples/nod/src/teardown-preview.mts delete` from the repository root.
The command lists named volumes from the shipped layout so you can review
what to keep or back up. Verify the actual installation before removing
anything. Hosting charges, retained backups and separate model billing
require their own checks.

## Open Nod from another computer

The Bindle leaves port 4311 free for a separate private preview. It starts
no public listener or pairing service. To use your own computer with a
remote station, first start the Bindle there. If you have SSH access, run
the following command **on your computer**. Replace `owner@station` with
your SSH destination and verify the station’s host key.

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:4312:127.0.0.1:4312 owner@station
```

Confirm that SSH connected and the forward succeeded **before opening
Nod**. If the port is busy, another program could receive your browser’s
cookies. Cookies for `127.0.0.1` can travel across ports. Use a fresh,
dedicated browser profile, open [Nod](http://127.0.0.1:4312/) and sign in
as in step 4. When finished, sign out, clear the profile’s site data and
close the browser before stopping the tunnel with Ctrl+C.

Nod checks the request host and origin. A public port forward or a preview
that simply passes its own hostname to Nod can fail even when the Bindle
is healthy. Never publish the port or share the owner token. A private
preview gateway must authenticate the owner, enforce its own origin before
forwarding requests and preserve streamed responses. An authenticated
browser has full access to the assistant.

## Upgrade from port 4311

Sign out of the old installation and clear its site data before retiring
the old address. Run `hobo down` before updating the project. Keep the same
directory, HoBo home, owner store and volumes. Review the changed files,
repeat preparation to approve the new relay and service configuration,
then run `hobo doctor` and `hobo up`. Update bookmarks and private forwarding
targets to port 4312. Sign in again and check that your history is present.

## Use a prepared machine offline

If you already have trusted local images from the pinned build, supply the
original model file and the pinned upstream proxy. This mode verifies assets
without pulling images, downloading files or rebuilding. The model stays in
place and must be readable by UID 1000.

```sh
node prepare.mts --approve-local --home "$HOBO_HOME" --offline \
  --model /opt/models/Qwen3.5-2B-Q4_K_M.gguf \
  --proxy /opt/nod/deployment/self-host/docker-proxy.mjs
hobo up
```

## What runs locally

The [Nod server](https://github.com/n8n-io/nod/tree/3ff582d06657b438ef8c2ad2f496290e8f0e4fc5)
uses Postgres and controls the browser and workspace through upstream’s
[restricted Docker proxy](https://github.com/n8n-io/nod/blob/3ff582d06657b438ef8c2ad2f496290e8f0e4fc5/deployment/self-host/docker-proxy.mjs).
Only that proxy mounts the socket. Its allowlist enforces the restriction.
The read-only mount alone cannot limit Docker API operations. The workspace
and browser use Docker’s `none` networking mode, which removes the need for
upstream’s privileged firewall service. Internal networks isolate the server,
storage and inference. Only ingress publishes a port, on loopback. Its
[health check](src/ingress.mts) expects the [anonymous session challenge](contracts/pacts/ingress-to-nod.pact.json).
Readiness confirms that Nod requires sign-in. Check a real reply and
reload the conversation separately as described in step 5.

[llama.cpp](https://github.com/ggml-org/llama.cpp) serves the
[Qwen3.5-2B Q4_K_M model](https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/tree/f6d5376be1edb4d416d56da11e5397a961aca8ae).
The [model adapter](src/model-api.mts) exposes the configured context size
to Nod and forwards streaming replies. It copies the llama.cpp catalog into
null-prototype records, so its fields stay data. The [privacy notice](owner.md)
explains what stays on the host. See Nod’s
[license](https://github.com/n8n-io/nod/blob/3ff582d06657b438ef8c2ad2f496290e8f0e4fc5/LICENSE)
and [notices](https://github.com/n8n-io/nod/blob/3ff582d06657b438ef8c2ad2f496290e8f0e4fc5/NOTICE)
for upstream terms.

## Check local readiness

From the repository root, run `node examples/nod/src/status.mts`. It checks
the same loopback sign-in challenge used by the ingress readiness probe and
prints the observation time and next action. A direct sign-in challenge
shows the server is ready for sign-in. It does not establish a signed-in
owner session or verify the model. An unexpected response is degraded.
An unreachable listener is unknown because the probe cannot tell whether
the installation is paused, starting or unavailable.

## Record reachability during a server move

For an approved move, keep the source offline and available for recovery
while you verify the restored installation. Use the
[upstream server procedure](https://nod.n8n.io/docs/deploy/server-operations/).
Record both host versions, verified archive size and checksum, Vault
readability, workspace checksums, and which scheduler owns the schedule.

From a third machine, observe the owner-facing route before, during and
after cutover. Record elapsed milliseconds and `reachable` or
`unreachable` on each line, for example `1000,reachable`. Keep hostnames,
account identifiers and conversation samples out of the probe file.
Run `node examples/nod/src/move-evidence.mts probes.csv` to summarize it
offline. The command brackets one observed outage using adjacent successful
probes. Incomplete or multiple interruptions are reported separately. No
failed probes means none were observed between the sampled start and end.

### Review an interrupted move

Keep the source and destination stopped for writes while you verify the
last committed state. Run `node examples/nod/src/move-return.mts` to review
the next recovery path. Supply `--fenced` only when writers and schedulers
are stopped, and `--destinationWrites none` or `--destinationWrites observed`
only when confirmed. Give the last verified commit digest as
`--lastCommitted` and the matching digest from each verified copy as
`--sourceSnapshot` or `--destinationSnapshot` using `sha256:<hex>` values.

Before any destination write, a matching source can be considered for
return. After a destination write, recover from the copy verified against
the latest committed record. Missing evidence holds the decision. Review
the output with the owner before opening one writer and scheduler. The
command neither changes DNS nor touches either installation.

## Review an upgrade on an isolated host

Before stopping a healthy installation, follow the upstream
[Nod server operations guide](https://nod.n8n.io/docs/deploy/server-operations/)
and test an encrypted archive from the current revision in a separate
project. Record when the verified upgrade bundle expires. Include room
for restored volumes and both image sets in the disk estimate.

Check the resulting evidence with `node examples/nod/src/upgrade-preflight.mts`.
Supply `--current`, `--candidate` and `--archiveRevision` as full Git
revisions, `--architecture` as the bundle's Node architecture name (such as
`x64`), `--validUntil` as a UTC ISO timestamp with milliseconds, and
`--availableBytes` and `--requiredBytes` as whole bytes on the isolated
host. Use `--restoreVerified` only after testing the matching archive.
The preflight checks the supplied evidence and makes no changes.

If a canary fails after database migration, stop its writers. Restore the
previous revision and its matching pre-update archive into a separate
project. Verify history, files and native owner access, and confirm only one
scheduler is active before changing traffic. Keep the upgraded volumes
separate from the recovery installation. Expand rollout only after review
of the canary and a fresh approval.

## Measure a first session

Use the [first-use reducer](src/first-use.ts) with synthetic traces or with
explicitly opted-in owners during an approved study. The reducer runs offline
and stores or sends nothing. An observer can record milestones directly or get
owner confirmation when Nod has no signal. Do not record the conversation.

| Event | When to record it |
| --- | --- |
| `review-confirmed` | Hosting review is confirmed. Start the attempt timer at zero. |
| `server-ready` | The Nod server completes its readiness check. |
| `owner-accessed` | The owner reaches the signed-in Nod interface. |
| `model-connected` | The owner confirms a working model connection. |
| `first-reply` | The owner confirms Nod returned a real reply. |
| `cancelled` | The owner stops a reviewed attempt. |
| `failed` | The reviewed attempt fails before the reply. |

Each event contains only its name and elapsed milliseconds. Deployment time
ends at server readiness. Report the wait between readiness and owner access
separately. Treat an unfinished trace as abandoned when the observation
window closes. Keep retries together for one observation session so only the
first successful reply counts. Keep counts of terminal commands and
configuration-file edits separately. Both need to be zero to meet both
requirements.

Start with five consenting first-time owners in a formative round. After
addressing its findings, run a separate pilot with ten consenting first-time
owners. Report how many reached a reply out of consenting owners who confirmed
the review, including those who abandoned or failed. Also report attempts and
retries separately. Exclude sessions that opt out or withdraw, and discard
their local traces. For an approved study, retain raw timing traces only
through validation, for at most 30 days, and keep only cohort-level counts
and timings thereafter. Record synthetic test results separately from observed
pilot results.


### Ten-owner pilot report

Use `summarizePilot` in `src/pilot.ts` for a consented cohort independent of
the comprehension study. Assign one slot (1–10) per owner. Keep the screening
counts by exclusion reason separately. Record elapsed milliseconds from the
original approval through retries. Use null for unreached stages. Record the
time from first visit to approval separately. For a reply that required help,
use `coached` even if the result was useful. Keep names, prompts, responses
and credentials out of observations.

Stop immediately on cross-owner exposure, unauthorized spending or unresolved
data loss. Mark the critical incident and record remediation before resuming.
The report flags a halt even for a partial cohort. Compare each stage only
with the same manual baseline, reporting its sample count, median and
nearest-rank p90. Count independent replies within ten minutes against all
ten slots. Review reopen, estimate comprehension and cleanup individually.
The synthetic regression cases in `test/pilot.test.ts` exercise the report.

### Preview a support report

Run `node examples/nod/src/support-report.mts` to preview a report from
the local readiness probe. It prints its own correlation ID, the expected
app revision, the observation time, and the status and reason. Review it
in the terminal. The command sends nothing, saves nothing and does not
restart the installation. If you choose to share it, copy the report
alone. Avoid adding terminal output from other commands.

### Can an agent host this edition for free?

For a zero-dollar deployment, keep managed hosting unavailable until the
provider supports the complete stack, private access for the intended owner,
and a verified way to stop before any charge. A temporary URL alone does
not establish that the owner can use or retain this installation.

| Candidate | What the agent can start | Why this edition cannot use it yet |
| --- | --- | --- |
| [Railway trial VM](https://railway.com/free-vm) | Anonymous SSH, 60 minutes of build time and a 24-hour claim window | The 2 vCPU, 2 GB machine falls below the local model recommendation. Before claim, the preview is restricted to the creating IP, which may belong to a remote agent. Free operation after transfer is unverified. |
| [Cloudflare temporary account](https://developers.cloudflare.com/workers/platform/claim-deployments/) | An agent can publish a Worker and give the owner a private claim link | Worker deployment does not supply the dedicated Linux host, container network and persistent volumes used here. |
| [DigitalOcean and Hetzner](../../docs/reference/live-provider-matrix.md) | HoBo tests the resource resolvers with simulated transports | Neither has a verified anonymous VM allocation and claim path with a zero-dollar guarantee. |

On a homelab server with capacity already available, the local CPU model
avoids a hosted inference subscription. Electricity and hardware remain the
owner's responsibility. Keep the installation on loopback. Never forward a
claim link in public output or automatically convert a trial to paid hosting.
