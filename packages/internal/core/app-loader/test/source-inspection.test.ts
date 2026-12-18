import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import example from "../data-models/fixtures/project_import/valid/staging.json" with {
	type: "json",
};
import {
	inspectSource,
	sourceImportExample,
} from "../src/source-inspection.js";

const projects: string[] = [];
function fixture(files: Record<string, string>) {
	const root = mkdtempSync(join(tmpdir(), "source-preview-"));
	projects.push(root);
	for (const [file, body] of Object.entries(files)) {
		const path = join(root, file);
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, body);
	}
	return root;
}
afterEach(() => {
	for (const root of projects.splice(0))
		rmSync(root, { force: true, recursive: true });
});

it("pins a reviewed selection and workspace lock without loading package scripts", async () => {
	const root = fixture({
		"api/main.py": "",
		"api/pyproject.toml": "",
		"site/package.json": JSON.stringify({
			scripts: { build: "exit 2", start: "sensitive-script" },
			dependencies: { next: "*" },
		}),
		"pnpm-lock.yaml": "1",
		".env.local": "do-not-read",
	});
	expect(await inspectSource(root)).toMatchObject({
		ok: false,
		reason: expect.stringContaining("Multiple build roots"),
	});
	const chosen = { root: "site" };
	const scan = await inspectSource(root, chosen);
	expect(scan).toMatchObject({
		ok: true,
		settings: {
			manager: "pnpm",
			framework: "next",
			build: ["pnpm", "run", "build"],
			output: ".next",
		},
		missing: [],
		origin: { manager: "workspace/pnpm-lock.yaml" },
	});
	expect(JSON.stringify(scan)).not.toMatch(
		/sensitive-script|do-not-read|exit 2/,
	);
	expect(JSON.stringify(await inspectSource(root, chosen))).toBe(
		JSON.stringify(scan),
	);
	writeFileSync(join(root, "pnpm-lock.yaml"), "2");
	const next = await inspectSource(root, chosen);
	if (!scan.ok || !next.ok) throw new Error("Expected source");
	expect(next.planDigest).not.toBe(scan.planDigest);
	expect(await inspectSource(root, { root: "api" })).toMatchObject({
		settings: { kind: "python", start: ["python", "main.py"] },
	});
});

it("pins Go, Docker, static and image metadata and withholds incomplete requests", async () => {
	for (const [file, kind] of [
		["main.go", "go"],
		["index.html", "static"],
		["Dockerfile", "docker"],
	] as const) {
		const root = fixture({ [file]: "EXPOSE 443" });
		if (kind === "go") writeFileSync(join(root, "go.mod"), "module site");
		expect(await inspectSource(root)).toMatchObject({
			ok: true,
			settings: { kind, port: kind === "docker" ? 443 : 8080 },
			missing: [],
		});
	}
	const directory = fixture({ "package.json": "{}" });
	expect(await inspectSource(directory)).toMatchObject({
		buildRequest: null,
		missing: expect.arrayContaining(["Define scripts.start or add server.js."]),
	});
	const image = `registry.example/team/service@sha256:${"a".repeat(64)}`;
	expect(
		await inspectSource(directory, { image, settings: { port: 5000 } }),
	).toMatchObject({ ok: true, buildRequest: { image, port: 5000 } });
	expect(
		await inspectSource(directory, {
			image: "registry.example/team/service:latest",
		}),
	).toMatchObject({ ok: false });
});

it("refuses paths outside authority and detects ambiguous runtimes and managers", async () => {
	const outside = fixture({ "index.html": "" });
	const repo = fixture({
		Dockerfile: "",
		"package.json": "{}",
		"package-lock.json": "{}",
		"yarn.lock": "",
	});
	symlinkSync(outside, join(repo, "link"), "dir");
	for (const root of ["link", "../", "/tmp", "link/subfolder", "x/../file"])
		expect((await inspectSource(repo, { root })).ok).toBe(false);
	expect(await inspectSource(repo)).toMatchObject({
		ok: false,
		reason: expect.stringContaining("Ambiguous"),
	});
	expect(
		await inspectSource(repo, { settings: { kind: "node" } }),
	).toMatchObject({ ok: false, reason: expect.stringContaining("managers") });
	expect(await inspectSource(fixture({ "Cargo.toml": "" }))).toMatchObject({
		ok: false,
	});
	symlinkSync(join(outside, "index.html"), join(repo, "main.go"));
	expect(
		await inspectSource(repo, { settings: { kind: "docker" } }),
	).toMatchObject({ ok: false });
});

