# HoBo public pipeline proof

The plan job resolves the `runs-on: hobo` request in [the source workflow](.hobo/probe.yml) against [the machine request](.hobo/ci.json). GitHub reads the planner's native runner output before queueing the payload. This one-shot test uses the [pinned HoBo SDK](https://github.com/Hobo-Labs/HoBo/commit/8c6b19b492282df029e6f9e0e803934ee9c56c0d) and permits only the smallest standard Jog machine on creation of a single owner branch. Unknown access is explicitly recorded for discovery. Other events, actors, attempts and labels fail closed.

The plan and the payload both normalize the Bindle requirements and check their hash against the committed request.

The native payload validates the assignment against GitHub, reserves a local capacity unit and binds a HoBo pipeline claim before the measured action. The final step checks cleanup, settles the claim, reopens SQLite and checks that replay releases no further capacity. Once GitHub starts the deadline job, it checks the final result within a bounded polling window. GitHub can also queue the deadline job.

The claim covers the action inside the Jog job. GitHub assigns the native runner. This test supplies no hosted relay lease, GitHub JIT registration, provider retirement receipt or credit balance. All credentials are limited to GitHub's read-only per-job token.

## Inspect the public run

[Run 51918789058](https://github.com/Tyler-R-Kendrick/HoBo-1/actions/runs/51918789058)
used [commit a2ab724](https://github.com/Tyler-R-Kendrick/HoBo-1/commit/a2ab7244ed0760b4b5a3bfcf32bbb2553f9353d6).
The [plan](https://github.com/Tyler-R-Kendrick/HoBo-1/actions/runs/51918789058/job/160520898445)
selected the native label `jog`. GitHub assigned the
[payload](https://github.com/Tyler-R-Kendrick/HoBo-1/actions/runs/51918789058/job/160521156643)
to runner 5877 with two CPUs and 8,336,297,984 bytes of RAM.
The [Jog check](https://github.com/Tyler-R-Kendrick/HoBo-1/runs/160521426903)
reports six seconds queued and twelve seconds running.
The [deadline check](https://github.com/Tyler-R-Kendrick/HoBo-1/actions/runs/51918789058/job/160521156613)
started after the payload finished. All three GitHub jobs succeeded.

Run `node verify.mjs` with Node 24 from this directory. No installation,
account access or new runner is needed. The verifier checks the source
digest, request, plan, machine, claim, action, settlement, checkout cleanup
and Jog timing. It also rejects 20 altered copies of the receipt.

[receipt.json](receipt.json) contains selected public GitHub API fields,
log lines and one line of Jog's informational check. The offline check
tests internal consistency. Use the linked GitHub records to verify the
origin. This single discovery run establishes that this public fork was
accepted for this push. Access, available credit and repository policy can
change before another job arrives.
