import { generateKeySync } from "node:crypto";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ApplicationStackHost,
	assessHost,
	createApplicationStack,
	type DomainObservation,
	HostController,
	inspectLocalHost,
	openPrivateDatabase,
	openReleaseStation,
	planCompose,
} from "@hobo-labs/platform-sdk/operators";
import {
	createNodeSqliteDriver,
	installNodeSqlite,
	SqliteJournal,
	withSqliteLease,
} from "@hobo-labs/platform-sdk/storage/sqlite";
import { expect, it, type TestContext } from "vitest";

type Offer = ReturnType<
	ApplicationStackHost["authority"]["registry"]["definitions"]
>[number];
const authority: ApplicationStackHost["authority"] = {
	scope: { tenant: "lab", project: "desk", environment: "staging" },
	placement: { region: "eu" },
	registry: {
		catalogHash: "sha256:local",
		providers: () => ["self"],
		definitions: () =>
			["web", "database", "worker", "volume"].map(
				(port): Offer => ({
					id: `lab-${port}`,
					port,
					providerId: "self",
					features: [],
					regions: ["eu"],
					specificity: 1,
					priority: 1,
					cost: {
						sku: "lab",
						unit: "hour",
						marginalPrice: "0",
						pricingStatus: "verified-zero",
					},
					satisfies: (request) =>
						request.port === port ? { kind: "full" } : { kind: "none" },
				}),
			),
	},
	roleFor: (_, image) =>
		image.startsWith("web@")
			? "web"
			: image.startsWith("sql@")
				? "database"
				: "worker",
	acceptsVolume: (_, provider, region) =>
		provider === "self" && region === "eu",
};
function source(revision = "a") {
	return JSON.stringify({
		services: {
			app: {
				image: `web@sha256:${revision.repeat(64)}`,
				ports: ["8080:80"],
				depends_on: ["db"],
			},
			queue: { image: `worker@sha256:${"c".repeat(64)}`, depends_on: ["db"] },
			db: { image: `sql@sha256:${"d".repeat(64)}`, volumes: ["files:/data"] },
		},
		volumes: { files: {} },
	});
}

