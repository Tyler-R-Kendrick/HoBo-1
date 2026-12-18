import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { camp } from "@hobo/camps";
import {
	type CampId,
	CD_DEFAULTS,
	type CdAuthorizer,
	type CdContext,
	DeltaRecordSchema,
	FreightRecordSchema,
	PromotionState,
	ReconcileObservationRecordSchema,
	ReconcileStatus,
	SetRecordSchema,
} from "@hobo/cd-core";
import { createArtifactStore, sha256Digest } from "@hobo/cd-core/artifacts";
import {
	MIGRATION_LABEL,
	sealResolved,
	TRAILS_REASON,
} from "@hobo/cd-core/promotion";
import { asCamp } from "@hobo/cd-core/rollout";
import { createResolvedDeploymentSet } from "@hobo/control-plane";
import {
	CUSTODY_ROLES,
	createEventStoreMigrationJournal,
	encodeRecordKey,
	evaluateCustodyPath,
	parseCanonicalRecord,
	parseCustodyPath,
	parseDatasetSchema,
	scopeOf,
	upsertMutation,
} from "@hobo/data-core";
import { createSqliteEngine } from "@hobo/data-sqlite";
import { junction as linkYards } from "@hobo/junctions";
import { yardBindingRowKey } from "@hobo/manifest-bindings";
import {
	createManualClock,
	createRuntimeLocalEventStore,
} from "@hobo/runtime-local";
import { MIGRATION_EVENTS, readCampDataAuthority } from "@hobo/trails";
import { defineStation, registerProviderYard } from "@hobo/yards";
import { yard } from "@hobo/yards/catalog";
import { expect, it, onTestFinished, vi } from "vitest";
import { packageApplication, readApplication } from "../src/cd-application.js";
import type { ModuleImporter } from "../src/cd-delivery-module.js";
import { runCdDeploySubcommand } from "../src/cd-deploy.js";
import { openCdRuntime } from "../src/cd-runtime.js";
import type {
	YardDelivery,
	YardObservation,
	YardRelease,
} from "../src/cd-yard-contract.js";
import {
	type YardMigration,
	yardMigrationPin,
	yardMigrationStatus,
	yardMigrations,
	yardTrails,
} from "../src/cd-yard-migration.js";
import { yardDeliveryStatus } from "../src/cd-yard-status.js";
import type { YardTraffic } from "../src/cd-yard-traffic.js";

const tenant = "acme";
const station = "hq";
const junction = "corp";
const productId = "vendor.web/v1";
const bindle = "web";
const sourceCampId = asCamp("north/staging");
const campId = asCamp("south/live");
const sourceSetId = "source-set";
const id = "orders-move";
const now = "2026-11-10T00:00:00.000Z";
const ctx: CdContext = {
	tenant,
	principal: { kind: "service", id: "operator" },
	now: () => Date.parse(now),
};
const freightId = sha256Digest(Buffer.from("immutable"));
const freight = create(FreightRecordSchema, {
	freightId,
	manifest: { bindle, labels: { [MIGRATION_LABEL]: id } },
});
const schema = parseDatasetSchema({
	name: "orders",
	keyFields: ["id"],
	fields: [{ name: "id", type: "string", nullable: false }],
});
const scope = scopeOf(schema.name, tenant);
const custody = parseCustodyPath({
	points: CUSTODY_ROLES.map((role) => ({
		id: role,
		role,
		region: "eu-west-1",
		protections: [],
		...(["source", "target", "event-log", "target-event-log"].includes(role)
			? undefined
			: { retainUntil: "2026-11-17T00:00:00.000Z" }),
	})),
});

