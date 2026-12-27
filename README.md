# HoBo public pipeline proof

The current [HoBo route and fleet implementation](https://github.com/Hobo-Labs/HoBo/commit/e304e5c713d8eaf1cb0a37d36b7a746ddffadddc) checks a one-repository public opt-in using GitHub run metadata. It also checks revocation and exclusion of a different repository. The pinned machine adapter supplies the capacity of the bare Jog label and rejects CPU and memory oversizing before dispatch. The hosted catalog at this revision lacks that alias. The policy is local to this canary.

The plan job resolves the `runs-on: hobo` request in [the source workflow](.hobo/probe.yml) against [the machine request](.hobo/ci.json). GitHub reads the planner's native runner output before queueing the payload. This one-shot test uses the [pinned HoBo SDK](https://github.com/Hobo-Labs/HoBo/commit/8c6b19b492282df029e6f9e0e803934ee9c56c0d) and permits only the smallest standard Jog machine on creation of a single owner branch. Unknown access is explicitly recorded for discovery. Other events, actors, attempts and labels fail closed.

The plan and the payload both normalize the Bindle requirements and check their hash against the committed request.

The native payload validates the assignment against GitHub, reserves a local capacity unit and binds a HoBo pipeline claim before the measured action. The final step checks cleanup, settles the claim, reopens SQLite and checks that replay releases no further capacity. The independent deadline job checks the final GitHub result and bounds queue waiting.

The claim covers the action inside the Jog job. GitHub assigns the native runner. This test supplies no hosted relay lease, GitHub JIT registration, provider retirement receipt or credit balance. All credentials are limited to GitHub's read-only per-job token.

## Verify the public run

[Run 52179138268](https://github.com/Tyler-R-Kendrick/HoBo-1/actions/runs/52179138268) executed [commit 18517bb](https://github.com/Tyler-R-Kendrick/HoBo-1/commit/18517bbdc7c310464ecc07085c783d37685faa9b). The [planner](https://github.com/Tyler-R-Kendrick/HoBo-1/actions/runs/52179138268/job/161352144242) resolved the source label to Jog. The [payload](https://github.com/Tyler-R-Kendrick/HoBo-1/actions/runs/52179138268/job/161352281914) ran on runner 5918 with 2 CPUs and 8,336,297,984 bytes of RAM. The [Jog check](https://github.com/Tyler-R-Kendrick/HoBo-1/runs/161352755403) measured 7 seconds queued and 15 seconds running. The [deadline job](https://github.com/Tyler-R-Kendrick/HoBo-1/actions/runs/52179138268/job/161352281955) confirmed terminal success.

Run `node verify.mjs` with Node 24. It verifies the source digest, admission decisions, ordered claim, measurement, cleanup, released capacity and replay protection in [the receipt](receipt.json). It rejects 24 altered copies. These selected public API and log fields allow offline consistency checks. The linked GitHub and Jog records provide the independent evidence. The native claim ends on that runner. A hosted relay claim, whole-runner retirement and billing settlement remain unverified.
