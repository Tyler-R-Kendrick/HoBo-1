import { readFileSync } from "node:fs";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline";
import {
	type Network,
	parseNetwork,
	route,
	summarize,
} from "@hobo/economics-backend-routing/network";

const file = process.argv[2] ?? new URL("./network.json", import.meta.url);
const offline = new Set<string>();
const baseline = parseNetwork(JSON.parse(readFileSync(file, "utf8")));

function compare(input: Network) {
	const decision = route(input);
	console.log(decision.status);
	if (!decision.plan) {
		console.log("stale" in decision ? decision.stale : decision.rejected);
		return;
	}
	console.table(
		decision.frontier.map((plan) => ({
			selected: plan.choices === decision.plan.choices ? "*" : "",
			...summarize(input, plan),
		})),
	);
	console.table(
		decision.plan.scenarios.map((s) => ({
			event: s.event,
			paths: s.served
				? s.routes.map((a) => `${a.demand} → ${a.path}`).join(", ")
				: "outage",
			latencyMs: s.latencyMs,
			recoveryMs: s.routes.reduce((max, a) => Math.max(max, a.recoveryMs), 0),
			micros: s.cashMicros,
		})),
	);
}

function update(n: Network, line: string) {
	const [command, value, amount] = line.trim().split(/\s+/u);
	switch (command) {
		case "reset":
			offline.clear();
			return baseline;
		case "objective":
			return parseNetwork({ ...n, objective: value });
		case "budget":
			return parseNetwork({ ...n, budgetMicros: value });
		case "demand":
			if (!n.demands.some((d) => d.id === value))
				throw new RangeError("unknown demand");
			return parseNetwork({
				...n,
				demands: n.demands.map((d) =>
					d.id === value ? { ...d, units: Number(amount) } : d,
				),
			});
		case "down":
		case "up":
		case "latency":
		case "capacity": {
			const matches = (r: Network["resources"][number]) =>
				value &&
				(command === "up" || command === "down"
					? r.domains.includes(value)
					: r.id === value);
			if (!n.resources.some(matches) || !value)
				throw new RangeError("unknown domain or resource");
			if (command === "down") offline.add(value);
			if (command === "up") offline.delete(value);
			return parseNetwork({
				...n,
				resources: n.resources.map((r) =>
					!matches(r)
						? r
						: command === "latency"
							? { ...r, latencyMs: Number(amount) }
							: command === "capacity"
								? { ...r, capacity: Number(amount) }
								: {
										...r,
										healthy:
											baseline.resources.some(
												(x) => x.id === r.id && x.healthy,
											) && !r.domains.some((d) => offline.has(d)),
									},
				),
			});
		}
		default:
			throw new RangeError("unknown command");
	}
}
let current: Network = baseline;
compare(current);
const consoleInput = createInterface({
	input: stdin,
	output: stdout,
	terminal: !!stdin.isTTY,
});
console.log(
	"objective cost|latency|risk • budget MICROS • demand ID UNITS • latency ID MS • capacity ID UNITS • down DOMAIN • up DOMAIN • reset • quit",
);
consoleInput.setPrompt("route> ");
consoleInput.prompt();
for await (const line of consoleInput) {
	if (line.trim() === "quit") break;
	try {
		const next = update(current, line);
		compare(next);
		current = next;
	} catch (error) {
		console.error(
			error instanceof Error ? error.message : "Cannot evaluate that change",
		);
	}
	consoleInput.prompt();
}
