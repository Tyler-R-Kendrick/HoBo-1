import { expect, it } from "vitest";
import { summarizeMoveProbes } from "../src/move-evidence.mts";

it("brackets a measured move interruption between consecutive outside probes", () => {
	expect(
		summarizeMoveProbes(
			"0,reachable\n1000,unreachable\n2000,unreachable\n3000,reachable\n",
		),
	).toEqual({
		probes: 4,
		status: "interruption-observed",
		failedProbes: 2,
		downtimeLowerMs: 1000,
		downtimeUpperMs: 3000,
	});
});

it("keeps incomplete or repeated interruptions distinct from no failed probes", () => {
	expect(summarizeMoveProbes("0,reachable\n1000,reachable").status).toBe(
		"no-failed-probe",
	);
	expect(summarizeMoveProbes("0,reachable\n1000,unreachable").status).toBe(
		"interruption-unbounded",
	);
	expect(summarizeMoveProbes("0,unreachable\n1000,reachable").status).toBe(
		"interruption-unbounded",
	);
	expect(
		summarizeMoveProbes(
			"0,reachable\n1000,unreachable\n2000,reachable\n3000,unreachable",
		).status,
	).toBe("multiple-interruptions");
	expect(() => summarizeMoveProbes("0,reachable\n0,unreachable")).toThrow(
		/ordered/u,
	);
	expect(() =>
		summarizeMoveProbes("0,reachable\n1000,expected-but-unobserved"),
	).toThrow(/reachability/u);
});