function provider(name: string, env: string) {
	const address = {
		provider: "vendor",
		yard: name,
		accountId: "owner",
		resourceId: `${name}-db`,
	};
	const registered = registerProviderYard(
		yard(name, {
			provider: address.provider,
			camps: [camp(env)],
			bindings: [
				{
					profile: "data/v1",
					productId: "vendor.data/v1",
					properties: {
						accountId: address.accountId,
						resourceId: address.resourceId,
					},
				},
				{ profile: "runtime.web/v1", productId },
			],
		}),
		{
			providers() {
				throw new Error("Must not create a provider session");
			},
			mappings: {
				data: {
					build() {
						throw new Error("Must not build.");
					},
				},
			},
		},
	);
	const binding = registered.bindings.find(
		(row) => row.productId === "vendor.data/v1",
	);
	if (!binding) throw new Error("Missing test binding.");
	return { registered, address, bindingKey: yardBindingRowKey(binding) };
}
const north = provider("north", "staging");
const south = provider("south", "live");

function routesFor(move: YardMigration, traffic?: YardTraffic) {
	const migrations = yardMigrations.parse([move]);
	const members = [north.registered, south.registered];
	const route = { members, junction, migrations, deliveries: [] };
	return new Map([
		[sourceCampId, { ...route, yard: north.registered }],
		[campId, { ...route, yard: south.registered, traffic }],
	]);
}
async function setup(routed = false) {
	const dir = await mkdtemp(join(tmpdir(), "cd-yard-move-"));
	const store = createRuntimeLocalEventStore({
		dataDir: join(dir, "journal"),
		clock: createManualClock(now),
	});
	const journal = createEventStoreMigrationJournal(store, {
		tenant,
		actor: ctx.principal,
	});
	const keys = generateKeyPairSync("ed25519");
	const receiverKeyId = "station-receiver";
	const source = createSqliteEngine({
		path: join(dir, "source.sqlite"),
		clock: () => now,
		operationReceivers: new Map([[receiverKeyId, keys.publicKey]]),
	});
	const target = createSqliteEngine({
		path: join(dir, "target.sqlite"),
		clock: () => now,
	});
	onTestFinished(async () => {
		await source.close();
		await target.close();
		await store.close();
		await rm(dir, { force: true, recursive: true });
	});
	await source.datasets.ensureDataset(schema);
	const record = parseCanonicalRecord(schema, { id: "first" });
	await source.records.write({
		dataset: schema.name,
		mutations: [
			upsertMutation(tenant, encodeRecordKey(schema, record), record),
		],
	});
	type Control = {
		serving: boolean;
		funded: boolean;
		decision: "hold" | "rollback" | "finalize";
		active: boolean;
		stale: boolean;
		deny: boolean;
	};
	const control: Control = {
		serving: false,
		funded: true,
		decision: "hold",
		active: false,
		stale: false,
		deny: false,
	};
	const acquire = vi.fn<YardMigration["acquire"]>(async (request) => ({
		async verify() {
			return {
				locked: true,
				funded: control.funded,
				requestDigest: request.requestDigest,
			};
		},
		async observeSource() {
			return north.address;
		},
		async signReceipt(payload) {
			return sign(null, Buffer.from(payload), keys.privateKey).toString(
				"base64url",
			);
		},
		async release() {},
	}));
	const move: YardMigration = {
		id,
		tenant,
		station,
		junction,
		bindle,
		campId,
		sourceCampId,
		schema,
		journal,
		expectedGeneration: 0,
		receiverKeyId,
		source: { ...north.address, bindingKey: north.bindingKey, engine: source },
		target: { ...south.address, bindingKey: south.bindingKey, engine: target },
		acquire,
		revalidate: () => {},
		policy: () =>
			evaluateCustodyPath({
				path: custody,
				policy: { classification: "public" },
				now,
			}),
		soakDecision: () => control.decision,
	};
	const traffic: YardTraffic | undefined = routed
		? {
				yard: south.registered,
				id: "station-web",
				provider: "simple",
				resource: "web",
				offerings: ["lb.weighted"],
				async routing() {
					throw new Error("Only the Station adapter may resolve routing.");
				},
			}
		: undefined;
	const routes = routesFor(move, traffic);
	const common = { tenant, station, freight, routes };
	const input = { ...common, campId, sourceCampId, sourceSetId };
	const file = join(dir, "grants.json");
	const approvals = [
		{ camp: sourceCampId, yard: north.address.yard },
		{ camp: campId, yard: south.address.yard },
	].map((row) => ({
		tenant,
		camp: row.camp,
		bindle,
		delivery: { type: "yard", station, junction, yard: row.yard },
	}));
	const authorize = (...allowed: string[]) =>
		writeFile(
			file,
			JSON.stringify(approvals.map((grant) => ({ ...grant, allowed }))),
		);
	await authorize(freightId);
	function resolve(camp: string) {
		const origin = camp === sourceCampId;
		const pin = yardMigrationPin(
			origin ? { ...common, campId: sourceCampId } : input,
		);
		return createResolvedDeploymentSet({
			tenant,
			environment: "dev",
			campId: camp,
			plan: {
				schema: "hobo.deployment-plan/v1",
				objective: "test",
				dependencyOrder: ["web"],
				resources: [
					{
						name: "web",
						port: "compute",
						provider: "vendor",
						deps: [],
						realizationParameters: {
							...pin,
							...(origin
								? undefined
								: { yardSource: { setId: sourceSetId, camp: sourceCampId } }),
						},
					},
				],
			},
			matches: [],
			gatekeeper: {
				decision: "allow",
				gatekeeperDecisionId: "candidate",
				obligations: [],
				decidedAt: now,
			},
		});
	}
	const current = async (camp: string) =>
		camp === sourceCampId || control.active
			? create(SetRecordSchema, {
					tenant,
					campId: camp,
					freightId,
					planHash: resolve(camp).planHash,
					setId:
						camp === sourceCampId
							? control.stale
								? "stale"
								: sourceSetId
							: "active",
				})
			: undefined;
	const deps: Parameters<typeof yardTrails>[0] = {
		async serving() {
			return control.serving;
		},
		tenant,
		store,
		gate: {
			async evaluate() {
				return {
					effect: control.deny ? "deny" : "allow",
					decisionId: "gate",
					obligations: [],
					reasons: [],
				};
			},
		},
		desired: {
			current,
			async status(camp) {
				return create(ReconcileObservationRecordSchema, {
					setId: (await current(camp))?.setId ?? "",
					status: ReconcileStatus.CONVERGED,
				});
			},
			async resolved(set) {
				return sealResolved(resolve(set.campId), {
					decision: "allow",
					decisionId: "gate",
					obligations: [],
					decidedAtMs: ctx.now(),
				});
			},
		},
	};
	const resume = (migration = move) =>
		yardTrails(deps, routesFor(migration, traffic), station, file);
	const gate = (camp: string) =>
		resume().gate.evaluate(
			{
				intent: "promote",
				delta: create(DeltaRecordSchema, { campId: camp, freightId }),
				freight,
				resolved: resolve(camp),
				windows: [],
			},
			ctx,
		);
	const lookup = async (camp = campId) =>
		resume().trails.migrationFor({ campId: camp, freight });
	const run = async (phase: "expand" | "contract", migration = move) => {
		const handle = await lookup();
		if (!handle) throw new Error("Missing migration handle.");
		return resume(migration).trails.run({ ...handle, campId, phase }, ctx);
	};
	const authority = async () =>
		(await readCampDataAuthority({ ...move, scope }))?.current;
	const status = async (contracted: boolean) => {
		const set = await current(campId);
		const receipt = await lookup();
		if (!set || !receipt) throw new Error("Missing applied migration.");
		return yardMigrationStatus(
			deps,
			{ ...common, campId },
			set,
			ctx,
			file,
			receipt.migrationId,
			contracted ? receipt.migrationId : undefined,
		);
	};
	const rollback = async (destination = campId) => {
		const before = await current(destination);
		if (!before) throw new Error("Missing active release.");
		const previous = resolve(destination);
		return resume().gate.evaluate(
			{
				intent: "rollback",
				current: before,
				delta: create(DeltaRecordSchema, { campId: destination }),
				freight: create(FreightRecordSchema),
				windows: [],
				resolved: {
					...previous,
					plan: { ...previous.plan, resources: [] },
				},
			},
			ctx,
		);
	};
	return {
		dir,
		authorize,
		control,
		source,
		target,
		authority,
		acquire,
		move,
		input,
		file,
		gate,
		lookup,
		run,
		status,
		rollback,
	};
}

