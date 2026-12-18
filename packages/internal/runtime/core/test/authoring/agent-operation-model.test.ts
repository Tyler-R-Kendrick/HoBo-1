import { expect, it } from "vitest";

type Fault = "replay" | "epoch" | "approval" | "redelivery" | "none";
type Phase =
	| "approved"
	| "reserved"
	| "sent"
	| "checking"
	| "confirmed"
	| "cancelled";
interface State {
	phase: Phase;
	valid: boolean;
	sends: number;
	oldCommit: boolean;
	unauthorized: boolean;
}
function edges(state: State, fault: Fault) {
	const successors = new Map<string, State>();
	const move = (name: string, update: Partial<State>) =>
		successors.set(name, { ...state, ...update });
	const { phase, valid, sends } = state;
	if (phase === "confirmed" || phase === "cancelled") return successors;
	move(
		"replay",
		fault === "replay" ? { sends: sends + 1, unauthorized: true } : {},
	);
	if (valid) move("revoke", { valid: false });
	if (phase === "approved") {
		move("cancel", { phase: "cancelled" });
		if (valid) move("reserve", { phase: "reserved" });
	}
	if (phase === "reserved") {
		if (valid || fault === "approval")
			move("send", { phase: "sent", sends: 1, unauthorized: !valid });
		move("crash before send", { phase: "checking" });
	}
	if (phase === "sent") {
		move("receipt", { phase: "confirmed" });
		move("lost acknowledgement and takeover", { phase: "checking" });
		move("redelivery", fault === "redelivery" ? { sends: 2 } : {});
	}
	if (phase === "checking") {
		if (sends === 1) {
			move("reconcile", { phase: "confirmed" });
			move(
				"late receipt",
				fault === "epoch" ? { phase: "confirmed", oldCommit: true } : {},
			);
		} else move("no evidence", {});
	}
	return successors;
}

function explore(fault: Fault) {
	const start: State = {
		phase: "approved",
		valid: true,
		sends: 0,
		oldCommit: false,
		unauthorized: false,
	};
	const frontier = [{ state: start, trace: [] as string[] }];
	const visited = new Set<string>();
	for (const { state, trace } of frontier) {
		if (state.sends > 1 || state.oldCommit || state.unauthorized) return trace;
		const key = JSON.stringify(state);
		if (visited.has(key)) continue;
		visited.add(key);
		for (const [name, next] of edges(state, fault))
			frontier.push({ state: next, trace: [...trace, name] });
	}
	return visited.size;
}
it("checks two epochs, one operation and all interleavings through the reachable fixed point", () => {
	expect(explore("none")).toBe(14);
	expect(explore("replay")).toEqual(["replay"]);
	expect(explore("approval")).toEqual(["reserve", "revoke", "send"]);
	expect(explore("redelivery")).toEqual(["reserve", "send", "redelivery"]);
	expect(explore("epoch")).toEqual([
		"reserve",
		"send",
		"lost acknowledgement and takeover",
		"late receipt",
	]);
});

it("converges under fair delivery of a known receipt within two progress steps", () => {
	for (const valid of [true, false]) {
		for (const phase of ["sent", "checking"] as const) {
			let frontier: State[] = [
				{ phase, valid, sends: 1, oldCommit: false, unauthorized: false },
			];
			for (let i = 0; i < 2; i++) {
				frontier = frontier.flatMap((state) => {
					const progress = Array.from(edges(state, "none").values()).filter(
						(next) => next.phase !== state.phase,
					);
					expect(progress.length).toBeGreaterThan(0);
					return progress.filter((next) => next.phase !== "confirmed");
				});
			}
			expect(frontier).toEqual([]);
		}
	}
});
