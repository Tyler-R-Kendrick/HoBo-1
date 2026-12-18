import { clone, create } from "@bufbuild/protobuf";
import {
	type EventInput,
	OptimisticSequenceConflictError,
	stableDigest,
} from "@hobo/core";
import {
	checkInstallationClosedRecord,
	checkInstallationObservedRecord,
	checkInstallationReportRecord,
	checkInstallationWindowRecord,
} from "../_generated/cue/installed/parse.js";
import {
	InstallationClosedRecordSchema,
	InstallationObservedRecordSchema,
	type InstallationReportRecord,
	InstallationReportRecordSchema,
	type InstallationWindowRecord,
	InstallationWindowRecordSchema,
} from "../_generated/installed_pb.js";
import { parseDigest } from "../artifacts/digest.js";
import { CD_EVENTS, CD_STREAMS } from "../events.js";
import { body } from "../freight/journal.js";
import { refuse } from "../freight/reasons.js";
import { releaseId } from "../freight/release.js";
import type { ReleaseLedger } from "../freight/release-journal.js";
import type {
	CdAuthorizer,
	CdBase,
	CdContext,
	Digest,
	Outcome,
} from "../ports.js";
import {
	acceptReport,
	type InstallationProjection,
	type InstallationView,
	instant,
	project,
	replay,
	validReport,
	visible,
} from "./installation-projection.js";

export type InstallationInput = Readonly<{
	report: InstallationReportRecord;
	proof: Uint8Array;
}>;
export interface InstallationAuthority {
	authenticate(
		window: InstallationWindowRecord,
		input: InstallationInput,
		ctx: CdContext,
		correlation: Readonly<{ windowRef: string; expiresAt: number }>,
	): Promise<Digest | undefined>;
	unlink(windowRef: string, ctx: CdContext): Promise<boolean>;
}
export type InstallationDeps = CdBase &
	Readonly<{
		releases: Pick<ReleaseLedger, "get" | "isEligible">;
		authorizer: CdAuthorizer;
		authority: InstallationAuthority;
		minimumContributors?: number;
		retentionMs?: number;
	}>;
export interface InstalledObservations {
	record(
		window: InstallationWindowRecord,
		inputs: readonly InstallationInput[],
		ctx: CdContext,
	): Promise<Outcome<void>>;
	read(
		window: InstallationWindowRecord,
		ctx: CdContext,
	): Promise<Outcome<InstallationView>>;
	remove(
		window: InstallationWindowRecord,
		ctx: CdContext,
	): Promise<Outcome<void>>;
}
const denied = () =>
	refuse(
		"APPROVAL_REQUIRED",
		"No authority for this observation window",
		"Check source consent and the scoped reporting grant",
	);
const invalid = () =>
	refuse(
		"INTEGRITY_MISMATCH",
		"Report does not match the release window",
		"Verify the member revision, authenticated source, metric unit and observation time",
	);
const closed = () =>
	refuse(
		"INSUFFICIENT_EVIDENCE",
		"Observation window is closed",
		"Collect fresh consented evidence in a new window",
	);
const conflict = () =>
	refuse(
		"CONFLICT",
		"Duplicate or conflicting observation",
		"Read the current aggregate before submitting a new sample",
	);
const unavailable = () =>
	refuse(
		"INSUFFICIENT_EVIDENCE",
		"Observation history is unavailable",
		"Check the release ledger, journal and consent authority",
	);
const done = { ok: true, value: undefined } as const;
const actor = { kind: "service", id: "cd-installations" } as const;

type Operation = "read" | "observe" | "delete";
type Scope = Readonly<{
	window: InstallationWindowRecord;
	windowRef: string;
	expires: number;
}>;
function scopeFor(
	deps: InstallationDeps,
	window: InstallationWindowRecord,
	ctx: CdContext,
): Scope | undefined {
	if (!ctx.tenant || ctx.tenant !== deps.tenant || window.$unknown?.length)
		return;
	const wire = body(InstallationWindowRecordSchema, window);
	if (!checkInstallationWindowRecord(wire).ok) return;
	const start = instant(window.windowStart);
	const end = instant(window.windowEnd);
	const retention = deps.retentionMs ?? 86400000;
	const expires = end + retention;
	const now = deps.now();
	if (
		![start, end, now, retention, expires].every(Number.isSafeInteger) ||
		start < 0 ||
		start >= end ||
		end > now ||
		retention <= 0 ||
		retention > 30 * 86400000
	)
		return;
	const windowRef = stableDigest(["cd.installation.v1", ctx.tenant, wire]);
	return { window, windowRef, expires };
}
async function authorized(
	deps: InstallationDeps,
	scope: Scope,
	operation: Operation,
	ctx: CdContext,
) {
	const { window, windowRef } = scope;
	const grant = await deps.authorizer.authorize(
		`installation.${operation}`,
		{ windowRef, releaseId: window.releaseId },
		ctx,
	);
	if (!grant.ok || grant.value.proposalOnly) return false;
	if (operation === "delete") return true;
	const view = await deps.releases.get(window.releaseId, ctx);
	const release = view?.release;
	if (
		!release ||
		view?.withdrawal ||
		release.app !== window.app ||
		view?.releaseId !== window.releaseId ||
		releaseId(release) !== window.releaseId
	)
		return false;
	const member = release.members.find(
		(candidate) => candidate.key === window.memberKey,
	);
	if (
		!member ||
		member.os !== window.platform ||
		!["native", "desktop", "ios", "android", "expo"].includes(member.type)
	)
		return false;
	const subject = member.subject;
	const revision =
		subject.case === "content" ? subject.value : subject.value?.id;
	return (
		revision === window.revision &&
		(await deps.releases.isEligible(window.releaseId, ctx))
	);
}