it("requires exact registered binding rows, Camp identities and sealed owner grants before any lock or copy", async () => {
	const { control, input, move, acquire, gate, file, run, lookup } =
		await setup();
	expect(() => yardMigrationPin({ ...input, sourceSetId: undefined })).toThrow(
		/source Set/u,
	);
	expect(() => yardMigrationPin({ ...input, tenant: "other" })).toThrow(
		/registered/u,
	);
	expect(() =>
		yardMigrationPin({
			...input,
			routes: routesFor({
				...move,
				source: { ...move.source, accountId: "foreign" },
			}),
		}),
	).toThrow(/binding/u);
	expect(() =>
		yardMigrationPin({
			...input,
			routes: routesFor({ ...move, junction: "other" }),
		}),
	).toThrow(/Junction/u);
	control.deny = true;
	expect((await gate(campId)).effect).toBe("deny");
	expect((await run("expand")).ok).toBe(false);
	control.deny = false;
	expect((await gate(sourceCampId)).effect).toBe("allow");
	expect(await lookup(sourceCampId)).toBeUndefined();
	expect((await gate(campId)).effect).toBe("allow");
	expect((await gate(campId)).effect).toBe("allow");
	expect(
		(await run("expand", { ...move, receiverKeyId: "different" })).ok,
	).toBe(false);
	control.stale = true;
	expect((await run("expand")).ok).toBe(false);
	control.stale = false;
	await writeFile(file, "[]");
	expect((await run("expand")).ok).toBe(false);
	expect(acquire).not.toHaveBeenCalled();
});

