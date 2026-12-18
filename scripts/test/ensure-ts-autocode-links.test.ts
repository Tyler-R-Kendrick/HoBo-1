import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const linker = join(root, "scripts/dev/ensure-ts-autocode-links.mts");

describe("scripts/dev/ensure-ts-autocode-links.mts", () => {
	it("fetches pins before install and only installs when still unlinked", () => {
		const source = readFileSync(linker, "utf8");
		assert.match(source, /pins:fetch/);
		assert.doesNotMatch(
			source,
			/execFile\s*\(\s*["']pnpm["'],\s*\[\s*["']install["']/,
		);
		assert.doesNotMatch(
			source,
			/join\(\s*root,\s*["']node_modules\/ts-autocode-grounding/,
		);
		assert.match(
			source,
			/packages\/internal\/runtime\/core\/node_modules\/ts-autocode-grounding/,
		);
	});

	it("fails a repair with missing links before it can fetch or install again", () => {
		const checkout = mkdtempSync(join(tmpdir(), "hobo sibling repair "));
		try {
			const entry = join(checkout, "scripts/dev/ensure-ts-autocode-links.mts");
			mkdirSync(dirname(entry), { recursive: true });
			copyFileSync(linker, entry);
			const result = spawnSync(process.execPath, [entry], {
				cwd: checkout,
				encoding: "utf8",
				env: { ...process.env, PATH: "", HOBO_TS_AUTOCODE_LINK_REPAIR: "1" },
			});
			assert.equal(result.status, 1);
			assert.match(
				result.stderr,
				/ts-autocode sibling packages are not linked/u,
			);
		} finally {
			rmSync(checkout, { recursive: true, force: true });
		}
	});

	it("passes when sibling link markers are present", () => {
		const result = spawnSync(
			process.execPath,
			["--experimental-strip-types", linker],
			{ cwd: root, encoding: "utf8" },
		);
		assert.equal(result.status, 0, result.stderr || result.stdout);
	});
});
