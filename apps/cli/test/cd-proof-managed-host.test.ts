import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CD_DEFAULTS, PromotionState, ReconcileStatus } from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { runCdDeploySubcommand } from "../src/cd-deploy.js";
import { readState } from "../src/cd-machine-files.js";
import { type CdRuntime, openCdRuntime } from "../src/cd-runtime.js";
import { campIdOf } from "../src/cd-topology.js";
import { createDeployCommand } from "../src/deploy-command.js";
import { runInput } from "./support/cd-fakes.js";

const camp = campIdOf("east", "shop");
const tenant = "local";
const entry = "index.html";
const asset = "assets/logo.bin";

async function serve(root: string) {
	const state = () =>
		readState(
			join(root, "active.json"),
			JSON.stringify([tenant, camp, "shop"]),
		);
	const server = createServer(async (request, response) => {
		try {
			const { active } = await state();
			const path = request.url?.slice(1);
			if (!active || (path !== entry && path !== asset))
				return response.writeHead(404).end();
			response.setHeader("x-hobo-freight", active.freight);
			response.end(await readFile(join(dirname(active.entry), path)));
		} catch {
			response.writeHead(503).end();
		}
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	onTestFinished(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const { port } = z.object({ port: z.number() }).parse(server.address());
	return async (freightId: string, path: string) => {
		const response = await fetch(`http://127.0.0.1:${port}/${path}`, {
			headers: { "accept-encoding": "identity" },
			redirect: "error",
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("x-hobo-freight")).toBe(freightId);
		return sha256Digest(new Uint8Array(await response.arrayBuffer()));
	};
}

async function record(runtime: CdRuntime, version: number) {
	const source = join(runtime.host.cwd, "dist");
	await mkdir(join(source, "assets"), { recursive: true });
	const files = new Map([
		[entry, Buffer.from(`<!doctype html><title>Shop v${version}</title>`)],
		[asset, Buffer.from([0, 255, version, 0, 128])],
	]);
	for (const [path, bytes] of files) await writeFile(join(source, path), bytes);
	const file = join(source, "app.json");
	await writeFile(
		file,
		JSON.stringify({
			schemaVersion: "hobo.application/v1",
			bindle: "shop",
			kind: "static",
			arch: "universal",
			platform: "portable",
			entry,
			version: `${version}.0.0`,
			files: [...files.keys()],
		}),
	);
	const result = await runCdDeploySubcommand(
		runtime.host,
		["freight", "record"],
		{ format: "json", file },
	);
	expect(result.ok, result.message).toBe(true);
	await rm(source, { recursive: true });
	const { freightId } = z
		.object({ freightId: z.string() })
		.parse(result.data?.freight);
	return { freightId, files };
}

async function managedHost() {
	const home = await realpath(await mkdtemp(join(tmpdir(), "cd-managed-")));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	const root = join(home, "site");
	await mkdir(root, { mode: 0o700 });
	const digest = await serve(root);
	const topology = join(home, "topology.json");
	const grant = join(home, "grants.json");
	await writeFile(
		topology,
		JSON.stringify({
			camps: [
				{
					campId: camp,
					yardId: "east",
					provider: "hobo-application",
					envType: "staging",
				},
			],
		}),
	);
	const allow = (...allowed: string[]) =>
		writeFile(
			grant,
			JSON.stringify([
				{
					tenant,
					camp,
					bindle: "shop",
					allowed,
					delivery: { type: "machine", root },
				},
			]),
			{ mode: 0o600 },
		);
	const env = { HOBO_TENANT: tenant, HOBO_CD_APPLICATION_TARGETS: grant };
	const agent = createDeployCommand({
		hoboHome: home,
		env: { ...env, HOBO_AGENT_ID: "shipper" },
	});
	const agentCommand = (args: string[], options: { camp?: string } = {}) =>
		agent.run(
			runInput(["promote", ...args], {
				...options,
				format: "json",
				yard: topology,
				cwd: home,
			}),
		);
	const processes = channel("child_process");
	let spawned = 0;
	const launched = () => {
		spawned++;
	};
	processes.subscribe(launched);
	onTestFinished(() => {
		processes.unsubscribe(launched);
	});
	let time = Date.now() - CD_DEFAULTS.verificationWindowMs;
	const open = async () => {
		const result = await openCdRuntime({
			home,
			cwd: home,
			simulate: false,
			now: () => time,
			env: { ...env, HOBO_USER: "operator" },
			topologyFiles: [topology],
		});
		if (!result.ok) throw new Error(JSON.stringify(result.reasons));
		return result.value;
	};
	return {
		root,
		allow,
		open,
		agentCommand,
		digest,
		verify: async (release: Awaited<ReturnType<typeof record>>) => {
			for (const [path, bytes] of release.files)
				expect(await digest(release.freightId, path)).toBe(sha256Digest(bytes));
		},
		finishVerificationWindow() {
			time += CD_DEFAULTS.verificationWindowMs;
		},
		spawned: () => spawned,
	};
}

it("serves only owner-approved prebuilt Freight through a managed Camp and restores the predecessor after a restart", async () => {
	const {
		root,
		allow,
		open,
		agentCommand,
		digest,
		verify,
		finishVerificationWindow,
		spawned,
	} = await managedHost();
	let runtime = await open();
	onTestFinished(() => runtime.close());
	const before = await record(runtime, 1);
	const after = await record(runtime, 2);
	expect(before.freightId).not.toBe(after.freightId);
	const flags = { camp, format: "json" };
	const reconcile = async (status = ReconcileStatus.CONVERGED) => {
		const result = await runtime
			.conductor([camp])
			.reconcileOnce(camp, runtime.ctx);
		expect(result.status, JSON.stringify(result.reasons)).toBe(status);
		return result;
	};
	async function advance(freightId: string) {
		const { cd, ctx } = runtime;
		await cd.promotions.tick(ctx);
		await cd.rollouts.tick(ctx);
		expect((await cd.desired.current(camp))?.freightId).toBe(freightId);
	}
	async function qualify(release: typeof before) {
		const { cd, ctx } = runtime;
		const report = await reconcile();
		expect(report.resources).toMatchObject([
			{ physicalId: release.freightId, kind: "installed", healthy: false },
		]);
		await verify(release);
		await cd.inventory.tick(ctx);
		await cd.rollouts.tick(ctx);
		finishVerificationWindow();
		await cd.verification.tick(ctx);
		await cd.rollouts.tick(ctx);
		await cd.promotions.tick(ctx);
		const promotion = (await cd.promotions.list({ campId: camp })).find(
			(p) => p.freightId === release.freightId,
		);
		expect(promotion?.state, JSON.stringify(promotion?.reasons)).toBe(
			PromotionState.PROMOTED,
		);
	}
	const fingerprint = async (freight: string) =>
		Promise.all(
			[entry, asset].map(async (name) => {
				const { ino, mtimeNs } = await stat(
					join(root, freight.slice(7), name),
					{ bigint: true },
				);
				return { ino, mtimeNs };
			}),
		);
	await allow(before.freightId);
	const first = await runCdDeploySubcommand(
		runtime.host,
		["promote", before.freightId],
		flags,
	);
	expect(first.ok, first.message).toBe(true);
	await advance(before.freightId);
	await qualify(before);
	const retained = await fingerprint(before.freightId);
	const proposal = await agentCommand([after.freightId], { camp });
	expect(proposal.code, proposal.message).toBe("HOBO_CD_PROMOTION_PROPOSED");
	const { promotionId } = z
		.object({ promotionId: z.string() })
		.parse(proposal.data?.promotion);
	const approval = ["approve", promotionId];
	expect(await agentCommand(approval)).toMatchObject({
		ok: false,
		status: "refused",
		code: "promotion-unauthorized",
	});
	expect((await runtime.cd.desired.current(camp))?.freightId).toBe(
		before.freightId,
	);
	await verify(before);
	const result = await runCdDeploySubcommand(
		runtime.host,
		["promote", ...approval],
		{ format: "json" },
	);
	expect(result.ok, result.message).toBe(true);
	await advance(after.freightId);
	await reconcile(ReconcileStatus.BLOCKED);
	await expect(
		stat(join(root, after.freightId.slice(7))),
	).rejects.toMatchObject({ code: "ENOENT" });
	await verify(before);
	await allow(before.freightId, after.freightId);
	await qualify(after);
	const frozen = await fingerprint(after.freightId);
	const current = await runtime.cd.desired.current(camp);
	await runtime.close();
	runtime = await open();
	expect(await agentCommand([after.freightId], { camp })).toMatchObject({
		ok: true,
		data: { promotion: { promotionId } },
	});
	expect(await runtime.cd.promotions.list({ campId: camp })).toHaveLength(2);
	expect((await runtime.cd.desired.current(camp))?.setId).toBe(current?.setId);
	await reconcile();
	await verify(after);
	expect(await fingerprint(after.freightId)).toEqual(frozen);
	const damaged = join(root, after.freightId.slice(7), asset);
	await rm(damaged);
	const mismatch = Buffer.from([0, 255, 1, 0, 128]);
	await writeFile(damaged, mismatch, { mode: 0o400 });
	expect(await digest(after.freightId, asset)).toBe(sha256Digest(mismatch));
	const drift = await reconcile(ReconcileStatus.BLOCKED);
	expect(drift.resources).toEqual([]);
	const restore = await runCdDeploySubcommand(runtime.host, ["rollback"], {
		...flags,
		reason: "restore previous release",
	});
	expect(restore.ok, restore.message).toBe(true);
	await reconcile();
	await verify(before);
	expect(await fingerprint(before.freightId)).toEqual(retained);
	expect((await runtime.cd.desired.current(camp))?.freightId).toBe(
		before.freightId,
	);
	expect(spawned()).toBe(0);
});
