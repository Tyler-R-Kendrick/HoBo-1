import type { OpenedSecretStore } from "@hobo/ci";
import {
	collectStream,
	type IacOutputs,
	type IacProgram,
	type IacProvider,
} from "@hobo/control-plane";
import type { EventStore } from "@hobo-labs/core";

import { planFromStream } from "./resolver-iac-provider.js";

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

function yardProviderOf(providerId: string): string {
	return providerId
		.replace(/^@hobo\/(?:cloud|data)-/u, "")
		.replace(/^secret-store:/u, "");
}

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
		readonly open: () => Promise<OpenedSecretStore | undefined>;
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
