import { throws } from "node:assert/strict";
import { type Network, route } from "../dist/index.js";

function repeated(ids: readonly string[]) {
	const seen = new Set<string>();
	for (const id of ids) {
		if (seen.has(id)) return true;
		seen.add(id);
	}
	return false;
}
function firstFailure(n: Network) {
	const duplicate = "duplicate routing identifier";
	if (
		[n.resources, n.demands, n.events].some((rows) =>
			repeated(rows.map((row) => row.id)),
		)
	)
		return duplicate;
	const [baseline] = n.events;
	let remaining = 10000n;
	for (const e of n.events) remaining -= BigInt(e.probabilityBps);
	if (remaining !== 0n || !baseline.required || baseline.failed?.length)
		return "expected a required baseline and normalized event probabilities";
	const resources = new Map(n.resources.map((r) => [r.id, r]));
	const domains = new Set<string>();
	for (const r of n.resources)
		for (const domain of r.domains) domains.add(domain);
	for (const e of n.events)
		if (e.failed?.some((domain) => !domains.has(domain)))
			return "unknown failure domain";
	const writers: string[] = [];
	for (const d of n.demands) {
		const paths = d.paths.map((p) => p.id);
		if (repeated(paths)) return duplicate;
		if (d.incumbent !== undefined && !paths.includes(d.incumbent))
			return "unknown incumbent";
		if (d.writer !== undefined) {
			if (d.quorum === undefined || d.epoch === undefined)
				return "writer requires quorum and prior epoch";
			writers.push(d.writer);
		}
		const members = new Set(d.paths[0].voters);
		for (const path of d.paths) {
			let node = d.source;
			const voters = path.voters ?? [];
			for (const hop of path.hops) {
				const edge = resources.get(hop);
				if (edge === undefined) return "unknown resource";
				if (node !== edge.from) return "disconnected path";
				node = edge.to;
			}
			if (repeated(voters)) return duplicate;
			if (voters.some((v) => !resources.has(v))) return "unknown resource";
			if (d.writer !== undefined) {
				if ((d.quorum ?? 0) <= Math.floor(voters.length / 2))
					return "writer requires strict majority";
				if (
					voters.length !== members.size ||
					voters.some((v) => !members.has(v))
				)
					return "inconsistent writer membership";
			}
		}
	}
	return repeated(writers) ? duplicate : undefined;
}
export function networkRejection(parsed: Network) {
	const message = firstFailure(parsed);
	if (message === undefined) return;
	const expected = { name: "RangeError", message };
	throws(() => route(parsed), expected);
	return expected;
}
