import { CliError } from "@hobo/cli-shell/errors";
import { collectStream } from "@hobo/control-plane";
import type { EventInput } from "@hobo/core";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import * as fc from "fast-check";
import {
	createYardClient,
	type YardDeployment,
	type YardRuntime,
} from "../src/index.js";
import {
	createFakeDelivery,
	fakeFreightManifestCodec,
} from "./cd-delivery-fakes.js";
import {
	hostingFixture,
	manifest,
	session,
} from "./support/hosting-fixture.js";

const law =
	"Hosting retains its reservation across deployment authority changes";
const phases = [
	"requested",
	"admitted",
	"reservation only",
	"fresh",
	"ordinary request",
	"unrelated event",
	"unrelated deployment",
	"invalid request",
	"missing config",
] as const;
const authorities = ["cloud", "cd"] as const;
const history = fc.record({
	kind: fc.constantFrom(...authorities),
	phase: fc.constantFrom(...phases),
	supervisor: fc.boolean(),
	amount: fc.integer({ min: 1, max: 99 }),
	retries: fc.integer({ min: 1, max: 3 }),
});
type History = typeof history extends fc.Arbitrary<infer H> ? H : never;
const histories = {
	arbitrary: history,
	fixedSeeds: [7141],
	runs: 15,
	bases: 1,
	states: ["recorded funding"],
	constructed: authorities.flatMap((kind) =>
		phases.map((phase) => ({
			name: `${kind} after ${phase}`,
			enters: phase === "admitted" ? ["recorded funding"] : [],
			build: () => ({
				kind,
				phase,
				supervisor: kind === "cd",
				amount: 37,
				retries: 2,
			}),
		})),
	),
};

function held(phase: string): boolean {
	return ["admitted", "requested", "reservation only"].includes(phase);
}

async function prepare(
	fixture: ReturnType<typeof hostingFixture>,
	scenario: History,
) {
	const { phase } = scenario;
	const streamId = "deployment:project";
	const append = (event: EventInput) =>
		fixture.store.append(streamId, [event], {
			tenant: session.tenant,
			actor: session.principal,
			expectedSeq: 0,
			fenceToken: 1n,
		});
	if (phase === "fresh") return;
	if (phase === "invalid request" || phase === "missing config") {
		await append({
			type: "deployment.Requested",
			data: phase === "invalid request" ? "invalid" : {},
		});
		return;
	}
	if (phase === "ordinary request" || phase === "unrelated event") {
		await append(
			phase === "ordinary request"
				? {
						type: "deployment.Requested",
						data: { deploymentId: "project", config: {} },
					}
				: {
						type: "resource.Planning",
						data: {
							deploymentId: "project",
							resourceId: "other",
							config: { budgetId: "hosting" },
						},
					},
		);
		return;
	}
	const deploymentId = phase === "unrelated deployment" ? "another" : "project";
	const runtime = fixture.runtime;
	if (phase === "requested") {
		const store = {
			...fixture.store,
			append: (async (id, events, options) => {
				if (events.some((event) => event.type === "hosting.BudgetReserved"))
					throw new Error("interrupted after the financial commit");
				return fixture.store.append(id, events, options);
			}) satisfies typeof fixture.store.append,
		};
		try {
			await createYardClient({ ...runtime, store }).up(manifest, {
				deploymentId,
				session,
			});
			throw new Error("gateway failed to exercise the interruption");
		} catch (error) {
			if (
				!(
					error instanceof Error &&
					error.message === "interrupted after the financial commit"
				)
			)
				throw error;
		}
		return;
	}
	const admitted = await createYardClient(runtime).up(manifest, {
		deploymentId,
		session,
	});
	if (admitted.status !== "waiting")
		throw new Error("fixture admission failed");
}

