import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { create, toJsonString } from "@bufbuild/protobuf";
import {
	ArtifactKind,
	ArtifactRefSchema,
	CD_DEFAULTS,
	FreightOrigin,
	ReleaseRecordSchema,
} from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { canonicalJson } from "@hobo/cd-core/boundary";
import { projectReleaseUpgrade } from "@hobo/cd-core/compose";
import {
	parseRelease,
	ReleaseBindingRecordSchema,
	releaseId,
} from "@hobo/cd-core/freight";
import {
	fileIndexDigest,
	normalizeApplicationRelease,
} from "@hobo/cd-core/ingest";
import { planIdentity } from "@hobo/cd-core/promotion";
import { beforeEach, expect, it, type TestContext } from "vitest";
import type { ManagedRelease } from "../src/_generated/cue/controller/types.js";
import { openProductionController } from "../src/cd-production-controller.js";
import {
	type ApplicationSources,
	stageReleaseApplication,
} from "../src/cd-release-sources.js";
import { type CdRuntime, openCdRuntime } from "../src/cd-runtime.js";
import { campIdOf } from "../src/cd-topology.js";
import {
	netlifySite,
	releaseGates,
	reviewedRead,
	reviewedWorker,
} from "./support/cd-controller-review.js";
import { configuration } from "./support/cd-production-controller.js";

const app = "shop";
const tenant = "local";
const station = "team";
const hash = (s: string) => sha256Digest(Buffer.from(s));

function member(key: string, version: string) {
	const files = new Map([["index.html", Buffer.from(version)]]);
	const evidence = Buffer.from(`source ${version}`);
	const content = fileIndexDigest(files);
	return {
		key,
		version,
		files,
		evidence,
		proof: sha256Digest(evidence),
		content,
		freightId: "",
		descriptor: {
			key,
			version,
			os: "portable",
			arch: "universal",
			type: "static",
			entry: "index.html",
			content,
		},
	};
}

function releaseFixture() {
	const first = member("mobile", "1.0.1");
	const second = member("web", "2.0.2");
	const members = [first, second];
	const parsed = parseRelease(
		JSON.stringify({
			app,
			v: 1,
			version: "9.0.0",
			members: members.map((v) => v.descriptor),
		}),
	);
	if (!parsed.ok) throw new Error(JSON.stringify(parsed.reasons));
	const release = parsed.value;
	const id = releaseId(release);
	const origin = hash("local repository");
	const sources: ApplicationSources = {
		policy: {
			version: hash("v1"),
			required: "producer-verified",
			repository: "https://github.com/acme/shop",
			workflow: ".github/workflows/release.yml",
			ref: "refs/tags/v1",
			issuer: "https://token.actions.githubusercontent.com",
			builderId: "runner",
			signerIdentity: "release",
			maxAgeMs: 300000,
			clockSkewMs: 0,
		},
		authorize: async () => false,
		allowsOrigin: () => false,
		select: async () => undefined,
		verifyReleaseSelection: async (input) =>
			releaseId(input.release) === id &&
			members.every((v) =>
				input.bindings.some(
					(b) => b.key === v.key && b.evidenceRefs.includes(v.proof),
				),
			),
		retention: {
			residency: "west",
			async receipt(subject, key) {
				const v = members.find((m) => m.key === key);
				if (v && subject === id)
					return {
						destination: "stage",
						source: {
							origin,
							evidence: [v.proof],
							artifact: create(ArtifactRefSchema, {
								name: key,
								kind: ArtifactKind.PACKAGE,
								digest: v.content,
							}),
						},
					};
			},
			async authorize(scope) {
				const v = members.find((m) => m.freightId === scope.freightId);
				if (v && scope.releaseId === id && scope.origin === origin)
					return {
						mode: "mirror",
						origin,
						digest: v.content,
						signerEvidence: [v.proof],
						copyAllowed: true,
						residency: "west",
						dependencies: [],
					};
			},
		},
	};
	async function record({ cd, ctx }: CdRuntime) {
		const bindings = [];
		for (const v of members) {
			const prepared = await normalizeApplicationRelease(
				{
					release,
					memberKey: v.key,
					payload: { kind: "directory", files: v.files },
				},
				{ tenant, artifacts: cd.artifacts },
				ctx,
			);
			if (!prepared.ok) throw new Error(JSON.stringify(prepared.reasons));
			await cd.artifacts.put(
				v.evidence,
				{
					name: "evidence",
					kind: ArtifactKind.PACKAGE,
					mediaType: "text/plain",
				},
				ctx,
			);
			const { manifest, freightId } = prepared.value;
			v.freightId = freightId;
			const freight = await cd.freight.record(
				{ manifest, origin: FreightOrigin.SOURCE_DISCOVERY },
				ctx,
			);
			if (!freight.ok) throw new Error(JSON.stringify(freight.reasons));
			bindings.push(
				create(ReleaseBindingRecordSchema, {
					key: v.key,
					freightId,
					evidenceRefs: [v.proof],
				}),
			);
		}
		const accepted = await cd.releases.record(
			{ release, bindings, selection: { kind: "manifest", ref: origin } },
			ctx,
		);
		if (!accepted.ok) throw new Error(JSON.stringify(accepted.reasons));
	}
	return { id, release, sources, members, record, first, second };
}

