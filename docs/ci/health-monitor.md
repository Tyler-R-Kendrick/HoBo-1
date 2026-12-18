---
type: CI Runbook
title: "CI health monitor: loud fallbacks"
description: "What the CI health monitor reads every two hours, the six signals it raises (H1, H2, H3, H6, H8, H11), the merge-flow signals (M1, M2, M3) measured after merge-group runs, their windows and request budgets, their issues, and what to do when one opens."
tags: [hobo, ci, relay, routing, fleet, monitoring, merge-queue]
---

# CI health monitor: loud fallbacks

Every fallback to a default must leave a record something reads. The monitor is that reader: it turns the
RelayRunner job outcomes, legacy route notices, fleet queue waits and hosted runner minutes into issues,
so a signal that stops carrying a value is raised within two monitor runs instead of failing silently. Design:
ADR-0180. RelayRunner now selects a runner for each HoBo workflow job. H2 and H3 read legacy route notices
when present. The transport probe checks GitHub ref operations and reports the live slip status separately.
The monitor reads the HoBo relay's public `/healthz` (H11). H4
(reporter silent) and H10 (allowance spent) read the hosted relay's reporter status route, which was retired
with the verdict, so they are no longer
computed and their numbers are not reused.

| Piece | Where |
| --- | --- |
| Script (node builtins only, runs straight from a checkout) | [`scripts/ci/ci-health.mts`](../../scripts/ci/ci-health.mts) |
| Tests and recorded fixtures | `scripts/test/ci-health.test.ts`, `scripts/test/fixtures/ci-health/` |
| Workflow (every two hours and on dispatch; a push to `main` runs only the transport probe) | [`.github/workflows/ci-health.yml`](../../.github/workflows/ci-health.yml) |
| Lint allowance: two GitHub-hosted jobs, `ci-health` and `merge-flow`, that run independently of the fleet they watch | `scripts/checks/lint-actions.ts` (`recoveryJobs`) |
| Merge-flow script, its tests and recorded window | [`scripts/ci/merge-flow-metrics.mts`](../../scripts/ci/merge-flow-metrics.mts), `scripts/test/merge-flow-metrics.test.ts`, `scripts/test/fixtures/merge-flow/` |
| Merge-flow thresholds (CUE schema and values) | [`scripts/ci/data-models/merge_flow.cue`](../../scripts/ci/data-models/merge_flow.cue) |

The workflow holds `actions: read`, `checks: read`, `issues: write`, and `contents: read` for its sparse
checkout of the monitor, `.hobo/ci.json`, `pnpm-lock.yaml` and the relay's input closure
([`scripts/ci/relay-inputs.mts`](../../scripts/ci/relay-inputs.mts), which a step before the monitor writes to
`relay-inputs.json`); no OIDC token. It needs no `pnpm install`: Node 24 runs the `.mts` files directly.

## What it reads

**Window.** From the `windowEnd` of the newest uploaded `ci-health-report` artifact to now; the last two hours
when there is none. Every run uploads its report, breach or not, so a breaching run still moves the window
on. A run that could not read its window (rate limit, request budget, API failure) uploads a report whose
`windowEnd` is the previous one, so the next run reads that window again.

**Requests.** Up to six pages of 100 runs, newest first, and three pages of 100 jobs per run. The monitor
reads jobs for up to four runs concurrently. It still reads the annotations from **Route runners** and, on
older main-gate runs, **Main workspace plan**, whose `reroute` step printed the same titles. RelayRunner
results come from the jobs responses. The window scan reserves 24 requests for relay freshness, issue calls
and retries within a hard cap of 700. The report records `truncated` if page or request limits leave the
window incomplete. A GitHub API GET can retry once after 250 ms for HTTP 500, 502, 503 or 504, with at
most five retries per run counted against the same budget. A rate-limit answer ends the run as failed
(exit 2) without opening an issue.

**Relay freshness.** `GET /healthz` on the same origin names the commit the relay serves; the repository's
default branch is compared with it (`GET /repos/{owner}/{repo}` and one `compare`), and the files changed since
are matched against the relay's source directories in `relay-inputs.json` (`apps/relay` and every
workspace package in its pnpm-lock closure). The relay deploys only through HoBo with the owner's store session,
never from a workflow, so nothing else notices a relay left behind its sources. A `/healthz` without a commit,
an unreadable comparison, or a comparison past GitHub's 300-file list with no relay file in it reads `unknown`.

