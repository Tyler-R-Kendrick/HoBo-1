/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- command and store fixtures use narrowed casts in tests. */
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	CD_PLACEMENT_YARDS,
	CD_STORE_COORDINATES_HANDOFF,
	cdStoreCoordinatesText,
} from "@hobo/cd";
import {
	type CommandModule,
	createHoboCli,
	createUpCommand,
	type YardRuntime,
} from "@hobo/commands";
import {
	createInProcessExecutor,
	type IacProgram,
	type IacProvider,
} from "@hobo/control-plane";
import { createTrustedVault } from "@hobo/core";
import type { RuntimeLocalEventStore } from "@hobo/runtime-local";
import { afterEach, describe, expect, it } from "vitest";

import { parseCdVercelRevision } from "../src/_generated/cue/hobo/parse.js";
import {
	type CdPrebuiltDelivery,
	createCdLifecycleCommand,
	createCdVercelUpCommand,
	routePreparedPlacements,
	withYardOfferings,
} from "../src/cd-placement.js";
import {
	createComposedHoboCli,
	createDefaultYardRuntime,
} from "../src/index.js";

// `hobo cd plan` places the CD project's journal and its config where `hobo cd
// up` makes them: the journal on the fleet `prepare` provisions (Neon
// Claimable Postgres), the config in the owner's secret store. Neither is a
// provider this machine registers, so without these Yards the plan was
// rejected for both (`capability.port-unavailable`).

const REPOSITORY = path.resolve(
	fileURLToPath(new URL("../../../", import.meta.url)),
);
const CD_PROJECT = path.join(REPOSITORY, "apps", "cd");
let stores: RuntimeLocalEventStore[] = [];
afterEach(() => {
	for (const store of stores) store.close();
	stores = [];
});

function trackRuntimeLocalStore(runtime: YardRuntime): void {
	stores.push(runtime.store as RuntimeLocalEventStore);
}

function cdUpRunInput(): Parameters<CommandModule["run"]>[0] {
	return {
		verb: "up",
		args: [],
		flags: {},
		context: { cwd: CD_PROJECT, projectDir: CD_PROJECT },
		emitProgress: () => {},
	};
}

async function planCd() {
	const runtime = createDefaultYardRuntime({ env: {} });
	trackRuntimeLocalStore(runtime);
	const cli = createComposedHoboCli({ yardRuntime: runtime });
	const out = await cli.run(["cd", "plan", "--json"], {
		cwd: CD_PROJECT,
		env: {},
	});
	return JSON.parse(out.stdout);
}

describe("hobo cd plan places CD on its own Yards", () => {
	it("places the journal on its fleet's Yard and the config on the owner's store", async () => {
		const plan = await planCd();
		expect(plan.ok, JSON.stringify(plan.data?.remediations)).toBe(true);
		const providers = new Map<string, string>(
			plan.data.resources.map((r: { name: string; provider: string }) => [
				r.name,
				r.provider,
			]),
		);
		expect(providers.get("cd-journal")).toBe("yard:hobo-cd-journal");
		expect(providers.get("cd-config")).toBe("yard:hobo-cd-config");
	});

	it("places the API and the tick on CD's Vercel Yard, whatever this machine has registered", async () => {
		const plan = await planCd();
		expect(plan.ok, JSON.stringify(plan.data?.remediations)).toBe(true);
		const providers = new Map<string, string>(
			plan.data.resources.map((r: { name: string; provider: string }) => [
				r.name,
				r.provider,
			]),
		);
		expect(providers.get("cd-api")).toBe("yard:hobo-cd");
		expect(providers.get("cd-tick")).toBe("yard:hobo-cd");
	});
});

