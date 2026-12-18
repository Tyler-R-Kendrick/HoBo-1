import { readFileSync } from "node:fs";
import {
	add,
	And,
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
	const observed: Record<string, number> = {
		"verify-bindles-runtime-inference": 43,
		"verify-broker-budget-authority": 140,
		"verify-broker-quote-admission": 18,
		"verify-broker-request-estimate": 36,
		"verify-build-epoch": 23,
		"verify-cd-fanout": 33,
		"verify-ci-impact-gate": 92,
		"verify-ci-pool-routing": 256,
		"verify-hobo-budget-fallback": 68,
		"verify-hobo-embedded-camp-binding": 23,
		"verify-hobo-local-work-binding": 122,
		"verify-hosting-evidence-time": 40,
		"verify-promotion-verification": 104,
		"verify-workflow-replay": 118,
		"verify-yard-local-hosting": 185,
	};
	const priorities = Object.fromEntries(
		readFileSync(
			new URL(
				"../../../../scripts/checks/formal-skill-seconds.tsv",
				import.meta.url,
			),
			"utf8",
		)
			.trim()
			.split("\n")
			.map((row) => {
				const [name, seconds] = row.trim().split(/\s+/);
				return [name, Number(seconds)];
			}),
	);
	const replayLoads = [0, 0, 0, 0];
	for (const name of Object.keys(observed).sort(
		(a, b) => (priorities[b] ?? 0) - (priorities[a] ?? 0) || a.localeCompare(b),
	)) {
		const index = replayLoads.indexOf(Math.min(...replayLoads));
		replayLoads[index] = (replayLoads[index] ?? 0) + (observed[name] ?? 0);
	}
	if (Math.max(...replayLoads) > 331)
		throw new Error(
			`Recorded four-worker dispatch exceeded 331 seconds: ${replayLoads}`,
		);
	const workers = [0, 1, 2, 3];
	const jobs = Object.values(observed).sort((a, b) => b - a);
	const choices = jobs.map((_, i) => Int(`broad_formal_${i}`));
	const bounds = choices.map((choice) =>
		And(ge(choice, 0), lt(choice, workers.length)),
	);
	const loads = workers.map((worker) =>
		sum(choices.map((choice, i) => If(eq(choice, worker), jobs[i] ?? 0, 0))),
	);
	await check(
		"No assignment can fit the recorded broad formal workload into 325 seconds on four workers",
		[...bounds, ...loads.map((load) => le(load, 325))],
		unsat,
	);
	await check(
		"The recorded broad formal workload admits a 326-second four-worker schedule",
		[...bounds, ...loads.map((load) => le(load, 326))],
		sat,
	);
	const finish = Int("recorded_serial_completion");
	await check(
		"Packing the observed broad PR work into buckets on paper cannot shorten its serial runner",
		[ge(finish, 76 + 450 + 445 + 137 + 293 + 221), le(finish, 300)],
		unsat,
	);
	await check(
		"With observed setup the longest workspace shard exceeds five minutes even on its own runner",
		[ge(finish, 76 + 399), le(finish, 300)],
		unsat,
	);
	const retained = Int("retained");
	const setupRemoved = Int("setup_removed");
	const lookup = Int("new_lookup");
	const load = Int("new_load");
	const pull = Int("pull");
	const workerInputs = [retained, setupRemoved, lookup, load, pull].map(
		(value) => ge(value, 0),
	);
	const native = add(retained, setupRemoved);
	const published = sum([retained, lookup, load, pull]);
	await check(
		"Published worker reuse saves time exactly when its lookup, transfer and load cost less than the native build",
		[
			...workerInputs,
			ne(lt(published, native), lt(sum([lookup, load, pull]), setupRemoved)),
		],
		unsat,
	);
	const archive = Int("archive_bytes");
	const range = Int("range_bytes");
	const offset = Int("archive_offset");
	const partition = [
		gt(archive, 0),
		lt(mul(8, sub(range, 1)), archive),
		le(archive, mul(8, range)),
		ge(offset, 0),
		lt(offset, archive),
	];
	const membership = Array.from({ length: 8 }, (_, i) =>
		If(And(le(mul(i, range), offset), lt(offset, mul(i + 1, range))), 1, 0),
	);
	await check(
		"Every pinned package byte belongs to exactly one bounded request",
		[...partition, ne(sum(membership), 1)],
		unsat,
	);
	await check(
		"Omitting the last nonempty request loses bytes from the pinned AWS package",
		[...partition, eq(archive, 220565636), eq(sum(membership.slice(0, 7)), 0)],
		sat,
	);
	const sdk = Int("sdk_shard");
	const cli = Int("cli_shard");
	const mcp = Int("mcp_shard");
	const oci = Int("oci_shards");
	const assignments = [
		ge(oci, 1),
		...[sdk, cli, mcp].map((shard) => And(ge(shard, 0), lt(shard, oci))),
	];
	const sdkBuilds = sum([
		1,
		If(eq(cli, sdk), 0, 1),
		If(Or(eq(mcp, sdk), eq(mcp, cli)), 0, 1),
	]);
	const cliBuilds = add(1, If(eq(mcp, cli), 0, 1));
	await check(
		"The release candidate chain needs at least one SDK and one CLI build",
		[...assignments, lt(add(sdkBuilds, cliBuilds), 2)],
		unsat,
	);
	await check(
		"Sharing the release shard attains the minimum number of candidate builds",
		[
			...assignments,
			eq(sdk, cli),
			eq(cli, mcp),
			ne(add(sdkBuilds, cliBuilds), 2),
		],
		unsat,
	);
	await check(
		"Splitting the SDK from its CLI consumer causes a redundant SDK build",
		[...assignments, ne(sdk, cli), gt(sdkBuilds, 1)],
		sat,
	);
	const identity = Int("identity");
	const verify = Int("verify");
	const route = Int("route_report");
	const report = Int("report");
	const completed = Int("finish");
	const inputs = [identity, verify, route, report].map((value) => ge(value, 0));
	const fork = add(identity, verify);
	const earliest = add(If(gt(fork, route), fork, route), report);
	const schedule = [
		...inputs,
		ge(completed, add(fork, report)),
		ge(completed, add(route, report)),
	];
	await check(
		"No legal schedule publishes before both validation and reporter routing finish",
		[...schedule, lt(completed, earliest)],
		unsat,
	);
	await check(
		"Starting validation and reporter routing together attains the critical-path bound",
		[
			...inputs,
			Not(
				And(ge(earliest, add(fork, report)), ge(earliest, add(route, report))),
			),
		],
		unsat,
	);
	await check(
		"Serial reporter routing loses exactly the overlap available with validation",
		[
			...inputs,
			ne(
				sub(sum([fork, route, report]), earliest),
				If(lt(fork, route), fork, route),
			),
		],
		unsat,
	);
	const setup = Int("runner_setup");
	const validation = Int("unchanged_validation");
	await check(
		"The measured hosted setup alone makes a one-minute workflow infeasible",
		[
			...schedule,
			ge(setup, 69),
			ge(validation, 0),
			eq(identity, setup),
			eq(verify, validation),
			le(completed, 60),
		],
		unsat,
	);
	const tree = Int("same_tree");
	const local = Int("local_archive");
	const remote = Int("remote_reader");
	const flags = [tree, local, remote].map((flag) =>
		And(ge(flag, 0), le(flag, 1)),
	);
	const scoped = eq(tree, 1);
	const single = And(scoped, eq(local, 0), eq(remote, 0));
	await check(
		"A changed or unresolved tree cannot use scoped dependency installation",
		[...flags, eq(tree, 0), scoped],
		unsat,
	);
	await check(
		"The cold plugin build cannot bypass either available Turbo cache tier",
		[...flags, single, gt(add(local, remote), 0)],
		unsat,
	);
	await check(
		"An identical tree with neither cache tier can compile the plugin directly",
		[...flags, eq(tree, 1), eq(local, 0), eq(remote, 0), Not(single)],
		unsat,
	);
	const install = Int("cold_install");
	const fabric = Int("runner_and_fabric");
	const compile = Int("plugin_compile");
	const generated = Int("generated_check");
	const bundle = Int("bundle");
	const toolchain = Int("toolchain");
	const pluginCheck = Int("plugin_check");
	const actionLock = Int("action_lock");
	const coldInputs = [
		install,
		fabric,
		compile,
		generated,
		bundle,
		toolchain,
		pluginCheck,
		actionLock,
		report,
	].map((value) => ge(value, 0));
	const build = sum([compile, generated, bundle]);
	const ready = If(gt(build, toolchain), build, toolchain);
	const coldPlugin = add(ready, pluginCheck);
	const coldValidation = If(gt(fabric, coldPlugin), fabric, coldPlugin);
	const coldFinish = sum([
		install,
		If(ge(coldValidation, actionLock), coldValidation, actionLock),
		report,
	]);
	await check(
		"The longest required lane bounds the cold path following dependency installation",
		[
			...coldInputs,
			ge(completed, sum([install, coldValidation, report])),
			ge(completed, sum([install, actionLock, report])),
			lt(completed, coldFinish),
		],
		unsat,
	);
	await check(
		"Parallel version-tool preparation saves the overlap with plugin build",
		[
			...coldInputs,
			ne(
				sub(add(build, toolchain), ready),
				If(lt(build, toolchain), build, toolchain),
			),
		],
		unsat,
	);
	await check(
		"Cold validation waits for both the contract and plugin branches",
		[
			...coldInputs,
			Or(lt(coldValidation, fabric), lt(coldValidation, coldPlugin)),
		],
		unsat,
	);
	const bundleStart = Int("bundle_start");
	const bundleEnd = Int("bundle_end");
	await check(
		"The bundle cannot complete before checked-in outputs are verified",
		[
			...coldInputs,
			ge(bundleStart, add(compile, generated)),
			ge(bundleEnd, add(bundleStart, bundle)),
			lt(bundleEnd, build),
		],
		unsat,
	);
	const legacyBytes = Int("legacy_bytes");
	const slimBytes = Int("slim_bytes");
	const fullBytes = Int("full_bytes");
	const archiveBytes = [gt(legacyBytes, 0), gt(slimBytes, 0), gt(fullBytes, 0)];
	const legacyOnlyBefore = sum([slimBytes, fullBytes, legacyBytes]);
	await check(
		"A daemon that accepts only the legacy archive needs exactly one payload transfer",
		[
			...archiveBytes,
			ne(sub(legacyOnlyBefore, legacyBytes), add(slimBytes, fullBytes)),
		],
		unsat,
	);
	const legacyAccepts = Int("legacy_accepts");
	const slimAccepts = Int("slim_accepts");
	const fullAccepts = Int("full_accepts");
	const archiveResults = [legacyAccepts, slimAccepts, fullAccepts].map(
		(accepts) => And(ge(accepts, 0), le(accepts, 1)),
	);
	const legacyFirst = If(
		eq(legacyAccepts, 1),
		1,
		If(eq(slimAccepts, 1), 1, fullAccepts),
	);
	const ociFirst = If(
		eq(slimAccepts, 1),
		1,
		If(eq(fullAccepts, 1), 1, legacyAccepts),
	);
	await check(
		"Archive preference cannot change whether any format verifies the image identity",
		[...archiveResults, ne(legacyFirst, ociFirst)],
		unsat,
	);
	await check(
		"Removing the legacy fallback loses valid images when only that archive is accepted",
		[
			...archiveResults,
			eq(legacyAccepts, 1),
			eq(slimAccepts, 0),
			eq(fullAccepts, 0),
		],
		sat,
	);
	const image = Int("image_build");
	await check(
		"A cold production path with the measured 168-second SDK build cannot meet 60 seconds",
		[ge(image, 168), ge(completed, image), le(completed, 60)],
		unsat,
	);
	const fleet = [
		Int("authority_image"),
		Int("witness_image"),
		Int("relay_image"),
	] as const;
	const longestPair = If(gt(fleet[0], fleet[1]), fleet[0], fleet[1]);
	const longest = If(gt(longestPair, fleet[2]), longestPair, fleet[2]);
	const fleetBounds = fleet.map((value) => ge(value, 0));
	await check(
		"With three independent runners the Fleet stage attains its longest-image bound",
		[...fleetBounds, Not(And(fleet.map((value) => ge(longest, value))))],
		unsat,
	);
	await check(
		"The Fleet stage cannot finish sooner without shortening an image build",
		[
			...fleetBounds,
			...fleet.map((value) => ge(completed, value)),
			lt(completed, longest),
		],
		unsat,
	);
}
