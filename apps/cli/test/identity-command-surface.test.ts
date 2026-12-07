import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	IDENTITY_MIGRATION_SCHEMA,
	type IdentityMigrationRecord,
	type IdentityMigrationService,
} from "@hobo/identity-core";
import { afterEach, describe, expect, it } from "vitest";
import { HOBO_PROFILE_SCHEMA, saveHoboProfile } from "../src/hobo-profile.js";
import {
	createIdentityCommand,
	persistMigrationEvents,
} from "../src/identity-command.js";
import type { FlagFixture } from "./support/json-fixture.js";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function home(): string {
	const dir = mkdtempSync(join(tmpdir(), "hobo-identity-"));
	dirs.push(dir);
	return dir;
}

const progress: string[] = [];

function migrationRecord(
	overrides: Partial<IdentityMigrationRecord>,
): IdentityMigrationRecord {
	return {
		schemaVersion: IDENTITY_MIGRATION_SCHEMA,
		id: "mig-1",
		tenant: "acme",
		state: "ramping",
		reason: "adapter-change",
		mode: "jit",
		sourceAdapter: "source",
		targetAdapter: "target",
		mappingSpecHash: "sha256:mapping",
		cohortFlagId: "flag:cohort",
		rampPercent: 25,
		linkedPrincipals: 0,
		failedChecks: 0,
		links: {},
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		seq: 1,
		...overrides,
	};
}

async function run(
	args: readonly string[] = [],
	options: {
		readonly flags?: FlagFixture;
		readonly env?: NodeJS.ProcessEnv;
		readonly hoboHome?: string;
		readonly service?: Pick<IdentityMigrationService, "snapshot"> | null;
	} = {},
) {
	progress.length = 0;
	return createIdentityCommand({
		env: options.env ?? {},
		hoboHome: options.hoboHome ?? home(),
		...("service" in options && { service: options.service }),
	}).run({
		context: { cwd: "/" } as never,
		flags: (options.flags ?? {}) as never,
		args: [...args],
		emitProgress: (line: string) => {
			progress.push(line);
		},
	} as never);
}

describe("subcommand dispatch", () => {
	it("defaults to status", async () => {
		expect((await run([])).data as { subcommand: string }).toMatchObject({
			subcommand: "status",
		});
	});

	it("refuses an unknown subcommand, quoting it and listing both real ones", async () => {
		const result = await run(["cutover"]);
		expect(result.ok).toBe(false);
		expect(result.code).toBe("HOBO_IDENTITY_USAGE");
		expect(result.message).toContain("cutover");
		expect((result.data as { subcommands: string[] }).subcommands).toEqual([
			"status",
			"inspect",
		]);
	});

	it("explains that migration is policy-driven rather than just omitting the verbs", async () => {
		const remediation = ((await run(["start"])).remediation ?? []).join(" ");
		expect(remediation).toContain("Matching/policy-driven");
		expect(remediation).toContain("nothing required in the Bindle");
	});
});

describe("tenant resolution", () => {
	it("prefers a non-empty --tenant flag, then the env, then the profile", async () => {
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
		const tenantOf = async (flags: FlagFixture, env: NodeJS.ProcessEnv) =>
			(
				(await run(["inspect", "missing"], { hoboHome: dir, flags, env }))
					.data as { tenant: string }
			).tenant;
		expect(await tenantOf({ tenant: "flag" }, { HOBO_TENANT: "env" })).toBe(
			"flag",
		);
		expect(await tenantOf({ tenant: "" }, { HOBO_TENANT: "env" })).toBe("env");
		expect(await tenantOf({}, {})).toBe("acme");
		expect(
			(
				(await run(["inspect", "missing"], { hoboHome: home() })).data as {
					tenant: string;
				}
			).tenant,
		).toBe("local");
	});

	it("ignores an empty HOBO_TENANT", async () => {
		expect(
			(
				(
					await run(["inspect", "missing"], {
						hoboHome: home(),
						env: { HOBO_TENANT: "" },
					})
				).data as { tenant: string }
			).tenant,
		).toBe("local");
	});
});

