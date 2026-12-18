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
	isRivetHttpSchedulerApplication,
	type RivetHttpSchedulerApplication,
	type RivetSchedulerHttpEntrypoint,
} from "./rivet-http-scheduler.js";

import type { RivetHttpEntrypoint } from "./rivet-runtime.js";
import {
	type HttpPoolOptions,
	sharedPoolMappers,
	verifiedHttpPool,
} from "./rivet-shared-pool-mappers.js";
import { hasRivetPoolOptions } from "./rivet-source-boundary.js";

export type RivetHttpSchedulerMapperOptions = HttpPoolOptions<
	RivetSchedulerHttpEntrypoint,
	RivetHttpSchedulerApplication
>;
export function createRivetHttpSchedulerMappers<Requirements>(
	options: RivetHttpSchedulerMapperOptions,
): Readonly<
	Record<
		"api" | "web" | "service" | "ui" | "schedule",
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
		!isRivetHttpSchedulerApplication(application) ||
		typeof bindleName !== "string" ||
		!/^[A-Za-z0-9._:-]{1,128}$/u.test(bindleName) ||
		typeof verifyPool !== "function" ||
		types.isProxy(verifyPool)
	)
		throw new AlchemyIacError(
			"RIVET_POOL_UNVERIFIED",
			"a verified schedule application and pool are required",
		);
	const { base, source, matches } = verifiedHttpPool<
		RivetSchedulerHttpEntrypoint,
		Requirements,
		RivetHttpSchedulerApplication
	>(options, isRivetHttpSchedulerApplication, (value) => value.scheduler);
	const applicationName = source.resourceName;
	const scheduleName = application.scheduler.actorName;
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
		const schedule = graph.nodes[scheduleName];
		if (
			!matches() ||
			graph.bindleName !== bindleName ||
			app === undefined ||
			app.declaration.kind !== source.kind ||
			!namesEqual(app.dependencies, [scheduleName]) ||
			schedule === undefined ||
			schedule.declaration.kind !== "schedule" ||
			schedule.dependencies.length !== 0 ||
			schedule.declaration.annotations.length !== 0 ||
			!namesEqual(schedule.declaration.declaredAllow, [])
		)
			throw new AlchemyIacError(
				"BINDLE_GRAPH_UNSUPPORTED",
				"the schedule and application graph does not match the verified runtime",
			);
		for (const [name, row] of Object.entries(graph.nodes))
			if (
				(row.declaration.kind === "schedule" && name !== scheduleName) ||
				(name !== applicationName &&
					includesBounded(row.dependencies, scheduleName))
			)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"the schedule is bound to another resource",
				);
	};
	const validSchedule = (declaration: PrimitiveDeclaration) =>
		declaration.kind === "schedule" &&
		declaration.name === scheduleName &&
		declaration.stableId === `schedule:${scheduleName}` &&
		declaration.dependsOn.length === 0 &&
		declaration.annotations.length === 0 &&
		namesEqual(declaration.declaredAllow, []);
	const { appMapper, dependencyMapper: schedule } = sharedPoolMappers<
		RivetSchedulerHttpEntrypoint,
		Requirements
	>({
		base,
		bindleName,
		applicationName,
		dependencyName: scheduleName,
		sourceKind: source.kind,
		entrypoint: application.http.entrypoint,
		matches,
		namesEqual,
		validateGraph,
		validDependency: validSchedule,

		annotations: Object.freeze([]),
		limitations: [
			"Intervals below five seconds, explicit start times and jitter are unsupported.",
			"Cron uses UTC with numeric, wildcard or wildcard-step minute, hour and month fields.",
			"Day-of-month 1–31 or weekday 0–6 may use numeric or wildcard-step values, but not both; impossible dates are denied.",
			"Weekdays also accept SUN, MON, TUE, WED, THU, FRI and SAT.",
			"Weekday numeric or uppercase named ranges must ascend; mixed endpoints are unsupported.",
			"Individual scheduling calls do not perform budget admission.",
		],
		dependencyKind: "schedule",
		label: "schedule",
		operations: Object.freeze([]),
	});
	return Object.freeze({
		api: appMapper("api"),
		web: appMapper("web"),
		service: appMapper("service"),
		ui: appMapper("ui"),
		schedule,
	});
}
