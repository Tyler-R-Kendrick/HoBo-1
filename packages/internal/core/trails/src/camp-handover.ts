import { isDeepStrictEqual } from "node:util";
import {
	canonicalFenceOperationReceipt,
	digestOf,
	type FenceOperationPort,
	fenceTokenDigest,
	getPattern,
	isJsonObject,
	isJsonString,
	type WriteFencePort,
} from "@hobo/data-core";
import {
	type DataHandoverInput,
	type DataHandoverResult,
	dataHandoverId,
	executeDataHandover,
	type HandoverEndpoint,
	type HandoverEngine,
	type HandoverPhase,
	inspectDataHandover,
} from "./data-handover.js";
import {
	createDurableHandoverRouter,
	type HandoverRouteScope,
} from "./data-handover-router.js";
import type { DataMigrationJournal } from "./migration-executor.js";

type Address = Omit<HandoverEndpoint, "engine">;
export type CampHandoverRequest = Readonly<{
	tenant: string;
	campId: string;
	setId: string;
	migrationId: string;
	dataset: string;
	scopeTenant: string;
	source: Address;
	target: Address;
	expectedGeneration: number;
	receiverKeyId: string;
	requestDigest: string;
}>;
export type CampHandoverLock = Readonly<{
	verify: () => Promise<
		Readonly<{ locked: boolean; funded: boolean; requestDigest: string }>
	>;
	observeSource: () => Promise<Address>;
	signReceipt: (payload: string) => Promise<string>;
	release: () => Promise<void>;
}>;
export type CampDataHandoverInput = Omit<DataHandoverInput, "flipAuthority"> &
	Readonly<{
		expectedGeneration: number;
		receiverKeyId: string;
		acquire: (request: CampHandoverRequest) => Promise<CampHandoverLock>;
	}>;

type CampRead = Pick<
	CampDataHandoverInput,
	"tenant" | "campId" | "scope" | "journal" | "revalidate"
>;

function routeScope(input: CampRead): HandoverRouteScope {
	return Object.freeze({
		tenant: input.tenant,
		campId: input.campId,
		dataset: input.scope.dataset,
		scopeTenant: input.scope.tenant,
	});
}

export async function readCampDataAuthority(input: CampRead): Promise<
	| Readonly<{
			generation: number;
			current: Address;
	  }>
	| undefined
> {
	const router = createDurableHandoverRouter({
		scope: routeScope(input),
		journal: input.journal,
		async verifyNativeFence() {
			throw new Error("read-only Camp data authority");
		},
	});
	await input.revalidate("plan");
	const route = await router.current();
	await input.revalidate("plan");
	return (
		route &&
		Object.freeze({ generation: route.generation, current: route.current })
	);
}

function nativeFence(
	port: HandoverEngine["fence"],
): port is WriteFencePort & { operation: FenceOperationPort } {
	if (
		!port ||
		!("operation" in port) ||
		!("heldToken" in port) ||
		!(port.heldToken instanceof Function)
	)
		return false;
	const operation = port.operation;
	return (
		!!operation &&
		isJsonObject(operation) &&
		"claim" in operation &&
		operation.claim instanceof Function &&
		"inspect" in operation &&
		operation.inspect instanceof Function &&
		"complete" in operation &&
		operation.complete instanceof Function
	);
}

function address({ yard, provider, accountId, resourceId }: HandoverEndpoint) {
	return Object.freeze({ yard, provider, accountId, resourceId });
}

function admission(input: CampDataHandoverInput) {
	const pattern = getPattern(input.pattern ?? "snapshot-and-tail");
	if (
		input.pauseAfter !== undefined &&
		!pattern.phases.slice(1).includes(input.pauseAfter)
	)
		throw new Error(
			"Camp pause phase is unavailable for this handover pattern",
		);
	const { expectedGeneration, receiverKeyId } = input;
	if (
		!Number.isSafeInteger(expectedGeneration) ||
		expectedGeneration < 0 ||
		expectedGeneration >= Number.MAX_SAFE_INTEGER ||
		!isJsonString(receiverKeyId) ||
		!receiverKeyId ||
		receiverKeyId.trim() !== receiverKeyId ||
		receiverKeyId.length > 512 ||
		/\p{Cc}/u.test(receiverKeyId) ||
		!(input.acquire instanceof Function)
	)
		throw new Error(
			"Camp handover requires a generation, a trusted receiver and a Camp lock",
		);
	const material = {
		...routeScope(input),
		setId: input.setId,
		migrationId: dataHandoverId(input),
		source: address(input.source),
		target: address(input.target),
		expectedGeneration,
		receiverKeyId,
	};
	return Object.freeze({ ...material, requestDigest: digestOf(material) });
}

function guardedJournal(
	journal: DataMigrationJournal,
	authorize: () => Promise<void>,
): DataMigrationJournal {
	return {
		async load(id) {
			await authorize();
			return journal.load(id);
		},
		async append(id, fact, expectedCount) {
			await authorize();
			await journal.append(id, fact, expectedCount);
		},
	};
}

async function assertSettled(
	journal: DataMigrationJournal,
	active: Readonly<{
		migrationId: string;
		direction?: "to-source" | "to-target";
	}>,
) {
	const { migrationId, direction } = active;
	if (!/^trail_[a-f0-9]{64}$/u.test(migrationId) || !direction)
		throw new Error("Previous Camp handover is unsettled");
	const facts = await journal.load(migrationId);
	const terminal = facts.at(-1);
	if (
		facts[0]?.type !== "migration.Planned" ||
		facts.some((fact) => fact.data.migrationId !== migrationId) ||
		(direction === "to-target"
			? terminal?.type !== "migration.Completed"
			: terminal?.type !== "migration.RolledBack" ||
				terminal.data.lossless !== true)
	)
		throw new Error("Previous Camp handover is unsettled");
}

