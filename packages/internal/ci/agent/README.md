# HoBo CI agent core

The planner orders merge-queue entries and trials changes in a Git workspace. An integration supplies the queue, resolution engines and credential references. The [GitHub CI agent](../../providers/ci/queue-agent/README.md) connects these ports to a running relay.

Use `agentConfigBoundary` to register the integration’s supported engines, credential-reference format, protected paths and commit identity. Its parser applies the queue, resolution and budget limits before a worker can start a merge.

## Advisory review

Pass the complete added lines for a pinned base and head to `reviewChanges` after policy filtering, redaction and excluding generated files. Supply a tool-free `ReviewRunner` with `REVIEW_INSTRUCTIONS` and cancel on head changes. Review never approves, merges or publishes. Recheck the head before displaying a result. Incomplete or ambiguous inputs, unverified citations and invalid answers cause abstention.

Supply unresolved IDs to suppress duplicates across rebases. IDs use repository, PR, path, category, line text and occurrence within the added lines. For each replacement commit, call `reReviewChanges` with the previous pinned revision and unresolved IDs. Only a trusted host can supply `VerifiedFix` records after independent verification. Never derive them from a model reply or repository data. The host must serialize updates per PR, recheck the current base and head, and store the returned threads with publication receipts. Unverified, repeated or abstained findings stay open. The result includes only new findings for publication and separately identifies retired threads.

Use `summarizeReviewQuality` on independently adjudicated outcomes, including missed reference defects. Precision and recall stay null when no predictions or reference defects respectively are available.

## PR readiness

Use `measureReadiness` on 1–512 consecutive observations from one queue enrollment. Supply a sample after each notification with the confirmed cumulative delivery count. The initial count is the baseline. The result records elapsed time to the first assessment without a pending action, or null if still blocked. Eligible and suppressed counts exclude passive waits. Repeated notifications are a fatigue indicator for the same head, parent and next step. They assume the preceding assessment triggered each delivery. Split histories at closure, re-enrollment or counter reset.

Use `assessReadiness` with the current queue observation, a complete diff from the immediate parent and scope policy from the trusted base. Specify the package root without a trailing slash and list required shared inputs explicitly. A missing parent, stale revision or incomplete diff requires evidence refresh. The output is one advisory summary per PR with the most urgent next step first. Queue age and prior reminder count are available for tracking latency and notification volume. No result authorizes a merge or changes the queue.

## Workflow diagnostics

`inspectWorkflow` accepts bounded workflow YAML and returns ranked advisory checks. Shared job settings and step lists can use YAML anchors. Before conversion, the analyzer counts repeated values and rejects recursion, unresolved or duplicate anchors, complex keys and excessive expansion. Limits are 512 KiB of source, 256 alias references, 32,768 expanded nodes, 1 MiB of expanded scalar text and 64 levels. The YAML parser also applies its alias amplification limit. The analyzer never evaluates expressions, retrieves references or executes steps. The pin check accepts repository-relative `./` paths and HoBo’s `$/.github/actions/<name>` convention. It flags traversal, ambiguous segments and mutable external references. Inspect each reusable workflow separately at its pinned revision. These heuristics do not validate the full Actions grammar.

Pass one workflow and job variant per call to `compareJobHistory`. Supply one observation per run attempt with routing and cost from trusted telemetry. Windows are half-open and timestamps and durations are in milliseconds. Cost is in millionths of a common currency. Matched runner, route, fallback and cache cohorts report nearest-rank percentiles. Successful attempts contribute runtime, all non-cancelled attempts contribute queue time and recorded costs. Comparisons are descriptive, with fewer than 20 successful runtime measurements per window flagged. No savings are inferred. The independent CI health workflow remains authoritative for its own signals.

## Offline qualification

From this package run `pnpm exec vitest run test/quality.test.ts test/review.test.ts test/readiness.test.ts test/workflows.test.ts test/resolver.test.ts test/agent.test.ts`. The v1 regression cases include seeded and clean changes, ignored repository instructions, workflow and cache anomalies, resolver conflicts and infrastructure failures. Exercise provider publication failures separately with the queue agent’s publication and improvement tests.

The v2 held-out regression in `test/fixtures/review-v2.ts` separates TypeScript authorization and Python reliability defects from a clean refactor. Two scripted response paths and a silent baseline exercise citation failures, false positives and missed defects. An empty answer with a valid findings array counts as a completed review. Record an explicit abstention separately and include any missed seeded defects in the judgments. Abstentions consume latency and tokens but cannot pad the clean sample or lower its false-positive rate.

The fixtures establish expected behavior for regression checks only. Their synthetic usage and timing values test aggregation only. For a live comparison reserve an independent set of clean changes and seeded defects, freeze the cohort and minimum sample policy before testing, and have reviewers blinded to provider adjudicate each case. Pass adjudications and actual role measurements to `qualifyEngineering`. Declare expected role and provider pairs in `requiredRoles` and every expected role, provider, language and category combination in `requiredCohorts`. Assign issue judgments the role `issue`. Omitted judgment roles default to `review`. Score each role against clean and seeded cases independently. Inspect the overall status for missing data even when individual cohorts pass. Hold promotion on missing coverage or any quality regression. The fixture thresholds have no production ratification. A within-thresholds result never authorizes publication.

Stop on missing scope, lost queue protection, duplicate, stale or unauthorized writes. Disable publication, retain the operation journal and reconcile ambiguous outcomes before considering a restart.
