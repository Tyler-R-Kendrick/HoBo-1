import { existsSync } from "node:fs";
import path from "node:path";
import {
	hasSecretStoreLocator,
	type OpenedSecretStore,
	type OwnerStoreDeps,
	ownerStore,
	ownerStoreSessionEnvironment,
} from "@hobo/ci";
import { isLifecycleAction } from "@hobo/commands/shell";
import { createTrustedVault, type TrustedVault } from "@hobo-labs/core";
import {
	CLAIM_ACTION_KEY,
	ownerKeys,
	PULUMI_STATE_KEY,
} from "./owner-key-vault.js";
import { ownerStoreEnvironment } from "./owner-store-env.js";

// Keys the composed `hobo` keeps for the owner across runs, held in the owner's
// secret store (found through the owner's locator in their HoBo settings) and read into
// this process's trusted vault before a verb runs. Nothing here is read from
// the environment or written to disk, so a devbox that is destroyed loses
// nothing: the next one signs in to the same store and finds the same keys.
//
//   HOBO_PULUMI_STATE_PASSPHRASE  the live Pulumi lane's retained workspace
//                                 (HOBO_PULUMI_WORKDIR): its file:// state is
//                                 encrypted under this, so it must be the same
//                                 on every run.
//   HOBO_CLAIM_ACTION_KEY         seals pending claim actions under HOBO_HOME.
//
// A missing key must be provisioned once by the owner. SecretsPort has no
// atomic create, so generating and putting a key here could race another
// machine and make its state or pending claim actions unreadable.

export type OwnerKeysOutcome =
	| { readonly kind: "loaded"; readonly keys: readonly string[] }
	| { readonly kind: "no-store" }
	| {
			readonly kind: "refused";
			readonly code:
				| "HOBO_PULUMI_STATE_KEY_MISSING"
				| "HOBO_OWNER_KEY_MISSING"
				| "HOBO_OWNER_STORE_UNAVAILABLE";
			readonly message: string;
	  };

export interface LoadOwnerKeysInput {
	readonly env: NodeJS.ProcessEnv;
	/** The verb and its first argument: only the keys it uses are read. */
	readonly verb: string | null;
	readonly subcommand: string;
	/** Help renders without accessing owner keys. */
	readonly help?: boolean;
	/** Where the store locator is committed (the verb's working directory). */
	readonly cwd: string;
	readonly vault?: TrustedVault;
	/** Test seam: the opened store, or undefined when none can be opened. */
	readonly open?: () => Promise<OpenedSecretStore | undefined>;
	readonly ownerStoreDeps?: Pick<OwnerStoreDeps, "openStore" | "locator">;
}

async function openOwnerStore(
	input: LoadOwnerKeysInput,
): Promise<OpenedSecretStore | undefined> {
	if (input.open !== undefined) return input.open();
	// The store sign-in lives in its own vault and ends with this call.
	const signIn = createTrustedVault();
	try {
		const storeEnv = await ownerStoreSessionEnvironment(
			{ ...input.ownerStoreDeps, cwd: input.cwd },
			input.env,
		);
		const owner = await ownerStore("cd", signIn, {
			env: ownerStoreEnvironment(storeEnv),
			workloadOidc: input.env,
			cwd: input.cwd,
			...input.ownerStoreDeps,
		});
		return owner.opened;
	} finally {
		signIn.clear();
	}
}

/** CI lifecycle commands other than status compose a local Yard. */
export function ciUsesYard(subcommand: string): boolean {
	return isLifecycleAction(subcommand) && subcommand !== "status";
}

/** Which keys this invocation uses (nothing opens the store for a verb that uses none). */
export function ownerKeysFor(
	input: Pick<LoadOwnerKeysInput, "env" | "verb" | "subcommand" | "help">,
): readonly string[] {
	if (input.help || input.verb === null) return [];
	const keys: string[] = [];
	if (
		input.verb === "claim" ||
		(input.verb === "ci" && input.subcommand === "secret-store")
	)
		keys.push(CLAIM_ACTION_KEY);
	// These CI commands run without composing the Yard or its Pulumi backend.
	const ciWithoutYard = input.verb === "ci" && !ciUsesYard(input.subcommand);
	if (
		!ciWithoutYard &&
		input.env.HOBO_PULUMI_LIVE === "1" &&
		input.env.HOBO_PULUMI_WORKDIR
	)
		keys.push(PULUMI_STATE_KEY);
	return keys;
}

/** Read the owner's pre-provisioned keys into the vault. */
export async function loadOwnerKeys(
	input: LoadOwnerKeysInput,
): Promise<OwnerKeysOutcome> {
	const vault = input.vault ?? ownerKeys;
	const keys = ownerKeysFor(input);
	if (keys.length === 0) return { kind: "loaded", keys: [] };
	const unavailable = (): OwnerKeysOutcome => {
		vault.clear();
		return {
			kind: "refused",
			code: "HOBO_OWNER_STORE_UNAVAILABLE",
			message:
				"Cannot open or read the owner's secret store; reconnect it before using retained state or claim actions.",
		};
	};
	let store: OpenedSecretStore | undefined;
	try {
		store = await openOwnerStore(input);
	} catch {
		return unavailable();
	}
	if (store === undefined) {
		if (
			hasSecretStoreLocator(input.cwd, input.env) ||
			input.env.HOBO_SECRET_STORE
		)
			return unavailable();
		return { kind: "no-store" };
	}
	const loaded: string[] = [];
	for (const name of keys) {
		const read = await store.port.access(name).catch(() => undefined);
		if (read === undefined) return unavailable();
		if (read.status === "ok" && read.material) {
			vault.put(name, read.material);
			loaded.push(name);
			continue;
		}
		if (read.status === "ok" || read.code !== "secret-not-found")
			return unavailable();
		if (
			name === PULUMI_STATE_KEY &&
			existsSync(path.join(String(input.env.HOBO_PULUMI_WORKDIR), "state"))
		) {
			vault.clear();
			return {
				kind: "refused",
				code: "HOBO_PULUMI_STATE_KEY_MISSING",
				message: `The retained Pulumi workspace has state, and the selected store holds no ${PULUMI_STATE_KEY}. Reconnect using the original key through the HoBo owner hand-off.`,
			};
		}
		vault.clear();
		return {
			kind: "refused",
			code: "HOBO_OWNER_KEY_MISSING",
			message: `The selected store needs ${name}. Use the HoBo owner hand-off; if this key already protects state or pending claims, use the original key.`,
		};
	}
	return { kind: "loaded", keys: loaded };
}
