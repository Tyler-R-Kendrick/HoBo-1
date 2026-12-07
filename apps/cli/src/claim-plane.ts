import {
	assertNoSecrets,
	attachBundle,
	type ClaimBundle,
	type ClaimCommand,
	type ClaimCoordinatorState,
	ClaimError,
	type ClaimEvent,
	type ClaimItem,
	initialState,
	outstandingObligations,
	reduce,
} from "@hobo/claims";
import type { YardRuntime } from "@hobo/commands";
import { DEFAULT_TENANT } from "@hobo/commands";
import { collectStream } from "@hobo/control-plane";
import type { JsonObject } from "./json.js";

export const CLAIM_COMMAND_EVENT = "claim.CommandApplied";

export const CLAIM_FACT_PREFIX = "claim.";

export function claimStreamFor(deploymentRef: string): string {
	return `claim:${deploymentRef}`;
}

type StoredCommand = {
	readonly command: ClaimCommand;
	readonly fencingToken: string;
};

export interface ClaimPlaneSnapshot {
	readonly state: ClaimCoordinatorState;

	readonly seq: number;
	readonly commandCount: number;
}

export async function rebuildClaimState(
	runtime: YardRuntime,
	deploymentRef: string,
	fencingToken: string,
	bundle?: ClaimBundle,
): Promise<ClaimPlaneSnapshot> {
	const stream = claimStreamFor(deploymentRef);
	const envelopes = await collectStream(runtime.store, stream);
	let state = initialState(deploymentRef, fencingToken);
	if (bundle !== undefined) {
		state = attachBundle(state, bundle);
	}
	let commandCount = 0;
	let seq = 0;
	for (const envelope of envelopes) {
		// SAFETY: assertion required at this I/O or test boundary.
		seq = Math.max(seq, (envelope as { seq?: number }).seq ?? seq);
		if (envelope.type !== CLAIM_COMMAND_EVENT) continue;
		// SAFETY: assertion required at this I/O or test boundary.
		const stored = (envelope as { data?: StoredCommand }).data;
		if (stored === undefined) continue;
		state = reduce(state, stored.command, {
			fencingToken: stored.fencingToken,
		}).state;
		commandCount += 1;
	}
	return { state, seq, commandCount };
}

export interface ApplyClaimCommandResult {
	readonly state: ClaimCoordinatorState;
	readonly events: readonly ClaimEvent[];

	readonly seq: number;
}

export async function applyClaimCommand(
	runtime: YardRuntime,
	snapshot: ClaimPlaneSnapshot,
	command: ClaimCommand,
): Promise<ApplyClaimCommandResult> {
	const result = reduce(snapshot.state, command, {
		fencingToken: snapshot.state.fencingToken,
	});
	for (const event of result.events) {
		assertNoSecrets(event);
	}
	const stream = claimStreamFor(snapshot.state.deploymentRef);
	await runtime.store.append(
		stream,
		[
			{
				type: CLAIM_COMMAND_EVENT,
				data: {
					command,
					fencingToken: snapshot.state.fencingToken,
				} satisfies StoredCommand,
			},
			...result.events.map((event) => ({
				type: `${CLAIM_FACT_PREFIX}${event.type}`,
				// SAFETY: assertion required at this I/O or test boundary.
				data: event as JsonObject,
			})),
		],
		{
			expectedSeq: snapshot.seq,

			actor: { kind: "service", id: "hobo.claim-coordinator" },
			tenant: DEFAULT_TENANT,
		},
	);
	return { ...result, seq: snapshot.seq + 1 + result.events.length };
}

export interface ClaimItemView {
	readonly itemId: string;
	readonly subjectRef: string;
	readonly providerId: string;
	readonly status: ClaimItem["status"];
	readonly mode: ClaimItem["mode"];
	readonly deadline: number | null;
	readonly creatorAuthorityAfterClaim: ClaimItem["creatorAuthorityAfterClaim"];

	readonly outstandingObligations: readonly string[];
	readonly hasOneTimeAction: boolean;
}

export interface ClaimStatusView {
	readonly deploymentRef: string;
	readonly lifecycle: ClaimCoordinatorState["lifecycle"];
	readonly leaseId: string | null;
	readonly leaseExpiresAt: number | null;
	readonly bundleId: string | null;
	readonly atomicity: ClaimBundle["atomicity"] | null;
	readonly bundleStatus: ClaimBundle["status"] | null;
	readonly earliestDeadline: number | null;
	readonly items: readonly ClaimItemView[];
	readonly agentAuthorized: boolean;
}

export function claimStatusView(state: ClaimCoordinatorState): ClaimStatusView {
	const bundle = state.bundle;
	const items = (bundle?.items ?? []).map(
		(item): ClaimItemView => ({
			itemId: item.id,
			subjectRef: item.subjectRef,
			providerId: item.providerId,
			status: item.status,
			mode: item.mode,
			deadline: item.deadline ?? null,
			creatorAuthorityAfterClaim: item.creatorAuthorityAfterClaim,
			outstandingObligations: outstandingObligations(item),
			hasOneTimeAction: item.oneTimeActionRef !== undefined,
		}),
	);
	const deadlines = items
		.map((item) => item.deadline)
		.filter((deadline): deadline is number => deadline !== null)
		.sort((left, right) => left - right);
	return {
		deploymentRef: state.deploymentRef,
		lifecycle: state.lifecycle,
		leaseId: state.lease?.id ?? null,
		leaseExpiresAt: state.lease?.expiresAt ?? null,
		bundleId: bundle?.id ?? null,
		atomicity: bundle?.atomicity ?? null,
		bundleStatus: bundle?.status ?? null,
		earliestDeadline: deadlines[0] ?? null,
		items,
		agentAuthorized: state.agentAuthorized,
	};
}

export function requireItem(
	state: ClaimCoordinatorState,
	itemId: string,
): ClaimItem {
	const item = state.bundle?.items.find((candidate) => candidate.id === itemId);
	if (item === undefined) {
		throw new ClaimError(
			"CLAIM_REPAIR_REQUIRED",
			`no claim item ${itemId} in this deployment's bundle`,
		);
	}
	return item;
}