async function prepareGraph(context: TestContext) {
	const home = await mkdtemp(join(tmpdir(), "review-graph-"));
	context.onTestFinished(() => rm(home, { recursive: true, force: true }));
	const topologyPath = join(home, "release-yard.mjs");
	const topology = await readFile(
		new URL("./support/cd-production-yard.mjs", import.meta.url),
		"utf8",
	);
	await writeFile(topologyPath, topology, { mode: 0o600 });
	await symlink(
		fileURLToPath(new URL("../node_modules", import.meta.url)),
		join(home, "node_modules"),
		"dir",
	);
	const { id, release, sources, members, record, first, second } =
		releaseFixture();
	let clock = Date.UTC(2026, 10, 1);
	const options = {
		home,
		cwd: home,
		env: { HOBO_STATION: station },
		simulate: false,
		now: () => clock,
		applicationSources: sources,
	};
	const opened = await openCdRuntime(options);
	if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
	let runtime = opened.value;
	context.onTestFinished(() => runtime.close());
	await record(runtime);
	const source = campIdOf("north", "staging");
	const live = campIdOf("south", "production");
	const grants = JSON.stringify(
		[
			["north", "jade", source, first.freightId],
			["south", "oak", live, second.freightId],
		].map(([yard, provider, camp, freight]) => ({
			tenant,
			camp,
			bindle: app,
			allowed: [freight],
			delivery: {
				type: "yard",
				yard,
				junction: "shop-link",
				station,
				products: [
					{ resource: "application", productId: `${provider}.web/v1` },
				],
			},
		})),
	);
	await writeFile(join(home, "release-yard-grants.json"), grants, {
		mode: 0o600,
	});
	function yard(v: typeof first, name: string, campId: string): ManagedRelease {
		return {
			...configuration(id, v.proof, clock),
			stepId: name,
			memberKey: v.key,
			predecessorId: "none",
			revision: v.version,
			credentialRef: `owner://YARD_${name}`,
			target: {
				app,
				campId,
				account: station,
				project: "shop-link",
				provider: "yard",
				resourceId: name,
				environment: campId === live ? "production" : "candidate",
			},
			selectionJson: JSON.stringify({
				kind: "static",
				topologyDigest: hash(topology),
				grantsDigest: hash(grants),
				requireProbe: campId === live,
			}),
		};
	}
	const north = yard(first, "north", source);
	const south = yard(second, "south", live);
	const site = netlifySite(second.files);
	const hosted = configuration(id, second.proof, clock);
	const steps = [north, south, hosted];
	for (const [i, row] of steps.entries()) {
		row.ceilingMinor = 24;
		row.expiresAt = clock + 3 * CD_DEFAULTS.verificationWindowMs;
		row.quote.expiresAt = row.expiresAt;
		const prior = steps[i - 1];
		if (prior) {
			row.dependsOn = [prior.stepId];
			for (const dep of row.dependencies) dep.dependency = prior.stepId;
		}
	}
	const credentials = {
		async resolve(ref: string) {
			if (ref === hosted.credentialRef) return { token: "scoped" };
			if (ref === "owner://HOBO_CD_RELEASE_CONTROLLER")
				return { token: JSON.stringify({ tenant, v: 1, steps }) };
			if (ref !== "owner://HOBO_CD_OPERATOR_HOST")
				throw new Error("Unexpected credential");
			const grants = [
				["author", "proposal-agent"],
				["approver", "approver"],
				["executor", "executor"],
			].map(([actor, role]) => ({
				actor,
				role,
				apps: [app],
				sessionDigest: hash(String(actor)),
				issuedAt: clock,
				expiresAt: clock + 90000,
			}));
			return {
				token: JSON.stringify({
					tenant,
					v: 1,
					audience: "cd-operator",
					origin: "https://acme.example",
					grants,
				}),
			};
		},
	};
	async function restart() {
		const controller = await openProductionController(
			home,
			tenant,
			credentials,
		);
		if (
			!controller?.runtime.yardEnrollment ||
			!controller.runtime.hostedRelease
		)
			throw new Error("Missing peer");
		await runtime.close();
		const opened = await openCdRuntime({
			...options,
			...controller.runtime,
			credentials,
			hostedRelease: {
				...controller.runtime.hostedRelease,
				fetchImpl: site.fetchImpl,
			},
		});
		if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
		runtime = opened.value;
		const bound = controller.bind(runtime);
		const actions = await reviewedWorker(runtime, bound, id);
		const { writes } =
			await controller.runtime.yardEnrollment.importModule(topologyPath);
		if (!Array.isArray(writes)) throw new Error("Missing writes");
		return {
			controller,
			writes,
			...actions,
		};
	}
	const readOperation = (id?: string) =>
		reviewedRead(runtime, { operationId: id });
	const start = await restart();
	const { base, targetId, service, command, controller, writes } = start;
	const proposal = await service.dispatch(
		{
			...base,
			verb: "propose",
			idempotencyKey: "proposal",
			expectedVersion: 0,
			params: { targetId },
		},
		{ ...runtime.ctx, principal: { kind: "user", id: "author" } },
	);
	expect(proposal.reason).toBe("ACCEPTED");
	expect((await command("approve", "review", "approver")).reason).toBe(
		"ACCEPTED",
	);
	const projection = await projectReleaseUpgrade({
		tenant,
		store: runtime.store,
		async resolve(freight) {
			const v = members.find((r) => r.freightId === freight.freightId);
			if (v)
				return {
					release: toJsonString(ReleaseRecordSchema, release),
					memberKey: v.key,
					evidenceDigest: v.proof,
				};
		},
		async verifyNormalized(r, k) {
			return (await stageReleaseApplication(runtime, releaseId(r), k)).ok;
		},
	});
	if (!projection.ok) throw new Error(JSON.stringify(projection.reasons));
	const { camps, freight, holds } = projection.value;
	const enable = releaseGates(
		runtime,
		controller.cutover,
		planIdentity({ camps, freight, holds }),
	);
	for (const row of steps)
		await enable(
			row,
			hash(`hobo.target.v1\n${canonicalJson({ ...row.target })}`),
		);
	const submit = await command("execute", "stage", "executor");
	expect(submit.reason).toBe("ACCEPTED");
	expect(new Set(submit.evidenceRefs.slice(1, 4)).size).toBe(3);
	expect(submit.operationId).toBe(submit.evidenceRefs[1]);
	expect(writes).toHaveLength(0);
	expect(site.posts).toBe(0);
	const accepted = await restart();
	for (const operationId of submit.evidenceRefs.slice(1, 4)) {
		expect(await readOperation(operationId)).toMatchObject({
			operationId,
			state: "running",
			stateVersion: 1,
			desired: [{ operationId, rolloutStatus: "PENDING" }],
			reasons: [],
		});
	}
	expect(await accepted.command("execute", "stage", "executor")).toEqual(
		submit,
	);
	expect(writes).toHaveLength(0);
	await accepted.tick();
	expect(await readOperation(submit.operationId)).toMatchObject({
		state: "accepted",
		stateVersion: 3,
		evidenceDigest: expect.any(String),
		desired: [{ rolloutStatus: "PENDING" }],
	});
	expect(writes).toMatchObject([
		{ physicalId: "north-web", freight: first.freightId },
	]);
	expect(site.posts).toBe(0);
	clock += CD_DEFAULTS.verificationWindowMs;
	return {
		restart,
		readOperation,
		start,
		submit,
		writes,
		site,
		second,
		south,
		soak() {
			clock += CD_DEFAULTS.verificationWindowMs;
			return clock;
		},
	};
}