function fixture({ onTestFinished }: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "stack-"));
	const provider = installNodeSqlite();
	const key = generateKeySync("aes", { length: 256 });
	const flags = {
		healthy: true,
		allow: true,
		restore: true,
		bind: true,
		dropDns: false,
		dropEvent: false,
		prepared: 0,
		dns: 0,
		snapshots: 0,
		bindings: 0,
		now: Date.parse("2026-06-10T12:00:00Z"),
	};
	const clock = { now: () => new Date(flags.now).toISOString() };
	const observation = {
		record: null,
		ownership: "vacant",
		revision: "empty",
		certificate: "valid",
		httpsHealthy: true,
		challengeMatched: true,
		routeRevision: "one",
	} satisfies DomainObservation;
	let observed: DomainObservation = observation;
	let close = () => {};
	onTestFinished(() => {
		close();
		rmSync(root, { force: true, recursive: true });
	});
	function open(
		generation = "one",
		text = source(),
		predecessor?: ApplicationStackHost["predecessor"],
	) {
		close();
		const db = provider.open(join(root, "app.sqlite"));
		const journal = new SqliteJournal(
			createNodeSqliteDriver({ path: join(root, "events.sqlite") }),
			{ clock },
		);
		close = () => {
			db.close();
			journal.close();
		};
		const plan = planCompose(text, authority);
		const host: ApplicationStackHost = {
			db,
			clock,
			actor: { kind: "user", id: "operator" },
			journal,
			authority,
			generation,
			source: text,
			...(predecessor ? { predecessor } : undefined),
			store: {
				read: (id, seq) => journal.read(id, seq),
				async append(id, events, opts) {
					if (
						flags.dropEvent &&
						events.some((event) => event.type === "deployment.Deployed")
					)
						throw new Error("Event store offline");
					return journal.append(id, events, opts);
				},
			},
			authorize: async () => flags.allow,
			resources: {
				prepare(resource) {
					flags.prepared++;
					if (resource.name === "store_files") {
						db.exec(
							"CREATE TABLE attachments(id TEXT PRIMARY KEY);INSERT INTO attachments VALUES('logo')",
						);
					}
					return true;
				},
				probe: () => flags.healthy,
				discard: () => true,
			},
			database: {
				profile: "binding.sqlite-private/v1",
				allowPrivate: (deployment, database, consumer) =>
					deployment === plan.deploymentId &&
					database === "db" &&
					["queue", "app"].includes(consumer),
				authenticate: () => ({
					deployment: plan.deploymentId,
					consumer: "app",
				}),
				canManage: () => true,
				canTransfer: () => true,
			},
			bind(consumer, reference) {
				flags.bindings++;
				if (consumer === "app") {
					const session = manager().session(reference);
					if (!session.read("order")) session.write("order", "accepted");
					return session.read("order") === "accepted";
				}
				return flags.bind;
			},
			domain: {
				host: "desk.example.org",
				fallback: "old.example.org",
				desired: { target: "station.example.org", ttlSeconds: 45 },
				proof: "owner-proof",
				challengeExpiresMs: flags.now + 600000,
			},
			dns: {
				observe: async () => observed,
				async replaceOwned(change) {
					flags.dns++;
					expect(change.revision).toBe(observed.revision);
					observed = {
						...observed,
						record: change.after,
						revision: "written",
						ownership: "owned",
					};
					if (flags.dropDns) throw new Error("provider token leaked");
					return observed;
				},
			},
			schedule: {
				keyRef: "owner://backup-v1",
				intervalMs: 1000,
				retain: 2,
				rpoMs: 2000,
				rtoMs: 100,
				startsAt: Date.parse("2026-06-10T12:00:00Z"),
				vault: join(root, "archive"),
				scratch: join(root, "scratch"),
			},
			backup: {
				resolve: async () => key,
				lease: withSqliteLease,
				async verify(target) {
					const copy = provider.open(join(target, "app.sqlite"), {
						readOnly: true,
					});
					try {
						return (
							flags.restore &&
							copy.prepare("SELECT id FROM attachments").get()?.id === "logo"
						);
					} finally {
						copy.close();
					}
				},
			},
			async capture() {
				flags.snapshots++;
				const copy = join(root, "capture.sqlite");
				await provider.backup(db, copy);
				return [{ path: "app.sqlite", bytes: readFileSync(copy) }];
			},
		};
		function manager() {
			return openPrivateDatabase(db, plan, "db", host.database);
		}
		return {
			host,
			manager,
			stack: createApplicationStack(host),
			route: () => openReleaseStation(db, plan, host.resources).route(8080),
		};
	}
	return {
		open,
		flags,
		update: (changes: Partial<DomainObservation>) => {
			observed = { ...observed, ...changes };
		},
	};
}

it("publishes a probed web route with secretless consumers, sealed storage and restart-safe receipts", async (ctx) => {
	const { open, flags, update } = fixture(ctx);
	const first = open();
	const review = await first.stack.review();
	expect(review).toMatchObject({
		service: "app",
		port: 8080,
		database: "db",
		hold: null,
	});
	expect(review.volumes).toHaveLength(1);
	expect(await first.stack.status()).toMatchObject({
		active: false,
		receipt: null,
	});
	expect(
		first.host.db
			.prepare("SELECT name FROM sqlite_master WHERE type='table'")
			.all(),
	).toEqual([]);
	const receipt = await first.stack.apply(review.digest);
	expect(first.route()).toEqual({
		attempt: receipt.attempt,
		service: "app",
		target: 80,
	});
	expect(receipt).toMatchObject({
		url: "https://desk.example.org",
		certificate: "valid",
		dnsRevision: "written",
		target: "station.example.org",
		ttlSeconds: 45,
		recovery: { rpoMet: true, rtoMet: true },
	});
	const grant = first.manager().current()?.generation;
	expect(grant).toBeTruthy();
	expect(JSON.stringify([review, receipt])).not.toMatch(
		/owner-proof|owner:\/\/|sqlite|accepted/,
	);
	const restarted = open();
	expect(await restarted.stack.apply(review.digest)).toEqual(receipt);
	expect(restarted.manager().current()?.generation).toEqual(grant);
	expect(flags).toMatchObject({
		dns: 1,
		snapshots: 1,
		bindings: 2,
		prepared: 4,
	});
	flags.now += 1000;
	const point = await restarted.stack.backup(review.digest);
	expect(point.point).toBe(flags.now);
	expect(await restarted.stack.drill(review.digest)).toEqual(point);
	expect(flags.snapshots).toBe(2);
	expect(readdirSync(restarted.host.schedule.scratch)).toEqual([]);
	const files = readdirSync(restarted.host.schedule.vault).filter((name) =>
		name.endsWith(".hbk"),
	);
	expect(files).toHaveLength(2);
	for (const name of files) {
		const path = join(restarted.host.schedule.vault, name);
		expect(readFileSync(path).includes("accepted")).toBe(false);
		writeFileSync(path, "corrupt");
	}
	await expect(restarted.stack.drill(review.digest)).rejects.toThrow(
		"Application stack",
	);
	flags.healthy = false;
	expect((await restarted.stack.status()).active).toBe(false);
	flags.healthy = true;
	update({ certificate: "renewal-failed" });
	expect((await restarted.stack.status()).active).toBe(false);
});

