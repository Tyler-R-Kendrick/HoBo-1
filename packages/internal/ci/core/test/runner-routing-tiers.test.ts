import { describe, expect, it } from "vitest";
import {
	DEFAULT_GITHUB_MACHINE_TYPE,
	isGithubLatestLabel,
	isIsolatedProvider,
	isOverflowRunnerLabel,
	queuedDemandLabels,
	type RunnerTierState,
	selectRunnerTier,
	selectRunnerVerification,
	shouldAbortIsolatedLease,
} from "../../../providers/ci/gh-actions/src/runner-tiers.js";

function member(
	partial: Pick<RunnerTierState, "id" | "backend"> & Partial<RunnerTierState>,
): RunnerTierState {
	const runsOn =
		partial.runsOn ??
		(partial.backend === "github"
			? DEFAULT_GITHUB_MACHINE_TYPE
			: partial.backend === "arc"
				? "hobo-arc"
				: "hobo");
	return {
		enabled: partial.enabled ?? true,
		runsOn,
		freeSlots: partial.freeSlots ?? 0,
		...partial,
	};
}

const hobo = (
	freeSlots: number,
	extra: Partial<RunnerTierState> = {},
): RunnerTierState =>
	member({
		id: "hobo-1",
		backend: "hobo",
		runsOn: "hobo",
		freeSlots,
		...extra,
	});

const arc = (
	freeSlots: number,
	extra: Partial<RunnerTierState> = {},
): RunnerTierState =>
	member({
		id: "arc-1",
		backend: "arc",
		runsOn: "hobo-arc",
		freeSlots,
		...extra,
	});

const github = (
	freeSlots: number,
	extra: Partial<RunnerTierState> = {},
): RunnerTierState =>
	member({
		id: "gh-1",
		backend: "github",
		runsOn: DEFAULT_GITHUB_MACHINE_TYPE,
		freeSlots,
		...extra,
	});

describe("selectRunnerTier", () => {
	it("requires an explicit routing selection for a new runner", () => {
		const members = [hobo(1), arc(2), github(3)];
		expect(
			selectRunnerTier({ members, currentLabels: ["hobo"] }),
		).toBeUndefined();
		for (const selectedMemberId of ["hobo-1", "arc-1", "gh-1"]) {
			const result = selectRunnerTier({
				members,
				currentLabels: ["hobo"],
				selectedMemberId,
			});
			expect(result?.memberId).toBe(selectedMemberId);
		}
	});
	it("does not choose a disabled or unavailable selection", () => {
		const members = [hobo(0), arc(1, { enabled: false }), github(1)];
		for (const selectedMemberId of ["hobo-1", "arc-1", "missing"])
			expect(
				selectRunnerTier({
					members,
					currentLabels: ["hobo"],
					selectedMemberId,
				}),
			).toBeUndefined();
	});
	it("preserves a job already bound to a concrete runner label", () => {
		const result = selectRunnerTier({
			members: [hobo(5), github(0)],
			currentLabels: ["ubuntu-24.04"],
		});
		expect(result).toMatchObject({ memberId: "gh-1", spilled: true });
	});
});

