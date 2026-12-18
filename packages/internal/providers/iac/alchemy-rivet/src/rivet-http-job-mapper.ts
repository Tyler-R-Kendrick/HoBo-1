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
	isRivetHttpJobApplication,
	type RivetHttpJobApplication,
	type RivetJobHttpEntrypoint,
} from "./rivet-http-job.js";
import { hasDisabledJobReplay } from "./rivet-job-mapper.js";

import type { RivetHttpEntrypoint } from "./rivet-runtime.js";
import {
	type HttpPoolOptions,
	sharedPoolMappers,
	verifiedHttpPool,
} from "./rivet-shared-pool-mappers.js";
import { hasRivetPoolOptions } from "./rivet-source-boundary.js";

export type RivetHttpJobMapperOptions = HttpPoolOptions<
	RivetJobHttpEntrypoint,
	RivetHttpJobApplication
>;
export function createRivetHttpJobMappers<Requirements>(
	options: RivetHttpJobMapperOptions,
): Readonly<
	Record<
		"api" | "web" | "service" | "ui" | "job",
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
		!isRivetHttpJobApplication(application) ||
		typeof bindleName !== "string" ||
		!/^[A-Za-z0-9._:-]{1,128}$/u.test(bindleName) ||
		typeof verifyPool !== "function" ||
		types.isProxy(verifyPool)
	)
		throw new AlchemyIacError(
			"RIVET_POOL_UNVERIFIED",
			"a verified job application and pool are required",
		);
	const { base, source, matches } = verifiedHttpPool<
		RivetJobHttpEntrypoint,
		Requirements,
		RivetHttpJobApplication
	>(options, isRivetHttpJobApplication, (value) => value.job);
	const applicationName = source.resourceName;
	const jobName = application.job.actorName;
	const boundedNames = (value: readonly string[]) => {
		if (
			!Array.isArray(value) ||
			types.isProxy(value) ||
			Object.getPrototypeOf(value) !== Array.prototype ||
			value.length > 256 ||
			Reflect.ownKeys(value).length !== value.length + 1
		)
			return false;
		for (let index = 0; index < value.length; index++) {
			const field = Object.getOwnPropertyDescriptor(value, String(index));
			if (
				field?.enumerable !== true ||
				!Object.hasOwn(field, "value") ||
				typeof field.value !== "string"
			)
				return false;
		}
		return true;
	};
	const namesEqual = (left: readonly string[], right: readonly string[]) =>
		boundedNames(left) &&
		boundedNames(right) &&
		left.length === right.length &&
		everyBounded(left, (item) => includesBounded(right, item)) &&
		everyBounded(right, (item) => includesBounded(left, item));
	const validateGraph = (graph: AlchemyPrimitiveGraph<Requirements>) => {
		const app = graph.nodes[applicationName];
		const job = graph.nodes[jobName];
		if (
			!matches() ||
			graph.bindleName !== bindleName ||
			app === undefined ||
			app.declaration.kind !== source.kind ||
			!namesEqual(app.dependencies, [jobName]) ||
			job === undefined ||
			job.declaration.kind !== "job" ||
			job.dependencies.length !== 0 ||
			!hasDisabledJobReplay(job.declaration.annotations) ||
			!namesEqual(job.declaration.declaredAllow, ["submit"])
		)
			throw new AlchemyIacError(
				"BINDLE_GRAPH_UNSUPPORTED",
				"the job and application graph does not match the verified runtime",
			);
		for (const [name, row] of Object.entries(graph.nodes))
			if (
				(row.declaration.kind === "job" && name !== jobName) ||
				(name !== applicationName && includesBounded(row.dependencies, jobName))
			)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"the job is bound to another resource",
				);
	};
	const validJob = (declaration: PrimitiveDeclaration) =>
		declaration.kind === "job" &&
		declaration.name === jobName &&
		declaration.stableId === `job:${jobName}` &&
		declaration.dependsOn.length === 0 &&
		hasDisabledJobReplay(declaration.annotations) &&
		namesEqual(declaration.declaredAllow, ["submit"]);
	const { appMapper, dependencyMapper: job } = sharedPoolMappers<
		RivetJobHttpEntrypoint,
		Requirements
	>({
		base,
		bindleName,
		applicationName,
		dependencyName: jobName,
		sourceKind: source.kind,
		entrypoint: application.http.entrypoint,
		matches,
		namesEqual,
		validateGraph,
		validDependency: validJob,

		annotations: Object.freeze(["hobo:session-replay"]),
		limitations: [
			"Job submission may be uncertain and does not report completion.",
			"Verified delivery recovers a lost receipt; other pending attempts remain unknown.",
			"Native delivery may retry; handlers must tolerate repeated execution.",
			"Individual submissions do not perform budget admission.",
		],
		dependencyKind: "job",
		label: "job",
		operations: Object.freeze(["submit"]),
	});
	return Object.freeze({
		api: appMapper("api"),
		web: appMapper("web"),
		service: appMapper("service"),
		ui: appMapper("ui"),
		job,
	});
}
