import {
	Availability,
	type FreightApprovedRecord,
	type FreightQualifiedRecord,
	type FreightRecord,
	type PipelineNodeRecord,
	type PipelineRecord,
	type QuorumRecord,
} from "../_generated/cd_pb.js";
import { CD_DEFAULTS } from "../events.js";
import { effectiveAvailability, isPlaced, subjectOf } from "./graph.js";
import { freightMatchesOrigin } from "./origin-slots.js";

export const VIA_APPROVAL = "approval" as const;

export type PlacedView = Readonly<{
	campIds: readonly string[];
	mandatoryCampIds: readonly string[];
}>;

export type FreightFacts = Readonly<{
	freight: FreightRecord;
	usable: boolean;
	qualifications: readonly FreightQualifiedRecord[];
	approvals: readonly FreightApprovedRecord[];
	promotedAt: ReadonlyMap<string, number>;
	completedSoaks?: ReadonlyMap<
		string,
		Readonly<{ since: number; duration: number }>
	>;
}>;

export type NodeAvailability = Readonly<{
	via: readonly string[];
	availableAtMs: number;
	lineage: boolean;
	approvedCampIds: readonly string[];
}>;

export type AvailabilityInput = Readonly<{
	pipeline: PipelineRecord;
	nodes: ReadonlyMap<string, PipelineNodeRecord>;
	node: PipelineNodeRecord;
	nowMs: number;
	facts: FreightFacts;
	placed: ReadonlyMap<string, PlacedView>;
}>;

export function quorumThreshold(
	quorum: QuorumRecord | undefined,
	total: number,
): number {
	const percent =
		quorum && (quorum.minQualified > 0 || quorum.minQualifiedPercent > 0)
			? quorum.minQualifiedPercent
			: CD_DEFAULTS.fanoutQuorumPercent;
	const byPercent = Math.ceil((percent * total) / 100);
	return Math.max(1, quorum?.minQualified ?? 0, byPercent);
}

function ms(value: string): number | undefined {
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function readyTimes(
	input: AvailabilityInput,
	upstream: PipelineNodeRecord,
	domain: readonly string[],
): Map<string, number> {
	const soak = Number(input.node.requiredSoakMs);
	const inDomain = new Set(domain);
	const ready = new Map<string, number>();
	for (const q of input.facts.qualifications) {
		if (
			q.pipeline !== input.pipeline.name ||
			q.node !== upstream.name ||
			!inDomain.has(q.campId)
		)
			continue;
		const qualifiedAt = ms(q.qualifiedAt);
		if (qualifiedAt === undefined) continue;
		const promoted = input.facts.promotedAt.get(q.campId);
		const completed = input.facts.completedSoaks?.get(q.campId);
		const since =
			completed && completed.duration >= soak ? completed.since : promoted;
		if (soak > 0 && since === undefined) continue;
		const at = Math.max(qualifiedAt, (since ?? qualifiedAt) + soak);
		if (at > input.nowMs) continue;
		const previous = ready.get(q.campId);
		ready.set(q.campId, previous === undefined ? at : Math.min(previous, at));
	}
	return ready;
}

function admitted(
	input: AvailabilityInput,
	upstream: PipelineNodeRecord,
	strategy: Availability,
): number | undefined {
	const view = isPlaced(upstream)
		? input.placed.get(upstream.name)
		: { campIds: upstream.campIds, mandatoryCampIds: [] };
	if (!view || view.campIds.length === 0) return undefined;
	const ready = readyTimes(input, upstream, view.campIds);
	const times = [...ready.values()].sort((a, b) => a - b);
	if (isPlaced(upstream) || strategy === Availability.QUORUM) {
		const needed = quorumThreshold(upstream.quorum, view.campIds.length);
		if (times.length < needed) return undefined;
		let at = times[needed - 1] ?? input.nowMs;
		for (const campId of view.mandatoryCampIds) {
			const time = ready.get(campId);
			if (time === undefined) return undefined;
			at = Math.max(at, time);
		}
		return at;
	}
	if (strategy === Availability.ALL) {
		if (view.campIds.some((campId) => !ready.has(campId))) return undefined;
		return times[times.length - 1];
	}
	return times[0];
}

function nodeDomain(input: AvailabilityInput): readonly string[] {
	return isPlaced(input.node)
		? (input.placed.get(input.node.name)?.campIds ?? [])
		: input.node.campIds;
}

export function freightAvailability(
	input: AvailabilityInput,
): NodeAvailability | undefined {
	const { freight } = input.facts;
	if (!input.facts.usable) return undefined;
	if (freight.manifest?.bindle !== input.pipeline.bindle) return undefined;
	if (subjectOf(freight.manifest.subject) !== subjectOf(input.pipeline.subject))
		return undefined;

	const paths: { via: string; at: number }[] = [];
	const recordedAt = ms(freight.recordedAt) ?? input.nowMs;
	const admittedSources = new Set(input.node.fromSources);
	const slots = input.node.originSlots ?? [];
	if (input.node.fromNodes.length === 0) {
		for (const slot of slots)
			for (const source of slot.fromSources) admittedSources.add(source);
	}
	for (const source of admittedSources) {
		if (freightMatchesOrigin(freight, source) && recordedAt <= input.nowMs)
			paths.push({ via: source, at: recordedAt });
	}

	if (
		input.node.fromNodes.length > 0 &&
		(slots.length === 0 ||
			slots.some((slot) =>
				slot.fromSources.some((source) =>
					freightMatchesOrigin(freight, source),
				),
			))
	) {
		const strategy = effectiveAvailability(input.node, input.nodes);
		const results = input.node.fromNodes.map((name) => {
			const upstream = input.nodes.get(name);
			return {
				name,
				at: upstream ? admitted(input, upstream, strategy) : undefined,
			};
		});
		if (strategy === Availability.ONE_OF) {
			for (const result of results)
				if (result.at !== undefined)
					paths.push({ via: result.name, at: result.at });
		} else if (results.every((result) => result.at !== undefined)) {
			const at = Math.max(...results.map((result) => result.at ?? input.nowMs));
			for (const result of results) paths.push({ via: result.name, at });
		}
	}

	const domain = new Set(nodeDomain(input));
	const approvals = input.facts.approvals.filter((approval) => {
		const expires = ms(approval.expiresAt);
		return (
			domain.has(approval.campId) &&
			expires !== undefined &&
			expires > input.nowMs
		);
	});
	const approvedCampIds = [
		...new Set(approvals.map((approval) => approval.campId)),
	].sort();
	if (approvals.length > 0) {
		const at = Math.min(
			...approvals.map((approval) => ms(approval.approvedAt) ?? input.nowMs),
		);
		paths.push({ via: VIA_APPROVAL, at });
	}

	if (paths.length === 0) return undefined;
	const lineage = paths.some((path) => path.via !== VIA_APPROVAL);
	const via = [...new Set(paths.map((path) => path.via))].sort();
	const relevant = lineage
		? paths.filter((path) => path.via !== VIA_APPROVAL)
		: paths;
	return {
		via,
		availableAtMs: Math.min(...relevant.map((path) => path.at)),
		lineage,
		approvedCampIds,
	};
}