describe("runner verification selection", () => {
	it("exhausts the four-tier availability matrix for both signoff settings", () => {
		const states = ["up", "down", "unknown", "disabled"] as const;
		const backends = ["hobo", "arc", "local", "github"] as const;
		for (let mask = 0; mask < 4 ** backends.length; mask += 1) {
			const observed = backends.map((backend, index) => ({
				backend,
				state: states[Math.floor(mask / 4 ** index) % 4] ?? "unknown",
			}));
			const members = observed
				.map(({ backend, state }) =>
					member({
						id: backend,
						backend,
						enabled: state !== "disabled",
						freeSlots: state === "up" ? 1 : 0,
					}),
				)
				.reverse();
			const unknownMembers = observed
				.filter(({ state }) => state === "unknown")
				.map(({ backend }) => backend);
			for (const localSignoffEnabled of [false, true]) {
				const firstUp = observed.find(({ state }) => state === "up");
				const selection = selectRunnerVerification({
					members,
					unknownMembers,
					localSignoffEnabled,
					selectedMemberId: firstUp?.backend,
				});
				if (firstUp) {
					expect(selection.kind, JSON.stringify(observed)).toBe("runner");
					if (selection.kind === "runner")
						expect(selection.runner.backend).toBe(firstUp.backend);
				} else if (unknownMembers.length) {
					expect(selection).toEqual({
						kind: "wait",
						reason: "availability-unknown",
					});
				} else {
					expect(selection).toEqual(
						localSignoffEnabled
							? { kind: "local-signoff" }
							: { kind: "wait", reason: "no-capacity" },
					);
				}
			}
		}
	});

	it("never treats malformed or contradictory observations as an outage", () => {
		const unknown = { kind: "wait", reason: "availability-unknown" };
		for (const freeSlots of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY])
			expect(
				selectRunnerVerification({
					members: [hobo(freeSlots)],
					unknownMembers: [],
					localSignoffEnabled: true,
				}),
			).toEqual(unknown);
		for (const input of [
			{ members: [hobo(0), hobo(0)], unknownMembers: [] },
			{ members: [hobo(0)], unknownMembers: ["missing"] },
			{ members: [hobo(1)], unknownMembers: ["hobo-1"] },
			{ members: [hobo(0, { id: "" })], unknownMembers: [] },
			{ members: [hobo(0, { id: "   " })], unknownMembers: [] },
			{ members: [hobo(1, { runsOn: "" })], unknownMembers: [] },
			{ members: [hobo(0, { runsOn: "  " })], unknownMembers: [] },
		])
			expect(
				selectRunnerVerification({ ...input, localSignoffEnabled: true }),
			).toEqual(unknown);
		const unsupported = { ...hobo(1), backend: "other" } as RunnerTierState;
		expect(
			selectRunnerVerification({
				members: [unsupported],
				unknownMembers: [],
				localSignoffEnabled: true,
			}),
		).toEqual(unknown);
		for (const input of [
			{ members: [null], unknownMembers: [], localSignoffEnabled: true },
			{
				members: [{ ...hobo(0), enabled: null }],
				unknownMembers: [],
				localSignoffEnabled: true,
			},
			{
				members: [{ ...hobo(0), id: null }],
				unknownMembers: [],
				localSignoffEnabled: true,
			},
			{
				members: [{ ...hobo(1), runsOn: null }],
				unknownMembers: [],
				localSignoffEnabled: true,
			},
			{ members: [], unknownMembers: [], localSignoffEnabled: "false" },
			{ members: null, unknownMembers: [], localSignoffEnabled: true },
		])
			expect(
				selectRunnerVerification(JSON.parse(JSON.stringify(input))),
			).toEqual(unknown);
	});

	it("requires a routing selection even when several runners are available", () => {
		const members = [hobo(1), arc(1), github(1)];
		expect(
			selectRunnerVerification({
				members,
				unknownMembers: [],
				localSignoffEnabled: true,
			}),
		).toEqual({ kind: "wait", reason: "availability-unknown" });
		for (const selectedMemberId of ["hobo-1", "arc-1", "gh-1"]) {
			const result = selectRunnerVerification({
				members,
				unknownMembers: [],
				localSignoffEnabled: true,
				selectedMemberId,
			});
			expect(result.kind).toBe("runner");
			if (result.kind === "runner")
				expect(result.runner.memberId).toBe(selectedMemberId);
		}
	});

	it("offers local signoff only when enabled and every enabled runner is known unavailable", () => {
		const members = [hobo(0), arc(0), github(0)];
		expect(
			selectRunnerVerification({
				members,
				unknownMembers: [],
				localSignoffEnabled: true,
			}),
		).toEqual({ kind: "local-signoff" });
		expect(
			selectRunnerVerification({
				members,
				unknownMembers: [],
				localSignoffEnabled: false,
			}),
		).toEqual({ kind: "wait", reason: "no-capacity" });
		expect(
			selectRunnerVerification({
				members,
				unknownMembers: ["gh-1"],
				localSignoffEnabled: true,
			}),
		).toEqual({ kind: "wait", reason: "availability-unknown" });
		expect(
			selectRunnerVerification({
				members: [hobo(0), github(0, { enabled: false })],
				unknownMembers: ["gh-1"],
				localSignoffEnabled: true,
			}),
		).toEqual({ kind: "local-signoff" });
	});
});

