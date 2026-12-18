import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deploymentIdFor, parseArgv } from "@hobo/commands";
import type { RuntimeLocalEventStore } from "@hobo/runtime-local";
import { expect, it } from "vitest";
import { createBrokerAwareUpCommand } from "../src/broker-up-command.js";
import { createComposedHoboCli } from "../src/cli.js";
import { createDefaultYardRuntime } from "../src/compose.js";

it("cannot bypass a production runtime's budget requirement through anonymous remote placement or a missing manifest", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "hosting-remote-gate-"));
	const runtime = createDefaultYardRuntime({
		env: { VERCEL_TOKEN: "fixture-credential" },
	});
	let calls = 0;
	try {
		const command = createBrokerAwareUpCommand({
			runtime,
			createRemoteClient: () => {
				calls += 1;
				throw new Error("remote placement must not run");
			},
		});
		const request = parseArgv(
			["up", "--broker", "https://public.example.com", "--anonymous"],
			{ cwd },
		);
		const result = await command.run({
			context: {
				cwd,
				projectDir: cwd,
				identity: null,
				clients: { readApi: "local", runtime: "local" },
			},
			flags: request.flags,
			args: request.args,
			verb: "up",
			emitProgress: () => {},
		});
		expect(result.code).toBe("HOBO_HOSTING_AUTHORITY_REQUIRED");
		expect(calls).toBe(0);
	} finally {
		// SAFETY: this constructor creates the concrete runtime-local SQLite store.
		(runtime.store as RuntimeLocalEventStore).close();
		rmSync(cwd, { recursive: true, force: true });
	}
});

it.each(["deployment.Requested", "hosting.BudgetReserved"])(
	"keeps %s under hosting custody when the provider is offline or a different broker is requested",
	async (eventType) => {
		const cwd = mkdtempSync(join(tmpdir(), "hosting-broker-retry-"));
		const runtime = createDefaultYardRuntime({
			env: {},
			dataDir: join(cwd, "yard"),
		});
		try {
			mkdirSync(join(cwd, ".hobo"));
			const deploymentId = deploymentIdFor(cwd);
			await runtime.store.append(
				`deployment:${deploymentId}`,
				[
					{
						type: eventType,
						data:
							eventType === "deployment.Requested"
								? { config: { budgetId: "hosting" } }
								: { reservationId: "funds" },
					},
				],
				{
					tenant: "operator",
					actor: { kind: "user", id: "test" },
					expectedSeq: 0,
					fenceToken: 1n,
				},
			);
			let remoteCalls = 0;
			const command = createBrokerAwareUpCommand({
				runtime,
				localYardReady: false,
				discovery: {
					discover: async () => {
						remoteCalls++;
						throw new Error("remote discovery must not run");
					},
				},
				createRemoteClient: () => {
					remoteCalls++;
					throw new Error("remote placement must not run");
				},
			});
			for (const args of [
				["up"],
				["up", "--broker", "https://broker.invalid", "--anonymous"],
			]) {
				const request = parseArgv(args, { cwd });
				const result = await command.run({
					context: {
						cwd,
						projectDir: cwd,
						identity: null,
						clients: { readApi: "local", runtime: "local" },
					},
					flags: request.flags,
					args: request.args,
					verb: "up",
					emitProgress: () => {},
				});
				expect(result.code).toBe("HOBO_HOSTING_AUTHORITY_REQUIRED");
			}
			expect(remoteCalls).toBe(0);
			const cli = createComposedHoboCli({
				yardRuntime: runtime,
				requireRealExecution: true,
			});
			const before = await cli.run(["down", "--json"], { cwd, env: {} });
			expect(JSON.parse(before.stdout)).toMatchObject({
				ok: false,
				status: "needs-human",
				code: "HOBO_HOSTING_AUTHORITY_REQUIRED",
			});
			const localLease = "separate-local-lease";
			const receipt = JSON.stringify({
				schemaVersion: "hobo.local-deployment/v1",
				projectDir: cwd,
				leaseId: localLease,
				pid: 999999999,
				controlUrl: `http://127.0.0.1:1/lease/${localLease}`,
			});
			const receiptPath = join(cwd, ".hobo/local-deployment.json");
			writeFileSync(receiptPath, receipt);
			const both = await cli.run(["down", "--json"], { cwd, env: {} });
			expect(JSON.parse(both.stdout)).toMatchObject({
				ok: false,
				status: "needs-human",
				data: { deploymentId, localLeaseId: localLease },
			});
			expect(readFileSync(receiptPath, "utf8")).toBe(receipt);
		} finally {
			(runtime.store as RuntimeLocalEventStore).close();
			rmSync(cwd, { recursive: true, force: true });
		}
	},
);
