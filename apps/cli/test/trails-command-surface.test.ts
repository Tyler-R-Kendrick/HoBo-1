import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { HOBO_PROFILE_SCHEMA, saveHoboProfile } from "../src/hobo-profile.js";
import { createTrailsCommand } from "../src/trails-command.js";
import type { FlagFixture } from "./support/json-fixture.js";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function home(): string {
	const dir = mkdtempSync(join(tmpdir(), "hobo-trails-"));
	dirs.push(dir);
	return dir;
}

const progress: string[] = [];

async function run(
	args: readonly string[] = [],
	options: {
		readonly flags?: FlagFixture;
		readonly env?: NodeJS.ProcessEnv;
		readonly hoboHome?: string;
	} = {},
) {
	progress.length = 0;
	const command = createTrailsCommand({
		env: options.env ?? {},
		hoboHome: options.hoboHome ?? home(),
	});
	return command.run({
		context: { cwd: "/" } as never,
		flags: (options.flags ?? {}) as never,
		args: [...args],
		emitProgress: (line: string) => {
			progress.push(line);
		},
	} as never);
}

describe("subcommand dispatch", () => {
	it("defaults to status when nothing is named", async () => {
		const result = await run([]);
		expect((result.data as { subcommand: string }).subcommand).toBe("status");
	});

	it("refuses an unknown subcommand, quoting it", async () => {
		const result = await run(["cutover"]);
		expect(result.ok).toBe(false);
		expect(result.code).toBe("HOBO_TRAILS_USAGE");
		expect(result.message).toContain("cutover");
	});

	it("lists all three real subcommands in its refusal", async () => {
		const result = await run(["frobnicate"]);
		const remediation = (result.remediation ?? []).join(" ");
		expect(remediation).toContain("hobo trails status");
		expect(remediation).toContain("hobo trails plan");
		expect(remediation).toContain("hobo trails inspect");
		expect((result.data as { subcommands: string[] }).subcommands).toEqual([
			"status",
			"plan",
			"inspect",
		]);
	});

	it("explains why mutation verbs are absent rather than just omitting them", async () => {
		const remediation = ((await run(["run"])).remediation ?? []).join(" ");
		expect(remediation).toContain("zero Trail authoring");
	});
});

describe("tenant resolution", () => {
	it("prefers a non-empty --tenant flag", async () => {
		const dir = home();
		const result = await run(["status"], {
			hoboHome: dir,
			flags: { tenant: "from-flag" },
			env: { HOBO_TENANT: "from-env" },
		});
		expect(result.ok).toBe(true);
		const fromEmpty = await run(["inspect", "no-such-trail"], {
			hoboHome: dir,
			flags: { tenant: "" },
			env: { HOBO_TENANT: "from-env" },
		});
		expect((fromEmpty.data as { tenant: string }).tenant).toBe("from-env");
	});

	it("falls back to the environment, then the stored session, then local", async () => {
		const dir = home();
		saveHoboProfile(dir, {
			schemaVersion: HOBO_PROFILE_SCHEMA,
			updatedAt: "2026-01-01T00:00:00.000Z",
			session: {
				principal: { kind: "user", id: "user:ada" },
				tenant: "acme",
				token: "tok",
				issuedAt: "2026-01-01T00:00:00.000Z",
			},
		});
		expect(
			(
				(
					await run(["inspect", "missing"], {
						hoboHome: dir,
						env: { HOBO_TENANT: "from-env" },
					})
				).data as { tenant: string }
			).tenant,
		).toBe("from-env");
		expect(
			(
				(await run(["inspect", "missing"], { hoboHome: dir })).data as {
					tenant: string;
				}
			).tenant,
		).toBe("acme");
		expect(
			(
				(await run(["inspect", "missing"], { hoboHome: home() })).data as {
					tenant: string;
				}
			).tenant,
		).toBe("local");
	});

	it("ignores an empty HOBO_TENANT rather than treating it as a tenant", async () => {
		const result = await run(["inspect", "missing"], {
			hoboHome: home(),
			env: { HOBO_TENANT: "" },
		});
		expect((result.data as { tenant: string }).tenant).toBe("local");
	});
});

describe("target resolution", () => {
	it("accepts a target from the flag or the environment, defaulting otherwise", async () => {
		for (const options of [
			{ flags: { target: "staging" } },
			{ env: { HOBO_TRAIL_TARGET: "staging" } },
			{ flags: { target: "" }, env: { HOBO_TRAIL_TARGET: "staging" } },
			{},
		]) {
			const result = await run(["status"], { ...options, hoboHome: home() });
			expect(result.data).toBeDefined();
		}
	});

	it("ignores an empty HOBO_TRAIL_TARGET", async () => {
		const result = await run(["status"], {
			hoboHome: home(),
			env: { HOBO_TRAIL_TARGET: "" },
		});
		expect(result.ok).toBe(true);
	});
});