describe("fleet overflow labels", () => {
	it("rejects ubuntu-latest and accepts a concrete GitHub-hosted image", () => {
		expect(isGithubLatestLabel("ubuntu-latest")).toBe(true);
		expect(isGithubLatestLabel(" ubuntu-latest ")).toBe(true);
		expect(isGithubLatestLabel("ubuntu-24.04")).toBe(false);
		expect(DEFAULT_GITHUB_MACHINE_TYPE).toBe("ubuntu-24.04");
	});

	it("treats a single ARC or GitHub machine label as overflow (not hobo JIT)", () => {
		expect(isOverflowRunnerLabel(["ubuntu-24.04"])).toBe(true);
		expect(isOverflowRunnerLabel(["hobo-arc"])).toBe(true);
		expect(isOverflowRunnerLabel(["hobo"])).toBe(false);
		expect(isOverflowRunnerLabel(["hobo-trunk"])).toBe(false);
		expect(isOverflowRunnerLabel(["hobo", "hobo-trunk"])).toBe(false);
	});

	it("stamps queued demand with the concrete runs-on for github gh-actions offers", () => {
		expect(
			queuedDemandLabels("github", "gh-actions", "ubuntu-24.04", ["hobo"]),
		).toEqual(["ubuntu-24.04"]);
		expect(
			queuedDemandLabels("github", "gh-actions", "ubuntu-24.04", ["hobo"]),
		).not.toEqual(["hobo"]);
		expect(queuedDemandLabels("github", "", "ubuntu-24.04", ["hobo"])).toEqual([
			"hobo",
		]);
	});

	it("keeps hobo labels for isolated and non-gh-actions offers", () => {
		expect(
			queuedDemandLabels("kubernetes", "gh-actions", "hobo-isolated-worker", [
				"hobo-trunk",
			]),
		).toEqual(["hobo-trunk"]);
		expect(
			queuedDemandLabels(
				"kubernetes",
				"isolated-container",
				"hobo-isolated-worker",
				["hobo"],
			),
		).toEqual(["hobo"]);
		expect(
			queuedDemandLabels("kubernetes", "gh-actions", "hobo-arc", ["hobo"]),
		).toEqual(["hobo-arc"]);
	});
});

describe("isIsolatedProvider", () => {
	it("does not treat kubernetes gh-actions ARC as isolated", () => {
		expect(isIsolatedProvider("kubernetes", "gh-actions", "hobo-arc")).toBe(
			false,
		);
	});

	it("treats the hobo box worker as isolated", () => {
		expect(
			isIsolatedProvider(
				"hobo-box-worker",
				"isolated-container",
				"hobo-isolated-worker",
			),
		).toBe(true);
	});

	it("recognizes a distinct Kubernetes isolated-container label", () => {
		expect(
			isIsolatedProvider(
				"kubernetes",
				"isolated-container",
				"kubernetes-isolated",
			),
		).toBe(true);
		expect(
			isIsolatedProvider(
				"kubernetes",
				"isolated-container",
				"hobo-isolated-worker",
			),
		).toBe(false);
		expect(isIsolatedProvider("github", "gh-actions", "ubuntu-24.04")).toBe(
			false,
		);
	});

	it("aborts vercel and box workers, and kubernetes only when the offer is isolated", () => {
		expect(shouldAbortIsolatedLease("vercel", undefined)).toBe(true);
		expect(shouldAbortIsolatedLease("hobo-box-worker", undefined)).toBe(true);
		expect(shouldAbortIsolatedLease("github", undefined)).toBe(false);
		expect(shouldAbortIsolatedLease("kubernetes", undefined)).toBe(false);
		expect(
			shouldAbortIsolatedLease("kubernetes", {
				backend: "gh-actions",
				runsOn: "hobo-arc",
			}),
		).toBe(false);
		expect(
			shouldAbortIsolatedLease("kubernetes", {
				backend: "isolated-container",
				runsOn: "kubernetes-isolated",
			}),
		).toBe(true);
	});
});
