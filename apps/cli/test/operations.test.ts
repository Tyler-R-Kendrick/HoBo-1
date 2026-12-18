import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createHoboCli } from "@hobo/commands";
import {
	createFixtureHostAttestor,
	IdentityService,
} from "@hobo/identity-core";
import {
	type AuthContext,
	capabilityForTool,
	createHoboMcpServer,
	resolveAuthContext,
} from "@hobo/mcp";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import {
	type DeploymentFact,
	type DeploymentOperation,
	policyPack,
	type ResourceCommandHost,
	resourceCommands,
} from "@hobo-labs/platform-sdk/operators";
import { chromium } from "playwright";
import { expect, it } from "vitest";
import { createAccessCommand } from "../src/access-command.js";
import { createComposedHoboCli } from "../src/cli.js";
import { createDefaultYardRuntime } from "../src/compose.js";
import { isJsonObject, type JsonValue, parseJsonObject } from "../src/json.js";
import { composeHoboMcp } from "../src/mcp-serve.js";
import { handleMcpMessage } from "../src/mcp-stdio.js";
import {
	createAgentOperationSession,
	operationBinding,
} from "../src/operation-binding.js";
import { startControlServer } from "../src/serve-control-command.js";

const owner = { kind: "user", id: "owner" } as const;
const actor = { kind: "agent", id: "helper" } as const;
const tenant = "studio";
const scope = {
	tenant,
	project: "blog",
	environment: "prod",
	resource: "site",
};
const cap = capabilityForTool("access");
const auth: AuthContext = {
	tenant,
	subject: "owner",
	principal: owner,
	scope: [{ port: cap.port, resource: cap.resource, verbs: [cap.verb] }],
};
const time = 1893456000000;
const status = { intent: "status" };
const proposal = {
	intent: "propose",
	request: {
		action: "retry",
		target: "r1",
		budgetMicros: 0,
		expiresAtMs: time + 60000,
	},
};

async function fixture() {
	const dataDir = await mkdtemp(join(tmpdir(), "hobo-operations-"));
	const store = createRuntimeLocalEventStore({ dataDir });
	const file = join(dataDir, "published");
	let fact: DeploymentFact = {
		revision: "r1",
		rollbackRef: "r0",
		condition: "health-failed",
		observedAtMs: time - 10,
		evidenceRef: "e1",
	};
	let count = 0;
	const driver = {
		maximumCostMicros: async () => 0,
		execute: async (plan: DeploymentOperation) => {
			count++;
			await writeFile(file, plan.operationId);
			fact = {
				...fact,
				evidenceRef: "e2",
				condition: "healthy",
				observedAtMs: time,
			};
		},
		verify: async (plan: DeploymentOperation) =>
			(await readFile(file, "utf8")) === plan.operationId,
	};
	const host: ResourceCommandHost = {
		tenant,
		scope,
		ownerId: owner.id,
		actor: owner,
		store,
		observe: async () => fact,
		now: () => new Date(time).toISOString(),
		policyPack: policyPack("owners", {}, []),
		effects: {
			retry: driver,
			restore: driver,
			promote: driver,
			cleanup: driver,
		},
	};
	const sdk = resourceCommands(host);
	const controlMounts = { operations: { resolve: async () => sdk } };
	const yardRuntime = createDefaultYardRuntime({
		dataDir: join(dataDir, "yard"),
		env: {},
	});
	const cli = createComposedHoboCli({
		operations: host,
		controlMounts,
		yardRuntime,
	});
	const server = createHoboMcpServer({
		cli,
		resolveOperations: operationBinding(async (a) =>
			a.principal.kind === "agent" ? { ...host, actor } : host,
		),
	});
	const api = await startControlServer(
		{ hoboHome: dataDir, port: 0 },
		controlMounts,
	);
	const viaCli = async (input: JsonValue) =>
		parseJsonObject(
			(await cli.run(["access", "operate", JSON.stringify(input), "--json"]))
				.stdout,
		).data;
	const viaMcp = async (input: JsonValue, identity = auth) => {
		const r = await server.callTool(
			"access",
			{ args: ["operate", JSON.stringify(input)] },
			identity,
		);
		if (!isJsonObject(r.output)) throw Error("missing envelope");
		return r.output.data;
	};
	const viaApi = async (input: JsonValue) => {
		const response = await fetch(`${api.url}/v1/operations`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(input),
		});
		return parseJsonObject(await response.text());
	};
	const parity = async (input: JsonValue) => {
		const expected = await sdk(input);
		for (const client of [viaCli, viaMcp, viaApi])
			expect(await client(input)).toEqual(expected);
		return expected;
	};
	return {
		dataDir,
		host,
		sdk,
		cli,
		viaCli,
		viaMcp,
		viaApi,
		parity,
		url: api.url,
		count: () => count,
		async close() {
			await api.close();
			if (
				"close" in yardRuntime.store &&
				yardRuntime.store.close instanceof Function
			)
				yardRuntime.store.close();
			store.close();
			await rm(dataDir, { recursive: true, force: true });
		},
	};
}