it("matches the published precedence example and rejects stale, conflicting and unsupported declarations", async () => {
	const root = fixture({ "index.html": "ok" });
	const file = join(root, "hobo.import.json");
	const save = <T>(value: T) => writeFileSync(file, JSON.stringify(value));
	expect(sourceImportExample).toEqual(example);
	save(example);
	const request = { environment: "staging", settings: { port: 4500 } } as const;
	const result = await inspectSource(root, request);
	if (!result.ok) throw new Error(result.reason);
	expect(result.settings.port).toBe(4500);
	expect(result.origin.port).toBe("invocation");
	expect(await inspectSource(root, { environment: "staging" })).toMatchObject({
		settings: { port: 4100 },
		origin: { port: "hobo.import.json/staging" },
	});
	expect(await inspectSource(root)).toMatchObject({ settings: { port: 4000 } });
	save({ ...example, sourceDigest: result.sourceDigest });
	expect(await inspectSource(root, request)).toMatchObject({
		planDigest: result.planDigest,
	});
	writeFileSync(join(root, "index.html"), "new");
	expect(await inspectSource(root)).toMatchObject({
		ok: false,
		reason: expect.stringContaining("Stale"),
	});
	save(example);
	expect((await inspectSource(root, { root: "other" })).ok).toBe(false);
	for (const value of [
		{ ...example, schema: "later" },
		{ ...example, defaults: { token: "private-canary" } },
		{ ...example, defaults: { port: 70000 } },
	]) {
		save(value);
		const response = await inspectSource(root);
		expect(response.ok).toBe(false);
		expect(JSON.stringify(response)).not.toContain("private-canary");
	}
});

it("respects a native declaration without loading the entrypoint", async () => {
	const root = fixture({
		"hobo.bindle.json": JSON.stringify({
			schemaVersion: "hobo.bindle/v1",
			entrypoint: "app.ts",
		}),
		"package.json": "{}",
		"app.ts": 'throw new Error("not executed")',
	});
	expect(await inspectSource(root)).toMatchObject({
		ok: true,
		settings: { kind: "bindle", build: ["hobo", "build"] },
		origin: { kind: "hobo.bindle.json" },
	});
	for (const settings of [
		{ kind: "node" },
		{ port: 8080 },
		{ output: "dist" },
	] as const)
		expect((await inspectSource(root, { settings })).ok).toBe(false);
	rmSync(join(root, "app.ts"));
	expect((await inspectSource(root)).ok).toBe(false);
	symlinkSync(join(root, "package.json"), join(root, "app.ts"));
	expect((await inspectSource(root)).ok).toBe(false);
});
it("agrees with the precedence model for all layer selections at both port boundaries", async () => {
	const root = fixture({ "index.html": "" });
	for (let mask = 0; mask < 8; mask++) {
		for (const port of [1, 65535]) {
			const fromDeclaration = Boolean(mask & 1);
			const fromEnvironment = Boolean(mask & 2);
			const fromInvocation = Boolean(mask & 4);
			writeFileSync(
				join(root, "hobo.import.json"),
				JSON.stringify({
					schema: "hobo.import/v1",
					root: ".",
					defaults: fromDeclaration ? { port } : {},
					staging: fromEnvironment ? { port: 65536 - port } : {},
				}),
			);
			const result = await inspectSource(root, {
				environment: "staging",
				settings: fromInvocation ? { port: 4567 } : {},
			});
			const candidates = [
				{ port: 8080, origin: "index.html" },
				...(fromDeclaration
					? [{ port, origin: "hobo.import.json/defaults" }]
					: []),
				...(fromEnvironment
					? [{ port: 65536 - port, origin: "hobo.import.json/staging" }]
					: []),
				...(fromInvocation ? [{ port: 4567, origin: "invocation" }] : []),
			];
			const winner = candidates.at(-1);
			expect(result).toMatchObject({
				settings: { port: winner?.port },
				origin: { port: winner?.origin },
			});
		}
	}
});

it("requires an independent content pin for non-image requests and fences output links", async () => {
	const root = fixture({ "index.html": "site", "assets/style.css": "old" });
	const witness = async ({ metadataDigest }: { metadataDigest: string }) => ({
		metadataDigest,
		snapshotDigest: `sha256:${"b".repeat(64)}`,
	});
	const review = await inspectSource(root);
	expect(review).toMatchObject({
		ok: true,
		requiresSnapshot: true,
		buildRequest: null,
	});
	const first = await inspectSource(root, {}, witness);
	if (!first.ok || !first.buildRequest)
		throw new Error("Expected approved snapshot");
	expect(first.buildRequest.snapshotDigest).toBe(`sha256:${"b".repeat(64)}`);
	writeFileSync(join(root, "assets/style.css"), "new");
	const changed = await inspectSource(root, {}, async ({ metadataDigest }) => ({
		metadataDigest,
		snapshotDigest: `sha256:${"c".repeat(64)}`,
	}));
	if (!changed.ok) throw new Error(changed.reason);
	expect(changed.sourceDigest).toEqual(first.sourceDigest);
	expect(changed.planDigest).not.toEqual(first.planDigest);
	expect(
		(
			await inspectSource(root, {}, async () => ({
				metadataDigest: "stale",
				snapshotDigest: first.sourceDigest,
			}))
		).ok,
	).toBe(false);
	const other = fixture({});
	const settings = { output: "build/output" };
	const replaced = await inspectSource(root, { settings }, async (input) => {
		symlinkSync(other, join(root, "build"), "dir");
		return witness(input);
	});
	expect(replaced.ok).toBe(false);
	expect((await inspectSource(root, { settings })).ok).toBe(false);
	const vite = fixture({
		"package.json": JSON.stringify({
			dependencies: { vite: "1" },
			scripts: { build: "vite build" },
		}),
		"package-lock.json": "{}",
	});
	symlinkSync(other, join(vite, "dist"), "dir");
	expect((await inspectSource(vite)).ok).toBe(false);
});