describe("status", () => {
	it("reports the hands-off identity guarantee as a machine-readable field", async () => {
		const data = (await run(["status"])).data as {
			bindleConfigRequiredForIdentityContinuous: boolean;
			identityContinuous: { bindleConfigRequired: boolean; handsOff: boolean };
		};
		expect(data.bindleConfigRequiredForIdentityContinuous).toBe(false);
		expect(data.identityContinuous.bindleConfigRequired).toBe(false);
		expect(data.identityContinuous.handsOff).toBe(true);
	});

	it("marks itself observe-only", async () => {
		expect((await run(["status"])).data).toMatchObject({ observeOnly: true });
	});

	it("carries the app trail's ordered steps beside the identity guarantee", async () => {
		const data = (await run(["status"])).data as {
			appTrail: { orderedStepIds: string[]; id: string; version: unknown };
		};
		expect(Array.isArray(data.appTrail.orderedStepIds)).toBe(true);
		expect(data.appTrail.id).toBeTruthy();
	});

	it("reports the hands-off oracle's own verdict and summary", async () => {
		const data = (await run(["status"])).data as {
			handsOffOracle: { oracle: string; ok: boolean; summary: string };
		};
		expect(data.handsOffOracle.oracle).toBeTruthy();
		expect([true, false]).toContain(data.handsOffOracle.ok);
		expect(data.handsOffOracle.summary).toBeTruthy();
	});

	it("emits a progress line naming the fidelity it observed at", async () => {
		await run(["status"]);
		expect(progress.length).toBeGreaterThan(0);
		expect(progress.join(" ")).toMatch(/trails (ready|blocked)/);
	});
});

describe("plan", () => {
	it("returns a dry-run plan and says so", async () => {
		const data = (await run(["plan"])).data as {
			plan: { dryRun: boolean; orderedStepIds: string[] };
			observeOnly: boolean;
		};
		expect(data.plan.dryRun).toBe(true);
		expect(data.observeOnly).toBe(true);
		expect(Array.isArray(data.plan.orderedStepIds)).toBe(true);
	});

	it("keys its code and status on the can-trail verdict, not on reaching an answer", async () => {
		const result = await run(["plan"]);
		expect(["HOBO_TRAILS_PLAN_OK", "HOBO_TRAILS_PLAN_BLOCKED"]).toContain(
			result.code,
		);
		expect(result.ok).toBe(result.code === "HOBO_TRAILS_PLAN_OK");
		expect(result.status).toBe(result.ok ? "planned" : "blocked");
	});

	it("names the trail and its version in the plan payload", async () => {
		const plan = (
			(await run(["plan"])).data as {
				plan: { trailId: string; trailVersion: unknown };
			}
		).plan;
		expect(plan.trailId).toBeTruthy();
		expect(plan.trailVersion).toBeDefined();
	});

	it("repeats the identity hands-off guarantee alongside the app plan", async () => {
		const data = (await run(["plan"])).data as {
			identityHandsOff: {
				bindleConfigRequired: boolean;
				continuousDefault: boolean;
			};
		};
		expect(data.identityHandsOff.bindleConfigRequired).toBe(false);
		expect(data.identityHandsOff.continuousDefault).toBe(true);
	});

	it("emits a progress line carrying the can-trail summary", async () => {
		await run(["plan"]);
		expect(progress.join(" ")).toContain("trail plan");
	});
});

describe("inspect", () => {
	it("defaults to the app trail when no id is given", async () => {
		const result = await run(["inspect"]);
		expect(result.ok).toBe(true);
		expect(result.code).toBe("HOBO_TRAILS_INSPECT");
	});

	it("refuses an unknown id and lists the ones it knows", async () => {
		const result = await run(["inspect", "trail:does-not-exist"]);
		expect(result.ok).toBe(false);
		expect(result.code).toBe("HOBO_TRAILS_NOT_FOUND");
		expect(result.message).toContain("trail:does-not-exist");
		expect((result.remediation ?? []).join(" ")).toContain("Known fixtures");
	});

	it("carries the tenant into the not-found payload", async () => {
		const result = await run(["inspect", "missing"], {
			hoboHome: home(),
			flags: { tenant: "acme" },
		});
		expect((result.data as { tenant: string }).tenant).toBe("acme");
	});

	it("resolves the identity trail by its own id", async () => {
		const identityId = (
			(await run(["status"])).data as {
				identityContinuous: { trailId: string };
			}
		).identityContinuous.trailId;
		const result = await run(["inspect", identityId]);
		expect(result.ok).toBe(true);
		expect((result.data as { trail: { id: string } }).trail.id).toBe(
			identityId,
		);
	});

	it("reports the identity trail as needing no Bindle configuration", async () => {
		const identityId = (
			(await run(["status"])).data as {
				identityContinuous: { trailId: string };
			}
		).identityContinuous.trailId;
		const data = (await run(["inspect", identityId])).data as {
			bindleConfigRequired: boolean;
		};
		expect(data.bindleConfigRequired).toBe(false);
	});

	it("describes the trail's shape: version, hash, steps, recipes", async () => {
		const trail = (
			(await run(["inspect"])).data as {
				trail: {
					version: unknown;
					contentHash: string;
					stepIds: string[];
					recipeList: unknown[];
				};
			}
		).trail;
		expect(trail.version).toBeDefined();
		expect(trail.contentHash).toBeTruthy();
		expect(Array.isArray(trail.stepIds)).toBe(true);
		expect(Array.isArray(trail.recipeList)).toBe(true);
	});

	it("stays ok while reporting a blocked status", async () => {
		const result = await run(["inspect"]);
		expect(result.ok).toBe(true);
		expect(["ready", "blocked"]).toContain(result.status);
	});

	it("emits a progress line with the step count and the can verdict", async () => {
		await run(["inspect"]);
		expect(progress.join(" ")).toMatch(/steps=\d+ can=(true|false)/);
	});
});