async function authenticate(
	deps: InstallationDeps,
	scope: Scope,
	inputs: readonly InstallationInput[],
	ctx: CdContext,
) {
	if (
		!inputs.length ||
		inputs.length > 1024 ||
		inputs.reduce((n, item) => n + item.proof.byteLength, 0) > 1048576
	)
		return;
	const checked = [];
	for (const input of inputs) {
		ctx.signal?.throwIfAborted();
		const report = Object.freeze(
			clone(InstallationReportRecordSchema, input.report),
		);
		if (
			!input.proof.length ||
			input.proof.length > 65536 ||
			report.$unknown?.length ||
			!checkInstallationReportRecord(
				body(InstallationReportRecordSchema, report),
			).ok ||
			!validReport(report, scope.window, deps.now())
		)
			return;
		const opaque = await deps.authority.authenticate(
			scope.window,
			{ report, proof: input.proof.slice() },
			ctx,
			{ windowRef: scope.windowRef, expiresAt: scope.expires },
		);
		if (!opaque || !parseDigest(opaque)) return;
		const scopedId = stableDigest([
			scope.windowRef,
			report.source,
			report.metric,
			opaque,
		]);
		checked.push({ report, scopedId });
	}
	return checked;
}

export function createInstalledObservations(
	deps: InstallationDeps,
): InstalledObservations {
	const threshold = deps.minimumContributors ?? 10;
	if (!Number.isSafeInteger(threshold) || threshold < 10)
		throw new RangeError("At least ten distinct contributors are required");
	async function run<T>(
		input: InstallationWindowRecord,
		ctx: CdContext,
		operation: Operation,
		execute: (
			scope: Scope,
			state: InstallationProjection,
		) => Promise<Outcome<T>>,
	): Promise<Outcome<T>> {
		try {
			const scope = scopeFor(
				deps,
				Object.freeze(clone(InstallationWindowRecordSchema, input)),
				ctx,
			);
			if (!scope || !(await authorized(deps, scope, operation, ctx)))
				return denied();
			const state = await replay(deps, scope.window, scope.windowRef);
			if (!state) return unavailable();
			ctx.signal?.throwIfAborted();
			return await execute(scope, state);
		} catch (error) {
			return error instanceof OptimisticSequenceConflictError
				? conflict()
				: unavailable();
		}
	}
	async function append(
		scope: Scope,
		state: InstallationProjection,
		events: EventInput[],
	) {
		await deps.store.append(CD_STREAMS.installation(scope.windowRef), events, {
			tenant: deps.tenant,
			actor,
			expectedSeq: state.seq,
		});
	}
	async function close(
		scope: Scope,
		state: InstallationProjection,
		reason: "expired" | "deleted",
		ctx: CdContext,
	) {
		if (!state.closed) {
			const record = create(InstallationClosedRecordSchema, {
				windowRef: scope.windowRef,
				reason,
				closedAt: new Date(deps.now()).toISOString(),
				audit: visible(state, threshold),
			});
			const data = body(InstallationClosedRecordSchema, record);
			if (!checkInstallationClosedRecord(data).ok) return false;
			await append(scope, state, [
				{ type: CD_EVENTS.InstallationClosed, data },
			]);
			state.closed = record;
			state.series.clear();
		}
		return deps.authority.unlink(scope.windowRef, ctx);
	}
	return {
		record(input, inputs, ctx) {
			return run<void>(input, ctx, "observe", async (scope, state) => {
				if (state.closed || deps.now() >= scope.expires)
					return (await close(scope, state, "expired", ctx))
						? closed()
						: unavailable();
				const reports = await authenticate(deps, scope, inputs, ctx);
				if (!reports) return invalid();
				const events: EventInput[] = [];
				for (const { scopedId, report } of reports) {
					const result = acceptReport(state, scopedId, report);
					if (result === "replay") continue;
					if (result === "conflict") return conflict();
					const record = create(InstallationObservedRecordSchema, {
						windowRef: scope.windowRef,
						scopedId,
						report,
					});
					const data = body(InstallationObservedRecordSchema, record);
					if (!checkInstallationObservedRecord(data).ok) return invalid();
					events.push({ type: CD_EVENTS.InstallationObserved, data });
				}
				if (!events.length) return conflict();
				ctx.signal?.throwIfAborted();
				if (deps.now() >= scope.expires) return closed();
				await append(scope, state, events);
				return done;
			});
		},
		read(input, ctx) {
			return run<InstallationView>(input, ctx, "read", async (scope, state) => {
				if (
					(state.closed || deps.now() >= scope.expires) &&
					!(await close(scope, state, "expired", ctx))
				)
					return unavailable();
				return {
					ok: true,
					value: project(
						deps.tenant,
						scope.window,
						state,
						threshold,
						deps.now(),
					),
				};
			});
		},
		remove(input, ctx) {
			return run<void>(input, ctx, "delete", async (scope, state) =>
				(await close(scope, state, "deleted", ctx)) ? done : unavailable(),
			);
		},
	};
}
