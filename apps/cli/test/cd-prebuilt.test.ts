import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VercelFetch } from "@hobo/cloud-vercel/deployment-client";
import {
	createManualClock,
	createRuntimeLocalEventStore,
} from "@hobo/runtime-local";
import { afterEach, describe, expect, it } from "vitest";
import { parseCdVercelRevision } from "../src/_generated/cue/hobo/parse.js";
import { createCdPrebuiltProvider } from "../src/cd-placement.js";
import type { JsonObject } from "../src/json.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const bindingDigest = createHash("sha256").update("owner-only").digest("hex");
const revision = parseCdVercelRevision({
	teamId: "team_abc",
	projectId: "prj_cd",
	deploymentId: "dpl_staged",
	sha: SHA,
	previousDeploymentId: "dpl_live",
});
const program = {
	programId: "p-cd-api",
	deploymentId: "hobo-cd",
	resourceId: "cd-api",
	provider: "yard:hobo-cd",
	driver: "test",
	action: "apply" as const,
	stackName: "hobo-cd",
};
const close: (() => void)[] = [];
afterEach(() => {
	while (close.length) close.pop()?.();
});

function fixture() {
	const dataDir = mkdtempSync(join(tmpdir(), "hobo-cd-staged-"));
	close.push(() => rmSync(dataDir, { recursive: true, force: true }));
	const writes: string[] = [];
	const reads: string[] = [];
	const progress: string[] = [];
	const state = {
		production: "dpl_live",
		project: "prj_cd",
		record: {
			id: "dpl_staged",
			team: { id: "team_abc" },
			projectId: "prj_cd",
			target: "production",
			url: "hobo-staged.vercel.app",
			readyState: "READY",
			meta: {
				hoboSha: SHA,
				hoboFreight: `hobo-cd-${SHA}`,
				hoboCdBindingSha256: bindingDigest,
			},
		},
		outcome: "accepted",
		missing: false,
	};
	const answer = (status: number, body: JsonObject) => ({
		ok: status >= 200 && status < 300,
		status,
		async text() {
			return JSON.stringify(body);
		},
		async json() {
			return body;
		},
	});
	const fetch: VercelFetch = async (url, init) => {
		const parsed = new URL(url);
		expect(parsed.searchParams.get("teamId")).toBe("team_abc");
		const path = parsed.pathname;
		if (init.method === "GET") {
			reads.push(path);
			if (path === "/v9/projects/hobo-cd" || path === "/v9/projects/prj_cd")
				return answer(200, {
					id: state.project,
					targets: { production: { id: state.production } },
				});
			if (path === `/v13/deployments/${state.record.id}` && !state.missing)
				return answer(200, state.record);
		} else {
			writes.push(`${init.method} ${path}`);
			if (
				init.method === "POST" &&
				path === `/v10/projects/prj_cd/promote/${state.record.id}`
			) {
				if (state.outcome !== "unconfirmed") state.production = state.record.id;
				if (state.outcome !== "accepted")
					throw new Error("owner-only transport detail");
				return answer(201, {});
			}
		}
		return answer(404, { error: { code: "not_found", message: "not found" } });
	};
	function connect(selected = revision) {
		const store = createRuntimeLocalEventStore({
			dataDir,
			clock: createManualClock(),
		});
		close.push(() => store.close());
		return createCdPrebuiltProvider(
			{
				revision: selected,
				token: "tok_test",
				teamId: "team_abc",
				project: "hobo-cd",
				bindingDigest,
				store,
				emit: (message) => progress.push(message),
			},
			{ fetch },
		);
	}
	return { state, connect, writes, reads, progress };
}

