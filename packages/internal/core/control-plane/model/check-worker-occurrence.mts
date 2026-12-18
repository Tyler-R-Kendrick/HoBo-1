import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../scripts/lib/model-check.mts";

const model = String.raw`------------------------ MODULE WorkerOccurrence ------------------------
EXTENDS Naturals, FiniteSets
VARIABLES status, attempts, issued, commits, cancelled, stale, leased, armed
vars == <<status, attempts, issued, commits, cancelled, stale, leased, armed>>
Init == /\ status = "queued"
        /\ attempts = 0
        /\ issued = {}
        /\ commits = 0
        /\ cancelled = FALSE
        /\ stale = FALSE
        /\ leased = FALSE
        /\ armed = FALSE
Lease == /\ status \in {"queued", "retry"}
         /\ ~leased
         /\ leased' = TRUE
         /\ armed' = TRUE
         /\ UNCHANGED <<status, attempts, issued, commits, cancelled, stale>>
Expiry == /\ leased /\ armed
          /\ leased' = FALSE
          /\ armed' = FALSE
          /\ UNCHANGED <<status, attempts, issued, commits, cancelled, stale>>
Claim == /\ leased
         /\ ~cancelled
         /\ leased' = FALSE
         /\ armed' = FALSE
         /\ attempts < 3
         /\ attempts' = attempts + 1
         /\ issued' = issued \cup {attempts'}
         /\ status' = "running"
         /\ UNCHANGED <<commits, cancelled, stale>>
Failure == /\ status = "running"
           /\ status' = IF attempts = 3 THEN "failed" ELSE "retry"
           /\ UNCHANGED <<attempts, issued, commits, cancelled, stale, leased, armed>>
Finish(token) == /\ token \in issued
                 /\ status = "running"
                 /\ token = attempts
                 /\ status' = "completed"
                 /\ commits' = commits + 1
                 /\ stale' = (stale \/ token # attempts)
                 /\ UNCHANGED <<attempts, issued, cancelled, leased, armed>>
Stop == /\ status # "stopped"
        /\ status' = "stopped"
        /\ cancelled' = TRUE
        /\ UNCHANGED <<attempts, issued, commits, stale, leased, armed>>
Next == Lease \/ Expiry \/ Claim \/ Failure \/ Stop \/ (\E t \in 1..3: Finish(t))
Spec == Init /\ [][Next]_vars
Bound == attempts <= 3 /\ Cardinality(issued) = attempts
AtMostOnce == commits <= 1
NoStaleCommit == ~stale
Recoverable == leased => armed
Quiescent == cancelled => status = "stopped"
WitnessRecovery == ~(status = "completed" /\ attempts = 3 /\ commits = 1)
=========================================================================
`;
const config = `SPECIFICATION Spec
INVARIANT Bound
INVARIANT AtMostOnce
INVARIANT NoStaleCommit
INVARIANT Quiescent
INVARIANT Recoverable
CHECK_DEADLOCK FALSE
`;
const scratch = mkdtempSync(join(tmpdir(), "hobo-worker-model-"));
function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}
function check(
	name: string,
	source: string,
	cfg: string,
	invariant?: string,
): void {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, source.replaceAll("WorkerOccurrence", name));
	writeFileSync(`${path}.cfg`, cfg);
	const result = runBoundedModelCheck(
		[
			"-workers",
			"1",
			"-metadir",
			`${path}-states`,
			"-config",
			`${path}.cfg`,
			`${path}.tla`,
		],
		scratch,
	);
	assertModelCheckExited(result);
	const output = `${result.stdout}\n${result.stderr}`;
	if (invariant === undefined) {
		if (result.status !== 0 || !output.includes("No error has been found"))
			throw new Error(`${name} failed:\n${output}`);
		process.stdout.write(
			`${name}: ${output.match(/\d+ states generated, \d+ distinct states found/u)?.[0] ?? "checked"}\n`,
		);
		return;
	}
	if (
		result.status === 0 ||
		!output.includes(`Invariant ${invariant} is violated`)
	)
		throw new Error(`${name} did not violate ${invariant}:\n${output}`);
	process.stdout.write(`${name}: ${invariant} counterexample found\n`);
}
try {
	check("WorkerOccurrence", model, config);
	check(
		"ExpiredCompletion",
		mutate("token = attempts", "token <= attempts"),
		config,
		"NoStaleCommit",
	);
	check(
		"DuplicateDelivery",
		mutate('{"queued", "retry"}', '{"queued", "retry", "completed"}'),
		config,
		"AtMostOnce",
	);
	check("CancellationLoss", mutate("~cancelled", "TRUE"), config, "Quiescent");
	check(
		"LostWake",
		mutate("armed' = TRUE", "armed' = FALSE"),
		config,
		"Recoverable",
	);
	check(
		"LastAttemptRecovery",
		model,
		`${config}\nINVARIANT WitnessRecovery\n`,
		"WitnessRecovery",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