it("preserves approvals, status, denial reasons and effect identity over CLI, MCP, HTTP and SDK", async () => {
	const f = await fixture();
	try {
		expect(await f.parity(status)).toMatchObject({ status: "observed" });
		expect(await f.parity({ intent: "diagnose" })).toMatchObject({
			status: "diagnosed",
		});
		expect(await f.parity({ ...proposal, actor: owner })).toMatchObject({
			reason: "invalid",
		});
		expect(
			await f.parity({
				...proposal,
				request: { ...proposal.request, action: "expand-volume" },
			}),
		).toMatchObject({ reason: "unsupported" });
		for (const [action, target] of [
			["cleanup", "r1"],
			["restore", "r0"],
			["promote", "r2"],
		]) {
			const p = await f.parity({
				...proposal,
				request: { ...proposal.request, action, target },
			});
			expect(p).toMatchObject({
				status: "proposed",
				ownerApprovalRequired: true,
			});
		}
		const p = await f.parity(proposal);
		if (!("approval" in p)) throw Error("No proposal");
		const { approval, operationId } = p;
		const edited = {
			...approval,
			plan: {
				...approval.plan,
				request: { ...proposal.request, budgetMicros: 1000000 },
			},
		};
		expect(
			await f.parity({ intent: "approve", approval: edited }),
		).toMatchObject({ reason: "stale" });
		expect(await f.parity({ intent: "approve", approval })).toMatchObject({
			status: "approved",
		});
		const run = { intent: "execute", operationId };
		expect(await f.viaMcp(run, { ...auth, tenant: "other" })).toMatchObject({
			status: "denied",
		});
		expect(f.count()).toBe(0);
		for (const flags of [
			["--force"],
			["--hold"],
			["--check"],
			["--target", "r2"],
			["--camp", "foreign"],
		]) {
			const attempt = await f.cli.run([
				"access",
				"operate",
				JSON.stringify(run),
				"--json",
				...flags,
			]);
			expect(parseJsonObject(attempt.stdout).data).toMatchObject({
				status: "refused",
				reason: "invalid",
			});
			expect(f.count()).toBe(0);
		}
		await Promise.all([f.viaCli(run), f.viaMcp(run)]);
		expect(await f.parity(run)).toMatchObject({
			status: "recovered",
			operationId,
			evidenceRef: "e2",
		});
		expect(await f.parity({ intent: "inspect", operationId })).toMatchObject({
			audit: ["Approved", "Started", "Checked"].map((event) => ({
				actor: owner.id,
				event: `operation.${event}`,
			})),
		});
		expect(f.count()).toBe(1);
	} finally {
		await f.close();
	}
}, 60000);

it("lets a read-only MCP agent ask the owner for a decision, then loses access immediately on revocation", async () => {
	const f = await fixture();
	try {
		const invitation = {
			recipient: actor,
			actions: ["read"],
			role: "automation",
			purpose: "review",
			expiresAtMs: time + 60000,
		};
		const preview = await f.viaCli({ intent: "preview", invitation });
		if (!isJsonObject(preview)) throw Error("Missing invitation");
		const grantId = preview.grantId;
		expect(
			await f.viaApi({ intent: "invite", invitation, grantId }),
		).toMatchObject({ status: "invited" });
		const agent = (input: JsonValue) =>
			f.viaMcp(input, { ...auth, principal: actor, subject: actor.id });
		expect(await agent({ intent: "accept", grantId })).toMatchObject({
			status: "accepted",
		});
		expect(await agent({ intent: "diagnose" })).toMatchObject({
			fact: { condition: "health-failed" },
		});
		const p = await agent(proposal);
		if (!isJsonObject(p)) throw Error("Missing proposal");
		expect(p).toMatchObject({ approval: { plan: { executor: owner } } });
		expect(
			await agent({ intent: "approve", approval: p.approval }),
		).toMatchObject({ status: "denied" });
		await f.viaApi({ intent: "approve", approval: p.approval });
		expect(
			await agent({ intent: "execute", operationId: p.operationId }),
		).toMatchObject({ status: "denied" });
		expect(await f.viaCli({ intent: "revoke", grantId })).toMatchObject({
			status: "revoked",
		});
		expect(await agent(status)).toMatchObject({ status: "denied" });
		expect(f.count()).toBe(0);
	} finally {
		await f.close();
	}
}, 60000);

