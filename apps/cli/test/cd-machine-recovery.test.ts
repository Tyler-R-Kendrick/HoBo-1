import { once } from "node:events";
import {
	chmod,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
	ArtifactRefSchema,
	type CdContext,
	type Digest,
	ReconcileStatus,
	SetRecordSchema,
} from "@hobo/cd-core";
import type { ReleaseContentTransport } from "@hobo/cd-core/agent";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { parseLease } from "@hobo/cd-core/feed";
import {
	createResolvedDeploymentSet,
	DEPLOYMENT_PLAN_SCHEMA,
} from "@hobo/control-plane";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
	APPLICATION_PORT,
	APPLICATION_PROVIDER,
} from "../src/cd-application.js";
import { systemServices } from "../src/cd-machine.js";
import {
	type MachineAgentHost,
	machineAgentRealizer,
} from "../src/cd-machine-agent.js";
import { parseJsonValue } from "../src/json.js";

const close: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of close.splice(0)) await cleanup();
});
const ctx: CdContext = {
	tenant: "north",
	now: () => 5000,
	principal: { kind: "agent", id: "north-worker" },
};
const digest = (value: string) => sha256Digest(Buffer.from(value));
const freight = (version: number) => digest(`freight-${version}`);
const targetId = digest("north/shop");
const pointer = z.object({
	active: z.object({ freight: z.string(), entry: z.string() }).optional(),
	predecessor: z.object({ freight: z.string() }).optional(),
});

