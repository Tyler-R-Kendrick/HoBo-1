import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { types } from "node:util";
import type { Providers } from "@alchemy.run/cloudflare/Providers";
import { Worker } from "@alchemy.run/cloudflare/Workers/Worker";
import { acceptSynchronousTrue } from "@hobo/iac-alchemy/node-runtime-boundary";
import type {
	AlchemyPrimitiveInput,
	AlchemyPrimitiveMapper,
} from "@hobo/iac-alchemy-contracts/bindle-contract";
import { AlchemyIacError } from "@hobo/iac-alchemy-contracts/errors";
import {
	type AlchemySourceClaim,
	type AlchemySourceFence,
	captureAlchemySourceFence,
	registerAlchemySource,
	verifyAlchemySourceFence,
} from "@hobo/iac-alchemy-contracts/source-fence";
import type { ResourceLike } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import type { CloudflareBindleEntrypoint } from "./cloudflare-runtime.js";

/* oxlint-disable anti-slop/no-runtime-typeof */
export interface CloudflareStaticScheduleClaim {
	readonly source: AlchemySourceClaim;
	readonly targetName: string;
	readonly targetFqn: string;
	readonly cron: string;
}
export interface CloudflareStaticScheduleOptions {
	readonly workerModules: Readonly<Record<string, string>>;
	readonly sourceFence: AlchemySourceFence;
	readonly verifyTarget: (claim: CloudflareStaticScheduleClaim) => boolean;
}

function validField(value: string, min: number, max: number): boolean {
	if (value === "*") return true;
	const step = /^\*\/([1-9][0-9]?)$/u.exec(value);
	if (step !== null) return Number(step[1]) <= max;
	if (!/^(0|[1-9][0-9]?)$/u.test(value)) return false;
	const number = Number(value);
	return number >= min && number <= max;
}

function scheduleCron(input: AlchemyPrimitiveInput<unknown, unknown>): string {
	const annotations = input.declaration.annotations;
	const annotation = annotations[0];
	const property =
		annotation && Object.getOwnPropertyDescriptor(annotation.config, "cron");
	const value = property && "value" in property ? property.value : undefined;
	if (
		annotations.length !== 1 ||
		annotation?.provider !== "hobo" ||
		annotation.option !== "cadence" ||
		Object.keys(annotation.config).length !== 1 ||
		typeof value !== "string" ||
		value.length > 100
	)
		throw new AlchemyIacError(
			"PRIMITIVE_UNSUPPORTED",
			"a single bounded cadence is required",
		);
	const fields = value.trim().split(/\s+/u);
	if (
		fields.length !== 5 ||
		!validField(fields[0] ?? "", 0, 59) ||
		!validField(fields[1] ?? "", 0, 23) ||
		fields[2] !== "*" ||
		!validField(fields[3] ?? "", 1, 12) ||
		fields[4] !== "*"
	)
		throw new AlchemyIacError(
			"PRIMITIVE_UNSUPPORTED",
			"only bounded UTC minute, hour and month cadences with wildcard days are supported",
		);
	return fields.join(" ");
}