describe("status with nothing in flight", () => {
	it("reports idle and says the dual path is available anyway", async () => {
		const result = await run(["status"]);
		expect(result.ok).toBe(true);
		expect(result.status).toBe("idle");
		expect(result.code).toBe("HOBO_IDENTITY_MIGRATION_IDLE");
		expect(result.message).toContain("no active identity migration");
		expect(result.message).toContain("zero Bindle config");
	});

	it("marks itself observe-only and dry-run", async () => {
		const data = (await run(["status"])).data as {
			observeOnly: boolean;
			bindleConfigRequired: boolean;
			canMigrate: { dryRun: boolean; continuousDefault: boolean };
		};
		expect(data.observeOnly).toBe(true);
		expect(data.bindleConfigRequired).toBe(false);
		expect(data.canMigrate.dryRun).toBe(true);
		expect(data.canMigrate.continuousDefault).toBe(true);
	});

	it("reports the dual-fixture adapters and oracle verdict", async () => {
		const fixtures = (
			(await run(["status"])).data as {
				dualFixtures: {
					sourceAdapter: string;
					targetAdapter: string;
					dualOracleOk: boolean;
					fidelity: unknown;
				};
			}
		).dualFixtures;
		expect(fixtures.sourceAdapter).toBeTruthy();
		expect(fixtures.targetAdapter).not.toBe(fixtures.sourceAdapter);
		expect([true, false]).toContain(fixtures.dualOracleOk);
		expect(fixtures.fidelity).toBeDefined();
	});

	it("shows the Matching signal a provider switch would produce", async () => {
		const signal = (
			(await run(["status"])).data as {
				matchingSignal: {
					tenant: string;
					sourceAdapter: string;
					targetAdapter: string;
				};
			}
		).matchingSignal;

		expect(signal.tenant).toBe("local");
		expect(signal.sourceAdapter).toBeTruthy();
		expect(signal.targetAdapter).not.toBe(signal.sourceAdapter);
	});

	it("emits the same line it returns", async () => {
		const result = await run(["status"]);
		expect(progress).toContain(result.message);
	});
});

describe("status with a migration in flight", () => {
	const record = migrationRecord({ failedChecks: 0 });

	it("reports the migration's state and ramp as the command's own status", async () => {
		const result = await run(["status"], {
			service: {
				snapshot: () => record,
			},
		});
		expect(result.ok).toBe(true);
		expect(result.code).toBe("HOBO_IDENTITY_MIGRATION_ACTIVE");
		expect(result.message).toContain("mig-1");
		expect(result.message).toContain("25%");
	});

	it("treats a service reporting nothing as idle", async () => {
		const result = await run(["status"], {
			service: {
				snapshot: () => null,
			},
		});
		expect(result.status).toBe("idle");
	});

	it("reads the on-disk event log when no service is wired", async () => {
		const dir = home();
		persistMigrationEvents(dir, []);
		const result = await run(["status"], { hoboHome: dir });
		expect(result.ok).toBe(true);
	});
});

describe("inspect", () => {
	const record = migrationRecord({ failedChecks: 2 });
	const service = {
		snapshot: () => record,
	};

	it("requires a migration id", async () => {
		for (const args of [["inspect"], ["inspect", ""]]) {
			const result = await run(args, { service });
			expect(result.ok).toBe(false);
			expect(result.code).toBe("HOBO_IDENTITY_INSPECT_USAGE");
			expect((result.remediation ?? []).join(" ")).toContain(
				"hobo identity status",
			);
		}
	});

	it("refuses an id that does not match the stored record", async () => {
		const result = await run(["inspect", "mig-other"], { service });
		expect(result.ok).toBe(false);
		expect(result.code).toBe("HOBO_IDENTITY_MIGRATION_NOT_FOUND");
		expect(result.message).toContain("mig-other");
		expect((result.data as { migrationId: string }).migrationId).toBe(
			"mig-other",
		);
	});

	it("names the tenant it searched in the refusal", async () => {
		const result = await run(["inspect", "mig-other"], {
			service,
			flags: { tenant: "acme" },
		});
		expect(result.message).toContain("acme");
		expect((result.data as { tenant: string }).tenant).toBe("acme");
	});

	it("refuses when there is no record at all, not only when the id differs", async () => {
		const result = await run(["inspect", "mig-1"], { service: null });
		expect(result.code).toBe("HOBO_IDENTITY_MIGRATION_NOT_FOUND");
	});

	it("returns the migration view with the can-migrate verdict beside it", async () => {
		const result = await run(["inspect", "mig-1"], { service });
		expect(result.ok).toBe(true);
		expect(result.status).toBe("ramping");
		expect(result.code).toBe("HOBO_IDENTITY_MIGRATION");
		const data = result.data as {
			migration: unknown;
			canMigrate: unknown;
			bindleConfigRequired: boolean;
		};
		expect(data.migration).toBeDefined();
		expect(data.canMigrate).toBeDefined();
		expect(data.bindleConfigRequired).toBe(false);
	});

	it("emits a progress line carrying the ramp and the failed dual checks", async () => {
		await run(["inspect", "mig-1"], { service });
		expect(progress.join(" ")).toContain("ramp=25%");
		expect(progress.join(" ")).toContain("dual-failed=2");
	});
});
