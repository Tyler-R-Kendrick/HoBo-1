import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { tsxFindings } from "../checks/tsx-runner.mts";

const STANDARDS = join(
	import.meta.dirname,
	"..",
	"checks",
	"technical-standards.ts",
);

const lines = (file: string, text: string) =>
	tsxFindings(file, text).map((finding) => finding.line);

describe("tsx runner guard", () => {
	it("rejects --import tsx in every spelling", () => {
		assert.deepEqual(lines("README.md", "node --import tsx scripts/a.ts"), [1]);
		assert.deepEqual(lines("a.yml", "run: node --import=tsx x.ts"), [1]);
		assert.deepEqual(lines("a.sh", 'NODE_OPTIONS="--import tsx" node a'), [1]);
		assert.deepEqual(lines("a.sh", "node --loader tsx/esm a.ts"), [1]);
		assert.deepEqual(
			lines("a.ts", 'spawn(node, [\n\t"--import",\n\t"tsx",\n\tfile,\n]);'),
			[2],
		);
	});

	it("rejects npx, pnpm exec and the tsx binary", () => {
		assert.deepEqual(lines("docs/a.md", "npx tsx scripts/a.ts"), [1]);
		assert.deepEqual(lines("a.sh", "pnpm exec tsx --version"), [1]);
		assert.deepEqual(lines("a.sh", "pnpm dlx tsx a.ts"), [1]);
		assert.deepEqual(lines("a.sh", "./node_modules/.bin/tsx a.ts"), [1]);
		assert.deepEqual(lines("a.sh", "set -e; tsx scripts/a.ts"), [1]);
		assert.deepEqual(lines("a.yml", "  run: tsx watch src/main.mts"), [1]);
	});

	it("rejects tsx module imports", () => {
		assert.deepEqual(
			lines("a.ts", 'const { tsImport } = await import("tsx/esm/api");'),
			[1],
		);
		assert.deepEqual(lines("a.ts", 'import { register } from "tsx";'), [1]);
		assert.deepEqual(lines("a.ts", 'require.resolve("tsx")'), [1]);
	});

	it("rejects a tsx dependency in any package.json field", () => {
		const manifest = JSON.stringify(
			{ name: "x", devDependencies: { typescript: "6.0.3", tsx: "^4" } },
			null,
			"\t",
		);
		assert.deepEqual(tsxFindings("packages/x/package.json", manifest), [
			{
				file: "packages/x/package.json",
				line: 5,
				text: "devDependencies.tsx",
			},
		]);
		assert.equal(
			tsxFindings(
				"package.json",
				JSON.stringify({ dependencies: { tsx: "4.23.15" } }),
			).length,
			1,
		);
		assert.equal(
			tsxFindings(
				"package.json",
				JSON.stringify({ scripts: { dev: "tsx src/main.ts" } }),
			).length,
			1,
		);
	});

	it("accepts .tsx files, globs and JSX settings", () => {
		for (const [file, text] of [
			["biome.json", '"includes": ["**/*.{ts,tsx}", "src/**/*.tsx"]'],
			["tsconfig.json", '"jsx": "react-jsx", "include": ["src/**/*.tsx"]'],
			["package.json", '{"scripts":{"lint":"eslint . --ext ts,tsx"}}'],
			["components.json", '{"tsx": true}'],
			["a.ts", "const SOURCE = /\\.(?:ts|tsx|mts|cts)$/u;"],
			["a.ts", '["tsx", ts.ScriptKind.TSX],'],
			["a.ts", 'loader: path.endsWith(".tsx") ? "tsx" : "ts",'],
			["docs/a.md", "```tsx\nexport const A = () => <div />;\n```"],
			["docs/a.md", "Edit `src/App.tsx` and run `pnpm test`."],
			["a.sh", "node --import ./scripts/lib/ts-loader.mts scripts/a.ts"],
		] as const)
			assert.deepEqual(tsxFindings(file, text), [], `${file}: ${text}`);
	});

	it("leaves evidence transcripts, experience records and vendored skills alone", () => {
		for (const file of [
			".optimizexp/features/a/evidence/b/terminal.txt",
			".optimizexp/features/a/EXPERIENCE.md",
			".agents/skills/impeccable/scripts/live.mjs",
			"external/ts-autocode/README.md",
		])
			assert.deepEqual(tsxFindings(file, "node --import tsx a.ts"), []);
	});

	it("fails the standards check on a staged tsx runner", () => {
		const repo = mkdtempSync(join(tmpdir(), "tsx-runner-"));
		try {
			const write = (file: string, text: string) => {
				mkdirSync(dirname(join(repo, file)), { recursive: true });
				writeFileSync(join(repo, file), text);
			};
			const git = (...args: string[]) =>
				execFileSync("git", args, { cwd: repo, stdio: "ignore" });
			git("init", "-q");
			write(
				"package.json",
				JSON.stringify({ devDependencies: { typescript: "6.0.3" } }),
			);
			write("pnpm-lock.yaml", "typescript@6.0.3:\n");
			write(
				"AGENTS.md",
				"Protobuf, CUE, Parse, don't validate, PACT. Not `.tsx` runner.\n",
			);
			write("docs/run.md", "Run `node scripts/a.ts`.\n");
			git("add", ".");
			const clean = spawnSync(process.execPath, [STANDARDS, "--staged"], {
				cwd: repo,
				encoding: "utf8",
			});
			assert.equal(clean.status, 0, clean.stderr);
			write("docs/run.md", "Run `npx tsx scripts/a.ts`.\n");
			git("add", ".");
			const dirty = spawnSync(process.execPath, [STANDARDS, "--staged"], {
				cwd: repo,
				encoding: "utf8",
			});
			assert.equal(dirty.status, 1);
			assert.match(dirty.stderr, /does not use the tsx runner/u);
			assert.match(dirty.stderr, /docs\/run\.md:1: Run `npx tsx/u);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});
});