export async function executeCampDataHandover(
	options: CampDataHandoverInput,
): Promise<DataHandoverResult> {
	const input = Object.freeze({
		...options,
		schema: structuredClone(options.schema),
		scope: Object.freeze({ ...options.scope }),
		source: Object.freeze({ ...options.source }),
		target: Object.freeze({ ...options.target }),
	});
	const request = admission(input);
	const {
		expectedGeneration,
		receiverKeyId,
		requestDigest,
		migrationId,
		source,
		target,
	} = request;
	const { scope } = input;
	const fence = input.source.engine.fence;
	if (
		input.source.engine === input.target.engine ||
		!nativeFence(fence) ||
		[input.source.engine, input.target.engine].some(
			(engine) =>
				!["store", "entry-point"].includes(
					engine.declaration.fenceEnforcement,
				) ||
				!engine.verify ||
				!engine.fence ||
				!engine.apply,
		) ||
		!input.source.engine.snapshot ||
		!input.source.engine.retire ||
		(input.pattern !== "offline-copy" && !input.source.engine.capture) ||
		!input.target.engine.capture
	)
		throw new Error(
			"Camp handover requires native fence operations and lossless rollback ports",
		);
	const operation = fence.operation;
	const lock = await input.acquire(request);
	try {
		if (
			!(lock.verify instanceof Function) ||
			!(lock.observeSource instanceof Function) ||
			!(lock.signReceipt instanceof Function) ||
			!(lock.release instanceof Function)
		)
			throw new Error(
				"Camp handover provider did not supply its lock and receiver",
			);
		let phase: HandoverPhase = "plan";
		const authorize = async () => {
			await input.revalidate(phase);
			const proof = await lock.verify();
			if (
				proof.locked !== true ||
				proof.funded !== true ||
				proof.requestDigest !== requestDigest ||
				input.source.engine.fence !== fence ||
				fence.operation !== operation
			)
				throw new Error(
					"Camp operation lock or funding no longer covers this handover",
				);
		};
		const journal = guardedJournal(input.journal, authorize);
		const guarded = {
			...input,
			journal,
			async revalidate(next: HandoverPhase) {
				phase = next;
				await authorize();
			},
		};
		const inspection = await inspectDataHandover(guarded);
		if (inspection.migrationId !== migrationId)
			throw new Error("Camp migration identity changed");
		const router = createDurableHandoverRouter({
			journal,
			scope: routeScope(input),
			async verifyNativeFence({
				generation,
				head,
				direction,
				fenceToken,
				committed,
			}) {
				const routeDigest = digestOf({
					requestDigest,
					generation,
					head,
					direction,
				});
				const operationId = `handover:${routeDigest}`;
				const expected = Object.freeze({
					scope,
					operationId,
					routeDigest,
					receiverKeyId,
					fenceTokenDigest: fenceTokenDigest(fenceToken),
				});
				await authorize();
				if ((await fence.heldToken(scope)) !== fenceToken)
					throw new Error("Native fence changed before cutover");
				await authorize();
				const prior = await operation.inspect(scope, operationId);
				if (prior && !isDeepStrictEqual(prior.claim, expected))
					throw new Error("Foreign native fence claim");
				if (prior?.status === "completed") {
					if (!committed) throw new Error("Missing committed Camp route");
					return;
				}
				if (committed && !prior)
					throw new Error(
						"Missing native fence claim for the committed Camp route",
					);
				await authorize();
				const claim = await operation.claim({
					scope,
					operationId,
					receiverKeyId,
					routeDigest,
					fenceToken,
				});
				if (!isDeepStrictEqual(claim, expected))
					throw new Error(
						"Native fence claim does not match the approved route",
					);
				return async () => {
					const body = {
						...expected,
						contract: "hobo.fence-operation-receipt/v1" as const,
						outcome: "committed" as const,
					};
					const signature = await lock.signReceipt(
						canonicalFenceOperationReceipt(body),
					);
					await authorize();
					await operation.complete({ ...body, signature });
					await authorize();
					const result = await operation.inspect(scope, operationId);
					if (
						result?.status !== "completed" ||
						!isDeepStrictEqual(result.claim, expected)
					)
						throw new Error("Native receiver did not confirm completion");
				};
			},
		});
		const current = await router.current();
		if (!current || current.generation === expectedGeneration) {
			if (
				(current?.generation ?? 0) !== expectedGeneration ||
				inspection.status !== "new" ||
				(current && !isDeepStrictEqual(current.current, source))
			)
				throw new Error(
					"Camp authority differs from approved source generation",
				);
			if (current?.active) await assertSettled(journal, current.active);
			await authorize();
			if (!isDeepStrictEqual(await lock.observeSource(), source))
				throw new Error("Live Camp source differs from approved authority");
			if (!current) await router.initialize(source, authorize);
		}
		const flipAuthority = await router.begin({
			migrationId,
			source,
			target,
			expectedGeneration,
			authorize,
		});
		if (input.pauseAfter !== undefined && inspection.status !== "new") {
			const facts = await journal.load(migrationId);
			const index = facts.findIndex(
				(fact) =>
					fact.type === "migration.PhaseApplied" &&
					fact.data.phase === input.pauseAfter,
			);
			if (index >= 0) {
				if (
					facts.slice(index + 1).some((fact) => fact.type !== "migration.Held")
				)
					throw new Error(
						"Camp handover has progressed beyond its requested pause",
					);
				phase = input.pauseAfter;
				await authorize();
				return Object.freeze({ migrationId, status: "held", phase, facts });
			}
		}
		const result = await executeDataHandover({ ...guarded, flipAuthority });
		await authorize();
		return result;
	} finally {
		await lock.release();
	}
}