export function cloudflareStaticScheduleMapper<Requirements>(
	options: CloudflareStaticScheduleOptions,
): AlchemyPrimitiveMapper<CloudflareBindleEntrypoint, Requirements, Providers> {
	if (typeof options !== "object" || options === null || types.isProxy(options))
		throw new AlchemyIacError(
			"SOURCE_FENCE_REQUIRED",
			"schedule options are invalid",
		);
	const fields = Object.getOwnPropertyDescriptors(options);
	const sourceField = fields.sourceFence;
	const verifierField = fields.verifyTarget;
	const modulesField = fields.workerModules;
	if (
		Object.keys(fields).length !== 3 ||
		Object.getOwnPropertySymbols(options).length !== 0 ||
		!sourceField ||
		!("value" in sourceField) ||
		!sourceField.enumerable ||
		!verifierField ||
		!("value" in verifierField) ||
		!verifierField.enumerable ||
		!modulesField ||
		!("value" in modulesField) ||
		!modulesField.enumerable
	)
		throw new AlchemyIacError(
			"SOURCE_FENCE_REQUIRED",
			"schedule options must be plain data",
		);
	const fence = captureAlchemySourceFence(sourceField.value);
	if (
		fence === undefined ||
		typeof verifierField.value !== "function" ||
		types.isProxy(verifierField.value)
	)
		throw new AlchemyIacError(
			"SOURCE_FENCE_REQUIRED",
			"a source fence and target verifier are required",
		);
	const verifyTarget = verifierField.value;
	const workingDirectory = process.cwd();
	const modules: Record<string, string> = Object.create(null);
	const inputModules = modulesField.value;
	if (
		typeof inputModules !== "object" ||
		inputModules === null ||
		types.isProxy(inputModules) ||
		Array.isArray(inputModules)
	)
		throw new AlchemyIacError(
			"PRIMITIVE_UNSUPPORTED",
			"schedule worker modules are required",
		);
	const names = Object.getOwnPropertyNames(inputModules);
	if (
		names.length > 256 ||
		Object.getOwnPropertySymbols(inputModules).length !== 0
	)
		throw new AlchemyIacError(
			"PRIMITIVE_UNSUPPORTED",
			"schedule module inventory exceeds its bounds",
		);
	for (const name of names) {
		const field = Object.getOwnPropertyDescriptor(inputModules, name);
		if (
			!field ||
			!("value" in field) ||
			!field.enumerable ||
			typeof field.value !== "string" ||
			field.value.length === 0 ||
			field.value.length > 4096 ||
			/[\p{Cc}]/u.test(field.value)
		)
			throw new AlchemyIacError(
				"PRIMITIVE_UNSUPPORTED",
				"invalid schedule module",
			);
		modules[name] = field.value;
	}
	Object.freeze(modules);
	const verifyInitial = (
		target: ResourceLike,
		claim: CloudflareStaticScheduleClaim,
	): boolean => {
		try {
			return (
				target.Type === Worker.Type &&
				target.FQN === claim.targetFqn &&
				verifyAlchemySourceFence(fence, claim.source) &&
				acceptSynchronousTrue(verifyTarget(claim)) &&
				target.Type === Worker.Type &&
				target.FQN === claim.targetFqn &&
				verifyAlchemySourceFence(fence, claim.source)
			);
		} catch {
			return false;
		}
	};
	const source = (
		input: AlchemyPrimitiveInput<unknown, Requirements>,
		fqn: string,
	): AlchemySourceClaim => {
		const path = modules[input.declaration.name];
		if (path === undefined)
			throw new AlchemyIacError(
				"ENTRYPOINT_UNSUPPORTED",
				"schedule module is missing",
			);
		let sourcePath: string;
		try {
			sourcePath = realpathSync(resolve(workingDirectory, path));
			if (!statSync(sourcePath).isFile()) throw Error("not a file");
		} catch {
			throw new AlchemyIacError(
				"ENTRYPOINT_UNSUPPORTED",
				"schedule module is unavailable",
			);
		}
		const claim = Object.freeze({
			resourceId: fqn,
			resourceType: Worker.Type,
			bindleName: input.bindleName,
			applicationName: input.declaration.name,
			sourceKind: "cloudflare-scheduled-worker",
			sourcePath,
			sourceDigest: fence.sourceDigest,
			environmentDigest: fence.environmentDigest,
			proofRef: fence.proofRef,
		});
		if (!verifyAlchemySourceFence(fence, claim))
			throw new AlchemyIacError(
				"SOURCE_FENCE_UNVERIFIED",
				"the schedule source is not fenced",
			);
		return claim;
	};
	return {
		resourceTypes: [Worker.Type],
		operations: [],
		annotations: ["hobo:cadence"],
		bindsEntrypoint: false,
		limitations: [
			"Static UTC cadence invokes one HTTP Worker through a host-attested scheduled module; dynamic scheduler operations are unsupported. The host must enforce source, target, delivery and financial scope.",
		],
		validateGraph(graph) {
			for (const name of names)
				if (graph.nodes[name]?.declaration.kind !== "schedule")
					throw new AlchemyIacError(
						"PRIMITIVE_UNSUPPORTED",
						"schedule modules must name declared schedules",
					);
		},
		validate(input) {
			scheduleCron(input);
			const dependencies = Object.keys(input.dependencyDeclarations);
			const target =
				dependencies[0] === undefined
					? undefined
					: input.dependencyDeclarations[dependencies[0]];
			if (
				dependencies.length !== 1 ||
				target === undefined ||
				!["api", "web", "service", "ui"].includes(target.kind)
			)
				throw new AlchemyIacError(
					"PRIMITIVE_UNSUPPORTED",
					"a schedule must target exactly one HTTP Worker",
				);
			source(input, input.declaration.name);
		},
		build(input) {
			return Effect.gen(function* () {
				const targetName = Object.keys(input.dependencies)[0];
				const target =
					targetName === undefined ? undefined : input.dependencies[targetName];
				if (targetName === undefined || target?.Type !== Worker.Type)
					throw new AlchemyIacError(
						"PRIMITIVE_UNSUPPORTED",
						"schedule target is not an Alchemy Worker",
					);
				const initial = source(input, input.declaration.name);
				const cron = scheduleCron(input);
				const expectedTargetFqn = target.FQN;
				const initialClaim = Object.freeze({
					source: initial,
					targetName,
					targetFqn: expectedTargetFqn,
					cron,
				});
				if (!verifyInitial(target, initialClaim))
					throw new AlchemyIacError(
						"SOURCE_FENCE_UNVERIFIED",
						"the schedule target is not verified",
					);
				const loaded = yield* Effect.promise(async () => {
					try {
						return await import(pathToFileURL(initial.sourcePath).href);
					} catch {
						throw new AlchemyIacError(
							"ENTRYPOINT_UNSUPPORTED",
							"schedule module could not be imported",
						);
					}
				});
				const scheduled =
					loaded.default &&
					Object.getOwnPropertyDescriptor(loaded.default, "scheduled");
				if (
					!scheduled ||
					!("value" in scheduled) ||
					typeof scheduled.value !== "function"
				)
					throw new AlchemyIacError(
						"ENTRYPOINT_UNSUPPORTED",
						"schedule module must export a scheduled handler",
					);
				if (
					target.Type !== Worker.Type ||
					target.FQN !== expectedTargetFqn ||
					!verifyAlchemySourceFence(fence, initial)
				)
					throw new AlchemyIacError(
						"SOURCE_FENCE_UNVERIFIED",
						"the schedule binding changed during source loading",
					);
				const primary = yield* Worker(input.declaration.name, {
					main: initial.sourcePath,
					workersDev: false,
					domain: null,
					routes: [],
					crons: [cron],
					compatibility: { date: "2026-01-01", flags: ["nodejs_compat"] },
					env: { HOBO_SCHEDULE_TARGET: target as Worker },
				});
				const claim = source(input, primary.FQN);
				const targetClaim = Object.freeze({
					source: claim,
					targetName,
					targetFqn: target.FQN,
					cron,
				});
				const current = () => {
					const props = primary.Props;
					return (
						primary.FQN === claim.resourceId &&
						target.Type === Worker.Type &&
						target.FQN === targetClaim.targetFqn &&
						typeof props.main === "string" &&
						realpathSync(resolve(workingDirectory, props.main)) ===
							claim.sourcePath &&
						props.workersDev === false &&
						props.domain === null &&
						Array.isArray(props.routes) &&
						props.routes.length === 0 &&
						Array.isArray(props.crons) &&
						props.crons.length === 1 &&
						props.crons[0] === cron &&
						props.compatibility?.date === "2026-01-01" &&
						Array.isArray(props.compatibility.flags) &&
						props.compatibility.flags.length === 1 &&
						props.compatibility.flags[0] === "nodejs_compat" &&
						props.env !== undefined &&
						Object.keys(props.env).length === 1 &&
						props.env.HOBO_SCHEDULE_TARGET === target
					);
				};
				const verify = (checked: AlchemySourceClaim) => {
					try {
						return (
							checked.resourceId === claim.resourceId &&
							checked.resourceType === claim.resourceType &&
							checked.bindleName === claim.bindleName &&
							checked.applicationName === claim.applicationName &&
							checked.sourceKind === claim.sourceKind &&
							checked.sourcePath === claim.sourcePath &&
							current() &&
							verifyAlchemySourceFence(fence, checked) &&
							acceptSynchronousTrue(verifyTarget(targetClaim)) &&
							current() &&
							verifyAlchemySourceFence(fence, checked)
						);
					} catch {
						return false;
					}
				};
				if (!verify(claim))
					throw new AlchemyIacError(
						"SOURCE_FENCE_UNVERIFIED",
						"the schedule target is not verified",
					);
				registerAlchemySource(primary, { claim, verify });
				return {
					primary,
					resources: [primary],
					boundDependencies: [targetName],
				};
			});
		},
	};
}
/* oxlint-enable anti-slop/no-runtime-typeof */