describe("hobo cd up hands each resource to whoever makes it", () => {
	const calls: string[] = [];
	const deploy: IacProvider = {
		id: "vercel-deploy:hobo-cd",
		preview: async (p) => {
			calls.push(`preview ${p.resourceId}`);
			return { summary: "", changes: 1 };
		},
		apply: async (p) => {
			calls.push(`apply ${p.resourceId}`);
			return { provider: "vercel" };
		},
		destroy: async (p) => {
			calls.push(`destroy ${p.resourceId}`);
		},
		refresh: async (p) => {
			calls.push(`refresh ${p.resourceId}`);
			return { drift: false, observed: {} };
		},
	};
	const program = (resourceId: string, provider: string): IacProgram => ({
		programId: `p-${resourceId}`,
		deploymentId: "hobo-cd",
		resourceId,
		provider,
		driver: "test",
		action: "apply",
		stackName: "hobo-cd",
	});

	it("records the journal and config prepare made, and deploys nothing for them", async () => {
		calls.length = 0;
		const iac = routePreparedPlacements(deploy);
		for (const [resource, yard] of [
			["cd-journal", "yard:hobo-cd-journal"],
			["cd-config", "yard:hobo-cd-config"],
		] as const) {
			expect((await iac.preview(program(resource, yard))).changes).toBe(0);
			expect(await iac.apply(program(resource, yard))).toEqual({
				provider: yard,
				realizedBy: "prepare",
			});
			// cd down never drops the journal's databases or the owner's store.
			await iac.destroy(program(resource, yard));
			expect((await iac.refresh(program(resource, yard))).drift).toBe(false);
		}
		expect(calls).toEqual([]);
	});

	it("refuses other resources merely assigned to a prepared Yard", async () => {
		calls.length = 0;
		const iac = routePreparedPlacements(deploy);
		for (const [resource, yard] of [
			["another-database", "yard:hobo-cd-journal"],
			["another-secret", "yard:hobo-cd-config"],
			["cd-config", "yard:hobo-cd-journal"],
		] as const) {
			for (const operation of [
				"preview",
				"apply",
				"destroy",
				"refresh",
			] as const) {
				await expect(iac[operation](program(resource, yard))).rejects.toThrow(
					/not prepared/u,
				);
			}
		}
		expect(calls).toEqual([]);
	});

	it("passes every other resource to the deploy provider", async () => {
		calls.length = 0;
		const iac = routePreparedPlacements(deploy);
		await iac.apply(program("cd-api", "@hobo/cloud-vercel"));
		await iac.destroy(program("cd-api", "@hobo/cloud-vercel"));
		expect(calls).toEqual(["apply cd-api", "destroy cd-api"]);
	});
});

const SYNTHETIC_ID = "00000000-0000-0000-0000-000000000000";
const COORDINATES = cdStoreCoordinatesText({
	siteUrl: "https://app.infisical.com",
	projectId: SYNTHETIC_ID,
	environment: "prod",
	secretPath: "/hobo-cd",
	identityId: SYNTHETIC_ID,
});

function preparedVault() {
	const vault = createTrustedVault();
	vault.put("VERCEL_TOKEN", "tok_test");
	vault.put("VERCEL_TEAM_ID", "team_abc");
	vault.put(CD_STORE_COORDINATES_HANDOFF, COORDINATES);
	return vault;
}

