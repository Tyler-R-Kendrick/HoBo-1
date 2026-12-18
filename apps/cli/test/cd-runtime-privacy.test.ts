import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openCdRuntime } from "../src/cd-runtime.js";
import { startCdServer } from "../src/cd-serve.js";
import { openCdStore } from "../src/cd-store.js";
import { privacyOperator, privacyVerbs } from "./support/release-privacy.js";

const marker = "synthetic-private-marker";

async function inFixture(run: (home: string) => Promise<void>): Promise<void> {
	const home = await mkdtemp(join(tmpdir(), `${marker}-`));
	try {
		await run(home);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
}

function expectRefusal(
	result: Awaited<ReturnType<typeof openCdRuntime>>,
	expected: Readonly<{ code: string; message: string; remediation: string }>,
): void {
	expect(result.ok).toBe(false);
	if (result.ok) return;
	expect(result.reasons[0]?.code).toBe(expected.code);
	expect(result.reasons[0]?.message).toBe(expected.message);
	expect(result.reasons[0]?.remediation).toContain(expected.remediation);
	expect(JSON.stringify(result)).not.toContain(marker);
}

describe("CD runtime startup privacy", () => {
	it("does not return an imported topology module's exception or path", async () => {
		await inFixture(async (home) => {
			const file = join(home, "topology.mjs");
			await writeFile(file, `throw new Error("${marker}");\n`);
			const result = await openCdRuntime({
				env: {},
				home,
				cwd: home,
				simulate: true,
				topologyFiles: [file],
			});
			expectRefusal(result, {
				code: "cd-topology-unreadable",
				message: "A CD topology file could not be read.",
				remediation: "Check the path",
			});
			if (result.ok) await result.value.close();
		});
	});

	it.each([
		{
			exports: { camps: [{ campId: marker }] },
			code: "cd-topology-invalid",
			message: "A CD topology declaration is invalid.",
			remediation: "A topology file",
		},
		{
			exports: { rails: [{ [marker]: true }] },
			code: "cd-topology-invalid",
			message: "A CD Rail declaration could not be read or validated.",
			remediation: "Export `rails`",
		},
		{
			exports: {
				camps: Array.from({ length: 2 }, () => ({
					campId: `${marker}/box`,
					yardId: marker,
					stationId: marker,
					provider: "self-hosted",
					regions: [],
					envType: "ci",
					management: "CAMP_MANAGEMENT_MANAGED",
				})),
			},
			code: "cd-topology-duplicate-camp",
			message: "A CD Camp is declared by more than one topology source.",
			remediation: "rename the Camp",
		},
		{
			exports: {
				camps: [
					{
						campId: `${marker}/box`,
						yardId: marker,
						stationId: "another-station",
						provider: "self-hosted",
						regions: [],
						envType: "ci",
						management: "CAMP_MANAGEMENT_MANAGED",
					},
				],
			},
			code: "cd-topology-station-mismatch",
			message: "A CD topology Camp belongs to another Station.",
			remediation: "Declare the Camp for this Station",
		},
		{
			exports: {
				rails: ["1", "2"].map((version) => ({
					id: marker,
					name: marker,
					version,
					approvedProviders: ["self-hosted"],
				})),
			},
			code: "cd-rail-conflict",
			message: "The CD topology declares conflicting Rails.",
			remediation: "Declare one Rail per Station",
		},
	])("does not echo private topology details for $code", async (fixture) => {
		await inFixture(async (home) => {
			const file = join(home, "topology.json");
			await writeFile(file, JSON.stringify(fixture.exports));
			const result = await openCdRuntime({
				env: { HOBO_STATION: marker },
				home,
				cwd: home,
				simulate: true,
				topologyFiles: [file],
			});
			expectRefusal(result, fixture);
			if (result.ok) await result.value.close();
		});
	});

	it("does not return a Kubernetes fleet file path or provider error", async () => {
		await inFixture(async (home) => {
			const result = await openCdRuntime({
				env: { HOBO_CD_KUBE_FLEET: join(home, `${marker}.json`) },
				home,
				cwd: home,
				simulate: true,
			});
			expectRefusal(result, {
				code: "cd-kube-fleet-invalid",
				message: "The Kubernetes fleet could not be read or initialized.",
				remediation: "Fix the HOBO_CD_KUBE_FLEET file",
			});
			if (result.ok) await result.value.close();
		});
	});

	it("does not expose Camp identifiers in a conductor conflict", async () => {
		await inFixture(async (home) => {
			const topologyFile = join(home, "topology.json");
			const fleetFile = join(home, "fleet.json");
			await writeFile(
				topologyFile,
				JSON.stringify({
					camps: [
						{
							campId: `${marker}/package`,
							yardId: marker,
							stationId: "local",
							provider: "npm",
							regions: [],
							envType: "production",
							management: "CAMP_MANAGEMENT_MANAGED",
						},
					],
				}),
			);
			await writeFile(
				fleetFile,
				JSON.stringify({
					ocm: {
						schemaVersion: "hobo.cd-kube-fleet.ocm/v1",
						hub: {
							schemaVersion: "hobo.cd-kube-fleet.hub/v1",
							name: "fixture-hub",
							kind: "HUB_KIND_OCM",
							apiBaseUrl: "https://hub.fixture.invalid",
							credentialRef: "owner://FIXTURE_CREDENTIAL",
							auth: "KUBE_AUTH_BEARER",
						},
						clusters: [{ campId: "fixture/cluster", cluster: "fixture" }],
						departureAction: "DEPARTURE_ACTION_ORPHAN_DATA",
					},
				}),
			);
			const result = await openCdRuntime({
				env: { HOBO_CD_KUBE_FLEET: fleetFile },
				home,
				cwd: home,
				simulate: false,
				topologyFiles: [topologyFile],
				openStore: () =>
					openCdStore(
						{ backend: "memory", simulated: true },
						{ now: Date.now },
					),
			});
			expectRefusal(result, {
				code: "cd-conductor-conflict",
				message:
					"Publication Camps and a Kubernetes fleet both need the conductor realizer.",
				remediation: "in separate hobo deploy runs",
			});
			if (result.ok) await result.value.close();
		});
	});

	it("sanitizes a topology reader failure during service startup and closes the journal", async () => {
		await inFixture(async (home) => {
			const journal = await openCdStore(
				{ backend: "memory", simulated: true },
				{ now: Date.now },
			);
			let closed = false;
			const opened = await openCdRuntime({
				env: {},
				home,
				cwd: home,
				simulate: true,
				openStore: async () => ({
					...journal,
					close: async () => {
						closed = true;
						await journal.close();
					},
				}),
				topology: [
					{
						camps: async () => {
							throw new Error(marker);
						},
						camp: async () => undefined,
					},
				],
			});
			expect(opened.ok).toBe(true);
			if (!opened.ok) return;
			await expect(
				startCdServer({
					runtime: opened.value,
					host: "127.0.0.1",
					port: 0,
					log: () => {},
				}),
			).rejects.toThrow("The CD service topology could not be read.");
			expect(closed).toBe(true);
		});
	});
});

describe("release isolation through authenticated CD runtime", () => {
	it("pins owner sessions and signed account evidence across all eleven commands", async () => {
		await inFixture(async (home) => {
			const north = await privacyOperator(home, "north");
			const south = await privacyOperator(home, "south");
			try {
				for (const f of [north, south]) {
					for (const verb of privacyVerbs) {
						const result = await f.post(verb);
						expect(result.value?.reason).toBe(
							verb === "inspect-source" ? "INSPECTED" : "ACCEPTED",
						);
						const previous = f.authorized.length;
						for (const variant of ["tenant", "project", "account", "actor"]) {
							const denial = await f.post(verb, variant);
							expect([401, 403]).toContain(denial.status);
							expect(denial.value?.evidenceRefs).toEqual([]);
						}
						expect(f.authorized.length).toBe(previous);
					}
					const observer = await f.privateObservations();
					expect(observer.authorized).toContain("cd");
					expect(observer.authorized).not.toContain("attest");
					expect(observer.response).toMatchObject({ isError: true });
					expect(JSON.stringify(observer.response)).toContain(
						"MCP_SCOPE_DENIED",
					);
					const history = await f.history();
					const accepted = history.filter(
						(e) => e.type === "release.CommandDecided",
					);
					expect(accepted).toHaveLength(10);
					expect(
						accepted.every(
							(e) => e.tenant === f.tenant && e.actor.id === f.actor.id,
						),
					).toBe(true);
					const other = f === north ? south : north;
					const captures = JSON.stringify([f.logs, history]);
					for (const value of [
						north.secretMarker,
						south.secretMarker,
						north.urlMarker,
						south.urlMarker,
						north.sessionMarker,
						south.sessionMarker,
						other.actor.id,
						other.approvalId,
						other.sourceId,
					])
						expect(captures).not.toContain(value);
				}
				expect(north.authorized).toHaveLength(10);
				expect(south.authorized).toHaveLength(10);
				expect(
					south.authorized.some((id) => north.authorized.includes(id)),
				).toBe(false);
			} finally {
				await Promise.all([north.close(), south.close()]);
			}
		});
	});
	it("withholds stale responses and reconciles a lost acknowledgment without disclosing its contents", async () => {
		await inFixture(async (home) => {
			const f = await privacyOperator(home, "north");
			try {
				for (const point of [
					"selection",
					"authorization",
					"pricing",
					"cutover",
					"dispatch",
					"readback",
				]) {
					f.controls.changeAt = point;
					const verb = point === "readback" ? "resolve-uncertain" : "execute";
					const before = f.controls.dispatches;
					const result = await f.post(verb, "valid", point);
					if (point !== "dispatch")
						expect(f.controls.dispatches, point).toBe(before);
					expect(result.status).toBeGreaterThanOrEqual(400);
					expect(f.authorized).toHaveLength(0);
					await f.approve();
				}
				f.controls.changeAt = "inspection";
				const held = await f.post("inspect-source");
				expect(held.status).toBe(401);
				expect(held.value?.evidenceRefs).toEqual([]);
				await f.approve();
				const version = f.controls.approved;
				f.controls.changeAt = "receipt";
				const lost = await f.post("execute", "valid", "lost", version);
				expect(lost.value).toMatchObject({
					reason: "UNKNOWN_OUTCOME",
					evidenceRefs: [],
				});
				expect(lost.value?.operationId).toBeUndefined();
				await f.approve();
				expect(
					(await f.post("execute", "valid", "lost", version)).value?.reason,
				).toBe("ACCEPTED");
				expect(f.authorized).toHaveLength(1);
				expect(
					(await f.post("recover", "valid", "old", version)).value?.reason,
				).toBe("STALE_PLAN");
				f.controls.withhold = true;
				for (let attempt = 0; attempt < 2; attempt++)
					expect(
						(await f.post("recover", "valid", "retry")).value?.reason,
					).toBe("UNKNOWN_OUTCOME");
				expect(f.authorized).toHaveLength(2);
				expect(JSON.stringify([f.logs, await f.history()])).not.toContain(
					f.urlMarker,
				);
			} finally {
				await f.close();
			}
		});
	});
});

it("keeps 100 interleaved cached responses, cancellations and owner revocations in their original tenant", async () => {
	await inFixture(async (home) => {
		const north = await privacyOperator(home, "north");
		const south = await privacyOperator(home, "south");
		const clients = [north, south];
		try {
			for (const f of clients) {
				const accepted = await f.post("execute");
				expect(accepted.value?.reason).toBe("ACCEPTED");
				expect(await f.dashboard("releases")).toBe(200);
				expect(await f.dashboard("releases", "tenant")).toBe(401);
				expect(await f.dashboard("audit")).toBeGreaterThanOrEqual(400);
			}
			for (let round = 0; round < 5; round++) {
				if (round === 1) north.revoke();
				if (round === 2) {
					await north.rotate();
					await north.approve();
					south.revoke();
				}
				if (round === 3) {
					await south.rotate();
					await south.approve();
				}
				const calls = clients.flatMap((f) =>
					Array.from({ length: 10 }, async (_, index) => {
						const ctrl = new AbortController();
						const other = f === north ? south : north;
						if (index === 0 || index === 5) ctrl.abort();
						const result = f.post(
							"execute",
							"valid",
							"execute",
							1,
							ctrl.signal,
						);
						if (ctrl.signal.aborted) {
							await expect(result).rejects.toMatchObject({
								name: "AbortError",
							});
							return;
						}
						const response = await result;
						if ((round === 1 && f === north) || (round === 2 && f === south)) {
							expect(response.status).toBe(401);
							expect(response.value?.evidenceRefs).toEqual([]);
						} else {
							expect(response.value?.reason).toBe("ACCEPTED");
							expect(response.value?.evidenceRefs).toEqual([f.approvalId]);
						}
						expect(JSON.stringify(response)).not.toContain(other.approvalId);
					}),
				);
				await Promise.all(calls);
			}
			for (const f of clients) {
				expect(f.authorized).toHaveLength(1);
				expect(
					(await f.history()).filter(
						(e) => e.type === "release.CommandDecided",
					),
				).toHaveLength(1);
			}
		} finally {
			await Promise.all(clients.map((f) => f.close()));
		}
	});
});
