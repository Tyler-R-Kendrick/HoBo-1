import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const repository = fileURLToPath(
	new URL("../../../../../../", import.meta.url),
);
function sharedPackages(root: string): string[] {
	const packages = join(root, "packages", "internal");
	const nested = readdirSync(join(packages, "core"), { withFileTypes: true })
		.filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
		.map((entry) => `core/${entry.name}`);
	const namedCore = readdirSync(packages, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.filter((entry) => existsSync(join(packages, entry.name, "core")))
		.map((entry) => `${entry.name}/core`);
	return [...nested, ...namedCore];
}

const shared = [
	...sharedPackages(repository),
	"data/eventstore-sqlite",
	"economics/pricing",
	"economics/broker",
	"economics/backend-routing",
	"economics/dispatcher",
	"manifest/provider",
	"runtime/wit",
] as const;
const extensions = new Set([
	".ts",
	".tsx",
	".mts",
	".cts",
	".js",
	".jsx",
	".mjs",
	".cjs",
	".json",
	".jsonc",
	".yaml",
	".yml",
	".toml",
	".cue",
	".proto",
	".wit",
]);

function containsReference(value: string): boolean {
	const decoded = value.replace(
		/\\(?:u\{([0-9a-f]{1,6})\}|u([0-9a-f]{4})|x([0-9a-f]{2}))/giu,
		(
			match,
			point: string | undefined,
			unit: string | undefined,
			byte: string | undefined,
		) => {
			const code = Number.parseInt(point ?? unit ?? byte ?? "", 16);
			return Number.isFinite(code) && code <= 0x10ffff
				? String.fromCodePoint(code)
				: match;
		},
	);
	return /alchemy/iu.test(decoded);
}

function references(root: string, packages: readonly string[]): string[] {
	const found: string[] = [];
	const pending: string[] = [];
	let visited = 0;
	const label = (path: string) => relative(root, path).split(sep).join("/");
	const inspect = (path: string) => {
		const info = lstatSync(path);
		if (++visited > 4096 || info.size > 4 * 1024 * 1024)
			throw new Error("provider isolation input exceeds its bounds");
		const name = label(path);
		if (
			info.isSymbolicLink() ||
			containsReference(name) ||
			containsReference(readFileSync(path, "utf8"))
		)
			found.push(name);
	};
	for (const name of packages) {
		const path = join(root, "packages", "internal", name);
		const info = lstatSync(path);
		if (info.isSymbolicLink() || !info.isDirectory()) {
			found.push(label(path));
			continue;
		}
		inspect(join(path, "package.json"));
		const testConfig = join(path, "vitest.config.ts");
		if (existsSync(testConfig)) inspect(testConfig);
		for (const part of [
			"src",
			"data-models",
			"contracts",
			"wit",
			"patterns",
			"scripts",
		]) {
			const entry = readdirSync(path, { withFileTypes: true }).find(
				(item) => item.name === part,
			);
			if (entry?.isSymbolicLink()) found.push(label(join(path, part)));
			else if (entry?.isDirectory()) pending.push(join(path, part));
		}
	}
	while (pending.length > 0) {
		const dir = pending.pop();
		if (!dir || ++visited > 4096)
			throw new Error("provider isolation input exceeds its bounds");
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isSymbolicLink()) found.push(label(path));
			else if (entry.isDirectory()) pending.push(path);
			else if (entry.isFile() && extensions.has(extname(entry.name)))
				inspect(path);
		}
	}
	return found.sort();
}

it("keeps shared runtime, pricing and policy packages independent of Alchemy", () => {
	expect(references(repository, shared)).toEqual([]);
});

it("discovers new core packages and checks their WIT and source files", () => {
	const root = mkdtempSync(join(tmpdir(), "hobo-provider-isolation-core-"));
	try {
		const first = join(root, "packages/internal/core/new-service");
		const second = join(root, "packages/internal/example/core");
		mkdirSync(join(first, "wit"), { recursive: true });
		mkdirSync(join(first, "patterns"), { recursive: true });
		mkdirSync(join(second, "src"), { recursive: true });
		writeFileSync(join(first, "package.json"), "{}");
		writeFileSync(join(second, "package.json"), "{}");
		writeFileSync(join(first, "wit/provider.wit"), "package alchemy:api;");
		writeFileSync(join(first, "patterns/template.ts"), 'import "alchemy";');
		writeFileSync(join(second, "src/provider.ts"), 'import "alchemy";');
		expect(references(root, sharedPackages(root))).toEqual([
			"packages/internal/core/new-service/patterns/template.ts",
			"packages/internal/core/new-service/wit/provider.wit",
			"packages/internal/example/core/src/provider.ts",
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("detects references in package metadata and nested source files", () => {
	const root = mkdtempSync(join(tmpdir(), "hobo-provider-isolation-"));
	try {
		const path = join(root, "packages", "internal", "core");
		mkdirSync(join(path, "src", "nested"), { recursive: true });
		writeFileSync(
			join(path, "package.json"),
			'{"dependencies":{"alchemy":"1"}}',
		);
		writeFileSync(
			join(path, "vitest.config.ts"),
			'import "@alchemy.run/example";',
		);
		writeFileSync(
			join(path, "src", "nested", "provider.ts"),
			'import "@ALCHEMY.run/example";',
		);
		writeFileSync(
			join(path, "src", "nested", "escaped.tsx"),
			String.raw`import "\u0061lchemy";`,
		);
		expect(references(root, ["core"])).toEqual([
			"packages/internal/core/package.json",
			"packages/internal/core/src/nested/escaped.tsx",
			"packages/internal/core/src/nested/provider.ts",
			"packages/internal/core/vitest.config.ts",
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it.skipIf(process.platform === "win32")(
	"does not follow a linked shared package root",
	() => {
		const root = mkdtempSync(join(tmpdir(), "hobo-provider-isolation-link-"));
		try {
			const target = join(root, "alternate");
			mkdirSync(join(target, "src"), { recursive: true });
			writeFileSync(join(target, "package.json"), "{}");
			mkdirSync(join(root, "packages", "internal"), { recursive: true });
			symlinkSync(target, join(root, "packages", "internal", "core"), "dir");
			expect(references(root, ["core"])).toEqual(["packages/internal/core"]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
);