const revision = parseCdVercelRevision({
	teamId: "team_abc",
	projectId: "prj_cd",
	deploymentId: "dpl_staged",
	previousDeploymentId: "dpl_previous",
	sha: "a".repeat(40),
});
describe("hobo cd up promotes a staged production deployment", () => {
	it("binds the selected release to its Yard and the owner session without passing coordinates", async () => {
		const runtime = createDefaultYardRuntime({ env: {} });
		trackRuntimeLocalStore(runtime);
		const deployed: string[] = [];
		const progress: string[] = [];
		let seen: CdPrebuiltDelivery | undefined;
		let placedRuntime: YardRuntime | undefined;
		const up = createCdVercelUpCommand({
			credentials: preparedVault(),
			runtime,
			revision,
			prebuiltProvider: (delivery) => {
				seen = delivery;
				return {
					id: "fake",
					preview: async () => ({ summary: "", changes: 1 }),
					apply: async (program) => {
						deployed.push(program.resourceId);
						return { url: "hobo-cd-x.vercel.app" };
					},
					destroy: async () => {},
					refresh: async () => ({ drift: false, observed: {} }),
				};
			},
			upWith: (placed) => {
				placedRuntime = placed;
				return {
					implemented: true,
					run: async () => ({
						ok: true,
						status: "ok",
						code: "HOBO_OK",
						message: "",
						data: {},
					}),
				};
			},
		});
		const result = await up.run({
			...cdUpRunInput(),
			emitProgress: (line) => progress.push(line),
		});
		expect(result.ok).toBe(true);
		expect(seen).toMatchObject({
			token: "tok_test",
			teamId: "team_abc",
			project: "hobo-cd",
			revision,
			bindingDigest: createHash("sha256").update(COORDINATES).digest("hex"),
		});
		expect(seen).not.toHaveProperty("bundle");
		expect(seen).not.toHaveProperty("repoRoot");
		expect(seen).not.toHaveProperty("configuration");
		expect(JSON.stringify(result)).not.toContain(SYNTHETIC_ID);
		expect(progress.join("\n")).not.toContain(SYNTHETIC_ID);
		expect(progress.join("\n")).not.toContain("INFISICAL_");
		expect(placedRuntime?.registry.providers()).toEqual(
			expect.arrayContaining([
				"yard:hobo-cd",
				"yard:hobo-cd-journal",
				"yard:hobo-cd-config",
			]),
		);
		const iacRun = (resourceId: string, provider: string) =>
			placedRuntime?.executor?.run(
				{
					programId: `p-${resourceId}`,
					deploymentId: "hobo-cd",
					resourceId,
					provider,
					driver: "test",
					action: "apply",
					stackName: "hobo-cd",
				},
				{ id: "c", scope: "s", ttlSeconds: 60, ambient: false },
			);
		await iacRun("cd-journal", "yard:hobo-cd-journal");
		await iacRun("cd-api", "yard:hobo-cd");
		expect(deployed).toEqual(["cd-api"]);
	});

	it("refuses a foreign Yard before handing off the prepared owner credentials", async () => {
		const dir = fileURLToPath(
			new URL("./fixtures/relay-yards/other-provider/", import.meta.url),
		);
		const up = createCdVercelUpCommand({
			credentials: preparedVault(),
			runtime: createDefaultYardRuntime({ env: {} }),
			revision,
			prebuiltProvider: () => {
				throw new Error("received credentials");
			},
			upWith: () => {
				throw new Error("unexpected convergence");
			},
		});
		const result = await up.run({
			...cdUpRunInput(),
			context: { projectDir: dir, cwd: dir },
		});
		expect(result).toMatchObject({
			ok: false,
			code: "HOBO_CD_UP_YARD_PROVIDER",
		});
	});

	it("refuses without the owner's store session, before any provider is made", async () => {
		const vault = createTrustedVault();
		vault.put("VERCEL_TOKEN", "tok_test");
		const up = createCdVercelUpCommand({
			credentials: vault,
			runtime: createDefaultYardRuntime({ env: {} }),
			revision,
			prebuiltProvider: () => {
				throw new Error("must not deliver");
			},
			upWith: () => {
				throw new Error("must not converge");
			},
		});
		const result = await up.run(cdUpRunInput());
		expect(result).toMatchObject({
			ok: false,
			code: "HOBO_CD_UP_STORE_SESSION_REQUIRED",
			message: expect.stringContaining(
				"never sets the coordinates as Vercel variables",
			),
		});
	});

	it("requires an existing staged revision, including inside a source checkout", async () => {
		const up = createCdVercelUpCommand({
			credentials: preparedVault(),
			runtime: createDefaultYardRuntime({ env: {} }),
			upWith: () => {
				throw new Error("must not converge");
			},
		});
		expect((await up.run(cdUpRunInput())).code).toBe("BUILD_REQUIRED");
	});
	it("binds CLI flags to one run and refuses aliases, incomplete and duplicate selections before preparation", async () => {
		const selected: (typeof revision | undefined)[] = [];
		const module: CommandModule = {
			implemented: true,
			async run() {
				return {
					ok: true,
					status: "ok",
					code: "HOBO_OK",
					message: "",
					data: {},
				};
			},
		};
		const command = createCdLifecycleCommand({
			family: "cd",
			resolveProject: () => ({
				ok: true,
				source: "fixture",
				projectDir: CD_PROJECT,
			}),
			up: module,
			down: module,
			plan: module,
			prepare: async () => ({
				kind: "ready",
				steps: [],
				credentials: preparedVault(),
			}),
			upWith: (_vault, selection) => {
				selected.push(selection);
				return module;
			},
		});
		const args = [
			"up",
			"--staged-project",
			revision.projectId,
			"--staged-team",
			revision.teamId,
			"--staged-sha",
			revision.sha,
			"--from",
			revision.previousDeploymentId,
			"--staged-deployment",
		];
		const run = (values: string[]) =>
			command.run({ ...cdUpRunInput(), verb: "cd", args: values });
		expect((await run([...args, revision.deploymentId])).ok).toBe(true);
		expect((await run([...args, "latest.example"])).code).toBe(
			"BUILD_REQUIRED",
		);
		expect((await run(args)).code).toBe("BUILD_REQUIRED");
		expect(
			(
				await run([
					...args,
					revision.deploymentId,
					"--staged-team",
					revision.teamId,
				])
			).code,
		).toBe("BUILD_REQUIRED");
		expect((await run(["up"])).code).toBe("BUILD_REQUIRED");
		expect(selected).toEqual([revision]);
	});
	it("refuses a revision bound to a different owner before constructing the provider", async () => {
		const up = createCdVercelUpCommand({
			credentials: preparedVault(),
			runtime: createDefaultYardRuntime({ env: {} }),
			revision: parseCdVercelRevision({ ...revision, teamId: "team_south" }),
			prebuiltProvider: () => {
				throw new Error("must not hand off credentials");
			},
			upWith: () => {
				throw new Error("must not converge");
			},
		});
		expect((await up.run(cdUpRunInput())).code).toBe("WRONG_TARGET");
	});
	it("refuses without packages/internal/providers/cd/vercel instead of delivering a CD that cannot start", async () => {
		const elsewhere = path.join(REPOSITORY, "packages");
		const up = createCdVercelUpCommand({
			credentials: preparedVault(),
			runtime: createDefaultYardRuntime({ env: {} }),
			prebuiltProvider: () => {
				throw new Error("must not deliver");
			},
			upWith: () => {
				throw new Error("must not converge");
			},
		});
		const result = await up.run({
			...cdUpRunInput(),
			context: { cwd: elsewhere, projectDir: elsewhere },
		});
		expect(result).toMatchObject({
			ok: false,
			code: "HOBO_CD_UP_NO_DEPLOYABLE",
		});
	});
});