**Route notices.** A `hobo-ci-route` notice records the workflow, slip status and reason. A valid slip is `used` whether it admits the class or declines it. A declined class records `refusedBy: slip`. An unusable or absent slip is `refused`. A declined class and an unusable or absent slip both keep the run on the committed GitHub-hosted label, with a second notice recording `slip: fallback`, `refusedBy: slip` and that label, and a `hobo-ci-route-fallback` warning. An explicit pin is `unasked` with reason `pinned`. Admitted jobs record their tier, label and `refusedBy: none`. A structured refusal from the slip or queue counts toward fallback paid minutes. H1 counts legacy fallback warnings without a structured refusal and failed or timed-out RelayRunner jobs.

## Signals

| Signal | Computed from | Breach | First thing to check |
| --- | --- | --- | --- |
| **H1** routing did not run | Failed or timed-out `relay-… / RelayRunner` jobs and legacy `hobo-ci-route-fallback` warnings without a structured refusal | any | The RelayRunner job log or, on older runs, the route script's log |
| **H2** routing slip unusable | route notices with `slip: refused` for any reason but `no routing slip` or `slip expired`, over those plus `slip: used` | more than 5% of at least 20, or all of at least 5 | The `why` in the evidence: a malformed slip or an unknown label points at the box relay's writer; an HTTP status or `not read in time` at the Git API |
| **H3** no routing slip | route notices with `slip: refused` and `why` `no routing slip` or `slip expired` | any | The box relay: down, not restarted onto code that writes slips, or not the mesh leader |
| **H6** stall | jobs on `hobo` or `hobo-trunk` that waited, or have been queued, more than `CI_HEALTH_STALL_MINUTES` (default 30) for a runner; **Main full gate** is left out (it waits on its concurrency group). GitHub-confirmed disconnects on `hobo-local-*` also count, even when the requested label names a hosted image. | any | The fleet and the route for a queued job, or the named local host for a disconnect |
| **H8** paid minutes | per GitHub Actions runner job on `ubuntu-latest`, `ubuntu-24.04`, or `ubuntu-26.04` (`PAID_HOSTED_LABELS`), started to completed rounded up to the minute, leaving out the route job, the fleet probe's `local box enrolled` gate, the release PR gate and this monitor; split by the route (`pin`, `fleet`, `fallback`, `unrouted`) | more than `CI_HEALTH_PAID_MINUTES_PER_WINDOW` (default 150) | The jobs with the most paid minutes, linked in descending order |
| **H11** relay stale | `/healthz` commit against the default branch, filtered to the relay's source directories | any relay source changed since the served commit | Deploy the relay from an owner store session |

The split uses the legacy route job's notices. `unrouted` includes jobs whose runs have no usable legacy
route notice, including jobs placed by RelayRunner. RelayRunner selects runners per job, so inspect the
job links and their relay results to distinguish GitHub-hosted overflow from jobs that request a GitHub
runner for Docker or npm publishing. When the monitor samples only part of the window, H8 still
reports a breach if the sample exceeds the limit. A sample below the limit is `unknown` until
the entire window can be counted.

