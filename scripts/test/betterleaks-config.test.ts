import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { findBetterleaks } from "../checks/secrets-staged.mts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const CONFIG = join(ROOT, ".betterleaks.toml");
const BETTERLEAKS = findBetterleaks();

function generatedGithubToken(): string {
	const alphabet =
		"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
	const body = [...randomBytes(36)]
		.map((byte) => alphabet[byte % alphabet.length])
		.join("");
	return `ghp_${body}`;
}

describe(".betterleaks.toml", () => {
	it("extends the default rule set", () => {
		assert.match(
			readFileSync(CONFIG, "utf8"),
			/^\[extend\]\r?\nuseDefault = true$/mu,
		);
	});

	it("loads rules and detects a credential outside the allowlists", {
		skip: BETTERLEAKS === undefined && "betterleaks is not installed",
	}, () => {
		const bin = BETTERLEAKS ?? "betterleaks";
		const check = spawnSync(bin, ["config", "check", "--config", CONFIG], {
			encoding: "utf8",
		});
		assert.equal(check.status, 0, check.stderr);
		const rules = /OK: (\d+) rules/u.exec(`${check.stdout}${check.stderr}`);
		assert.ok(rules?.[1] && Number(rules[1]) > 0, check.stdout);

		const dir = mkdtempSync(join(tmpdir(), "hobo-betterleaks-config-"));
		try {
			writeFileSync(
				join(dir, "deploy.ts"),
				`const token = "${generatedGithubToken()}";\n`,
			);
			const scan = spawnSync(
				bin,
				[
					"dir",
					"--config",
					CONFIG,
					"--redact",
					"--no-banner",
					"--exit-code",
					"7",
					dir,
				],
				{ encoding: "utf8" },
			);
			assert.equal(scan.status, 7, `${scan.stdout}${scan.stderr}`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