const executablePath = [
	process.env.PLAYWRIGHT_CHROMIUM_PATH ?? "",
	chromium.executablePath(),
	"/usr/bin/chromium",
].find((path) => existsSync(path));
it.skipIf(executablePath === undefined)(
	"reviews the same digest on a narrow console and dispatches only after approval",
	async () => {
		const f = await fixture();
		try {
			const expected = await f.parity(proposal);
			if (!("approval" in expected)) throw Error("Missing proposal");
			const browser = await chromium.launch({ executablePath, headless: true });
			try {
				const page = await browser.newPage({
					timezoneId: "UTC",
					viewport: { width: 390, height: 844 },
				});
				await page.clock.setFixedTime(time);
				await page.goto(`${f.url}/operations`);
				await page.locator("#facts dd").first().waitFor();
				await page.getByRole("button", { name: "Review change" }).click();
				await page.locator("#review dd").first().waitFor();
				expect(
					JSON.parse(await page.locator("#approval").inputValue()),
				).toEqual(expected.approval);
				expect(
					await page.evaluate(() => document.documentElement.scrollWidth),
				).toBeLessThanOrEqual(390);
				expect(await page.locator("#execute").isDisabled()).toBe(true);
				await page
					.getByRole("button", { name: "Approve", exact: true })
					.click();
				await page.getByText("Result · approved", { exact: true }).waitFor();
				expect(f.count()).toBe(0);
				await page.getByRole("button", { name: "Run change" }).click();
				await page.getByText("Result · recovered", { exact: true }).waitFor();
				const checked = await f.parity({
					intent: "execute",
					operationId: expected.operationId,
				});
				expect(checked).toMatchObject({ status: "recovered" });
				expect(f.count()).toBe(1);
				await page.getByText("Share access", { exact: true }).click();
				await page.locator("#recipient").fill("reader");
				await page.locator("#purpose").fill("support shift");
				await page.locator("#expiry").fill("2030-01-01T00:30");
				await page.locator("#sharing button").first().click();
				await page
					.getByText(/reader .*can read on studio\/blog\/prod\/site/)
					.waitFor();
				expect(await f.sdk({ intent: "audit" })).toMatchObject({ grants: [] });
				await page.locator("#purpose").fill("review shift");
				expect(await page.locator("#invite").isDisabled()).toBe(true);
				await page.getByRole("button", { name: "Preview invitation" }).click();
				await page.locator("#invite").click();
				await page.getByText(/Invitation created/).waitFor();
				await page.locator("#grants").click();
				await page.locator("#history").waitFor();
				expect(await page.locator("#history").textContent()).toContain(
					"invited",
				);
				expect(await page.locator("#history").textContent()).not.toContain(
					"review shift",
				);
				await page.locator("#revoke").click();
				await page.getByText("Result · revoked", { exact: true }).waitFor();
				expect(await f.sdk({ intent: "audit" })).toMatchObject({
					grants: [{ status: "revoked" }],
				});
			} finally {
				await browser.close();
			}
		} finally {
			await f.close();
		}
	},
	90000,
);