**Routing slip refusals by reason.** Besides the signals, every report counts route decisions of the window
that were refused because no routing slip could be used, by the `why` the route job gave
(`no routing slip`, `slip expired`, `slip names a label not in runnerRouting.labels`, `slip names another
repository`, `slip malformed`, an HTTP status, `the routing slip was not read in time`): the report's
`slipRefusals` (`total`, `byReason`, most frequent first), a `Routing slip refusals` line in the
step summary, and the absent-slip counts in H3's summary, for example `3 runs refused with no current routing
slip (no routing slip 2, slip expired 1)`. A box relay that stopped writing shows as `no routing slip` or
`slip expired` climbing from one report to the next.

## Issues

For each breach the monitor opens an issue titled `[ci-health] <signal>: <summary>`, labelled `ci-health` and
assigned to `CI_HEALTH_ASSIGNEE` (an `env` in the workflow file); if GitHub refuses the assignee the issue is
opened unassigned. When an open issue already carries that signal's prefix it comments there instead. It never
closes an issue: close it once the cause is fixed. The run exits 1 on any breach, 0 when clear.

## Merge flow

The `Merge flow` job in the same workflow measures how fast work reaches `main`, so a stack that stops
draining or a queue that stops landing opens an issue within hours. On 2026-12-17 a 305-layer stack had
been open for two days and main had 16 landing gaps over 30 minutes (610 minutes in all) in 24 hours,
and nothing reported either.

**When it runs.** After every `HoBo CI Fabric` run for a `merge_group` completes (`workflow_run`; runs for
other events skip the job), on the two-hour schedule and on dispatch. GitHub starts schedules unreliably on
this repository (2 of 288 five-minute schedules in one day), so the schedule is only a backstop for a queue
that is empty because nothing is landing. A run started by `workflow_run` skips itself when the newest
`merge-flow-report` artifact is younger than `minIntervalMinutes`, which bounds it to a few full runs an
hour. Runs share one job-level concurrency group, so at most one runs and one waits.

**What it reads.** GitHub REST only, over the trailing `windowHours` (24): open pull requests, pull
requests merged into `main` with each one's issue events, the repository's issue events for merge-queue
removals, and workflow runs in hourly slices (the runs list returns at most 1,000 per query). About 180
requests on 2026-12-17, capped at `maxRequests`; the report records `truncated` when a cap cut a read
short. It uses `GITHUB_TOKEN` when set and otherwise `gh api`, so a local run needs no token in the
environment.

| Metric | Definition |
| --- | --- |
| Landed per day | Pull requests merged into `main` in the window, scaled to a day |
| Landing gaps | Minutes between consecutive landings plus the open gap since the last one: median, p90, and the count and total of gaps over `slowGapMinutes` (30) |
| Lead time | `ready_for_review` (the first one; the opening time for a pull request never in draft) to merged, median and p90 |
| Merge-queue time | The last `added_to_merge_queue` before the merge to merged, median and p90 |
| Queue removals | `removed_from_merge_queue` events: `merged` (the pull request landed on `main` within two minutes), `folded` (merged into a stack branch instead), `evicted` (removed by the queue without a merge: a failed or timed-out group) and `dequeued` (removed by a person). REST carries no reason field, so these classes are inferred from the actor and the merge time. |
| Open stacks | Open pull requests chained by head and base branch. A stack's bottom targets `main` or a branch with no open pull request; its layers are the longest chain, and its oldest layer is the oldest ready (non-draft) pull request in it |
| Wasted CI | Workflow runs in the window, how many ran for pull requests whose base is not `main` (stack layers), and cancelled and skipped runs by triggering event |

| Signal | Breach | First thing to check |
| --- | --- | --- |
| **M1** stack not draining | The deepest open stack has more than `maxStackLayers` (20) layers, or a stack of two or more layers has a ready layer open more than `maxStackAgeHours` (6) | Land the stack as one unit (the `gh-stack` skill): merge the layers top-down into their bases, then queue the bottom pull request once |
| **M2** landing stalled | Nothing landed for more than `maxLandingGapMinutes` (60) while a ready pull request opened more than that long ago targets `main` | The merge queue page and the newest `merge_group` Fabric run: an evicted group, a runner shortage or auto-merge left off |
| **M3** queue dwell | Merge-queue time p90 above `maxQueueDwellP90Minutes` (60) | The slowest jobs of recent `merge_group` runs and the evictions in the evidence |

The thresholds live as data in `merge_flow.cue`, constrained by `#MergeFlowThresholds` in the same file.
The workflow installs the cue release pinned in `mise.lock` (checksum checked) and the script reads
the values with `cue export`, so CUE enforces the constraints whenever the values are read.

**Issues.** The same `ci-health` label and assignee, titled `[ci-health] M<n>: <summary>`. A breach opens
the signal's issue, or rewrites the title and body of the one already open instead of commenting on it, so
repeated runs do not flood it. Unlike the H signals, a merge-flow issue closes itself with a `Cleared`
comment once its signal is clear, because each of these is a state of the queue rather than a fault that
someone must fix and confirm. The run exits 1 on a breach and 0 when clear.

```bash
# Live, read-only: prints the report and records the window for a fixture.
node scripts/ci/merge-flow-metrics.mts --dry-run --record merge-flow.json.gz
# Offline, from a recorded window.
node scripts/ci/merge-flow-metrics.mts --replay scripts/test/fixtures/merge-flow/2026-12-17-hobo.json.gz
```

## Running it

```bash
# Locally, against the live repository: prints the report, writes no issue.
GITHUB_TOKEN=<a token that can read Actions> node scripts/ci/ci-health.mts --dry-run
```

`--dry-run` (or the workflow's `dry-run` input) prints and uploads the report under `ci-health-dry-run`, so it
does not move the scheduled window, writes nothing to issues and exits 0 unless the window could not be read.
The report is written to
`ci-health-report.json` (`CI_HEALTH_REPORT_PATH` to change it) and to the step summary.

The first local dry run against the live repository (2026-11-12, two-hour window, before the route notices
reached `main`) read 100 runs (`truncated`) in 160 requests: H1, H2, H3 and H6 clear, H4 and H10 (since retired)
`unknown`, and H8 at 565 paid minutes, all `unrouted`. Revisit the H8 default once the notices are on `main`.
