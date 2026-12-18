/* oxlint-disable anti-slop/no-runtime-typeof */
import { types } from "node:util";
import type { Providers } from "@alchemy.run/rivet";
import type {
	AlchemyPrimitiveGraph,
	AlchemyPrimitiveMapper,
	PrimitiveDeclaration,
} from "@hobo/iac-alchemy/bindle-contract";
import { AlchemyIacError } from "@hobo/iac-alchemy/errors";

import { everyBounded, includesBounded } from "./rivet-bounded-array.js";

import {
	isRivetHttpDocumentApplication,
	type RivetDocumentHttpEntrypoint,
	type RivetHttpDocumentApplication,
} from "./rivet-http-document.js";

import type { RivetHttpEntrypoint } from "./rivet-runtime.js";
import {
	type HttpPoolOptions,
	sharedPoolMappers,
	verifiedHttpPool,
} from "./rivet-shared-pool-mappers.js";
import { hasRivetPoolOptions } from "./rivet-source-boundary.js";

export type RivetHttpDocumentMapperOptions = HttpPoolOptions<
	RivetDocumentHttpEntrypoint,
	RivetHttpDocumentApplication
>;
export function createRivetHttpDocumentMappers<Requirements>(
	options: RivetHttpDocumentMapperOptions,
): Readonly<
	Record<
		"api" | "web" | "service" | "ui" | "data",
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
		!isRivetHttpDocumentApplication(application) ||
		typeof bindleName !== "string" ||
		!/^[A-Za-z0-9._:-]{1,128}$/u.test(bindleName) ||
		typeof verifyPool !== "function" ||
		types.isProxy(verifyPool)
	)
		throw new AlchemyIacError(
			"RIVET_POOL_UNVERIFIED",
			"a verified document application and pool are required",
		);
	const { base, source, matches } = verifiedHttpPool<
		RivetDocumentHttpEntrypoint,
		Requirements,
		RivetHttpDocumentApplication
	>(options, isRivetHttpDocumentApplication, (value) => value.document);
	const applicationName = source.resourceName;
	const documentName = application.document.actorName;
	if (
		application.grant.resourceName !== documentName ||
		application.bindleName !== bindleName
	)
		throw new AlchemyIacError(
			"BINDLE_GRAPH_UNSUPPORTED",
			"the document grant does not match the application",
		);
	const namesEqual = (left: readonly string[], right: readonly string[]) =>
		left.length === right.length &&
		everyBounded(left, (item) => includesBounded(right, item)) &&
		everyBounded(right, (item) => includesBounded(left, item));
	const validateGraph = (graph: AlchemyPrimitiveGraph<Requirements>) => {
		const app = graph.nodes[applicationName];
		const document = graph.nodes[documentName];
		if (
			!matches() ||
			graph.bindleName !== bindleName ||
			application.bindleName !== bindleName ||
			app === undefined ||
			app.declaration.kind !== source.kind ||
			!namesEqual(app.dependencies, [documentName]) ||
			document === undefined ||
			document.declaration.kind !== "data" ||
			document.dependencies.length !== 0 ||
			document.declaration.annotations.length !== 0 ||
			!namesEqual(document.declaration.declaredAllow, application.grant.allow)
		)
			throw new AlchemyIacError(
				"BINDLE_GRAPH_UNSUPPORTED",
				"the document and application graph does not match the verified runtime",
			);
		for (const [name, row] of Object.entries(graph.nodes))
			if (
				(row.declaration.kind === "data" && name !== documentName) ||
				(name !== applicationName &&
					includesBounded(row.dependencies, documentName))
			)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"the document is bound to another resource",
				);
	};
	const validDocument = (declaration: PrimitiveDeclaration) =>
		declaration.kind === "data" &&
		declaration.name === documentName &&
		declaration.stableId === `data:${documentName}` &&
		declaration.dependsOn.length === 0 &&
		declaration.annotations.length === 0 &&
		namesEqual(declaration.declaredAllow, application.grant.allow);
	const { appMapper, dependencyMapper: data } = sharedPoolMappers<
		RivetDocumentHttpEntrypoint,
		Requirements
	>({
		base,
		bindleName,
		applicationName,
		dependencyName: documentName,
		sourceKind: source.kind,
		entrypoint: application.http.entrypoint,
		matches,
		namesEqual,
		validateGraph,
		validDependency: validDocument,

		annotations: Object.freeze([]),
		dependencyKind: "data",
		label: "document",
		operations: application.grant.allow,
	});
	return Object.freeze({
		api: appMapper("api"),
		web: appMapper("web"),
		service: appMapper("service"),
		ui: appMapper("ui"),
		data,
	});
}
