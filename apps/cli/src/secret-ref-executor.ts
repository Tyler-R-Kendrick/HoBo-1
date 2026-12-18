import type { OpenedSecretStore } from "@hobo/ci";
import {
	collectStream,
	type IacOutputs,
	type IacProgram,
	type IacProvider,
} from "@hobo/control-plane";
import type { EventStore } from "@hobo-labs/core";

import { planFromStream } from "./resolver-iac-provider.js";

// The executor for `secretRef` placements (`secret-store-providers.ts`).
//
// A secret store realizes a reference, never a value, so executing a
// placement on one provisions nothing. It opens the owner's store (without a
// page), confirms the store is the one the plan chose and that it answers, and
// returns the reference the workload reads at run time. Destroy leaves the
// store's entries alone: they are the owner's, not the deployment's.
//
// Every other program goes to the IaC provider this wraps.

const PREFIX = "secret-store:";

export class SecretRefExecutionError extends Error {
	readonly code:
		| "HOBO_SECRET_REF_STORE_UNAVAILABLE"
		| "HOBO_SECRET_REF_STORE_MISMATCH"
		| "HOBO_SECRET_REF_STORE_UNREADABLE"
		| "HOBO_SECRET_REF_UNPLANNED";
	constructor(code: SecretRefExecutionError["code"], message: string) {
		super(message);
		this.name = "SecretRefExecutionError";
		this.code = code;
	}
}

/** A provider id as a Yard provider: `@hobo/provider-cloudflare` is `cloudflare`. */
function yardProviderOf(providerId: string): string {
	return providerId
		.replace(/^@hobo\/(?:cloud|data)-/u, "")
		.replace(/^secret-store:/u, "");
}

/** A DNS-safe name part. */
function namePart(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^a-z0-9]+/gu, "-")
		.replace(/^-|-$/gu, "");
}

type PlannedNode = Readonly<{
	name: string;
	provider: string;
	deps: readonly string[];
}>;

/**
 * The provider junctions a secret placed on a store needs: for each provider
 * whose planned resources depend on it, that provider's Yard joined to the
 * store's.
 */
export function secretRefJunctions(
	deploymentId: string,
	secretName: string,
	nodes: readonly PlannedNode[],
): readonly {
	readonly name: string;
	readonly members: readonly { readonly providerId: string }[];
}[] {
	const node = nodes.find((candidate) => candidate.name === secretName);
	if (node === undefined || !node.provider.startsWith(PREFIX)) return [];
	const store = yardProviderOf(node.provider);
	const readers = [
		...new Set(
			nodes
				.filter((candidate) => candidate.deps.includes(secretName))
				.map((candidate) => yardProviderOf(candidate.provider)),
		),
	].sort();
	return readers.map((provider) => ({
		name: namePart(`${deploymentId}-${secretName}-${provider}`),
		members: [provider, store].sort().map((providerId) => ({ providerId })),
	}));
}

export function withSecretRefExecution(
	inner: IacProvider,
	options: {
		/** The owner's store, opened without a page; undefined when none opens. */
		readonly open: () => Promise<OpenedSecretStore | undefined>;
		/** Where the deployment's plan is recorded. */
		readonly store: EventStore;
	},
): IacProvider {
	const owned = (program: IacProgram) => program.provider.startsWith(PREFIX);

	const reference = async (program: IacProgram): Promise<IacOutputs> => {
		const events = await collectStream(
			options.store,
			`deployment:${program.deploymentId}`,
		);
		const nodes = planFromStream(events)?.resources ?? [];
		const node = nodes.find(
			(candidate) => candidate.name === program.resourceId,
		);
		if (
			node === undefined ||
			node.port !== "secretRef" ||
			node.provider !== program.provider
		)
			throw new SecretRefExecutionError(
				"HOBO_SECRET_REF_UNPLANNED",
				`${program.resourceId} is not planned on ${program.provider} as a secret reference in deployment ${program.deploymentId}; plan before applying.`,
			);
		const junctions = secretRefJunctions(
			program.deploymentId,
			program.resourceId,
			nodes,
		);
		const wanted = yardProviderOf(program.provider);
		const opened = await options.open().catch(() => undefined);
		if (opened === undefined)
			throw new SecretRefExecutionError(
				"HOBO_SECRET_REF_STORE_UNAVAILABLE",
				`${program.resourceId} is placed on ${program.provider}, and the owner's secret store did not open; select the project and sign in to the store named by its locator, then run again.`,
			);
		if (opened.id !== wanted)
			throw new SecretRefExecutionError(
				"HOBO_SECRET_REF_STORE_MISMATCH",
				`${program.resourceId} is placed on ${program.provider}, but the owner's store is ${opened.id}; plan again with the store you use, or change the locator.`,
			);
		const read = await opened.port
			.access(program.resourceId)
			.catch(() => undefined);
		if (
			read === undefined ||
			(read.status !== "ok" && read.code !== "secret-not-found")
		)
			throw new SecretRefExecutionError(
				"HOBO_SECRET_REF_STORE_UNREADABLE",
				`${opened.id} did not answer for ${program.resourceId}; check the sign-in's access to the store.`,
			);
		const ref = opened.reference(program.resourceId);
		return {
			reference: ref,
			binding: ref,
			store: opened.id,
			junctions: junctions.map((entry) => entry.name).join(","),
		};
	};

	return {
		id: `${inner.id}+secret-refs`,
		async preview(program) {
			if (!owned(program)) return inner.preview(program);
			await reference(program);
			return { summary: "secret store reference ready", changes: 0 };
		},
		async apply(program) {
			return owned(program) ? reference(program) : inner.apply(program);
		},
		async destroy(program) {
			if (!owned(program)) return inner.destroy(program);
		},
		async refresh(program) {
			if (!owned(program)) return inner.refresh(program);
			return { drift: false, observed: await reference(program) };
		},
	};
}