it("holds authority at source while the Station route is unverified", async () => {
	const { control, authority, gate, run, source } = await setup(true);
	expect((await gate(sourceCampId)).effect).toBe("allow");
	expect((await gate(campId)).effect).toBe("allow");
	expect((await run("expand")).ok).toBe(true);
	control.active = true;
	control.decision = "finalize";
	expect((await run("contract")).ok).toBe(false);
	expect(await authority()).toEqual(north.address);
	expect(await source.verify?.digest({ scope, buckets: 4 })).toMatchObject({
		count: 1,
	});
});

it("keeps the source copy when Station readback is lost during soak", async () => {
	const { control, authority, gate, run, source } = await setup(true);
	expect((await gate(sourceCampId)).effect).toBe("allow");
	expect((await gate(campId)).effect).toBe("allow");
	expect((await run("expand")).ok).toBe(true);
	control.active = true;
	control.serving = true;
	expect((await run("contract")).ok).toBe(false);
	expect(await authority()).toEqual(south.address);
	control.serving = false;
	control.decision = "finalize";
	expect((await run("contract")).ok).toBe(false);
	expect(await source.verify?.digest({ scope, buckets: 4 })).toMatchObject({
		count: 1,
	});
});

it.each(["finalize", "rollback"] as const)(
	"expands once and requires live authority, convergence and an explicit soak decision to %s",
	async (decision) => {
		const {
			control,
			source,
			target,
			authority,
			acquire,
			gate,
			run,
			status,
			rollback,
			authorize,
		} = await setup();
		expect((await gate(sourceCampId)).effect).toBe("allow");
		expect((await gate(campId)).effect).toBe("allow");
		control.funded = false;
		expect((await run("expand")).ok).toBe(false);
		expect(await authority()).toBeUndefined();
		expect(acquire).toHaveBeenCalledOnce();
		control.funded = true;
		expect(await run("expand")).toMatchObject({
			ok: true,
			value: { status: "held", dualWindowOpen: true },
		});
		expect(await authority()).toEqual(north.address);
		expect(await run("expand")).toMatchObject({ ok: true });
		expect(await authority()).toEqual(north.address);
		expect(await target.verify?.digest({ scope, buckets: 4 })).toMatchObject({
			count: 1,
		});
		expect((await run("contract")).ok).toBe(false);
		control.active = true;
		expect(await status(false)).toBe("pending");
		expect(await status(true)).toBe("breach");
		expect((await rollback()).effect).toBe("allow");
		await authorize();
		expect((await rollback()).effect).toBe("deny");
		await authorize(freightId);
		expect(await run("contract")).toMatchObject({
			ok: false,
			reasons: [{ code: TRAILS_REASON.held }],
		});
		expect(await authority()).toEqual(south.address);
		expect(await status(false)).toBe("pending");
		expect((await rollback()).effect).toBe("deny");
		expect((await rollback(sourceCampId)).effect).toBe("deny");
		control.decision = decision;
		expect((await run("contract")).ok).toBe(decision === "finalize");
		expect(await status(decision === "finalize")).toBe(
			decision === "finalize" ? "verified" : "breach",
		);
		if (decision === "finalize") expect((await run("contract")).ok).toBe(true);
		expect(await authority()).toEqual(
			decision === "rollback" ? north.address : south.address,
		);
		expect((await rollback()).effect).toBe(
			decision === "rollback" ? "allow" : "deny",
		);
		expect((await rollback(sourceCampId)).effect).toBe(
			decision === "rollback" ? "allow" : "deny",
		);
		expect(await source.verify?.digest({ scope, buckets: 4 })).toMatchObject({
			count: decision === "rollback" ? 1 : 0,
		});
	},
);

