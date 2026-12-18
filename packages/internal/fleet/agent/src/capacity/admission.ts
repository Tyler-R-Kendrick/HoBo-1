import { Refusal } from "@hobo/fleet-core";

export interface AdmissionLimits {
	perTenant: number;
	total: number;
}

type Ticket = Readonly<{
	id: string;
	tenant: string;
	queuedAt: number;
	deadline: number;
}>;

export function createWorkerAdmission(limits: AdmissionLimits) {
	const { perTenant, total } = limits;
	if (
		!Number.isSafeInteger(perTenant) ||
		perTenant < 1 ||
		!Number.isSafeInteger(total) ||
		total < perTenant ||
		total > 65536
	)
		throw new Error("invalid worker queue limits");
	const lanes = new Map<string, Map<string, Ticket>>();
	let size = 0;
	let watermark = 0;

	function tick(now: number) {
		if (!Number.isSafeInteger(now) || now < watermark)
			throw new Error("worker admission clock regressed");
		watermark = now;
	}

	function offer(tenant: string, id: string, now: number, deadline: number) {
		tick(now);
		if (
			!tenant ||
			tenant.length > 128 ||
			!id ||
			id.length > 256 ||
			!Number.isSafeInteger(deadline) ||
			deadline <= now
		)
			return "invalid";
		const lane = lanes.get(tenant) ?? new Map<string, Ticket>();
		if (lane.has(id)) return "duplicate";
		if (size >= total || lane.size >= perTenant) return "saturated";
		lane.set(id, Object.freeze({ tenant, id, queuedAt: now, deadline }));
		lanes.set(tenant, lane);
		size++;
		return "queued";
	}

	function next(
		now: number,
		refusal: Refusal,
		available: (ticket: Ticket) => boolean,
	) {
		tick(now);
		const expired: Ticket[] = [];
		let selected: Ticket | undefined;
		for (const [tenant, lane] of lanes) {
			for (const ticket of lane.values()) {
				if (ticket.deadline <= now) {
					expired.push(ticket);
					lane.delete(ticket.id);
					size--;
					continue;
				}
				if (refusal === Refusal.NONE && available(ticket) === true) {
					selected = ticket;
					lane.delete(ticket.id);
					size--;
				}
				break;
			}
			if (lane.size === 0 || selected) lanes.delete(tenant);
			if (selected) {
				if (lane.size > 0) lanes.set(tenant, lane);
				break;
			}
		}
		return { expired, selected };
	}
	return { offer, next, depth: () => size };
}