describe("staged production delivery without checkout or build tools", () => {
	it("reads only the pinned deployment and serves the independently observed production pointer", async () => {
		const f = fixture();
		const provider = f.connect();
		const preview = await provider.preview(program);
		expect(preview.summary).toContain("dpl_staged");
		expect(f.reads).toEqual([]);
		const outputs = await provider.apply(program);
		expect(outputs).toMatchObject({
			deploymentId: "dpl_staged",
			promotedFrom: "dpl_live",
			scope: "team_abc",
			projectCreated: "false",
			gitSha: SHA,
		});
		expect(f.reads).toContain("/v13/deployments/dpl_staged");
		expect([...new Set(f.reads)].sort()).toEqual([
			"/v13/deployments/dpl_staged",
			"/v9/projects/hobo-cd",
			"/v9/projects/prj_cd",
		]);
		expect((await provider.refresh(program)).drift).toBe(false);
		f.state.production = "dpl_unrelated";
		expect((await provider.refresh(program)).drift).toBe(true);
		await expect(provider.apply(program)).rejects.toMatchObject({
			code: "STALE_PLAN",
		});
		await expect(provider.destroy(program)).rejects.toMatchObject({
			code: "RECOVERY_UNAVAILABLE",
		});
		expect(f.writes).toEqual(["POST /v10/projects/prj_cd/promote/dpl_staged"]);
		expect(JSON.stringify([outputs, preview, f.progress])).not.toContain(
			bindingDigest,
		);
	});
	it("confirms a lost reply by immutable identity, then recovers only by reviewed selection", async () => {
		const f = fixture();
		f.state.outcome = "lost";
		await expect(f.connect().apply(program)).resolves.toMatchObject({
			deploymentId: "dpl_staged",
		});
		await expect(f.connect().apply(program)).resolves.toMatchObject({
			deploymentId: "dpl_staged",
		});
		expect(f.writes).toHaveLength(1);
		const prior = parseCdVercelRevision({
			...revision,
			deploymentId: "dpl_live",
			previousDeploymentId: "dpl_staged",
		});
		f.state.record.id = prior.deploymentId;
		f.state.record.target = "preview";
		await expect(f.connect(prior).apply(program)).rejects.toMatchObject({
			code: "BUILD_REQUIRED",
		});
		expect(f.writes).toHaveLength(1);
		f.state.record.target = "production";
		await expect(f.connect(prior).apply(program)).resolves.toMatchObject({
			deploymentId: "dpl_live",
		});
		expect(f.writes).toEqual([
			"POST /v10/projects/prj_cd/promote/dpl_staged",
			"POST /v10/projects/prj_cd/promote/dpl_live",
		]);
		expect(f.progress.join(" ")).not.toContain("owner-only");
	});
	it("reopens an uncertain journal without a second mutation even before readback converges", async () => {
		const f = fixture();
		f.state.outcome = "unconfirmed";
		for (let n = 0; n < 2; n++)
			await expect(f.connect().apply(program)).rejects.toMatchObject({
				code: "UNKNOWN_OUTCOME",
			});
		f.state.production = "dpl_staged";
		await expect(f.connect().apply(program)).resolves.toMatchObject({
			deploymentId: "dpl_staged",
		});
		expect(f.writes).toHaveLength(1);
	});
	it("rejects missing, foreign, unready or mismatched builds before any write", async () => {
		const f = fixture();
		const candidate = f.state.record;
		const cases: [Partial<typeof candidate>, string][] = [
			[{ target: "preview" }, "BUILD_REQUIRED"],
			[{ target: "staging" }, "BUILD_REQUIRED"],
			[{ team: { id: "team_south" } }, "WRONG_TARGET"],
			[{ projectId: "prj_other" }, "WRONG_TARGET"],
			[{ readyState: "BUILDING" }, "SOURCE_PENDING"],
			[
				{ meta: { ...candidate.meta, hoboSha: "b".repeat(40) } },
				"INTEGRITY_MISMATCH",
			],
			[
				{ meta: { ...candidate.meta, hoboFreight: "other" } },
				"INTEGRITY_MISMATCH",
			],
			[
				{ meta: { ...candidate.meta, hoboCdBindingSha256: "wrong" } },
				"INTEGRITY_MISMATCH",
			],
			[{ url: "https://wrong.example/secret?query" }, "WRONG_TARGET"],
		];
		for (const [override, code] of cases) {
			f.state.record = { ...candidate, ...override };
			await expect(f.connect().apply(program)).rejects.toMatchObject({ code });
		}
		f.state.record = candidate;
		f.state.project = "prj_moved";
		await expect(f.connect().apply(program)).rejects.toMatchObject({
			code: "WRONG_TARGET",
		});
		f.state.missing = true;
		await expect(f.connect().apply(program)).rejects.toMatchObject({
			code: "BUILD_REQUIRED",
		});
		expect(f.writes).toEqual([]);
	});
});