it("binds a real gateway-issued workload session to a specific tenant, audience, agent and live grant", async () => {
	const f = await fixture();
	try {
		const identity = new IdentityService({
			issuerUrl: "https://identity.example",
			genesisKeyId: "local-test",
		});
		const hostId = "fixture-host";
		const attestor = createFixtureHostAttestor({ hostId });
		const digest = `sha256:${"a".repeat(64)}`;
		const parentPrincipal = { kind: "user", id: "owner" } as const;
		const document = await attestor.createDocument({
			launchMeasurement: {
				runId: "run-1",
				tenant,
				parentPrincipal,
				codeVersion: { digest, version: "v1" },
				componentImageDigest: digest,
				hostId,
				issuedAt: new Date(time - 30000).toISOString(),
				expiresAt: new Date(time + 60000).toISOString(),
				nonce: "run-1",
				isolationTier: "firecracker-microvm",
			},
			claimed: { tenant, parentPrincipal },
		});
		const audience = "hobo-gateway";
		const issued = await identity.issueSvidFromAttestation({
			attestationDocument: document,
			requestedScope: {
				port: cap.port,
				resource: cap.resource,
				verbs: [cap.verb],
			},
			audience,
			agentName: actor.id,
			hostPublicKeys: attestor.publicKeys(),
			knownImageDigests: [digest],
			now: f.host.now(),
		});
		if (issued.status !== "issued") throw Error("No SVID");
		const source = { audience, token: async () => issued.token };
		const host = { ...f.host, actor };
		const session = createAgentOperationSession(host, identity, source);
		const read = async () => {
			const cli = createHoboCli({
				commands: { access: createAccessCommand({ operations: session }) },
			});
			return parseJsonObject(
				(await cli.run(["access", "operate", JSON.stringify(status), "--json"]))
					.stdout,
			);
		};
		expect(await read()).toMatchObject({ status: "denied" });
		const invitation = {
			recipient: actor,
			actions: ["read"],
			role: "automation",
			purpose: "check health",
			expiresAtMs: time + 60000,
		};
		const p = await f.sdk({ intent: "preview", invitation });
		if (p.status !== "previewed") throw Error("Missing invitation");
		await f.sdk({ intent: "invite", invitation, grantId: p.grantId });
		await resourceCommands(host)({ intent: "accept", grantId: p.grantId });
		expect(await read()).toMatchObject({ status: "observed" });
		for (const other of [
			{ ...host, tenant: "other" },
			{ ...host, actor: { ...actor, id: "someone-else" } },
			{ ...host, now: () => new Date(time + 86400000).toISOString() },
		]) {
			expect(
				await createAgentOperationSession(other, identity, source).resolve(),
			).toBeUndefined();
		}
		expect(
			await createAgentOperationSession(host, identity, {
				...source,
				audience: "other",
			}).resolve(),
		).toBeUndefined();
		const verified = await resolveAuthContext(identity, {
			audience,
			token: issued.token,
			now: f.host.now(),
		});
		if (!verified.ok) throw Error("No agent identity");
		const output = new PassThrough();
		const composed = composeHoboMcp({
			projectDir: f.dataDir,
			remote: true,
			output,
			operations: session.resolve,
		});
		try {
			const rpc = (input: JsonValue) =>
				handleMcpMessage(
					composed.server,
					verified.auth,
					JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: { name: "access", arguments: input },
					}),
					composed.session,
				);
			const args = ["operate", JSON.stringify(status)];
			expect(await rpc({ args })).toMatchObject({ result: { isError: false } });
			for (const malformed of [
				{ args: [...args, false] },
				{ args, tenant: "foreign" },
				{ args, camp: null },
			]) {
				expect(await rpc(malformed)).toMatchObject({ error: { code: -32602 } });
			}
			await f.sdk({ intent: "revoke", grantId: p.grantId });
			expect(await rpc({ args })).toMatchObject({ result: { isError: true } });
		} finally {
			await composed.close();
			output.destroy();
		}
		expect(await read()).toMatchObject({ status: "denied" });
		expect(f.count()).toBe(0);
	} finally {
		await f.close();
	}
}, 60000);

it("exhausts direct and gateway identity aliases at the command binding", async () => {
	const f = await fixture();
	try {
		let attempts = 0;
		const accepted: string[][] = [];
		for (const target of [owner, actor]) {
			const binding = operationBinding(async () => ({
				...f.host,
				actor: target,
			}));
			const ids = [
				target.id,
				"stranger",
				`spiffe://yard/studio/agent/${target.id}`,
				`spiffe://yard/other/agent/${target.id}`,
			];
			for (const account of [tenant, "other"])
				for (const kind of ["user", "agent"])
					for (const id of ids)
						for (const subject of ids) {
							attempts++;
							if (
								await binding({
									...auth,
									tenant: account,
									subject,
									principal: { kind, id },
								})
							)
								accepted.push([target.id, account, kind, id, subject]);
						}
		}
		const issued = "spiffe://yard/studio/agent/helper";
		expect(attempts).toBe(128);
		expect(accepted).toEqual([
			["owner", "studio", "user", "owner", "owner"],
			["helper", "studio", "agent", "helper", "helper"],
			["helper", "studio", "agent", "helper", issued],
			["helper", "studio", "agent", issued, issued],
		]);
	} finally {
		await f.close();
	}
}, 60000);
