import {
	add,
	And,
	Bool,
	type CheckResult,
	eq,
	ge,
	gt,
	If,
	Int,
	le,
	lt,
	mul,
	ne,
	Not,
	Or,
	print,
	sat,
	Solver,
	sub,
	unsat,
	type Value,
} from "../../../../scripts/checks/smt.mts";

function sum(values: readonly Value[]): Value {
	return values.reduce<Value>((total, value) => add(total, value), 0);
}

async function check(
	name: string,
	conditions: readonly Value[],
	expected: CheckResult,
): Promise<void> {
	const solver = new Solver();
	solver.add(...conditions);
	const result = await solver.check();
	if (result !== expected)
		throw new Error(`${name}: expected ${expected}, got ${result}`);
	print(
		`${expected === unsat ? "Proved" : "Expected counterexample"}: ${name}`,
	);
}

export default async function proof(): Promise<void> {
	const sharedSetup = Int("shared_setup");
	const kept = Int("kept");
	const avoided = Int("avoided");
	const lookup = Int("lookup");
	const extraWait = Int("extra_wait");
	const sameWork = And(
		ge(sharedSetup, 0),
		ge(kept, 0),
		ge(avoided, 0),
		ge(lookup, 0),
	);
	const before = sum([sharedSetup, kept, avoided]);
	const after = sum([sharedSetup, kept, lookup, extraWait]);

	await check(
		"With equal runner wait, elapsed time falls exactly when avoided work exceeds overhead",
		[sameWork, eq(extraWait, 0), ne(lt(after, before), gt(avoided, lookup))],
		unsat,
	);
	await check(
		"With equal runner wait, zero avoided work and positive overhead is slower",
		[
			sameWork,
			eq(extraWait, 0),
			eq(avoided, 0),
			gt(lookup, 0),
			Not(gt(after, before)),
		],
		unsat,
	);
	await check(
		"Added runner wait can erase the reduction in executed work",
		[sameWork, gt(avoided, lookup), gt(extraWait, 0), ge(after, before)],
		sat,
	);

	const build = Int("build");
	const shardA = Int("shard_a");
	const shardB = Int("shard_b");
	const shardC = Int("shard_c");
	const dispatch = Int("dispatch");
	const contention = Int("contention");
	const durations = And(
		[build, shardA, shardB, shardC, dispatch, contention].map((duration) =>
			ge(duration, 0),
		),
	);
	const firstPair = If(ge(shardA, shardB), shardA, shardB);
	const longestShard = If(ge(firstPair, shardC), firstPair, shardC);
	const serialShards = sum([shardA, shardB, shardC]);
	const sequential = add(build, serialShards);
	const parallel = sum([build, longestShard, dispatch, contention]);

	await check(
		"Parallel shards reduce wall time exactly when overlap exceeds dispatch and contention",
		[
			durations,
			ne(
				lt(parallel, sequential),
				gt(sub(serialShards, longestShard), add(dispatch, contention)),
			),
		],
		unsat,
	);
	await check(
		"A tested-tree checkpoint cannot beat the time spent on required remaining work",
		[sameWork, ge(extraWait, 0), lt(after, add(sharedSetup, kept))],
		unsat,
	);
	await check(
		"Contention can erase a positive parallel overlap",
		[durations, gt(serialShards, longestShard), ge(parallel, sequential)],
		sat,
	);

	const workspaceCommands = [
		162, 84, 957, 1252, 2661, 2089, 119, 480, 134, 26, 12, 91, 83, 2887, 1450,
	];
	const commandWorkers = workspaceCommands.map((_, index) =>
		Int(`workspace_command_worker_${index}`),
	);
	const commandPlacement = commandWorkers.map((worker) =>
		And(ge(worker, 0), lt(worker, 4)),
	);
	const commandLoads = [0, 1, 2, 3].map((worker) =>
		sum(
			commandWorkers.map((choice, index) =>
				If(eq(choice, worker), workspaceCommands[index] ?? 0, 0),
			),
		),
	);
	await check(
		"Four workers cannot schedule the recorded workspace commands in 314.0 seconds",
		[...commandPlacement, ...commandLoads.map((load) => le(load, 3140))],
		unsat,
	);
	await check(
		"Four workers can schedule the recorded workspace commands in 314.1 seconds",
		[...commandPlacement, ...commandLoads.map((load) => le(load, 3141))],
		sat,
	);

	const setup = Int("setup");
	const verification = Int("verification");
	const publication = Int("publication");
	const wall = Int("wall");
	const baseline = Int("baseline");
	const setupPath = And(
		ge(setup, 0),
		ge(verification, 0),
		ge(publication, 0),
		gt(baseline, 0),
		ge(wall, sum([setup, verification, publication])),
	);
	await check(
		"Lane-only acceleration cannot meet a budget already exceeded by mandatory setup",
		[setupPath, gt(mul(setup, 30), baseline), le(mul(wall, 30), baseline)],
		unsat,
	);

	const trigger = Int("trigger");
	const readyA = Int("ready_a");
	const readyB = Int("ready_b");
	const report = Int("report");
	const handoff = Int("handoff");
	const completedPath = And(
		ge(setup, 0),
		ge(shardA, 0),
		ge(shardB, 0),
		ge(handoff, 0),
		eq(readyA, sum([trigger, setup, shardA])),
		eq(readyB, sum([trigger, setup, shardB])),
		eq(report, add(If(ge(readyA, readyB), readyA, readyB), handoff)),
	);
	await check(
		"Concurrent required branches share one strict end-to-end deadline",
		[
			completedPath,
			ne(
				lt(sub(report, trigger), 300),
				And(
					lt(add(readyA, handoff), add(trigger, 300)),
					lt(add(readyB, handoff), add(trigger, 300)),
				),
			),
		],
		unsat,
	);
	await check(
		"Successful individually sub-budget serial jobs can miss the path deadline",
		[
			eq(setup, 0),
			eq(shardA, 180),
			eq(shardB, 180),
			eq(handoff, 0),
			lt(shardA, 300),
			lt(shardB, 300),
			ge(sum([setup, shardA, shardB, handoff]), 300),
		],
		sat,
	);

	const workers = [0, 1, 2, 3];
	function assignments(prefix: string, jobs: readonly number[]) {
		const selected = jobs.map((duration, index) => ({
			duration,
			choice: Int(`${prefix}_worker_${index}`),
		}));
		return {
			bounds: selected.map(({ choice }) =>
				And(ge(choice, 0), lt(choice, workers.length)),
			),
			loads: workers.map((worker) =>
				sum(
					selected.map(({ choice, duration }) =>
						If(eq(choice, worker), duration, 0),
					),
				),
			),
		};
	}

	const formal = assignments(
		"formal",
		[123, 82, 77, 56, 55, 43, 38, 35, 31, 31, 20, 18, 18, 15],
	);
	await check(
		"Four workers cannot complete the recorded formal skill workload within 160 seconds",
		[...formal.bounds, ...formal.loads.map((load) => le(load, 160))],
		unsat,
	);
	await check(
		"The recorded formal skill workload admits a 161-second four-worker schedule",
		[...formal.bounds, ...formal.loads.map((load) => le(load, 161))],
		sat,
	);

	const workspace = assignments(
		"workspace",
		[542, 504, 483, 823, 699, 727, 542, 453],
	);
	await check(
		"Four workers cannot finish the recorded workspace shards in 1275 seconds",
		[...workspace.bounds, ...workspace.loads.map((load) => le(load, 1275))],
		unsat,
	);
	await check(
		"The recorded workspace shards admit a 1276-second four-worker schedule",
		[...workspace.bounds, ...workspace.loads.map((load) => le(load, 1276))],
		sat,
	);

	const latest = assignments(
		"latest_workspace",
		[294, 333, 290, 488, 477, 479, 345, 298],
	);
	await check(
		"PR 3637 fixed shards cannot finish within 777 seconds on four workers",
		[...latest.bounds, ...latest.loads.map((load) => le(load, 777))],
		unsat,
	);
	await check(
		"PR 3637 fixed shards fit in 778 seconds on four workers",
		[...latest.bounds, ...latest.loads.map((load) => le(load, 778))],
		sat,
	);
	await check(
		"Unlimited workers cannot finish the PR 3637 fixed shards and build in five minutes",
		[ge(wall, 36 + 488), le(wall, 300)],
		unsat,
	);

	const setupMs = 20_000 + 9_000 + 38_000;
	await check(
		"PR 3741 cannot reach 30x with recorded checkout, preflight and install",
		[ge(wall, setupMs), le(mul(wall, 30), 1_182_000)],
		unsat,
	);

	const exported = Bool("exported");
	const trackedDirect = Bool("tracked_direct");
	const changedTest = Bool("changed_test");
	const readsInput = Bool("reads_input");
	const configReads = Bool("config_reads");
	const unclassified = And(Not(trackedDirect), Not(exported));
	const wholePackage = Or(exported, unclassified, configReads);
	const selectedTest = Or(wholePackage, changedTest, readsInput);
	await check(
		"Narrowing a tracked test input cannot omit the changed test or a reader",
		[Or(changedTest, readsInput, configReads), Not(selectedTest)],
		unsat,
	);
	await check(
		"A possible export change or unknown input keeps downstream fanout",
		[Or(exported, Not(trackedDirect)), Not(wholePackage)],
		unsat,
	);
	await check(
		"The scope mutation that ignores readers can drop a required test",
		[
			trackedDirect,
			Not(exported),
			Not(changedTest),
			readsInput,
			Not(configReads),
			Not(Or(wholePackage, changedTest)),
		],
		sat,
	);

	const promotion = Bool("promotion");
	const rootConfig = Bool("root_config");
	const productRoot = Bool("product_root");
	const manualFixture = Bool("manual_fixture");
	const rootChanged = Or(productRoot, manualFixture);
	const rootTypecheck = Or(rootChanged, rootConfig);
	const runRootTests = And(
		rootTypecheck,
		Or(Not(promotion), rootConfig, productRoot),
	);
	await check(
		"A manual harness fixture still typechecks in promotion",
		[promotion, manualFixture, Not(rootTypecheck)],
		unsat,
	);
	await check(
		"Root runtime or tooling changes keep the root test suite",
		[Or(productRoot, rootConfig), Not(runRootTests)],
		unsat,
	);
	await check(
		"Local validation can still run root tests after a manual fixture change",
		[Not(promotion), manualFixture, Not(runRootTests)],
		unsat,
	);

	const prerequisiteSeconds = Int("prerequisite_seconds");
	const subsetSeconds = Int("subset_seconds");
	const onePass = add(prerequisiteSeconds, subsetSeconds);
	const twoPasses = add(mul(2, prerequisiteSeconds), subsetSeconds);
	await check(
		"The single prerequisite pass saves its repeated duration on a serial subset plan",
		[
			ge(prerequisiteSeconds, 0),
			ge(subsetSeconds, 0),
			ne(sub(twoPasses, onePass), prerequisiteSeconds),
		],
		unsat,
	);

	const imageCount = Int("image_count");
	const hostSetup = Int("host_setup");
	const imageWork = Int("image_work");
	const releaseInputs = [ge(imageCount, 1), ge(hostSetup, 0), ge(imageWork, 0)];
	const releaseBefore = add(mul(imageCount, hostSetup), imageWork);
	const releaseAfter = add(hostSetup, imageWork);
	await check(
		"A single release-shard setup saves exactly the repeated host setup work",
		[
			...releaseInputs,
			ne(sub(releaseBefore, releaseAfter), mul(sub(imageCount, 1), hostSetup)),
		],
		unsat,
	);

	const reports = ["a", "b", "c", "d", "e"].map((name) =>
		Int(`report_${name}`),
	);
	const requestBounds = reports.map((duration) => ge(duration, 0));
	const reportWall = Int("report_wall");
	const simultaneousWall = reports.reduce((longest, duration) =>
		If(gt(duration, longest), duration, longest),
	);
	const criticalPath = [
		...requestBounds,
		...reports.map((duration) => ge(reportWall, duration)),
	];
	await check(
		"No schedule finishes the required reports before its longest request",
		[...criticalPath, lt(reportWall, simultaneousWall)],
		unsat,
	);
	await check(
		"Starting all five reports together cannot exceed serial time without added contention",
		[...requestBounds, gt(simultaneousWall, sum(reports))],
		unsat,
	);

	const pagesRollout = [Int("candidate_rollout"), Int("stable_rollout")];
	const pagesQualification = [
		Int("candidate_qualification"),
		Int("stable_qualification"),
	];
	const pagesWindows = [...pagesRollout, ...pagesQualification].map((window) =>
		ge(window, 300),
	);
	const pagesBefore = sum([...pagesRollout, ...pagesQualification]);
	const pagesAfter = sum(pagesRollout);
	await check(
		"The former five-minute policy required at least ten minutes for two Pages rollouts",
		[...pagesWindows, lt(pagesAfter, 600)],
		unsat,
	);
	await check(
		"Eligible Pages rollout reuse saves at least ten minutes of serial verification",
		[...pagesWindows, lt(sub(pagesBefore, pagesAfter), 600)],
		unsat,
	);

	const pagesShortWindow = 12;
	const pagesProbeInterval = 5;
	const pagesDriveInterval = 2;
	const firstProbe = Int("first_probe");
	const secondProbe = Int("second_probe");
	const finished = Int("finished");
	const pagesHealthyEvidence = [
		ge(firstProbe, 0),
		le(firstProbe, pagesDriveInterval),
		ge(secondProbe, add(firstProbe, pagesProbeInterval)),
		le(secondProbe, sum([firstProbe, pagesProbeInterval, pagesDriveInterval])),
	];
	await check(
		"Two successful Pages probes fit before the verification window closes",
		[...pagesHealthyEvidence, ge(secondProbe, pagesShortWindow)],
		unsat,
	);
	await check(
		"Two independent shortened Pages windows finish in under thirty seconds at a two-second tick",
		[
			...pagesHealthyEvidence,
			ge(finished, pagesShortWindow),
			le(finished, add(pagesShortWindow, pagesDriveInterval)),
			ge(mul(2, finished), 30),
		],
		unsat,
	);

	const stableHomes = Int("stable_homes");
	const stableWorkers = Int("stable_workers");
	const stableWindow = Int("stable_window");
	const stableBatches = Int("stable_batches");
	const stableInputs = [
		gt(stableHomes, 0),
		eq(stableWorkers, 4),
		gt(stableWindow, 0),
		ge(mul(stableBatches, stableWorkers), stableHomes),
		lt(mul(sub(stableBatches, 1), stableWorkers), stableHomes),
	];
	await check(
		"Independent equal-duration stable verification windows fit in four-worker batches",
		[
			...stableInputs,
			gt(mul(stableBatches, stableWindow), mul(stableHomes, stableWindow)),
		],
		unsat,
	);
	await check(
		"Eight ten-second stable verification windows need twenty seconds with four workers",
		[
			...stableInputs,
			eq(stableHomes, 8),
			eq(stableWindow, 10),
			ne(mul(stableBatches, stableWindow), 20),
		],
		unsat,
	);

	const sdk = 460;
	const cli = 427;
	const mcp = 363;
	const publish = 375;
	const removedMcpSetup = 137 + 2 + 3 + 2;
	const projectedImagePath = sdk + cli + mcp + publish - removedMcpSetup;
	await check(
		"Even instantaneous MCP cannot meet the one-minute release target on the recorded dependency path",
		[sdk + cli + publish <= 60],
		unsat,
	);
	await check(
		"Removing the two redundant Pages windows puts both jobs below the projected image path",
		[797 + 722 - 600 >= projectedImagePath],
		unsat,
	);

	const eligiblePushes = Int("eligible_pushes");
	const configuredWindows = Int("configured_windows");
	const qualifiedWindows = Int("qualified_windows");
	const cadence = [
		ge(eligiblePushes, 0),
		ge(configuredWindows, 0),
		ge(qualifiedWindows, 0),
		le(qualifiedWindows, configuredWindows),
	];
	await check(
		"An automatic release can be admitted at most once per qualified daily window",
		[...cadence, gt(qualifiedWindows, configuredWindows)],
		unsat,
	);
	await check(
		"Daily batching reduces admission when eligible pushes exceed release windows",
		[
			...cadence,
			gt(eligiblePushes, configuredWindows),
			ge(qualifiedWindows, eligiblePushes),
		],
		unsat,
	);

	const manualLane = Int("manual_lane");
	const plannerBefore = Int("planner_before");
	const plannerAfter = Int("planner_after");
	const replacementScan = Int("replacement_scan");
	const mergeBefore = sum([sharedSetup, kept, manualLane, plannerBefore]);
	const mergeAfter = sum([sharedSetup, kept, plannerAfter, replacementScan]);
	await check(
		"The merge path is shorter exactly when avoided serial work exceeds new work",
		[
			sameWork,
			ge(manualLane, 0),
			ge(plannerBefore, 0),
			ge(plannerAfter, 0),
			ge(replacementScan, 0),
			ne(
				lt(mergeAfter, mergeBefore),
				gt(add(manualLane, plannerBefore), add(plannerAfter, replacementScan)),
			),
		],
		unsat,
	);

	const total = Int("workspace_worker_seconds");
	const span = Int("workspace_elapsed");
	await check(
		"Run 49048197088 cannot fit unchanged workspace work on four workers in five minutes even allowing one second of rounding per invocation",
		[ge(total, sub(1823, 218)), le(total, mul(4, span)), le(span, 300)],
		unsat,
	);
	const tuned = Int("tuned_workspace_seconds");
	await check(
		"Run 49048197088 with unchanged serial lanes and at most 7x workspace speedup still needs at least 946 whole seconds",
		[ge(mul(7, tuned), 486), lt(add(sub(1362, 486), tuned), 946)],
		unsat,
	);
	await check(
		"An accelerated write phase can lose elapsed time when new overhead exceeds the savings",
		[
			gt(avoided, 0),
			eq(avoided, mul(7, kept)),
			gt(kept, 0),
			gt(lookup, 0),
			gt(add(kept, lookup), avoided),
		],
		sat,
	);
}
