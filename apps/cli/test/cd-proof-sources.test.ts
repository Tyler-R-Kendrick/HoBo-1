import { channel } from "node:diagnostics_channel";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stageReleaseApplication } from "../src/cd-release-sources.js";
import { releaseFixture } from "./support/cd-release-inputs.js";
import { servePublishedSources } from "./support/cd-source-server.js";

it.each([
	["git", "BUILD_REQUIRED", 6],
	["npm", "source-upstream-invalid", 1],
	["https", "INTEGRITY_MISMATCH", 1],
] as const)(
	"rejects %s recipes without checking out or building source",
	async (family, code, requests) => {
		const home = await mkdtemp(join(tmpdir(), "hobo-recipe-"));
		const server = await servePublishedSources();
		const processes = channel("child_process");
		let builds = 0;
		const spawned = () => {
			builds++;
		};
		processes.subscribe(spawned);
		try {
			server.onlyRecipe();
			const { submit, runtime, digest } = await releaseFixture(
				home,
				family,
				false,
				server.transfer,
			);
			try {
				const result = await submit();
				expect(result).toMatchObject({
					ok: false,
					reasons: [{ code }],
				});
				expect(await runtime.cd.artifacts.has(digest)).toBe(false);
				expect(server.denied).toEqual([]);
				expect(builds).toBe(0);
				expect(server.reads).toHaveLength(requests);
			} finally {
				await runtime.close();
			}
		} finally {
			processes.unsubscribe(spawned);
			await server.close();
			await rm(home, { recursive: true, force: true });
		}
	},
);
it("refuses reference recovery when the original goes away", async () => {
	const home = await mkdtemp(join(tmpdir(), "hobo-reference-"));
	try {
		const { runtime, submit, state, id } = await releaseFixture(home, "https");
		try {
			state.referenceOnly = true;
			expect((await submit()).ok).toBe(true);
			const stage = () => stageReleaseApplication(runtime, id, "web");
			expect((await stage()).ok).toBe(true);
			state.offline = true;
			expect(await stage()).toMatchObject({
				ok: false,
				reasons: [{ code: "RECOVERY_UNAVAILABLE" }],
			});
		} finally {
			await runtime.close();
		}
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});

it("revalidates an evicted file once and verifies its bytes before staging", async () => {
	const home = await mkdtemp(join(tmpdir(), "hobo-evicted-"));
	const server = await servePublishedSources();
	try {
		const { runtime, submit, id } = await releaseFixture(
			home,
			"https",
			false,
			server.transfer,
		);
		try {
			expect((await submit()).ok).toBe(true);
			const retention = runtime.releaseRetention;
			if (!retention) throw new Error("Retention unavailable.");
			const view = await runtime.cd.releases.get(id, runtime.ctx);
			const freight = view?.bindings[0]?.freightId;
			if (!freight) throw new Error("Missing binding.");
			const manifest = (await runtime.cd.freight.get(freight))?.manifest;
			const file = manifest?.artifacts.find((ref) =>
				ref.name.startsWith("files/"),
			);
			if (!file) throw new Error("Missing application file.");
			const hex = file.digest.slice(7);
			const path = join(
				home,
				"cd",
				"artifacts",
				"blobs",
				"sha256",
				hex.slice(0, 2),
				hex,
			);
			const bytes = await readFile(path);
			await rm(path);
			let repairs = 0;
			let corrupt = false;
			const stage = () =>
				stageReleaseApplication(
					{
						...runtime,
						releaseRetention: {
							...retention,
							authorize: async (scope, ctx) => {
								const p = await retention.authorize(scope, ctx);
								return p && { ...p, mode: "cache" };
							},
							revalidate: async ({ source }) => {
								repairs++;
								await writeFile(
									path,
									corrupt ? Buffer.alloc(bytes.length) : bytes,
								);
								return { ok: true, value: source };
							},
						},
					},
					id,
					"web",
				);
			expect((await stageReleaseApplication(runtime, id, "web")).ok).toBe(
				false,
			);
			expect(await stage()).toMatchObject({
				ok: true,
				value: { retention: { mode: "cache" } },
			});
			expect(repairs).toBe(1);
			expect((await stage()).ok).toBe(true);
			expect(repairs).toBe(1);
			await rm(path);
			corrupt = true;
			expect((await stage()).ok).toBe(false);
			expect(repairs).toBe(2);
		} finally {
			await runtime.close();
		}
	} finally {
		await server.close();
		await rm(home, { recursive: true, force: true });
	}
});
