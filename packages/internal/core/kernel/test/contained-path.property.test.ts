import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import {
	type ArchiveLink,
	PathEscapeError,
	resolveInside,
} from "../src/contained-path.js";

const CHECK = { seed: 120817, numRuns: 400 };
const sandbox = mkdtempSync(join(tmpdir(), "hobo-contained-path-"));
afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

const segment = fc.constantFrom(
	"a",
	"b",
	"l",
	"m",
	".",
	"..",
	"",
	"a\\..",
	"n\0",
	"C:",
);
const relativePath = fc
	.array(segment, { minLength: 0, maxLength: 5 })
	.map((parts) => parts.join("/"));
const memberPath = fc.oneof(
	{ weight: 6, arbitrary: relativePath },
	{ weight: 1, arbitrary: relativePath.map((path) => `/${path}`) },
);
const linkTarget = fc.oneof(
	relativePath,
	fc.constantFrom("/", "/etc", "../outside", "../../outside", "l", "l/m"),
);
const existingEntry = fc.record({
	path: fc
		.array(fc.constantFrom("a", "b", "l", "m"), { minLength: 1, maxLength: 3 })
		.map((parts) => parts.join("/")),
	kind: fc.constantFrom("dir", "symlink"),
	target: linkTarget,
});
const archiveLink: fc.Arbitrary<ArchiveLink | undefined> = fc.option(
	fc.record({
		kind: fc.constantFrom("symlink", "hardlink"),
		target: linkTarget,
	}),
	{ nil: undefined },
);

function isWithin(root: string, path: string): boolean {
	return path === root || path.startsWith(`${root}${sep}`);
}

function exists(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

function deepestRealAncestor(path: string): string {
	let current = path;
	for (;;) {
		try {
			return realpathSync(current);
		} catch {
			current = dirname(current);
		}
	}
}

function plant(
	root: string,
	entry: Readonly<{ path: string; kind: string; target: string }>,
): void {
	const path = join(root, entry.path);
	try {
		mkdirSync(dirname(path), { recursive: true });
		if (exists(path)) return;
		if (entry.kind === "dir") mkdirSync(path);
		else symlinkSync(entry.target, path);
	} catch {
		return;
	}
}

function writeThrough(path: string, link: ArchiveLink | undefined): void {
	try {
		mkdirSync(dirname(path), { recursive: true });
		if (exists(path)) return;
		if (link?.kind === "symlink") symlinkSync(link.target, path);
		else writeFileSync(path, "member");
	} catch {
		return;
	}
}

describe("resolveInside", () => {
	it("returns only paths that stay inside the root lexically and physically", () => {
		fc.assert(
			fc.property(
				fc.array(existingEntry, { maxLength: 6 }),
				memberPath,
				archiveLink,
				(entries, member, link) => {
					const run = mkdtempSync(join(sandbox, "run-"));
					const root = join(run, "root");
					const outside = join(run, "outside");
					mkdirSync(root);
					mkdirSync(outside);
					for (const entry of entries) plant(root, entry);
					let contained: string;
					try {
						contained = resolveInside(root, member, link);
					} catch (error) {
						expect(error).toBeInstanceOf(PathEscapeError);
						return;
					}
					const realRoot = realpathSync(root);
					expect(isWithin(resolve(root), contained)).toBe(true);
					writeThrough(contained, link);
					expect(isWithin(realRoot, deepestRealAncestor(contained))).toBe(true);
					expect(readdirSync(outside)).toEqual([]);
				},
			),
			CHECK,
		);
	});

	it("refuses every escaping member shape", () => {
		const root = mkdtempSync(join(sandbox, "shapes-"));
		mkdirSync(join(root, "inner"));
		symlinkSync("../..", join(root, "up"));
		symlinkSync("/etc", join(root, "abs"));
		symlinkSync("inner", join(root, "ok"));
		symlinkSync("loop", join(root, "loop"));
		const refusals: ReadonlyArray<
			readonly [string, ArchiveLink | undefined, string]
		> = [
			["", undefined, "empty"],
			["a\0b", undefined, "nul"],
			["a\\b", undefined, "backslash"],
			["/etc/passwd", undefined, "absolute"],
			["C:/x", undefined, "absolute"],
			["a/../../x", undefined, "parent-segment"],
			["up/x", undefined, "symlink-escape"],
			["abs/x", undefined, "symlink-escape"],
			["loop/x", undefined, "symlink-loop"],
			["s", { kind: "symlink", target: "/etc" }, "link-escape"],
			["s", { kind: "symlink", target: "../x" }, "symlink-escape"],
			["inner/s", { kind: "symlink", target: "../../x" }, "symlink-escape"],
			["h", { kind: "hardlink", target: "../x" }, "link-escape"],
			["h", { kind: "hardlink", target: "/etc/passwd" }, "link-escape"],
		];
		for (const [member, link, reason] of refusals)
			expect(() => resolveInside(root, member, link), member).toThrow(
				expect.objectContaining({ reason }),
			);
		expect(resolveInside(root, "ok/./x//y")).toBe(
			join(resolve(root), "ok", "x", "y"),
		);
		expect(
			resolveInside(root, "inner/s", { kind: "symlink", target: "../ok" }),
		).toBe(join(resolve(root), "inner", "s"));
		expect(existsSync(join(root, "inner", "s"))).toBe(false);
	});
});