it("refuses stale reviews, DNS drift and denied owners without writes", async (ctx) => {
	const { open, flags, update } = fixture(ctx);
	const { host, stack } = open();
	const { digest } = await stack.review();
	await expect(stack.apply("stale")).rejects.toThrow("Application stack");
	await expect(
		createApplicationStack({
			...host,
			schedule: { ...host.schedule, retain: 1 },
		}).apply(digest),
	).rejects.toThrow();
	update({ revision: "changed" });
	await expect(stack.apply(digest)).rejects.toThrow();
	update({ ownership: "foreign" });
	const foreign = await stack.review();
	expect(foreign.hold).toContain("occupied");
	await expect(stack.apply(foreign.digest)).rejects.toThrow();
	flags.allow = false;
	await expect(stack.status()).rejects.toThrow();
	expect(flags).toMatchObject({
		dns: 0,
		snapshots: 0,
		bindings: 0,
		prepared: 0,
	});
});

it("resumes an ambiguous DNS write and lost acknowledgement without repeating either mutation", async (ctx) => {
	const { open, flags, update } = fixture(ctx);
	const { stack } = open();
	const { digest } = await stack.review();
	flags.dropDns = true;
	await expect(stack.apply(digest)).rejects.toThrow(
		/^Application stack unavailable/,
	);
	flags.dropDns = false;
	update({ certificate: "pending" });
	const waiting = open();
	await expect(waiting.stack.apply(digest)).rejects.toThrow();
	expect(waiting.route()).toBeNull();
	expect(waiting.manager().current()).toBeNull();
	update({ certificate: "valid" });
	flags.dropEvent = true;
	await expect(waiting.stack.apply(digest)).rejects.toThrow();
	expect(waiting.route()?.service).toBe("app");
	expect((await waiting.stack.status()).active).toBe(false);
	flags.dropEvent = false;
	const resumed = open();
	expect(await resumed.stack.apply(digest)).toMatchObject({ digest });
	expect(flags).toMatchObject({
		dns: 1,
		snapshots: 1,
		bindings: 2,
		prepared: 4,
	});
});

it("holds failed restores, gates concurrent writers and rolls back an unhealthy handoff", async (ctx) => {
	const { open, flags, update } = fixture(ctx);
	const old = open();
	const review = await old.stack.review();
	flags.restore = false;
	await expect(old.stack.apply(review.digest)).rejects.toThrow();
	expect(old.route()).toBeNull();
	expect(flags.dns).toBe(0);
	flags.restore = true;
	const results = await Promise.allSettled([
		old.stack.apply(review.digest),
		old.stack.apply(review.digest),
	]);
	expect(results.some((result) => result.status === "fulfilled")).toBe(true);
	expect(flags).toMatchObject({ dns: 1, bindings: 2, prepared: 4 });
	const prior = old.route();
	const grant = old.manager().current()?.generation;
	if (!prior || !grant) throw new Error("Missing publication");
	update({ routeRevision: "two" });
	const next = open("two", source("b"), {
		attempt: prior.attempt,
		planHash: review.planHash,
		grant,
	});
	const { digest } = await next.stack.review();
	flags.bind = false;
	await expect(next.stack.apply(digest)).rejects.toThrow();
	expect(next.route()).toEqual(prior);
	flags.bind = true;
	const receipt = await next.stack.apply(digest);
	expect(next.route()?.attempt).toEqual(receipt.attempt);
	expect(next.manager().current()?.generation).not.toBe(grant);
	expect(flags.prepared).toBe(7);
	expect(flags.dns).toBe(1);
});

