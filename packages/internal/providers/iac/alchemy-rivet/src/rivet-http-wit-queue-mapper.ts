/* oxlint-disable anti-slop/no-runtime-typeof */
import { types } from "node:util";
import type { Providers } from "@alchemy.run/rivet";
import type {
	AlchemyPrimitiveGraph,
	AlchemyPrimitiveMapper,
	PrimitiveDeclaration,
} from "@hobo/iac-alchemy/bindle-contract";
import { AlchemyIacError } from "@hobo/iac-alchemy/errors";

import {
	isRivetHttpWitQueueApplication,
	type RivetHttpWitQueueApplication,
	type RivetQueueHttpEntrypoint,
} from "./rivet-http-wit-queue.js";

import type { RivetHttpEntrypoint } from "./rivet-runtime.js";
import {
	type HttpPoolOptions,
	sharedPoolMappers,
	verifiedHttpPool,
} from "./rivet-shared-pool-mappers.js";
import { hasRivetPoolOptions } from "./rivet-source-boundary.js";

export type RivetHttpWitQueueMapperOptions = HttpPoolOptions<
	RivetQueueHttpEntrypoint,
	RivetHttpWitQueueApplication
>;
export function createRivetHttpWitQueueMappers<Requirements>(
	options: RivetHttpWitQueueMapperOptions,
): Readonly<
	Record<
		"api" | "web" | "service" | "ui" | "queue",
		AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers>
	>
> {
	if (!hasRivetPoolOptions(options))
		throw new AlchemyIacError(
			"RIVET_POOL_UNVERIFIED",
			"pool options must be own data",
		);
	const { application, bindleName, verifyPool } = options;
	if (
		!isRivetHttpWitQueueApplication(application) ||
		typeof bindleName !== "string" ||
		!/^[A-Za-z0-9._:-]{1,128}$/u.test(bindleName) ||
		typeof verifyPool !== "function" ||
		types.isProxy(verifyPool)
	)
		throw new AlchemyIacError(
			"RIVET_POOL_UNVERIFIED",
			"a verified queue application and pool are required",
		);
	const { base, source, matches } = verifiedHttpPool<
		RivetQueueHttpEntrypoint,
		Requirements,
		RivetHttpWitQueueApplication
	>(options, isRivetHttpWitQueueApplication, (value) => value.queue);
	const applicationName = source.resourceName;
	const queueName = application.queue.actorName;
	const namesEqual = (left: readonly string[], right: readonly string[]) =>
		left.length === right.length &&
		left.every((item) => right.includes(item)) &&
		right.every((item) => left.includes(item));
	const validateGraph = (graph: AlchemyPrimitiveGraph<Requirements>) => {
		const app = graph.nodes[applicationName];
		const queue = graph.nodes[queueName];
		if (
			!matches() ||
			graph.bindleName !== bindleName ||
			app === undefined ||
			app.declaration.kind !== source.kind ||
			!namesEqual(app.dependencies, [queueName]) ||
			queue === undefined ||
			queue.declaration.kind !== "queue" ||
			queue.dependencies.length !== 0 ||
			queue.declaration.annotations.length !== 0 ||
			!namesEqual(queue.declaration.declaredAllow, application.queue.allow)
		)
			throw new AlchemyIacError(
				"BINDLE_GRAPH_UNSUPPORTED",
				"the queue and application graph does not match the verified runtime",
			);
		for (const [name, row] of Object.entries(graph.nodes))
			if (
				(row.declaration.kind === "queue" && name !== queueName) ||
				(name !== applicationName && row.dependencies.includes(queueName))
			)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"the queue is bound to another resource",
				);
	};
	const validQueue = (declaration: PrimitiveDeclaration) =>
		declaration.kind === "queue" &&
		declaration.name === queueName &&
		declaration.stableId === `queue:${queueName}` &&
		declaration.dependsOn.length === 0 &&
		declaration.annotations.length === 0 &&
		namesEqual(declaration.declaredAllow, application.queue.allow);
	const { appMapper, dependencyMapper: queue } = sharedPoolMappers<
		RivetQueueHttpEntrypoint,
		Requirements
	>({
		base,
		bindleName,
		applicationName,
		dependencyName: queueName,
		sourceKind: source.kind,
		entrypoint: application.http.entrypoint,
		matches,
		namesEqual,
		validateGraph,
		validDependency: validQueue,

		annotations: Object.freeze([]),
		dependencyKind: "queue",
		label: "queue",
		operations: application.queue.allow,
	});
	return Object.freeze({
		api: appMapper("api"),
		web: appMapper("web"),
		service: appMapper("service"),
		ui: appMapper("ui"),
		queue,
	});
}
