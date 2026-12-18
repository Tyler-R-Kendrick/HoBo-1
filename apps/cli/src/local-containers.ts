import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
	machineRunner,
	type OwnerStoreDeps,
	openInBrowser,
	ownerStore,
	signInOwnerStore,
	whichOnPath,
} from "@hobo/ci";
import { loadBindleDefinition } from "@hobo/commands";
import type { BindleDefinition } from "@hobo-labs/sdk";
import {
	type BareMetalServeResult,
	serviceDiscoveryKey,
} from "./bare-metal-host.js";
import {
	composeBareMetalTopology,
	loadBareMetalYardConfig,
} from "./bare-metal-yard.js";
import {
	hasLocalVolumes,
	localContainerEngine,
	verifyLocalImages,
} from "./local-container-engine.js";
import {
	loadContainerPlan,
	readContainerApproval,
} from "./local-container-plan.js";
import {
	fingerprintLocalDeployment,
	isLocalDeploymentFingerprint,
	localDeploymentSnapshotDirectory,
} from "./local-deployment-fingerprint.js";
import { acquireLocalStateLock } from "./local-state-lock.js";
import { ownerStoreEnvironment } from "./owner-store-env.js";
import type { OwnerStoreEntries } from "./owner-store-session.js";
import {
	createOwnerStoreSessions,
	type OwnerSignIn,
} from "./owner-store-session.js";

export async function approvedLocalContainers(options: {
	readonly projectDir?: string;
	readonly hoboHome: string;
	readonly definition: BindleDefinition;
	readonly workloadDigest?: `sha256:${string}`;
}): Promise<{ digest: `sha256:${string}` } | undefined> {
	const { projectDir, hoboHome, definition, workloadDigest } = options;
	if (!projectDir || !workloadDigest || process.platform !== "linux")
		return undefined;
	try {
		const snapshot = localDeploymentSnapshotDirectory(
			projectDir,
			workloadDigest,
		);
		const plan = await loadContainerPlan(
			projectDir,
			hoboHome,
			snapshot,
			definition,
		);
		await verifyLocalImages(plan);
		return { digest: plan.digest };
	} catch {
		return undefined;
	}
}

const terminalSignIn: OwnerSignIn = async ({ cwd, vault }) => {
	const plainEnv = ownerStoreEnvironment(process.env);
	const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY);
	const deps: OwnerStoreDeps = {
		cwd,
		env: plainEnv,
		noBrowser: !interactive,
		...(interactive
			? {
					runCommand: machineRunner(),
					which: (bin: string) => whichOnPath(bin),
					oauthBrowser: { open: openInBrowser, emit: () => undefined },
				}
			: undefined),
	};
	const open = (resolved = {}) =>
		ownerStore("cd", vault, { ...deps, env: { ...plainEnv, ...resolved } });
	if (!interactive) return { kind: "owner", owner: await open() };
	return signInOwnerStore({
		family: "cd",
		vault,
		open,
		deps,
		plainEnv,
		workloadOidc: undefined,
		whatIf: false,
		handOff: false,
		silent: true,
		emit: () => undefined,
	});
};

export async function resolveLocalContainerSecrets(
	input: {
		readonly projectDir: string;
		readonly hoboHome: string;
		readonly digest: string;
		readonly ownerEntries?: OwnerStoreEntries | undefined;
	},
	volumesExist = hasLocalVolumes,
) {
	const { approval, id, digest, projectName } = await readContainerApproval(
		input.projectDir,
		input.hoboHome,
	);
	if (digest !== input.digest) throw new Error("Local approval changed");
	const unlock = acquireLocalStateLock(
		join(input.hoboHome, "local-containers", id + ".sqlite"),
	);
	const session = input.ownerEntries
		? undefined
		: createOwnerStoreSessions({ signIn: terminalSignIn });
	try {
		const secrets: [string, string][] = [];
		const keys = Object.entries(approval.secrets);
		if (!keys.length) return Object.fromEntries(secrets);
		if (
			session &&
			(await session.establish(input.projectDir, "cd")).status !== "established"
		)
			throw new Error(
				"Sign in to the CD owner store before starting this Bindle",
			);
		const entries =
			input.ownerEntries ?? session?.entries(input.projectDir, "cd");
		if (!entries)
			throw new Error(
				"Local containers require an established CD owner session",
			);
		const existing = await volumesExist(projectName);
		for (const [key, encoding] of keys) {
			const name = `HOBO_${id.slice(0, 16).toUpperCase()}_${key}`;
			const stored = await entries.read(name);
			if (stored === undefined && !existing) {
				await entries.write(name, randomBytes(32).toString(encoding));
			}
			const value = stored ?? (await entries.read(name));
			if (
				!value ||
				Buffer.from(value, encoding).length !== 32 ||
				Buffer.from(value, encoding).toString(encoding) !== value
			)
				throw new Error(
					"Restore the original local deployment credentials in the owner store",
				);
			secrets.push([key, value]);
		}
		return Object.fromEntries(secrets);
	} finally {
		unlock();
		await session?.close();
	}
}

export async function serveLocalContainers(input: {
	readonly projectDir: string;
	readonly hoboHome: string;
	readonly digest: string;
	readonly executionProjectDir: string;
	readonly workloadDigest: string;
	readonly secrets: Record<string, string>;
}): Promise<
	BareMetalServeResult & { componentHost: "oci"; check: () => Promise<boolean> }
> {
	const { projectDir, hoboHome, executionProjectDir, workloadDigest } = input;
	if (
		!isLocalDeploymentFingerprint(workloadDigest) ||
		localDeploymentSnapshotDirectory(projectDir, workloadDigest) !==
			executionProjectDir
	)
		throw new Error("Local container execution requires the approved snapshot");
	const config = loadBareMetalYardConfig(hoboHome);
	const definition = await loadBindleDefinition(executionProjectDir);
	if (!config || !definition)
		throw new Error("No local hosting configuration or Bindle");
	const plan = await loadContainerPlan(
		projectDir,
		hoboHome,
		executionProjectDir,
		definition,
	);
	if (
		plan.digest !== input.digest ||
		(await fingerprintLocalDeployment(executionProjectDir, hoboHome)) !==
			workloadDigest
	)
		throw new Error("Local container authority changed after admission");
	const yard = composeBareMetalTopology(definition, {
		yardName: config.name,
		campEnv: "dev",
		dataDir: config.dataDir,
	});
	const camp = yard.camps[0];
	if (!camp) throw new Error("Missing local Camp");
	const engine = localContainerEngine(plan, executionProjectDir, input.secrets);
	const { name, port } = plan.endpoint;
	const endpoint = {
		resourceName: name,
		kind: "container",
		url: engine.primaryUrl,
		port,
		external: true,
		serviceDiscoveryKey: serviceDiscoveryKey(name),
	};
	let complete: () => void = () => undefined;
	const stopped = new Promise<void>((done) => {
		complete = done;
	});
	const probe = await engine.start();
	return {
		projectDir,
		bindleName: definition.name,
		yard,
		campId: camp.id,
		endpoints: [endpoint],
		exposedEndpoints: [endpoint],
		serviceDiscovery: { [endpoint.serviceDiscoveryKey]: endpoint.url },
		bindleEnv: {},
		primaryUrl: engine.primaryUrl,
		probe,
		componentHost: "oci",
		check: engine.check,
		close: async () => {
			await engine.close();
			complete();
		},
		waitUntilStopped: () => stopped,
	};
}