let graph: Awaited<ReturnType<typeof prepareGraph>>;
beforeEach(async (context) => {
	graph = await prepareGraph(context);
}, 90000);
let resumed: Awaited<ReturnType<typeof graph.restart>>;
beforeEach(async function resumeAndAdvanceSouth() {
	const { restart, start, submit, writes, site, second } = graph;
	resumed = await restart();
	expect(resumed.planDigest).toBe(start.planDigest);
	expect(await resumed.command("execute", "stage", "executor")).toEqual(submit);
	await resumed.tick();
	expect(await graph.readOperation(submit.operationId)).toMatchObject({
		state: "accepted",
		reasons: [],
		desired: [{ rolloutStatus: "READY" }],
	});
	expect(writes).toMatchObject([
		{},
		{ physicalId: "south-web", freight: second.freightId },
	]);
	expect(site.posts).toBe(0);
}, 90000);
it("advances two versioned Yard members and a hosted step after verified dependencies across restarts", async () => {
	const { submit, writes, site, south, soak } = graph;
	const clock = soak();
	await resumed.tick();
	expect(site.posts).toBe(0);
	const operationId = submit.evidenceRefs[2];
	if (!operationId) throw new Error("Missing Yard operation");
	south.history = [clock - 60000, clock].map((observedAt) => ({
		operationId,
		evidenceDigest: hash(String(observedAt)),
		revision: south.revision,
		observedAt,
		windowStart: observedAt - 1,
		windowEnd: observedAt,
		numerator: 4,
		denominator: 4,
	}));
	await resumed.tick();
	expect(writes).toHaveLength(2);
	expect(site.posts).toBe(1);
}, 90000);
