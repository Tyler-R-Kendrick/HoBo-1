# Hosted Jog canary

[The source](.hobo/hosted.yml) requests `runs-on: hobo` for Linux x64, 2 CPUs and 7 GB. The compiled workflow asks the production HoBo relay for a runner using GitHub OIDC. No local provider decision can supply that output. This one-repository check additionally requires a known bare Jog assignment before the payload is allowed to queue. Only a push creating the single named canary branch by the intended actor can start the job. Pushing to a review branch does not dispatch it.

To reproduce the generated workflow, install the locked dependencies with `npm ci --ignore-scripts` and run `node compile.mjs /path/to/built/HoBo` using [the pinned SDK revision](https://github.com/Hobo-Labs/HoBo/commit/32e1922a43cc761bc72a12b5b1319665eab1d3aa). The compiler adds a route step. The canary adds a fail-fast matrix sibling with a bounded wait that checks the actual assignment and final job status. The payload pins that same revision for the Bindle and strict fleet implementation. Its composite action measures the machine and removes its scratch file. The final step reopens the ledger, verifies that a repeated completion releases nothing, and removes the database.

Successful local execution cannot attest to hosted settlement. A live verification must separately match the production revision, route, repository ID, run attempt, job ID, hold removal and settlement record from the connected relay. Provider billing needs independent evidence. The historical receipt below predates this canary.

## Historical public pipeline proof

The earlier [HoBo route and fleet implementation](https://github.com/Hobo-Labs/HoBo/commit/e304e5c713d8eaf1cb0a37d36b7a746ddffadddc) checks a one-repository public opt-in using GitHub run metadata. It also checks revocation and exclusion of a different repository. The pinned machine adapter supplies the capacity of the bare Jog label and rejects CPU and memory oversizing before dispatch. The hosted catalog at this revision lacks that alias. The policy is local to this canary.

The plan job resolves the `runs-on: hobo` request in [the source workflow](.hobo/probe.yml) against [the machine request](.hobo/ci.json). GitHub reads the planner's native runner output before queueing the payload. This one-shot test uses the [pinned HoBo SDK](https://github.com/Hobo-Labs/HoBo/commit/8c6b19b492282df029e6f9e0e803934ee9c56c0d) and permits only the smallest standard Jog machine on creation of a single owner branch. Unknown access is explicitly recorded for discovery. Other events, actors, attempts and labels fail closed.

The plan and the payload both normalize the Bindle requirements and check their hash against the committed request.

The native payload validates the assignment against GitHub, reserves a local capacity unit and binds a HoBo pipeline claim before the measured action. The final step checks cleanup, settles the claim, reopens SQLite and checks that replay releases no further capacity. The independent deadline job checks the final GitHub result and bounds queue waiting.

The claim covers the action inside the Jog job. GitHub assigns the native runner. This test supplies no hosted relay lease, GitHub JIT registration, provider retirement receipt or credit balance. All credentials are limited to GitHub's read-only per-job token.

## Verify the public run

[Run 52179138268](https://github.com/Tyler-R-Kendrick/HoBo-1/actions/runs/52179138268) executed [commit 18517bb](https://github.com/Tyler-R-Kendrick/HoBo-1/commit/18517bbdc7c310464ecc07085c783d37685faa9b). The [planner](https://github.com/Tyler-R-Kendrick/HoBo-1/actions/runs/52179138268/job/161352144242) resolved the source label to Jog. The [payload](https://github.com/Tyler-R-Kendrick/HoBo-1/actions/runs/52179138268/job/161352281914) ran on runner 5918 with 2 CPUs and 8,336,297,984 bytes of RAM. The [Jog check](https://github.com/Tyler-R-Kendrick/HoBo-1/runs/161352755403) measured 7 seconds queued and 15 seconds running. The [deadline job](https://github.com/Tyler-R-Kendrick/HoBo-1/actions/runs/52179138268/job/161352281955) confirmed terminal success.

Run `node verify.mjs` with Node 24. It verifies the source digest, admission decisions, ordered claim, measurement, cleanup, released capacity and replay protection in [the receipt](receipt.json). It rejects 24 altered copies. These selected public API and log fields allow offline consistency checks. The linked GitHub and Jog records provide the independent evidence. The native claim ends on that runner. A hosted relay claim, whole-runner retirement and billing settlement remain unverified.

## Reproduce the hosted routing checks offline

[The later HoBo SDK](https://github.com/Hobo-Labs/HoBo/commit/e096eee480cd5c9a20c0c6d7b8e032964ae48b42) adds the workflow compiler and bounds the bare Jog aliases. The public job above ran before this SDK change. Use Node 24 and the verified checkout of this proof branch with its locked dependencies installed. In a separate trusted HoBo checkout at the linked revision, build `@hobo/ci-gh-actions` and its dependencies with `pnpm exec turbo run build --filter=@hobo/ci-gh-actions`. From this directory run the following commands.

```sh
node verify.mjs
node verify-routing.mjs /path/to/built/HoBo
```

The second command executes the generated routing step from that checkout with local substitutes for identity verification, GitHub, provider status and the relay store. It uses the source, repository and run metadata of the public job. No credentials, provider dispatch or live HTTP requests are required for the checks.

| Bounded model | Cases | Expected selection | Expected refusal |
| --- | ---: | ---: | ---: |
| 12 standard and Max Jog aliases, configuration, repository selection and visibility, owner type, CPU and RAM boundaries, platform and unknown policy | 57,600 | 576 | 57,024 |
| Three source labels, two memory requests, both unknown policies and all combinations of ten faults | 12,288 | 4 | 12,284 |

The ten faults cover a completed run, another head repository, mismatched repository, run, attempt or commit claims, failed identity verification, disabled public access, unhealthy provider and exhausted capacity. Only a healthy, authorized 7 GB request through `hobo` or `hobo@jog` may select this configured Jog offer. Every denial must leave the runner output unset and record no selection. These bounded checks establish behavior for the enumerated inputs. They cannot guarantee remote availability, job termination, or hosted settlement.

## Replay settlement offline

Run `node verify-settlement.mjs /path/to/built/HoBo` against [the merged SDK](https://github.com/Hobo-Labs/HoBo/commit/32e1922a43cc761bc72a12b5b1319665eab1d3aa) after running `node verify.mjs`. This invokes the relay's real label-job parser and placement ledger. The completed job's labels, runner, identifiers and timestamps come from the public receipt. Earlier observations, order, delivery times and payer terms are simulated.

The check enumerates all 1,092 nonempty sequences of up to six queued, running and completed observations, once with a priced offer and once without one. It serializes the ledger between observations. In each configuration, 966 sequences include a completion. Those must close the job, release its hold and keep it closed after late or duplicate deliveries. With a simulated price they must record usage once. Without a configured payer they must never claim a charge. Sequences without completion retain one hold.

These 2,184 cases check the in-process transition rules only. They do not prove live webhook delivery, hosted persistence, an actual charge or recovery from an indefinitely missing completion event.
