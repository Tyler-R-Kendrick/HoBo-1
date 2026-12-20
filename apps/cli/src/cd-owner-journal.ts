import { journalFleetRuntime } from "@hobo/cd";
import {
	hasSecretStoreLocator,
	type OpenedSecretStore,
	ownerStore,
	withoutSecretEnv,
	workloadOidcOf,
} from "@hobo/ci";
import { createTrustedVault } from "@hobo-labs/core";

import type { CdSecretReader } from "./cd-store.js";

export type OwnerJournal = Readonly<{
	env: Readonly<Record<string, string | undefined>>;
	readSecret?: CdSecretReader;
}>;

export async function withOwnerJournalFleet(
	env: Readonly<Record<string, string | undefined>>,
	cwd: string,
	open?: () => Promise<OpenedSecretStore | undefined>,
): Promise<OwnerJournal> {
	if (
		env.HOBO_CD_POSTGRES_FLEET !== undefined ||
		env.HOBO_CD_POSTGRES_URL !== undefined ||
		(env.HOBO_CD_SQLITE_PATH?.trim() ?? "") !== "" ||
		(open === undefined && !hasSecretStoreLocator(cwd, env))
	)
		return { env };
	const signIn = createTrustedVault();
	let store: OpenedSecretStore | undefined;
	try {
		const workloadOidc = workloadOidcOf(env);
		store =
			open !== undefined
				? await open()
				: (
						await ownerStore("cd", signIn, {
							env: withoutSecretEnv(env),
							cwd,
							...(workloadOidc !== undefined ? { workloadOidc } : undefined),
						})
					).opened;
	} catch {
		throw new Error("Cannot open the owner's secret store for the CD journal.");
	} finally {
		signIn.clear();
	}
	if (store === undefined)
		throw new Error("Cannot open the owner's secret store for the CD journal.");
	const fleet = await journalFleetRuntime(store);
	if (Object.keys(fleet.env).length === 0) return { env };
	return { env: { ...env, ...fleet.env }, readSecret: fleet.readSecret };
}
