import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "NativeDurableKv.tla"), "utf8");
const config = readFileSync(join(root, "NativeDurableKv.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-native-kv-model-"));
function check(
	name: string,
	source: string,
	cfg: string,
	invariant?: string,
	moduleName = "NativeDurableKv",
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
		(!output.includes(`Invariant ${invariant} is violated`) &&
			!output.includes(`The invariant of ${invariant} is equal to FALSE`))
	)
		throw new Error(`${name} did not violate ${invariant}:\n${output}`);
	process.stdout.write(`${name}: ${invariant} counterexample found\n`);
}
function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}
try {
	check("NativeDurableKv", model, config);
	check(
		"NativeKvDenialMutation",
		mutate(
			String.raw`state' = IF kind = "read" THEN "unavailable" ELSE "unknown"
           /\ UNCHANGED`,
			String.raw`state' = "unavailable"
           /\ UNCHANGED`,
		),
		config,
		"NoFalseDenial",
	);
	check(
		"NativeKvCapacityMutation",
		mutate(
			String.raw`/\ UNCHANGED <<kind, active, committed, resolved>>`,
			String.raw`/\ active' = FALSE /\ UNCHANGED <<kind, committed, resolved>>`,
		),
		config,
		"UnresolvedHoldsCapacity",
	);
	check(
		"NativeKvScopeMutation",
		mutate(
			String.raw`IF namespace = "a" THEN "1:a:" \o key ELSE "3:a:b:" \o key`,
			String.raw`namespace \o ":" \o key`,
		),
		config,
		"ScopeIsolation",
	);
	for (const witness of ["WitnessUncertainCommit", "WitnessReadTimeout"])
		check(
			`NativeKv${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	const socket = readFileSync(
		join(root, "NativeWebSocketLifecycle.tla"),
		"utf8",
	);
	const socketConfig = readFileSync(
		join(root, "NativeWebSocketLifecycle.cfg"),
		"utf8",
	);
	check(
		"NativeWebSocketLifecycle",
		socket,
		socketConfig,
		undefined,
		"NativeWebSocketLifecycle",
	);
	const guard = String.raw`/\ (~NeedsClose \/ closeCompleted)`;
	if (socket.split(guard).length !== 2)
		throw new Error("socket mutation target changed");
	check(
		"NativeWebSocketEarlyObservation",
		socket.replace(guard, ""),
		socketConfig,
		"FailureObservedAfterClose",
		"NativeWebSocketLifecycle",
	);
	for (const witness of [
		"WitnessRejected",
		"WitnessUnknownAdmission",
		"WitnessHandled",
	])
		check(
			`NativeWebSocket${witness}`,
			socket,
			`${socketConfig}\nINVARIANT ${witness}\n`,
			witness,
			"NativeWebSocketLifecycle",
		);
	const mapping = readFileSync(
		join(root, "NativeWebSocketMapping.tla"),
		"utf8",
	);
	const mappingConfig = readFileSync(
		join(root, "NativeWebSocketMapping.cfg"),
		"utf8",
	);
	check(
		"NativeWebSocketMapping",
		mapping,
		mappingConfig,
		undefined,
		"NativeWebSocketMapping",
	);
	for (const [name, before, after, invariant] of [
		[
			"Source",
			String.raw`/\ ~mapped /\ source /\ entry /\ grants`,
			String.raw`/\ ~mapped /\ entry /\ grants`,
			"VerifiedAtMapping",
		],
		[
			"Undisclosed",
			String.raw`/\ source /\ entry /\ grants /\ (~extra \/ allowed)`,
			String.raw`/\ source /\ entry /\ grants`,
			"VerifiedAtMapping",
		],
		[
			"Inventory",
			String.raw`IF extra THEN {"object", "pool"} ELSE {"object"}`,
			String.raw`{"object"}`,
			"InventoryCoversPool",
		],
		[
			"StaleUse",
			String.raw`/\ mapped /\ source /\ ~used`,
			String.raw`/\ mapped /\ ~used`,
			"NoUnverifiedUse",
		],
	] as const) {
		if (mapping.split(before).length !== 2)
			throw new Error("mapping mutation target changed");
		check(
			`NativeWebSocketMapping${name}`,
			mapping.replace(before, after),
			mappingConfig,
			invariant,
			"NativeWebSocketMapping",
		);
	}
	for (const witness of ["WitnessMappedPool", "WitnessRevoked", "WitnessUsed"])
		check(
			`NativeWebSocketMapping${witness}`,
			mapping,
			`${mappingConfig}\nINVARIANT ${witness}\n`,
			witness,
			"NativeWebSocketMapping",
		);
	const shared = readFileSync(
		join(root, "NativeWebSocketKvMapping.tla"),
		"utf8",
	);
	const sharedConfig = readFileSync(
		join(root, "NativeWebSocketKvMapping.cfg"),
		"utf8",
	);
	check(
		"NativeWebSocketKvMapping",
		shared,
		sharedConfig,
		undefined,
		"NativeWebSocketKvMapping",
	);
	for (const [name, before, after, invariant] of [
		[
			"ForeignObject",
			String.raw`socketObject' = storeObject`,
			String.raw`socketObject' = 2`,
			"OneObject",
		],
		[
			"Revoked",
			String.raw`/\ storeMapped /\ ~socketMapped /\ valid /\ dependency /\ grants`,
			String.raw`/\ storeMapped /\ ~socketMapped /\ dependency /\ grants`,
			"VerifiedSocket",
		],
		[
			"MissingDependency",
			String.raw`/\ storeMapped /\ ~socketMapped /\ valid /\ dependency /\ grants`,
			String.raw`/\ storeMapped /\ ~socketMapped /\ valid /\ grants`,
			"VerifiedSocket",
		],
	] as const) {
		if (shared.split(before).length !== 2)
			throw new Error("shared mapping mutation target changed");
		check(
			`NativeWebSocketKv${name}`,
			shared.replace(before, after),
			sharedConfig,
			invariant,
			"NativeWebSocketKvMapping",
		);
	}
	for (const witness of ["WitnessShared", "WitnessRevokedBeforeSocket"])
		check(
			`NativeWebSocketKv${witness}`,
			shared,
			`${sharedConfig}\nINVARIANT ${witness}\n`,
			witness,
			"NativeWebSocketKvMapping",
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
