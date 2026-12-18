import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "WebSocketCallbackOutcome.tla"), "utf8");
const config = readFileSync(join(root, "WebSocketCallbackOutcome.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-websocket-callback-model-"));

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
	moduleName = "WebSocketCallbackOutcome",
) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, source.replaceAll(moduleName, name));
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
	check("WebSocketCallbackOutcome", model, config);
	check(
		"WebSocketCallbackRetireMutation",
		mutate(
			String.raw`state' = "unknown" /\ enabled' = FALSE`,
			String.raw`state' = "unknown" /\ enabled' = TRUE`,
		),
		config,
		"UnknownRetires",
	);
	check(
		"WebSocketCallbackDispatchMutation",
		mutate(
			String.raw`/\ enabled /\ current /\ ~dispatched`,
			String.raw`/\ enabled /\ ~dispatched`,
		),
		config,
		"NoLateDispatch",
	);
	check(
		"WebSocketCallbackSlotMutation",
		mutate(
			String.raw`/\ state = "pending" /\ state' = "unknown" /\ enabled' = FALSE
           /\ UNCHANGED <<current, occupied, dispatched, settled, lateDispatch>>`,
			String.raw`/\ state = "pending" /\ state' = "unknown" /\ enabled' = FALSE /\ occupied' = FALSE
           /\ UNCHANGED <<current, dispatched, settled, lateDispatch>>`,
		),
		config,
		"UnknownRetainsUnsettledWork",
	);
	for (const witness of ["WitnessHandled", "WitnessTimeout", "WitnessClosed"]) {
		check(
			`WebSocketCallback${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	}
	const dispatcher = readFileSync(
		join(root, "WebSocketDispatcherBound.tla"),
		"utf8",
	);
	const dispatcherConfig = readFileSync(
		join(root, "WebSocketDispatcherBound.cfg"),
		"utf8",
	);
	check(
		"WebSocketDispatcherBound",
		dispatcher,
		dispatcherConfig,
		undefined,
		"WebSocketDispatcherBound",
	);
	const guard = String.raw`dispatchers = 0 /\ dispatchers' = dispatchers + 1`;
	if (dispatcher.split(guard).length !== 2)
		throw new Error("dispatcher mutation target changed");
	check(
		"WebSocketDispatcherDuplicateMutation",
		dispatcher.replace(
			guard,
			String.raw`dispatchers < 2 /\ dispatchers' = dispatchers + 1`,
		),
		dispatcherConfig,
		"SingleDispatcher",
		"WebSocketDispatcherBound",
	);
	for (const witness of ["WitnessInvocation", "WitnessRejection"]) {
		check(
			`WebSocketDispatcher${witness}`,
			dispatcher,
			`${dispatcherConfig}\nINVARIANT ${witness}\n`,
			witness,
			"WebSocketDispatcherBound",
		);
	}
	const composition = readFileSync(
		join(root, "WebSocketCompositionBound.tla"),
		"utf8",
	);
	const compositionConfig = readFileSync(
		join(root, "WebSocketCompositionBound.cfg"),
		"utf8",
	);
	check(
		"WebSocketCompositionBound",
		composition,
		compositionConfig,
		undefined,
		"WebSocketCompositionBound",
	);
	for (const [name, before, after, invariant] of [
		[
			"Stale",
			String.raw`/\ token.generation = epoch /\ token.host = 1`,
			String.raw`/\ token.host = 1`,
			"ValidBinding",
		],
		[
			"Foreign",
			String.raw`/\ token.generation = epoch /\ token.host = 1`,
			String.raw`/\ token.generation = epoch`,
			"ValidBinding",
		],
		[
			"Restart",
			String.raw`/\ epoch < 2 /\ ~bound`,
			String.raw`/\ epoch < 2`,
			"StableBinding",
		],
	] as const) {
		if (composition.split(before).length !== 2)
			throw new Error("composition mutation target changed");
		check(
			`WebSocketComposition${name}Mutation`,
			composition.replace(before, after),
			compositionConfig,
			invariant,
			"WebSocketCompositionBound",
		);
	}
	for (const witness of ["WitnessBound", "WitnessAliasRestart"]) {
		check(
			`WebSocketComposition${witness}`,
			composition,
			`${compositionConfig}\nINVARIANT ${witness}\n`,
			witness,
			"WebSocketCompositionBound",
		);
	}
	const ports = readFileSync(join(root, "WebSocketCompositePorts.tla"), "utf8");
	const portsConfig = readFileSync(
		join(root, "WebSocketCompositePorts.cfg"),
		"utf8",
	);
	check(
		"WebSocketCompositePorts",
		ports,
		portsConfig,
		undefined,
		"WebSocketCompositePorts",
	);
	for (const [name, before, after, invariant] of [
		[
			"StaleStore",
			String.raw`/\ tokenSocket = socketEpoch /\ tokenStore = storeEpoch`,
			String.raw`/\ tokenSocket = socketEpoch`,
			"CurrentAtBind",
		],
		[
			"RestartStore",
			String.raw`/\ storeEpoch = 1 /\ ~bound /\ storeLive`,
			String.raw`/\ storeEpoch = 1 /\ storeLive`,
			"StableAfterBind",
		],
		[
			"PartialRetire",
			String.raw`/\ socketLive' = FALSE /\ storeLive' = FALSE`,
			String.raw`/\ socketLive' = FALSE /\ storeLive' = storeLive`,
			"CohortRetired",
		],
	] as const) {
		if (ports.split(before).length !== 2)
			throw new Error("composite ports mutation target changed");
		check(
			`WebSocketPorts${name}Mutation`,
			ports.replace(before, after),
			portsConfig,
			invariant,
			"WebSocketCompositePorts",
		);
	}
	for (const witness of ["WitnessBound", "WitnessRetired"]) {
		check(
			`WebSocketPorts${witness}`,
			ports,
			`${portsConfig}\nINVARIANT ${witness}\n`,
			witness,
			"WebSocketCompositePorts",
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
