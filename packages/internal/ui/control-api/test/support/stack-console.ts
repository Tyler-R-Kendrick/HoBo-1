import { generateKeySync } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type ApplicationStackHost,
	type DomainObservation,
	openPrivateDatabase,
	planCompose,
	policyPack,
	resourceCommands,
} from "@hobo-labs/platform-sdk/operators";
import {
	createNodeSqliteDriver,
	installNodeSqlite,
	SqliteJournal,
	withSqliteLease,
} from "@hobo-labs/platform-sdk/storage/sqlite";
import type { OperationsMount } from "../../src/index.js";

type Offer = ReturnType<
	ApplicationStackHost["authority"]["registry"]["definitions"]
>[number];
export function stackConsole(home: string) {
	const authority: ApplicationStackHost["authority"] = {
		scope: { tenant: "lab", project: "desk", environment: "staging" },
		placement: { region: "eu" },
		registry: {
			catalogHash: "sha256:desk",
			providers: () => ["self"],
			definitions: () =>
				["web", "database", "volume"].map(
					(port): Offer => ({
						id: `lab-${port}`,
						port,
						providerId: "self",
						regions: ["eu"],
						features: [],
						priority: 1,
						specificity: 1,
						cost: {
							sku: "local",
							unit: "hour",
							marginalPrice: "0",
							pricingStatus: "verified-zero",
						},
						satisfies: (request) =>
							request.port === port ? { kind: "full" } : { kind: "none" },
					}),
				),
		},
		roleFor: (_, image) => (image.startsWith("web@") ? "web" : "database"),
		acceptsVolume: (_, provider, region) =>
			provider === "self" && region === "eu",
	};
	const source = JSON.stringify({
		services: {
			app: {
				image: `web@sha256:${"a".repeat(64)}`,
				ports: ["8080:80"],
				depends_on: ["db"],
			},
			db: { image: `sql@sha256:${"b".repeat(64)}`, volumes: ["files:/data"] },
		},
		volumes: { files: {} },
	});
	const plan = planCompose(source, authority);
	const actor = { kind: "user", id: "owner" } as const;
	const provider = installNodeSqlite();
	const db = provider.open(join(home, "station.sqlite"));
	const journal = new SqliteJournal(
		createNodeSqliteDriver({ path: join(home, "journal.sqlite") }),
	);
	const key = generateKeySync("aes", { length: 256 });
	const flags = {
		scope: { ...authority.scope, resource: "app" },
		revision: "one",
		evidence: "probe",
		age: 0,
		attached: true,
		authorized: true,
		allowWrites: true,
		actor: "owner",
		prepared: 0,
		dnsWrites: 0,
		captures: 0,
		failDns: false,
		afterDnsRead: () => {},
		afterCapture: () => {},
	};
	let dns: DomainObservation = {
		revision: "empty",
		record: null,
		ownership: "vacant",
		challengeMatched: true,
		certificate: "valid",
		httpsHealthy: true,
		routeRevision: "one",
	};
	const clock = { now: () => new Date().toISOString() };
	const stack: ApplicationStackHost = {
		source,
		authority,
		generation: "one",
		actor,
		clock,
		db,
		journal,
		store: journal,
		authorize: async (action) =>
			flags.authorized && (action === "inspect" || flags.allowWrites),
		resources: {
			prepare(resource) {
				flags.prepared++;
				if (resource.name === "store_files")
					db.exec(
						"CREATE TABLE files (id TEXT PRIMARY KEY); INSERT INTO files VALUES('desk')",
					);
				return true;
			},
			probe: () => true,
			discard: () => true,
		},
		database: {
			profile: "binding.sqlite-private/v1",
			canManage: () => true,
			allowPrivate: (deployment, store, consumer) =>
				deployment === plan.deploymentId &&
				store === "db" &&
				consumer === "app",
			authenticate: () => ({ deployment: plan.deploymentId, consumer: "app" }),
		},
		bind(consumer, ref) {
			const session = openPrivateDatabase(
				db,
				plan,
				"db",
				stack.database,
			).session(ref);
			session.write("consumer", consumer);
			return session.read("consumer") === "app";
		},
		domain: {
			host: "desk.example.org",
			fallback: "old.example.org",
			desired: { target: "station.example.org", ttlSeconds: 45 },
			proof: "owner-proof",
			challengeExpiresMs: Date.now() + 3600000,
		},
		dns: {
			async observe() {
				flags.afterDnsRead();
				if (flags.failDns) throw new Error("private provider details");
				return dns;
			},
			async replaceOwned(change) {
				if (change.revision !== dns.revision) throw new Error("Stale record");
				flags.dnsWrites++;
				dns = {
					...dns,
					ownership: "owned",
					revision: "published",
					record: change.after,
				};
				return dns;
			},
		},
		schedule: {
			keyRef: "owner://backup",
			intervalMs: 1000,
			retain: 2,
			rpoMs: 60000,
			rtoMs: 10000,
			startsAt: Date.now(),
			vault: join(home, "vault"),
			scratch: join(home, "drills"),
		},
		backup: {
			lease: withSqliteLease,
			resolve: async () => key,
			async verify(folder) {
				const copy = provider.open(join(folder, "state.sqlite"), {
					readOnly: true,
				});
				try {
					return copy.prepare("SELECT id FROM files").get()?.id === "desk";
				} finally {
					copy.close();
				}
			},
		},
		async capture() {
			flags.captures++;
			const path = join(home, "copy.sqlite");
			await provider.backup(db, path);
			flags.afterCapture();
			return [{ path: "state.sqlite", bytes: readFileSync(path) }];
		},
	};
	const policy = policyPack("scope", {}, []);
	const mount: OperationsMount = {
		async resolve(req) {
			if (
				!flags.authorized ||
				(req.headers.authorization !== "owner" &&
					req.headers.cookie !== "session=owner")
			)
				return;
			const commands = resourceCommands({
				actor,
				tenant: flags.scope.tenant,
				scope: flags.scope,
				ownerId: actor.id,
				store: journal,
				policyPack: policy,
				now: clock.now,
				observe: async () => ({
					condition: "healthy",
					revision: flags.revision,
					rollbackRef: "previous",
					observedAtMs: Date.now() - flags.age,
					evidenceRef: flags.evidence,
				}),
				effects: {},
			});
			return flags.attached
				? Object.assign(commands, {
						stack: { ...stack, actor: { ...actor, id: flags.actor } },
					})
				: commands;
		},
	};
	return {
		mount,
		flags,
		close() {
			journal.close();
			db.close();
		},
	};
}
