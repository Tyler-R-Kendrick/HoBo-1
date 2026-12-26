# HoBo public pipeline proof

The plan job resolves the `runs-on: hobo` request in [the source workflow](.hobo/probe.yml) against [the machine request](.hobo/ci.json). GitHub reads the planner's native runner output before queueing the payload. This one-shot test uses the [pinned HoBo SDK](https://github.com/Hobo-Labs/HoBo/commit/a20af56b72be51dcf48b8bf20a587ae5eaa9b255) and permits only the smallest standard Jog machine on creation of a single owner branch. Unknown access is explicitly recorded for discovery. Other events, actors, attempts and labels fail closed.

The plan and the payload both normalize the Bindle requirements and check their hash against the committed request.

The native payload validates the assignment against GitHub, reserves a local capacity unit and binds a HoBo pipeline claim before the measured action. The final step checks cleanup, settles the claim, reopens SQLite and checks that replay releases no further capacity. The independent deadline job checks the final GitHub result and bounds queue waiting.

The claim covers the action inside the Jog job. GitHub assigns the native runner. This test supplies no hosted relay lease, GitHub JIT registration, provider retirement receipt or credit balance. All credentials are limited to GitHub's read-only per-job token.
