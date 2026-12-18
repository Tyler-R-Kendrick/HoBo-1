import type { OpenedSecretStore } from "@hobo/ci";
import type { TrustedVault } from "@hobo-labs/core";
import { Yard as VercelYard } from "@hobo-labs/platform-sdk/providers/vercel";
import {
	type AlchemyProviderYard,
	configureYard,
} from "@hobo-labs/platform-sdk/provisioning/alchemy/yard";
import {
	type JunctionDefinition,
	junction,
} from "@hobo-labs/sdk/primitives/junctions";
import { yard as yardCatalog } from "@hobo-labs/sdk/primitives/yards";
import { cdConfigYard } from "./placement.js";
import { readVercelConnection, type StoredVercelConnection } from "./vercel.js";

// The Vercel provider junction (docs/design/control-plane.md "Yard scope &
// multi-Yard (the Junction)").
//
// Domain and provider boundaries: a Yard holds only what is internal to its
// provider. The CD project's Yard runs CD itself; Vercel's projects,
// deployments and functions are internal to a Yard of their own, whose
// provider is Vercel. Nothing in either is marked external. The junction is
// how the CD Yard reaches the Vercel Yard, and the connection `hobo cd up`
// made (the integration's token in the owner's secret store) is what it
// carries: resolved from the store for one convergence, held in memory,
// never written to a file, an environment file or a result.

export const cdYard: AlchemyProviderYard = configureYard(
	yardCatalog("hobo-cd", {
		provider: "local",
		labels: { project: "hobo-cd" },
	}),
	{ mappings: cdConfigYard.mappings, providers: cdConfigYard.providers },
);

export function vercelYard(teamId?: string): ReturnType<typeof VercelYard> {
	return VercelYard({
		name: "hobo-cd-vercel",
		labels: { project: "hobo-cd" },
		...(teamId !== undefined ? { properties: { teamId } } : undefined),
	});
}

export function vercelJunction(teamId?: string): JunctionDefinition {
	return junction("hobo-cd-vercel", { yards: [cdYard, vercelYard(teamId)] });
}

export type JunctionCredentials =
	| {
			readonly ok: true;
			readonly junction: JunctionDefinition;
			readonly teamId: string | undefined;
	  }
	| { readonly ok: false; readonly message: string };

/**
 * Resolve the Vercel junction's credential from the owner's store into the
 * run's trusted vault (`VERCEL_TOKEN`, `VERCEL_TEAM_ID`): memory only, for the
 * deploy this run makes.
 */
export async function resolveVercelJunction(
	store: OpenedSecretStore,
	vault: TrustedVault,
	matches?: (connection: StoredVercelConnection) => boolean,
): Promise<JunctionCredentials> {
	let connection: Awaited<ReturnType<typeof readVercelConnection>>;
	try {
		connection = await readVercelConnection(store);
	} catch {
		return {
			ok: false,
			message: `The Vercel connection is incomplete or unreadable in ${store.id}.`,
		};
	}
	if (!connection)
		return {
			ok: false,
			message: `The Vercel connection is not present in ${store.id}.`,
		};
	if (matches && !matches(connection))
		return {
			ok: false,
			message: `The Vercel connection changed while reading ${store.id}.`,
		};
	const { token, teamId } = connection;
	vault.put("VERCEL_TOKEN", token);
	if (teamId !== undefined) vault.put("VERCEL_TEAM_ID", teamId);
	else vault.drop("VERCEL_TEAM_ID");
	return { ok: true, junction: vercelJunction(teamId), teamId };
}
