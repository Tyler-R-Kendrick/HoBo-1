import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { type CdContext, ReleaseMemberRecordSchema } from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import {
	evaluateReleaseHealth,
	REQUEST_CANARY_DEFAULTS,
	type ReleaseHealthObservation,
} from "@hobo/cd-core/verification";
import { kubeImageRealizer } from "@hobo/cd-kube-fleet";
import {
	createManualClock,
	createRuntimeLocalEventStore,
} from "@hobo/runtime-local";
import type { HttpTransport } from "@hobo-labs/core";
import { describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import {
	dispatchHostedCommand,
	type HostedBinding,
	type HostedStep,
} from "../src/cd-release-host-adapters.js";
import { hostedConfigurationDigest } from "../src/cd-release-hosts.js";
import { createDurableHostingMutationJournal } from "../src/hosting-mutation-journal.js";
import { createDurableHostingMutationScope } from "../src/hosting-mutation-scope.js";
import { parseJsonValue } from "../src/json.js";
import {
	cases,
	routes,
	selection,
	zip,
} from "./support/release-host-fixtures.js";

const hash = (text: string) => sha256Digest(Buffer.from(text));
const now = Date.parse("2026-11-12T00:00:00Z");
const ctx: CdContext = {
	tenant: "north",
	principal: { kind: "service", id: "reviewed-canary" },
	now: () => now,
};
const reply = <T extends object>(value: T) => ({
	status: 200,
	headers: {},
	body: JSON.stringify(value),
});
const aliasRequest = z.object({
	RevisionId: z.string(),
	FunctionVersion: z.string(),
	RoutingConfig: z.object({
		AdditionalVersionWeights: z.record(z.string(), z.number()),
	}),
});
const workerRequest = z.object({
	annotations: z.object({ "workers/message": z.string() }),
	versions: z.array(
		z.object({ version_id: z.string(), percentage: z.number() }),
	),
});
const stableZip = Buffer.concat([zip, Buffer.from([101, 44, 82])]);
const stableImageHash = hash("previous");
const stableURI = `123456789012.dkr.ecr.us-east-1.amazonaws.com/shop@${stableImageHash}`;
const lambdaFunction = z
	.object({
		Configuration: z.looseObject({ CodeSha256: z.string() }),
		Code: z.object({ ImageUri: z.string(), ResolvedImageUri: z.string() }),
	})
	.loose();
const uuid = (index: number) =>
	`00000000-1111-2222-3333-${String(index).padStart(12, "0")}`;
const weighted = [cases[2], cases[3], cases[4]] as const;
type Weighted = (typeof weighted)[number];
function traffic(item: Weighted) {
	const fixtures = routes(item);
	const worker = item.route === "cloudflare";
	const previous = worker ? uuid(1) : "7";
	const candidate = worker ? uuid(2) : "8";
	const effects: string[] = [];
	const state = {
		revision: worker ? uuid(30) : "a1",
		percent: 0,
		marker: "",
		lost: false,
		offline: false,
		missing: false,
	};
	const transport: HttpTransport = async (request) => {
		if (state.offline) throw new Error("connection interrupted");
		const url = new URL(request.url);
		if (
			state.missing &&
			(url.pathname.endsWith(candidate) ||
				url.searchParams.get("Qualifier") === candidate)
		)
			return { status: 404, headers: {}, body: "{}" };
		if (worker && url.pathname.endsWith("/deployments")) {
			if (request.method === "POST") {
				const body = workerRequest.parse(parseJsonValue(request.body ?? ""));
				state.marker = body.annotations["workers/message"];
				state.percent =
					body.versions.find((r) => r.version_id === candidate)?.percentage ??
					0;
				expect(body.versions.reduce((a, b) => a + b.percentage, 0)).toBe(100);
				effects.push(request.method);
				state.revision = uuid(30 + effects.length);
				if (state.lost) {
					state.offline = true;
					throw new Error("lost acceptance");
				}
				return reply({
					success: true,
					errors: [],
					messages: [],
					result: { id: state.revision },
				});
			}
			return reply({
				success: true,
				errors: [],
				messages: [],
				result: {
					deployments: [
						{
							id: state.revision,
							strategy: "percentage",
							created_on: "2026-01-01T00:00:00Z",
							annotations: { "workers/message": state.marker },
							versions: [
								{ version_id: previous, percentage: 100 - state.percent },
								{ version_id: candidate, percentage: state.percent },
							].filter((v) => v.percentage > 0),
						},
					],
				},
			});
		}
		if (!worker && url.pathname.endsWith("/aliases/live")) {
			if (request.method === "PUT") {
				const body = aliasRequest.parse(parseJsonValue(request.body ?? ""));
				expect(body.RevisionId).toBe(state.revision);
				state.percent =
					body.FunctionVersion === candidate
						? 100
						: Math.round(
								(body.RoutingConfig.AdditionalVersionWeights[candidate] ?? 0) *
									100,
							);
				effects.push(request.method);
				state.revision = `a${String(effects.length + 1)}`;
				if (state.lost) {
					state.offline = true;
					throw new Error("lost acceptance");
				}
			}
			return reply({
				AliasArn: "arn:aws:lambda:us-east-1:123456789012:function:shop:live",
				Name: "live",
				RevisionId: state.revision,
				FunctionVersion: state.percent === 100 ? candidate : previous,
				RoutingConfig: {
					AdditionalVersionWeights:
						state.percent > 0 && state.percent < 100
							? { [candidate]: state.percent / 100 }
							: {},
				},
			});
		}
		if (request.method !== "GET") throw new Error("unexpected mutation");
		const result = await fixtures.http(request);
		if (!worker && url.searchParams.get("Qualifier") === previous) {
			const parsed = lambdaFunction.parse(parseJsonValue(result.body));
			parsed.Configuration.CodeSha256 = Buffer.from(
				sha256Digest(stableZip).slice(7),
				"hex",
			).toString("base64");
			parsed.Code = { ImageUri: stableURI, ResolvedImageUri: stableURI };
			return reply(parsed);
		}
		return result;
	};
	function probe(sequence: number, route: "live" | "control") {
		const version =
			route === "control"
				? previous
				: (sequence * 37) % 100 < state.percent
					? candidate
					: previous;
		return { version, revision: state.revision };
	}
	return { state, previous, candidate, effects, transport, probe };
}
function verdict(
	live: ReturnType<typeof traffic>,
	requested: number,
	bad = false,
) {
	const { candidate, previous } = live;
	const subject = {
		tenant: ctx.tenant,
		targetId: "test",
		stepId: "canary",
		source: "fixture-labeled-probe",
		revision: candidate,
	};
	const target = {
		...subject,
		startedAt: now - 660000,
		policy: { ...REQUEST_CANARY_DEFAULTS, stableRevision: previous },
	};
	const samples: ReleaseHealthObservation[] = [];
	for (let i = 0; i <= 10; i++) {
		const windowStart = target.startedAt + i * 60000;
		const windowEnd = windowStart + 60000;
		let total = 0;
		let stable = 0;
		let errors = 0;
		for (let n = 0; n < 2000; n++) {
			const { version: label } = live.probe(n, "live");
			if (label === candidate) {
				total++;
				if (bad && i === 10 && total % 50 === 0) errors++;
			} else stable++;
		}
		expect(total / 20).toBe(requested);
		if (requested === 100) {
			for (let probe = 0; probe < 100; probe++)
				if (live.probe(probe, "control").version === previous) stable++;
		}
		samples.push({
			...subject,
			windowStart,
			windowEnd,
			observedAt: windowEnd,
			unit: "requests",
			evidence: "serving",
			numerator: errors,
			denominator: total,
			baseline: {
				revision: previous,
				windowStart,
				windowEnd,
				numerator: 0,
				denominator: stable,
			},
		});
	}
	expect(
		evaluateReleaseHealth(
			target,
			samples.map(({ baseline, ...s }) => s),
			ctx,
		).action,
	).toBe("hold");
	expect(
		evaluateReleaseHealth(target, samples, { ...ctx, now: () => now + 90001 })
			.action,
	).not.toBe("advance");
	return evaluateReleaseHealth(target, samples, ctx);
}
describe("weighted provider acceptance and independent request evidence on isolated fixtures", () => {
	it.each(weighted)(
		"$route holds stale traffic, recovers an interrupted response and halts on a two percent regression",
		async (item) => {
			const root = await mkdtemp(join(tmpdir(), "service-rollout-"));
			const open = () =>
				createRuntimeLocalEventStore({
					dataDir: root,
					clock: createManualClock(new Date(now).toISOString()),
				});
			let store = open();
			onTestFinished(async () => {
				await store.close();
				await rm(root, { recursive: true, force: true });
			});
			const live = traffic(item);
			const { state, previous, candidate, effects, transport } = live;
			const config = selection(item.route);
			if (config.provider !== "cloudflare" && config.provider !== "aws-lambda")
				throw new Error("missing provider");
			const send = (
				percent: number,
				revision = state.revision,
				observe = false,
				foreign = false,
			) => {
				const restoring = percent === 0;
				const version = restoring ? previous : candidate;
				const bytes = restoring ? stableZip : zip;
				const binding: HostedBinding =
					config.provider === "cloudflare"
						? config
						: {
								...config,
								version,
								artifact:
									config.artifact.kind === "zip"
										? { ...config.artifact, digest: sha256Digest(bytes) }
										: restoring
											? {
													kind: "image",
													digest: stableImageHash,
													imageUri: stableURI,
												}
											: foreign
												? {
														...config.artifact,
														imageUri: config.artifact.imageUri.replace(
															"us-east-1",
															"us-west-2",
														),
													}
												: config.artifact,
							};
				const { target, memberKey } = binding;
				const step: HostedStep = {
					target,
					memberKey,
					targetId: hash(target.resourceId),
					stepId: "canary",
					operation: restoring ? "restore" : "shift",
					exposure: { unit: "requests", percent: restoring ? 100 : percent },
					assurance:
						item.route === "cloudflare"
							? "provider-revision"
							: "identical-bytes",
					approvalScope: "release.production",
					recovery: "restore",
					mediaType: "application/octet-stream",
					runtime: "linux",
					predecessorId: restoring ? candidate : previous,
					stateVersion: revision,
					dependencyIds: [],
					costMinor: 50,
					configDigest: hostedConfigurationDigest(binding),
					secretVersionDigests: [hash("owner")],
					evidenceDigests: [hash("evidence")],
					policyVersion: hash("policy"),
					compatibilityDigest: hash("compatibility"),
					capabilityRevision: "1",
				};
				const member = create(ReleaseMemberRecordSchema, {
					key: memberKey,
					type: item.type,
					os: "linux",
					arch: "arm64",
					entry: item.route === "zip" ? "app.zip" : "",
					subject:
						binding.provider === "cloudflare"
							? {
									case: "revision",
									value: {
										provider: "cloudflare",
										account: target.account,
										project: target.project,
										id: version,
									},
								}
							: { case: "content", value: binding.artifact.digest },
				});
				const scope = {
					store,
					tenantId: ctx.tenant,
					actor: ctx.principal,
					fenceToken: 1n,
					nowMs: ctx.now,
				};
				return dispatchHostedCommand(
					{
						step,
						binding,
						member,
						operationId: hash(`${revision}-${percent}`),
						observe,
						...(item.route === "zip"
							? {
									application: {
										spec: {
											schemaVersion: "hobo.application/v1",
											bindle: "shop",
											version: "2.4.0",
											kind: "lambda",
											entry: "app.zip",
											files: ["app.zip"],
											platform: "linux",
											arch: "arm64",
										},
										files: new Map([["app.zip", bytes]]),
										entry: bytes,
									},
								}
							: undefined),
					},
					{
						http: transport,
						fetchImpl: fetch,
						async authorized() {
							return true;
						},
						credentials: {
							async resolve(ref, tenant) {
								if (ref !== "owner://RELEASE" || tenant !== "cd-realize:west")
									throw new Error("wrong scope");
								return {
									token: "scoped-token",
									accessKeyId: "AKIAEXAMPLEKEYID12345",
									secretAccessKey: "test-material",
								};
							},
						},
						mutationJournal: createDurableHostingMutationJournal(scope),
						mutationScope: createDurableHostingMutationScope(scope),
					},
					ctx,
				);
			};
			await expect(
				send(5, item.route === "cloudflare" ? uuid(29) : "a0"),
			).rejects.toThrow();
			if (item.route === "image")
				await expect(send(5, state.revision, false, true)).rejects.toThrow();
			state.missing = true;
			await expect(send(5)).rejects.toThrow();
			state.missing = false;
			expect(effects).toHaveLength(0);
			for (const percent of [5, 25, 100]) {
				const version = state.revision;
				if (percent === 25) {
					state.lost = true;
					await expect(send(percent)).rejects.toThrow();
					await store.close();
					store = open();
					state.lost = false;
					state.offline = false;
				}
				const receipt = await send(percent, version, percent === 25);
				expect(receipt.observedVersion).toBe(candidate);
				expect(receipt.remoteReceipt).toBe(state.revision);
				expect(verdict(live, percent)).toMatchObject({
					action: "advance",
					healthyForMs: 600000,
				});
			}
			expect((await send(0)).observedVersion).toBe(previous);
			expect(state.percent).toBe(0);
			expect(
				Array.from(
					{ length: 200 },
					(_, n) => live.probe(n, "live").version,
				).every((v) => v === previous),
			).toBe(true);
			expect(effects).toHaveLength(4);
			for (const percent of [5, 25]) {
				await send(percent);
				const decision = verdict(live, percent, percent === 25);
				expect(decision.action).toBe(percent === 25 ? "halt" : "advance");
			}
			expect((await send(0)).observedVersion).toBe(previous);
			expect(state.percent).toBe(0);
			expect(
				Array.from(
					{ length: 200 },
					(_, n) => live.probe(n, "live").version,
				).every((v) => v === previous),
			).toBe(true);
			expect(effects).toHaveLength(7);
		},
	);
	it("refuses a GitOps-owned patch and checks running image identities before accepting recovery", async () => {
		const binding = selection("cluster");
		if (binding.provider !== "kubernetes") throw new Error("missing cluster");
		const { change } = binding;
		const fixtures = routes(cases[5]);
		const state = {
			managed: true,
			image: change.previousImage,
			revision: 10,
			wrong: false,
		};
		const adapter = kubeImageRealizer({
			tenant: ctx.tenant,
			authorize: async () => true,
			profiles: {
				async access() {
					return {
						server: change.server,
						headers: { authorization: "fixture-session" },
					};
				},
			},
			async http(request) {
				const path = new URL(request.url).pathname;
				if (path.endsWith("/kube-system")) return fixtures.http(request);
				if (path.endsWith("/replicasets"))
					return reply({
						kind: "ReplicaSetList",
						items: [
							{
								kind: "ReplicaSet",
								metadata: {
									namespace: change.namespace,
									uid: "rs",
									ownerReferences: [
										{ controller: true, kind: "Deployment", uid: change.uid },
									],
								},
							},
						],
					});
				const container = { name: change.container, image: state.image };
				if (path.endsWith("/pods"))
					return reply({
						kind: "PodList",
						items: [
							{
								kind: "Pod",
								metadata: {
									namespace: change.namespace,
									uid: "pod",
									ownerReferences: [
										{ controller: true, kind: "ReplicaSet", uid: "rs" },
									],
								},
								spec: { containers: [container] },
								status: {
									phase: "Running",
									conditions: [{ type: "Ready", status: "True" }],
									containerStatuses: [
										{
											name: container.name,
											ready: true,
											imageID: state.wrong ? change.previousImage : state.image,
										},
									],
								},
							},
						],
					});
				if (request.method === "PATCH") {
					const patch = z
						.array(
							z.object({ op: z.string(), path: z.string(), value: z.string() }),
						)
						.parse(parseJsonValue(request.body ?? ""));
					const replace = patch.find(
						(r) => r.op === "replace" && r.path.endsWith("/image"),
					);
					if (!replace) throw new Error("missing image");
					state.image = replace.value;
					state.revision++;
				}
				return reply({
					kind: "Deployment",
					apiVersion: "apps/v1",
					metadata: {
						name: change.name,
						namespace: change.namespace,
						uid: change.uid,
						resourceVersion: String(state.revision),
						generation: state.revision,
						managedFields: state.managed
							? [{ manager: "argocd-controller" }]
							: [],
					},
					spec: {
						replicas: 1,
						template: {
							spec: {
								containers: [{ ...container, image: state.image }],
								nodeSelector: {
									"kubernetes.io/os": "linux",
									"kubernetes.io/arch": "arm64",
								},
							},
						},
					},
					status: {
						observedGeneration: state.revision,
						replicas: 1,
						readyReplicas: 1,
						updatedReplicas: 1,
						availableReplicas: 1,
					},
				});
			},
		});
		expect(await adapter.apply(change, ctx)).toMatchObject({
			state: "handoff",
			owner: "argocd",
		});
		expect(state.revision).toBe(10);
		state.managed = false;
		expect(await adapter.apply(change, ctx)).toMatchObject({
			state: "accepted",
		});
		state.wrong = true;
		expect(await adapter.observe(change, ctx)).toMatchObject({ ready: false });
		state.wrong = false;
		expect(await adapter.observe(change, ctx)).toMatchObject({
			state: "available",
			generation: 11,
			weightedTraffic: false,
		});
		expect(await adapter.restore(change, "11", ctx)).toMatchObject({
			state: "accepted",
		});
		expect(
			await adapter.observe(
				{ ...change, image: change.previousImage, previousImage: change.image },
				ctx,
			),
		).toMatchObject({
			state: "available",
			generation: 12,
			image: change.previousImage,
		});
	});
});