it("does not send the prepared journal or store to the provider on cd down", async () => {
	const base = createDefaultYardRuntime({ env: {} });
	trackRuntimeLocalStore(base);
	const destroyed: string[] = [];
	const iac: IacProvider = {
		id: "test",
		preview: async () => ({ summary: "", changes: 1 }),
		apply: async () => ({}),
		destroy: async (p) => {
			destroyed.push(p.resourceId);
		},
		refresh: async () => ({ drift: false, observed: {} }),
	};
	const runtime = {
		...base,
		registry: withYardOfferings(base.registry, CD_PLACEMENT_YARDS),
		executor: createInProcessExecutor({ iac }),
	};
	const up = createHoboCli({ commands: { up: createUpCommand({ runtime }) } });
	const result = await up.run(["up", "--json"], { cwd: CD_PROJECT, env: {} });
	expect(JSON.parse(result.stdout)).toMatchObject({
		ok: true,
		status: "deployed",
	});
	const cli = createComposedHoboCli({ yardRuntime: runtime });
	const down = await cli.run(["cd", "down", "--json"], {
		cwd: CD_PROJECT,
		env: {},
	});
	expect(JSON.parse(down.stdout)).toMatchObject({
		ok: true,
		status: "destroyed",
	});
	expect(destroyed).not.toContain("cd-journal");
	expect(destroyed).not.toContain("cd-config");
});

it("refuses CD up and down before an unguarded hosting supervisor is called", async () => {
	const base = createDefaultYardRuntime({ env: {} });
	trackRuntimeLocalStore(base);
	const called: string[] = [];
	const cli = createComposedHoboCli({
		yardRuntime: {
			...base,
			hostingExecution: {
				up: async () => {
					called.push("up");
					throw new Error("unexpected");
				},
				down: async () => {
					called.push("down");
					throw new Error("unexpected");
				},
			},
		},
	});
	for (const action of ["up", "down"] as const) {
		const result = await cli.run(["cd", action, "--json"], {
			cwd: CD_PROJECT,
			env: {},
		});
		expect(JSON.parse(result.stdout)).toMatchObject({
			ok: false,
			code: "HOBO_CD_PREPARED_PLACEMENT_UNAVAILABLE",
		});
	}
	const preview = await cli.run(["cd", "up", "--what-if", "--json"], {
		cwd: CD_PROJECT,
		env: {},
	});
	expect(JSON.parse(preview.stdout).code).not.toBe(
		"HOBO_CD_PREPARED_PLACEMENT_UNAVAILABLE",
	);
	expect(called).toEqual([]);
});