it("binds the migration label to retained package bytes and rejects a stripped or substituted label", async () => {
	const dir = await mkdtemp(join(tmpdir(), "cd-migration-package-"));
	const store = createRuntimeLocalEventStore({
		dataDir: join(dir, "journal"),
		clock: createManualClock(now),
	});
	onTestFinished(async () => {
		await store.close();
		await rm(dir, { force: true, recursive: true });
	});
	const artifacts = createArtifactStore(
		{ backend: "memory" },
		{ tenant, store, now: ctx.now },
	);
	const authorizer: CdAuthorizer = {
		async authorize() {
			return { ok: true, value: { decisionId: "allow", proposalOnly: false } };
		},
	};
	await writeFile(join(dir, "index.html"), "before");
	const request = {
		schemaVersion: "hobo.application/v1",
		bindle,
		version: "1.0.0",
		kind: "static",
		platform: "portable",
		arch: "universal",
		entry: "index.html",
		files: ["index.html"],
		migrationId: id,
	};
	const manifest = await packageApplication(
		request,
		join(dir, "application.json"),
		{ artifacts, authorizer },
		ctx,
	);
	expect(manifest.labels[MIGRATION_LABEL]).toBe(id);
	expect((await readApplication(manifest, artifacts)).spec.migrationId).toBe(
		id,
	);
	await expect(
		readApplication({ ...manifest, labels: {} }, artifacts),
	).rejects.toThrow(/membership/u);
	await expect(
		readApplication(
			{ ...manifest, labels: { [MIGRATION_LABEL]: "replacement" } },
			artifacts,
		),
	).rejects.toThrow(/membership/u);
});

