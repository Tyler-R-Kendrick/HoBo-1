import { createHash } from "node:crypto";
import { checkObservationPage } from "./_generated/cue/mcp_observations/parse.js";
import type {
	ObservationRow,
	ObservationSource,
} from "./_generated/cue/mcp_observations/types.js";
import type { AuthContext } from "./auth.js";
import type { HoboMcpServer } from "./server.js";

function finding(source: ObservationSource, row: ObservationRow, now: number) {
	if (row.observedAtMs > now) return;
	if (
		source === "governance-approvals" &&
		row.state === "pending" &&
		now - row.observedAtMs >= 86400000
	)
		return {
			impact: "A decision has been waiting at least 24 hours.",
			remediation:
				"Ask the assigned reviewer to verify that the change is still current.",
		};
	if (row.state !== "unhealthy") return;
	switch (source) {
		case "governance-drift":
			return {
				impact: "Observed resources differ from desired state.",
				remediation:
					"Review the desired revision against the inventory before reconciliation.",
			};
		case "governance-health":
			return {
				impact: "A provider is unhealthy.",
				remediation:
					"Check provider health and recent deployments before resuming promotion.",
			};
		case "governance-budget":
			return {
				impact: "Usage exceeds the approved budget threshold.",
				remediation:
					"Inspect the cost trend and identify the workload responsible.",
			};
		case "governance-violations":
			return {
				impact: "Access exceeds policy.",
				remediation:
					"Review affected grants against current resource ownership.",
			};
	}
}

export function scheduleGovernanceObserver(options: {
	server: Pick<HoboMcpServer, "callTool" | "authorizedTools">;
	auth: AuthContext;
	owner: string;
	now: () => number;
	schedule: (tick: (signal: AbortSignal) => Promise<void>) => () => void;
	proposeOnce: (
		proposal: {
			id: string;
			owner: string;
			source: ObservationSource;
			evidence: string;
			impact: string;
			remediation: string;
		},
		signal: AbortSignal,
	) => Promise<void>;
}) {
	const { auth, server, owner } = options;
	const grant = auth.monitoring;
	if (!grant || !owner.trim())
		throw new Error("A monitoring grant and accountable owner are required");
	const sources = [
		"governance-drift",
		"governance-health",
		"governance-budget",
		"governance-violations",
		"governance-approvals",
	] as const;
	const stop = new AbortController();
	const cursors = new Map<ObservationSource, string>();
	let running = false;
	const unregister = options.schedule(async (signal) => {
		if (running || stop.signal.aborted) return;
		running = true;
		const cancellation = AbortSignal.any([stop.signal, signal]);
		try {
			const visible = new Set(server.authorizedTools(auth));
			const seen = new Set<string>();
			const pending = sources.filter((source) => visible.has(source));
			for (const source of cursors.keys())
				if (!visible.has(source)) cursors.delete(source);
			let unavailable = false;
			let budget = 10;
			while (pending.length && budget-- > 0) {
				cancellation.throwIfAborted();
				const source = pending.shift();
				if (!source) break;
				if (!grant.permits(auth, source))
					throw new Error("Governance access revoked");
				const cursor = cursors.get(source);
				const read = await server.callTool(
					source,
					{ args: cursor ? [cursor] : [] },
					auth,
					{ signal: cancellation },
				);
				cancellation.throwIfAborted();
				if (!grant.permits(auth, source))
					throw new Error("Governance access revoked");
				if (!read.ok) {
					if (read.code === "MCP_CURSOR_INVALID") cursors.delete(source);
					unavailable = true;
					continue;
				}
				const page = checkObservationPage(read.output);
				if (
					!page.ok ||
					page.value.source !== source ||
					!page.value.rows ||
					(page.value.complete
						? page.value.cursor !== undefined
						: !page.value.rows.length ||
							!page.value.cursor ||
							page.value.cursor === cursor)
				)
					throw new Error("Incomplete governance observation");
				for (const row of page.value.rows) {
					const advice = finding(source, row, options.now());
					if (!advice) continue;
					const id = createHash("sha256")
						.update(
							JSON.stringify([
								auth.tenant,
								grant.cwd,
								grant.camp,
								source,
								row.evidence,
							]),
						)
						.digest("hex");
					if (seen.has(id)) continue;
					cancellation.throwIfAborted();
					if (!grant.permits(auth, source))
						throw new Error("Governance access revoked");
					await options.proposeOnce(
						{ id, owner, source, evidence: row.evidence, ...advice },
						cancellation,
					);
					seen.add(id);
				}
				if (page.value.cursor) {
					cursors.set(source, page.value.cursor);
					pending.push(source);
				} else cursors.delete(source);
			}
			if (unavailable) throw new Error("Governance projection unavailable");
			if (pending.length) throw new Error("Governance query budget exhausted");
		} finally {
			running = false;
		}
	});
	return () => {
		stop.abort();
		cursors.clear();
		unregister();
	};
}
