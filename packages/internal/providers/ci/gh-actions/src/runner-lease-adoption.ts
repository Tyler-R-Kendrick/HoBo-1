import { create } from "@bufbuild/protobuf";
import { ACTIVE_STATES, JobSchema, type Lease } from "@hobo/ci-core";
import type { GithubTransport } from "./github.js";
import type { HostedRelayStore } from "./hosted-relay.js";
import {
	isUnknownRunnerJobStatus,
	type ResolvedRunnerAssignment,
	RUNNER_EXECUTING_JOB_STATUSES,
	resolveRunnerAssignedJob,
} from "./jit-runner-correlation.js";
import { RUNNER_LABEL } from "./runner-labels.js";

export type RunnerCustodyAdoption = Readonly<{
	lease: Lease;
	assignment?: ResolvedRunnerAssignment;
	holdsActive: boolean;
}>;

function reservedJobWithdraw(lease: Lease) {
	return create(JobSchema, {
		id: lease.jobId,
		runId: lease.originalRunId,
		runAttempt: lease.runAttempt,
		repositoryId: lease.repositoryId,
		installationId: lease.installationId,
		repository: lease.repository,
		memoryClass: lease.memoryClass,
		memoryMb: lease.memoryMb,
		labels: [RUNNER_LABEL],
		action: "queued",
		isolatedRequired: true,
	});
}

export async function adoptRunnerAssignment(
	store: Pick<
		HostedRelayStore,
		"get" | "transition" | "repinRun" | "withdrawQueuedJob"
	>,
	github: GithubTransport,
	lease: Lease,
	at: string,
	log?: (
		event: "hobo_ci_jit_runner_custody_transferred",
		fields: Readonly<Record<string, string | number>>,
	) => void,
): Promise<RunnerCustodyAdoption> {
	if (!lease.runnerName) return { lease, holdsActive: false };
	const reservedJobId = lease.jobId;
	const reservedRunId = lease.originalRunId;
	let assignment: ResolvedRunnerAssignment | undefined;
	try {
		assignment = await resolveRunnerAssignedJob(
			github,
			lease.installationId,
			lease.repository,
			lease.runnerName,
			lease.runnerId,
			{
				reservedJobId: lease.jobId,
				preferRunIds: [lease.originalRunId],
			},
		);
	} catch {
		return { lease, holdsActive: false };
	}
	const holdsActive =
		!!assignment &&
		(RUNNER_EXECUTING_JOB_STATUSES.has(assignment.status) ||
			isUnknownRunnerJobStatus(assignment.status));
	if (!assignment) return { lease, holdsActive: false };
	if (assignment.incomplete || isUnknownRunnerJobStatus(assignment.status))
		return { lease, assignment, holdsActive };
	const servedJobId = assignment.jobId;
	const needsJobPin = lease.actualJobId !== servedJobId;
	const needsRunPin =
		servedJobId === reservedJobId &&
		assignment.runId > 0 &&
		lease.originalRunId !== assignment.runId;
	if (needsRunPin)
		lease = await store.repinRun(lease.id, reservedRunId, assignment.runId, at);
	if (!needsJobPin) return { lease, assignment, holdsActive };
	const updated = await store.transition(
		lease.id,
		[...ACTIVE_STATES],
		(entry) => {
			entry.actualJobId = servedJobId;
		},
		"ci.JobObserved",
		at,
	);
	if (updated) {
		log?.("hobo_ci_jit_runner_custody_transferred", {
			leaseId: lease.id,
			reservedJobId,
			servedJobId: assignment.jobId,
			servedRunId: assignment.runId,
			servedStatus: assignment.status,
			runnerName: lease.runnerName,
		});
		if (servedJobId !== reservedJobId) {
			const reserved = reservedJobWithdraw(lease);
			await store.withdrawQueuedJob?.(
				create(JobSchema, {
					...reserved,
					id: reservedJobId,
					runId: reservedRunId,
				}),
				at,
				undefined,
				lease.id,
			);
		}
		return { lease: updated, assignment, holdsActive };
	}
	const current = await store.get(lease.id);
	return { lease: current ?? lease, assignment, holdsActive };
}