it.each(["finalize", "rollback"] as const)(
	"promotes retained bytes through a registered Junction, then resumes SQLite %s after restarting CD",
	async (decision) => {
		const {
			control,
			source,
			target,
			authority,
			acquire,
			move,
			dir,
			file,
			authorize,
		} = await setup();
		const yards = [north.registered, south.registered];
		const writes: YardRelease[] = [];
		const observed = new Map<string, YardObservation>();
		const deliveries: YardDelivery[] = yards.map((yard) => ({
			yard,
			productId,
			mode: "prebuilt",
			kinds: ["static"],
			prepare(release) {
				const { artifactDigest } = release;
				const physicalId = `${yard.name}-site-${release.app.spec.version}`;
				return {
					observe: async () => observed.get(physicalId),
					async apply() {
						writes.push(release);
						observed.set(physicalId, {
							physicalId,
							artifactDigest,
							ready: true,
						});
						return physicalId;
					},
				};
			},
		}));
		const importModule: ModuleImporter = async () => ({
			station: defineStation(station, { yards, isolation: { tenant } }),
			junctions: [linkYards(junction, { yards })],
			deliveries,
			migrations: [move],
		});
		let time = Date.parse(now);
		const open = async () => {
			const opened = await openCdRuntime({
				env: {
					HOBO_TENANT: tenant,
					HOBO_STATION: station,
					HOBO_CD_APPLICATION_TARGETS: file,
				},
				home: dir,
				cwd: dir,
				topologyFiles: ["station.ts"],
				importModule,
				simulate: false,
				now: () => time,
			});
			if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
			return opened.value;
		};
		let runtime = await open();
		async function deliveryStatus(destination: CampId) {
			const set = await runtime.cd.desired.current(destination);
			if (!set) throw new Error("Missing desired Set.");
			return yardDeliveryStatus(
				{
					cd: runtime.cd,
					config: runtime.config,
					productionYard: { enrollment: { file }, routes: routesFor(move) },
				},
				set,
				runtime.ctx,
			);
		}
		try {
			const entry = "index.html";
			const path = join(dir, entry);
			const record = async (
				version: string,
				content: string,
				migration?: string,
			) => {
				await writeFile(path, content);
				const manifest = await packageApplication(
					{
						schemaVersion: "hobo.application/v1",
						kind: "static",
						bindle,
						entry,
						version,
						platform: "portable",
						arch: "universal",
						files: [entry],
						...(migration && { migrationId: migration }),
					},
					join(dir, "application.json"),
					runtime.cd,
					runtime.ctx,
				);
				await rm(path);
				const ingest = await runtime.cd.ingest.manifest(
					{ manifest },
					runtime.ctx,
				);
				if (!ingest.ok) throw new Error(JSON.stringify(ingest.reasons));
				return ingest.value;
			};
			const previous =
				decision === "rollback"
					? await record("1", "previous release")
					: undefined;
			const release = await record("2", "prebuilt web service", id);
			await authorize(
				release.freightId,
				...(previous ? [previous.freightId] : []),
			);
			const promote = async (
				submission: typeof release,
				destination: CampId,
				from?: CampId,
			) => {
				const { host, cd, ctx } = runtime;
				const outcome = await runCdDeploySubcommand(
					host,
					["promote", submission.alias],
					{
						camp: destination,
						format: "json",
						...(from && { "source-camp": from }),
					},
				);
				expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
				await cd.promotions.tick(ctx);
				await cd.rollouts.tick(ctx);
				const [promotion] = await cd.promotions.list({ campId: destination });
				const set = await cd.desired.current(destination);
				expect(set?.freightId, JSON.stringify(promotion?.reasons)).toBe(
					submission.freightId,
				);
				return set;
			};
			const qualify = async (destination: CampId) => {
				const { cd, ctx } = runtime;
				const report = await runtime
					.conductor([sourceCampId, campId])
					.reconcileOnce(destination, ctx);
				expect(report.status, JSON.stringify(report.reasons)).toBe(
					ReconcileStatus.CONVERGED,
				);
				await cd.inventory.tick(ctx);
				await cd.rollouts.tick(ctx);
				time += CD_DEFAULTS.verificationWindowMs;
				await cd.verification.tick(ctx);
				await cd.rollouts.tick(ctx);
				await cd.promotions.tick(ctx);
				const [promotion] = await cd.promotions.list({ campId: destination });
				expect(promotion?.state, JSON.stringify(promotion?.reasons)).toBe(
					PromotionState.PROMOTED,
				);
			};
			if (previous) {
				await promote(previous, campId);
				await qualify(campId);
			}
			const from = await promote(release, sourceCampId);
			await qualify(sourceCampId);
			expect(await deliveryStatus(sourceCampId)).toBe("verified");
			expect(acquire).not.toHaveBeenCalled();
			await promote(release, campId, sourceCampId);
			const request = acquire.mock.calls[0]?.[0];
			if (!request) throw new Error("Promotion did not expand data.");
			expect(request).toMatchObject({
				tenant,
				campId,
				setId: from?.setId,
				source: north.address,
				target: south.address,
			});
			expect(await authority()).toEqual(north.address);
			expect(await target.verify?.digest({ scope, buckets: 4 })).toMatchObject({
				count: 1,
			});
			expect(
				writes.filter((r) => r.freight === release.freightId),
			).toHaveLength(1);
			await qualify(campId);
			await runtime.cd.promotions.tick(runtime.ctx);
			expect(await deliveryStatus(campId)).toBe("pending");
			expect(await authority()).toEqual(south.address);
			expect(await source.verify?.digest({ scope, buckets: 4 })).toMatchObject({
				count: 1,
			});
			await runtime.close();
			control.decision = decision;
			runtime = await open();
			await runtime.cd.promotions.tick(runtime.ctx);
			const migrationFacts = await move.journal.load(request.migrationId);
			const observedAuthority = [];
			for await (const { event } of runtime.store.readAll({
				tenant,
				filter: { type: "cd.YardAuthorityObserved" },
			}))
				observedAuthority.push(event.data);
			expect(observedAuthority).toEqual([
				expect.objectContaining({
					camp: campId,
					freightId: release.freightId,
					state: "data.verified",
					authority: "source",
				}),
				expect.objectContaining({ state: "data.held", authority: "target" }),
				expect.objectContaining(
					previous
						? { state: "data.restored", authority: "source" }
						: { state: "data.transferred", authority: "target" },
				),
			]);
			expect(JSON.stringify(observedAuthority)).not.toMatch(
				/resourceId|accountId|receiverKeyId|endpoint/u,
			);
			const expectedDigest = sha256Digest(Buffer.from("prebuilt web service"));
			expect(
				writes
					.filter((r) => r.freight === release.freightId)
					.map((r) => [r.camp, r.artifactDigest]),
			).toEqual([
				[sourceCampId, expectedDigest],
				[campId, expectedDigest],
			]);
			expect(await deliveryStatus(campId)).toBe(
				previous ? "breach" : "verified",
			);
			if (previous) {
				expect(migrationFacts.at(-1)).toMatchObject({
					type: MIGRATION_EVENTS.RolledBack,
					data: { lossless: true },
				});
				expect(await authority()).toEqual(north.address);
				const rollback = await runCdDeploySubcommand(
					runtime.host,
					["rollback"],
					{ camp: campId, reason: "restore previous release", format: "json" },
				);
				expect(rollback.ok, JSON.stringify(rollback)).toBe(true);
				const restored = await runtime
					.conductor([campId])
					.reconcileOnce(campId, runtime.ctx);
				expect(restored.status, JSON.stringify(restored.reasons)).toBe(
					ReconcileStatus.CONVERGED,
				);
				expect(writes).toHaveLength(3);
				expect(restored.resources[0]?.physicalId).toBe(
					`${south.registered.name}-site-1`,
				);
				expect(
					await source.verify?.digest({ scope, buckets: 4 }),
				).toMatchObject({ count: 1 });
			} else {
				expect(migrationFacts.at(-1)?.type).toBe(MIGRATION_EVENTS.Completed);
				expect(
					await source.verify?.digest({ scope, buckets: 4 }),
				).toMatchObject({ count: 0 });
			}
		} finally {
			await runtime.close();
		}
	},
);