oracleProperty({
	id: "yard-hosting-custody",
	owns: ["src/hosting-custody.ts#hasHostingCustody"],
	law: {
		statement:
			"A durable budgeted request and its reserved funds stay with the hosting supervisor across retries, authority changes and teardown. History from another deployment or ordinary events leaves the selected deployment authority in control.",
		authority:
			"packages/cli/README.md, Yard deployment; packages/cloud/src/gateway/gateway.ts records the budgeted request before reserving and publishing the plan.",
		limits:
			"Temporary SQLite event and financial journals. Provider ports record effects; both cloud and CD use the public YardClient. A reservation-only journal isolates the recovery fact.",
	},
	histories,
	label: (h) =>
		`${h.kind} ${h.phase}, supervisor ${h.supervisor}, ${h.retries} retries`,
	model(h) {
		const ownsFunds = held(h.phase);
		const amount =
			ownsFunds || h.phase === "unrelated deployment" ? h.amount : 0;
		const malformed =
			h.phase === "invalid request" || h.phase === "missing config";
		return {
			amount,
			nativeStatus: amount > 0 ? "held" : null,
			errors: malformed
				? Array.from({ length: h.retries + 1 }, () => ({
						name: "CliError",
						code: "HOBO_HOSTING_EVIDENCE_INVALID",
						message:
							"The deployment journal is missing its original hosting configuration.",
						actionable: true,
					}))
				: [],
			journalUnchanged: ownsFunds || malformed ? true : null,
			refused: ownsFunds ? h.retries : 0,
			teardowns: ownsFunds && h.supervisor ? 1 : 0,
			unfundedEffects: ownsFunds || malformed ? false : null,
		};
	},
	async driver(h, observe) {
		const fx = hostingFixture(h.amount);
		const recovery =
			h.phase === "reservation only" ? hostingFixture() : undefined;
		try {
			await prepare(fx, h);
			const store = recovery?.store ?? fx.store;
			if (recovery) {
				const saved = (
					await collectStream(fx.store, "deployment:project")
				).find((event) => event.type === "hosting.BudgetReserved");
				if (!saved) throw new Error("fixture reservation missing");
				await store.append(
					saved.streamId,
					[{ type: saved.type, data: saved.data }],
					{
						tenant: saved.tenant,
						actor: saved.actor,
						expectedSeq: 0,
						fenceToken: 1n,
					},
				);
			}
			const {
				hostingBudgetRequired: _required,
				defaultHostingBudgetId: _budget,
				hostingExecution,
				...runtime
			} = fx.runtime;
			const fake = createFakeDelivery({
				store,
				registry: runtime.registry,
				orchestrator: { ...runtime, store },
				tenant: session.tenant,
			});
			const deployment: YardDeployment =
				h.kind === "cd"
					? {
							kind: "cd",
							cd: fake.cd,
							freightManifest: fakeFreightManifestCodec,
						}
					: { kind: "cloud" };
			const selected = { ...runtime, store, deployment };
			const switched: YardRuntime =
				h.supervisor && hostingExecution
					? { ...selected, hostingExecution }
					: selected;
			let refused = 0;
			const errors: {
				name: string;
				code: string | null;
				message: string;
				actionable: boolean;
			}[] = [];
			function recordError(error: Error) {
				errors.push({
					name: error.name,
					code: error instanceof CliError ? error.code : null,
					message: error.message,
					actionable: error instanceof CliError && error.remediation.length > 0,
				});
			}
			const journalBefore = await collectStream(store, "deployment:project");
			const options = { deploymentId: "project", session };
			const before = fx.counts();
			for (let retry = 0; retry < h.retries; retry++) {
				if (h.phase === "ordinary request") break;
				const result = await createYardClient(switched)
					.up(manifest, options)
					.catch(recordError);
				if (
					result?.status === "rejected" &&
					result.remediations.some(
						(row) => row.code === "budget.authority-required",
					)
				)
					refused++;
			}
			await createYardClient(switched)
				.down(manifest, options)
				.catch(recordError);
			const after = fx.counts();
			const nativeId =
				h.phase === "unrelated deployment" ? "another" : "project";
			const reservation = fx.ledger.lookup(`hosting:tenant:${nativeId}`);
			const protectedHistory =
				held(h.phase) ||
				h.phase === "invalid request" ||
				h.phase === "missing config";
			const journalAfter = await collectStream(store, "deployment:project");
			observe("custody", {
				amount: fx.ledger.read(new Date(1000).toISOString()).reservedMicros,
				nativeStatus: reservation?.status ?? null,
				errors,
				journalUnchanged: protectedHistory
					? journalBefore.length === journalAfter.length &&
						journalBefore.every(
							(row, index) => row.id === journalAfter[index]?.id,
						)
					: null,
				refused,
				teardowns: after.teardowns - before.teardowns,
				unfundedEffects: protectedHistory
					? Boolean(
							fake.calls.length ||
								after.directWrites !== before.directWrites ||
								after.reservations !== before.reservations ||
								after.supervised !== before.supervised,
						)
					: null,
			});
		} finally {
			recovery?.close();
			fx.close();
		}
	},
	reached: (h) => (h.phase === "admitted" ? ["recorded funding"] : []),
	check: (_h, trace, expected) =>
		differs("custody", law, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "repeat a reserved deployment through another provider",
			law,
			history: { constructed: "cd after admitted" },
			corrupt: (trace) =>
				trace.map((row) => ({
					...row,
					value: { refused: 0, unfundedEffects: true },
				})),
		},
	],
});