async function fixture() {
	const root = await realpath(
		await mkdtemp(join(tmpdir(), "machine-recovery-")),
	);
	let loaded = "";
	const state = {
		corrupt: false,
		available: true,
		permitted: true,
		holds: true,
		enrolled: true,
		approved: true,
		wrongHost: false,
		yardOnly: false,
		static: false,
		failed: 0,
		budget: 8192,
		crash: "",
		held: [] as string[],
		reads: 0,
		writes: 0,
	};
	const changes: string[] = [];
	const probes: string[] = [];
	const server = createServer((req, res) => {
		if (req.url !== "/healthz") {
			res.writeHead(404).end();
			return;
		}
		probes.push(loaded);
		res.writeHead(200, { "x-hobo-freight": loaded }).end();
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	close.push(async () => {
		const finished = once(server, "close");
		server.close();
		await finished;
		await rm(root, { recursive: true, force: true });
	});
	const address = z
		.object({ port: z.number().int().positive() })
		.parse(server.address());
	const service = { name: "checkout.service", port: address.port };
	const path = join(root, "active.json");
	const active = async () =>
		pointer.parse(parseJsonValue(await readFile(path, "utf8")));
	const source = new Map<Digest, Uint8Array>();
	const cache = new Map<Digest, Uint8Array>();
	const store = {
		async put(bytes: Uint8Array) {
			const hash = sha256Digest(bytes);
			cache.set(hash, bytes);
			state.writes++;
			return create(ArtifactRefSchema, {
				digest: hash,
				sizeBytes: BigInt(bytes.byteLength),
			});
		},
		async get(hash: Digest) {
			return cache.get(hash);
		},
	};
	const transport: ReleaseContentTransport = {
		async requestRange() {
			if (!state.enrolled) return { ok: false, reasons: [] };
			return {
				ok: true,
				value: { capability: "a".repeat(64), expiresAt: 6000 },
			};
		},
		async readRange(range) {
			state.reads++;
			const file = source.get(range.digest);
			if (!file) return { ok: false, reasons: [] };
			const bytes = Uint8Array.from(
				file.subarray(range.offset, range.offset + range.length),
			);
			if (state.corrupt) bytes.fill(7);
			return { ok: true, value: bytes };
		},
	};
	function run(version: number, observe = false, epoch = version) {
		const lease = parseLease({
			campId: "west",
			holderId: "station-worker",
			reconcilerId: ctx.principal.id,
			fence: String(epoch),
			expiresAtMs: 6000,
		});
		if (!lease.ok) throw new Error("Test lease invalid.");
		const { campId, reconcilerId, fence } = lease.value;
		const desired = create(SetRecordSchema, {
			setId: `set-${version}`,
			campId,
			tenant: ctx.tenant,
			freightId: freight(version),
		});
		const resolved = createResolvedDeploymentSet({
			tenant: ctx.tenant,
			campId,
			environment: "candidate",
			plan: {
				schema: DEPLOYMENT_PLAN_SCHEMA,
				resources: [
					{
						name: "application",
						port: "compute",
						provider: APPLICATION_PROVIDER,
						productId: APPLICATION_PORT,
						deps: [],
					},
				],
				dependencyOrder: ["application"],
				objective: "pinned",
			},
			matches: [
				{
					resource: "application",
					providerId: APPLICATION_PROVIDER,
					port: "compute",
					rationale: "approved host",
				},
			],
			gatekeeper: {
				decision: "allow",
				gatekeeperDecisionId: "allowed",
				obligations: [],
				decidedAt: "2026-11-12T10:00:00.000Z",
			},
		});
		const input = {
			campId,
			reconcilerId,
			fence,
			desired,
			resolved,
			signal: new AbortController().signal,
		};
		const bytes = Buffer.from(`binary-${version}`);
		const file = {
			path: state.static ? "index.html" : "bin/checkout",
			size: bytes.length,
			digest: sha256Digest(bytes),
		};
		source.set(file.digest, bytes);
		const host: MachineAgentHost = {
			async review() {
				return {
					targetId,
					tenant: ctx.tenant,
					reconcilerId,
					freight: freight(version),
					target: {
						type: "machine",
						root,
						...(state.static ? undefined : { service }),
						stagingBytes: state.budget,
						rollbackHolds: state.held,
					},
					selection: {
						campId,
						setId: desired.setId,
						releaseId: digest(`release-${version}`),
						files: [file],
					},
					spec: {
						schemaVersion: APPLICATION_PORT,
						...(state.yardOnly && { migrationId: "yard-cutover" }),
						bindle: "shop",
						version: String(version),
						kind: state.static ? "static" : "service",
						platform: state.wrongHost
							? process.platform === "linux"
								? "win32"
								: "linux"
							: "portable",
						arch: "universal",
						entry: file.path,
						files: [file.path],
					},
				};
			},
			async serviceAllowed() {
				return state.permitted;
			},
			async holds() {
				return state.holds;
			},
			async approvedRecovery(_scope, revision) {
				if (!state.approved) return;
				return {
					tenant: ctx.tenant,
					targetId,
					revision,
					signerValid: true,
					healthyAt: 4000,
					healthProof: digest(`health-${revision}`),
					subject: {
						kind: "revision",
						revision,
						immutable: true,
						availableUntil: 6000,
					},
				};
			},
			services: {
				async available(name) {
					return name === service.name && state.available;
				},
				async change(name, action) {
					expect(name).toBe(service.name);
					const current = (await active()).active;
					loaded =
						action === "restart" && current
							? current.freight === freight(state.failed)
								? digest("wrong")
								: current.freight
							: "";
					if (current)
						expect(
							(await readFile(current.entry, "utf8")).startsWith("binary-"),
						).toBe(true);
					changes.push(loaded);
				},
				async healthy(port, expected, signal) {
					const ok = await systemServices.healthy(port, expected, signal);
					if (!ok) throw new Error("Wrong loaded Freight.");
					return ok;
				},
			},
			async checkpoint(phase) {
				if (state.crash === phase) throw new Error("interrupted");
			},
		};
		const realizer = machineAgentRealizer(host, transport, store);
		return observe
			? realizer.observe(input, ctx)
			: realizer.converge(input, ctx);
	}
	return { root, path, state, cache, changes, probes, active, run };
}
const ready = ReconcileStatus.CONVERGED;
const blocked = ReconcileStatus.BLOCKED;

describe("enrolled machine activation", () => {
	it("switches healthy versions, then restarts and independently probes the last healthy Freight", async () => {
		const f = await fixture();
		expect((await f.run(1)).status).toBe(ready);
		expect((await f.run(2)).resources[0]).toMatchObject({
			kind: "service",
			physicalId: freight(2),
			healthy: true,
		});
		f.state.failed = 3;
		expect((await f.run(3)).status).toBe(blocked);
		expect(f.changes).toEqual([
			freight(1),
			freight(2),
			digest("wrong"),
			freight(2),
		]);
		expect(f.probes).toEqual(f.changes);
		expect((await f.active()).active?.freight).toBe(freight(2));
		expect((await f.active()).predecessor?.freight).toBe(freight(1));
	});
	it.each(["before-switch", "after-switch", "during-health"])(
		"recovers after %s on reopen",
		async (phase) => {
			const f = await fixture();
			expect((await f.run(1)).status).toBe(ready);
			f.state.crash = phase;
			expect((await f.run(2)).status).toBe(blocked);
			const before = phase === "before-switch";
			expect((await f.active()).active?.freight).toBe(freight(before ? 1 : 2));
			const observed = await readFile(f.path);
			const changes = f.changes.length;
			expect((await f.run(2, true)).status).not.toBe(ready);
			expect(await readFile(f.path)).toEqual(observed);
			expect(f.changes.length).toBe(changes);
			f.state.crash = "";
			expect((await f.run(1, false, 3)).status).toBe(ready);
			expect((await f.active()).active?.freight).toBe(freight(1));
			expect(f.probes.at(-1)).toBe(freight(1));
		},
	);
	it("retains active, predecessor and held releases, never mutating in observe-only mode", async () => {
		const f = await fixture();
		f.state.held = [freight(1)];
		for (let v = 1; v <= 4; v++) expect((await f.run(v)).status).toBe(ready);
		const installed = async () =>
			(await readdir(f.root)).filter((v) => /^[a-f0-9]{64}$/u.test(v)).sort();
		expect(await installed()).toEqual(
			[1, 3, 4].map((v) => freight(v).slice(7)).sort(),
		);
		f.state.held = [];
		const before = await readFile(f.path);
		expect((await f.run(4, true)).status).toBe(ready);
		expect(await readFile(f.path)).toEqual(before);
		expect(await installed()).toHaveLength(3);
		expect([f.state.writes, f.state.reads, f.changes.length]).toEqual([
			4, 4, 4,
		]);
		expect((await f.run(4)).status).toBe(ready);
		expect(await installed()).toEqual(
			[3, 4].map((v) => freight(v).slice(7)).sort(),
		);
	});
	it("rejects revoked enrollment, wrong host, expired lease, low disk, unavailable supervisor and corrupted content", async () => {
		const f = await fixture();
		expect((await f.run(1, false, 3)).status).toBe(ready);
		const saved = await readFile(f.path);
		for (const patch of [
			{ enrolled: false },
			{ wrongHost: true },
			{ yardOnly: true },
			{ holds: false },
			{ budget: 1 },
			{ available: false },
			{ permitted: false },
			{ corrupt: true },
		]) {
			const prior = { ...f.state };
			Object.assign(f.state, patch);
			expect((await f.run(4)).status).toBe(blocked);
			expect(await readFile(f.path)).toEqual(saved);
			Object.assign(f.state, prior);
		}
		expect((await f.run(2)).status).toBe(blocked);
		expect(f.changes).toEqual([freight(1)]);
		expect(f.state.writes).toBe(1);
		expect(await readdir(f.root)).not.toContain(freight(4).slice(7));
	});
	it("refuses symlink and modified predecessor content before switching", async () => {
		const f = await fixture();
		expect((await f.run(1)).status).toBe(ready);
		const entry = (await f.active()).active?.entry;
		if (!entry) throw new Error("No installed entry.");
		await chmod(entry, 0o600);
		await writeFile(entry, "corrupt!");
		await chmod(entry, 0o400);
		expect((await f.run(2)).status).toBe(blocked);
		await rm(entry);
		await symlink(f.path, entry, "file");
		expect((await f.run(3)).status).toBe(blocked);
		expect((await f.active()).active?.freight).toBe(freight(1));
		expect(f.changes).toEqual([freight(1)]);
	});
	it("requires current recovery approval and retains the attempt for the next authorized reopen", async () => {
		const f = await fixture();
		await f.run(1);
		f.state.approved = false;
		f.state.failed = 2;
		expect((await f.run(2)).status).toBe(blocked);
		expect(f.changes).toEqual([freight(1), digest("wrong")]);
		f.state.approved = true;
		expect((await f.run(1, false, 3)).status).toBe(ready);
		expect(f.probes.at(-1)).toBe(freight(1));
	});
	it("reports static bytes as installed without claiming service traffic", async () => {
		const f = await fixture();
		f.state.static = true;
		const observed = await f.run(1);
		expect(observed.status).toBe(ready);
		expect(observed.resources[0]).toMatchObject({
			kind: "installed",
			healthy: false,
		});
		expect(f.changes).toEqual([]);
		expect(f.probes).toEqual([]);
	});
	it("retains the static predecessor across an interrupted switch and restores it without restaging", async () => {
		const f = await fixture();
		f.state.static = true;
		expect((await f.run(1)).status).toBe(ready);
		const original = (await f.active()).active;
		if (!original) throw new Error("Missing original installation.");
		const inode = (await stat(original.entry)).ino;
		f.state.crash = "after-switch";
		expect((await f.run(2)).status).toBe(blocked);
		const switched = await f.active();
		expect(switched.active?.freight).toBe(freight(2));
		expect(switched.predecessor?.freight).toBe(freight(1));
		f.state.crash = "";
		f.state.budget = 0;
		const saved = await readFile(f.path);
		expect((await f.run(2, true)).status).toBe(ready);
		expect(await readFile(f.path)).toEqual(saved);
		expect((await f.run(2, false, 3)).status).toBe(ready);
		expect(await f.active()).toEqual(switched);
		expect((await f.run(1, false, 4)).status).toBe(ready);
		const restored = await f.active();
		expect(restored.active).toEqual(original);
		expect(restored.predecessor?.freight).toBe(freight(2));
		expect((await stat(original.entry)).ino).toBe(inode);
		expect(await readFile(original.entry, "utf8")).toBe("binary-1");
		if (!switched.active) throw new Error("Missing switched installation.");
		await rm(switched.active.entry);
		expect((await f.run(2, false, 5)).status).toBe(blocked);
		expect(await f.active()).toEqual(restored);
		f.cache.clear();
		expect((await f.run(2, false, 5)).status).toBe(blocked);
		expect([f.state.reads, f.state.writes]).toEqual([2, 2]);
	});
});