it("keeps approved recovery available through an ingress outage and rejects a withdrawn grant", async (ctx) => {
	const { open, flags } = fixture(ctx);
	const { stack, host, manager } = open();
	const { digest } = await stack.review();
	await stack.apply(digest);
	const offline = createApplicationStack({
		...host,
		dns: {
			...host.dns,
			async observe() {
				throw new Error("offline");
			},
		},
	});
	await expect(offline.status()).rejects.toThrow("Application stack");
	flags.now += 1000;
	const point = await offline.backup(digest);
	expect(await offline.drill(digest)).toEqual(point);
	const grant = manager().current()?.generation;
	if (!grant) throw new Error("Missing grant");
	manager().disconnect(grant);
	await expect(offline.backup(digest)).rejects.toThrow();
	await expect(offline.drill(digest)).rejects.toThrow();
});

it("prevents exposure if authority lapses during backup or after a DNS write", async (ctx) => {
	const { open, flags } = fixture(ctx);
	const { host, route } = open();
	const stack = createApplicationStack({
		...host,
		backup: {
			...host.backup,
			async verify(target) {
				const valid = await host.backup.verify(target);
				flags.allow = false;
				return valid;
			},
		},
	});
	const { digest } = await stack.review();
	await expect(stack.apply(digest)).rejects.toThrow();
	expect(flags.dns).toBe(0);
	expect(route()).toBeNull();
	flags.allow = true;
	const delayed = createApplicationStack({
		...host,
		dns: {
			...host.dns,
			async replaceOwned(change) {
				const receipt = await host.dns.replaceOwned(change);
				flags.now += 610000;
				return receipt;
			},
		},
	});
	await expect(delayed.apply(digest)).rejects.toThrow();
	expect(flags.dns).toBe(1);
	expect(route()).toBeNull();
});

it("uses the operator SDK to approve and revoke an existing host without changing its workload", ({
	onTestFinished,
}) => {
	const root = mkdtempSync(join(tmpdir(), "operator-host-"));
	onTestFinished(() => rmSync(root, { force: true, recursive: true }));
	const application = join(root, "app");
	writeFileSync(application, "healthy");
	const sample = inspectLocalHost(root, false);
	expect(assessHost(sample, sample).status).toBe("ready");
	expect(readdirSync(root)).toEqual(["app"]);
	const db = installNodeSqlite().open(":memory:");
	onTestFinished(() => db.close());
	const owner = { tenant: "lab", host: "node", principal: "operator" };
	let approved = "";
	const controller = new HostController(
		db,
		(scope, decision) =>
			scope.tenant === owner.tenant &&
			scope.host === owner.host &&
			scope.principal === owner.principal &&
			decision.digest === approved,
	);
	const review = controller.review(owner, "enroll", sample, sample);
	expect(review).toMatchObject({ transport: "outbound-only", scope: owner });
	expect(() => controller.change(owner, review, sample, sample)).toThrow(
		/approval/,
	);
	approved = review.digest;
	const lease = controller.change(owner, review, sample, sample);
	if (!lease) throw new Error("missing lease");
	controller.heartbeat(owner, lease);
	expect(controller.status(owner).automation).toBe("available");
	const revoke = controller.review(owner, "revoke", sample);
	approved = revoke.digest;
	controller.change(owner, revoke, sample);
	expect(() => controller.heartbeat(owner, lease)).toThrow(/Stale/);
	expect(controller.status(owner)).toMatchObject({
		state: "revoked",
		automation: "unavailable",
	});
	expect(readFileSync(application, "utf8")).toBe("healthy");
});
