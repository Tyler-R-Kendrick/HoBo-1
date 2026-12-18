import { isDeepStrictEqual } from "node:util";
import {
	deploymentStreamId,
	deploymentViewProjection,
	topologyViewProjection,
} from "@hobo/control-plane";
import type { EventEnvelope, EventStore } from "@hobo/core";
import { isJsonObject } from "@hobo/core/json";
import { parseOperationName } from "../_generated/cue/management/parse.js";
import type { IncidentStream, OperationalFact, Project } from "./incident.js";

type Release = Extract<OperationalFact, { kind: "release" }>;
type Checkpoint = Omit<Release, "release"> & {
	release: Pick<Release["release"], "revision" | "services"> & {
		deploymentId: string;
		bindleHash: string;
		version: number;
	};
};
type Observation = Exclude<OperationalFact, Release> | Checkpoint;

export type YardProject = Readonly<{
	scope: Project;
	allowed: (scope: Project) => boolean;
	store: Pick<EventStore, "read">;
	history: Iterable<Observation>;
	stream: IncidentStream;
	now: number;
}>;

function belongs(scope: Project, fact: Observation) {
	return (
		fact.tenant === scope.tenant &&
		fact.project === scope.project &&
		fact.environment === scope.environment
	);
}

function assertEvent(
	event: EventEnvelope,
	scope: Project,
	id: string,
	expected: number,
) {
	const data = event.data;
	if (
		event.seq !== expected ||
		event.streamId !== deploymentStreamId(id) ||
		event.tenant !== scope.tenant ||
		(event.project !== undefined && event.project !== scope.project) ||
		((event.type.startsWith("deployment.") ||
			event.type.startsWith("resource.") ||
			event.type === "match.Decided") &&
			(!isJsonObject(data) || data.deploymentId !== id)) ||
		(isJsonObject(data) &&
			(("deploymentId" in data && data.deploymentId !== id) ||
				("tenant" in data && data.tenant !== scope.tenant)))
	)
		throw new Error("Yard record outside project checkpoint");
}

function fold(fact: Checkpoint, events: EventEnvelope[]): Release {
	const { deploymentId, version, revision, bindleHash, services } =
		fact.release;
	const snapshot = events.slice(0, version);
	if (!bindleHash || snapshot.length !== version)
		throw new Error("Incomplete deployment");
	const deployment = deploymentViewProjection
		.query(deploymentViewProjection.fold(snapshot))
		.find((row) => row.deploymentId === deploymentId);
	const topology = topologyViewProjection
		.query(topologyViewProjection.fold(snapshot))
		.find((row) => row.deploymentId === deploymentId);
	if (
		!deployment ||
		!topology ||
		deployment.bindleHash !== bindleHash ||
		topology.bindleHash !== bindleHash
	)
		throw new Error("Unverified deployment");
	const resources = new Set(
		topology.nodes
			.filter((node) => node.kind === "resource")
			.map((node) => node.id),
	);
	if (
		services.length !== resources.size ||
		services.some((service) => !resources.delete(service.node))
	)
		throw new Error("Incomplete service inventory");
	return { ...fact, release: { revision, services, deployment, topology } };
}

export async function readYardProject(source: YardProject) {
	const { scope, allowed, stream, now } = source;
	if (allowed(scope) !== true) return undefined;
	const unique = new Map<number, Observation>();
	let scanned = 0;
	for (const fact of source.history) {
		if (
			++scanned > 100000 ||
			!belongs(scope, fact) ||
			!Number.isSafeInteger(fact.seq) ||
			fact.seq < 1
		)
			return undefined;
		const previous = unique.get(fact.seq);
		if (previous && !isDeepStrictEqual(previous, fact)) return undefined;
		if (!previous) unique.set(fact.seq, fact);
	}
	const ordered = [...unique.values()].sort(
		(left, right) => left.seq - right.seq,
	);
	const facts: OperationalFact[] = [];
	const cache = new Map<string, EventEnvelope[]>();
	let remaining = 100000;
	let totalFolded = 0;
	let latest: Checkpoint | undefined;
	for (const fact of ordered) {
		if (fact.kind !== "release") {
			facts.push(fact);
			continue;
		}
		if (allowed(scope) !== true) return undefined;
		latest = fact;
		const { deploymentId, version } = fact.release;
		if (
			!Number.isSafeInteger(version) ||
			version < 1 ||
			version > 100000 - totalFolded
		)
			return undefined;
		totalFolded += version;
		try {
			parseOperationName(deploymentId);
			let rows = cache.get(deploymentId);
			if (!rows) {
				rows = [];
				for await (const event of source.store.read(
					deploymentStreamId(deploymentId),
				)) {
					if (--remaining < 0) return undefined;
					assertEvent(event, scope, deploymentId, rows.length + 1);
					rows.push(event);
				}
				cache.set(deploymentId, rows);
			}
			facts.push(fold(fact, rows));
		} catch {
			return allowed(scope) === true
				? {
						scope,
						allowed,
						stream,
						now,
						facts: [
							{
								...scope,
								kind: "yard" as const,
								readable: false,
								seq: 1,
								at: now,
							},
						],
					}
				: undefined;
		}
	}
	if (
		latest &&
		cache.get(latest.release.deploymentId)?.length !== latest.release.version
	) {
		const last = ordered.at(-1);
		if (!last || last.seq >= Number.MAX_SAFE_INTEGER) return undefined;
		facts.push({
			...scope,
			kind: "yard",
			readable: false,
			seq: last.seq + 1,
			at: now,
		});
	}
	if (allowed(scope) !== true) return undefined;
	return { scope, allowed, stream, now, facts };
}
