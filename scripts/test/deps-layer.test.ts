import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

const script = join(import.meta.dirname, "..", "ci", "deps-layer.mts");
const key = "v0123456789ab-0123456789abcdef";
const WORKSPACE_LAYOUT = 'packages:\n  - "packages/*"\n';

function write(path: string, contents: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, contents);
}

function link(path: string, target: string): void {
	mkdirSync(dirname(path), { recursive: true });
	symlinkSync(target, path, "dir");
}

function run(
	command: string,
	args: readonly string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
) {
	return spawnSync(command, args, {
		cwd,
		env,
		encoding: "utf8",
		maxBuffer: 1024 * 1024,
	});
}

describe("deps layer linking", () => {
	it("rejects a label-only match and resolves linked root and workspace modules", () => {
		const temporary = mkdtempSync(join(tmpdir(), "hobo-deps-layer-"));
		try {
			const checkout = join(temporary, "checkout");
			const payload = join(temporary, "payload");
			mkdirSync(join(checkout, "packages", "ci-gh-actions"), {
				recursive: true,
			});
			write(join(checkout, "package.json"), '{"private":true}\n');
			write(join(checkout, "pnpm-workspace.yaml"), WORKSPACE_LAYOUT);
			write(
				join(checkout, "packages", "ci-gh-actions", "package.json"),
				'{"name":"@hobo/ci-gh-actions","private":true}\n',
			);
			write(
				join(checkout, "packages", "ci", "package.json"),
				'{"name":"@hobo/ci-core","private":true}\n',
			);
			write(join(payload, ".hobo-ci-deps-key"), `${key}\n`);
			write(
				join(payload, "node_modules", ".modules.yaml"),
				`${JSON.stringify({ storeDir: "/pnpm-store/v10", virtualStoreDir: ".pnpm" }, null, 2)}\n`,
			);
			write(
				join(payload, "node_modules", ".pnpm", "oxc-transform", "package.json"),
				'{"name":"oxc-transform","version":"0.162.0","main":"index.js"}\n',
			);
			write(
				join(payload, "node_modules", ".pnpm", "oxc-transform", "index.js"),
				"module.exports = {};\n",
			);
			write(
				join(payload, "node_modules", ".pnpm", "turbo", "package.json"),
				'{"name":"turbo","version":"2.11.10","bin":{"turbo":"bin.js"}}\n',
			);
			write(
				join(payload, "node_modules", ".pnpm", "turbo", "bin.js"),
				'#!/usr/bin/env node\nconsole.log("turbo-test");\n',
			);
			chmodSync(
				join(payload, "node_modules", ".pnpm", "turbo", "bin.js"),
				0o755,
			);
			link(
				join(payload, "node_modules", "oxc-transform"),
				".pnpm/oxc-transform",
			);
			link(join(payload, "node_modules", "turbo"), ".pnpm/turbo");
			link(join(payload, "node_modules", ".bin", "turbo"), "../turbo/bin.js");
			link(
				join(
					payload,
					"packages",
					"ci-gh-actions",
					"node_modules",
					"@hobo",
					"ci-core",
				),
				"../../../ci",
			);
			link(
				join(
					payload,
					"packages",
					"ci-gh-actions",
					"node_modules",
					"oxc-transform",
				),
				"../../../node_modules/oxc-transform",
			);
			link(
				join(payload, "packages", "dropped", "node_modules", "oxc-transform"),
				"../../../node_modules/oxc-transform",
			);
			const env = {
				...process.env,
				HOBO_CI_DEPS_LAYER: key,
				HOBO_CI_DEPS_EXPECTED_KEY: key,
				HOBO_CI_DEPS_PAYLOAD: payload,
			};
			const missing = run(
				process.execPath,
				["--experimental-strip-types", script, "check"],
				checkout,
				env,
			);
			assert.equal(missing.status, 0, missing.stderr);
			assert.match(missing.stdout, /miss \(modules-not-linked/);
			assert.match(missing.stdout, /match=false/);

			const linked = run(
				process.execPath,
				["--experimental-strip-types", script, "link"],
				checkout,
				env,
			);
			assert.equal(linked.status, 0, linked.stderr);
			assert.equal(
				lstatSync(join(checkout, "node_modules")).isSymbolicLink(),
				true,
			);
			assert.equal(existsSync(join(checkout, "packages", "dropped")), false);
			assert.equal(
				readlinkSync(
					join(
						checkout,
						"packages",
						"ci-gh-actions",
						"node_modules",
						"@hobo",
						"ci-core",
					),
				),
				join(checkout, "packages", "ci"),
			);
			const checked = run(
				process.execPath,
				["--experimental-strip-types", script, "check", "--require"],
				checkout,
				env,
			);
			assert.equal(checked.status, 0, checked.stderr);
			assert.match(checked.stdout, /match=true/);
			const otherJob = run(
				process.execPath,
				["--experimental-strip-types", script, "check"],
				checkout,
				{ ...env, HOBO_CI_DEPS_LAYER: "v0123456789ab-fedcba9876543210" },
			);
			assert.match(otherJob.stdout, /miss \(job-key-mismatch\)/);
			for (const cwd of [
				checkout,
				join(checkout, "packages", "ci-gh-actions"),
			]) {
				const resolved = run(
					process.execPath,
					["-e", 'process.stdout.write(require.resolve("oxc-transform"))'],
					cwd,
					env,
				);
				assert.equal(resolved.status, 0, resolved.stderr);
			}
			const executable = run(
				"pnpm",
				["exec", "turbo", "--version"],
				checkout,
				env,
			);
			assert.equal(executable.status, 0, executable.stderr);
			assert.match(executable.stdout, /turbo-test/);
		} finally {
			rmSync(temporary, { recursive: true, force: true });
		}
	});

	it("collapses a real package node_modules tree onto the payload symlink", () => {
		const temporary = mkdtempSync(join(tmpdir(), "hobo-deps-layer-collapse-"));
		try {
			const checkout = join(temporary, "checkout");
			const payload = join(temporary, "payload");
			mkdirSync(join(checkout, "packages", "ci-gh-actions"), {
				recursive: true,
			});
			mkdirSync(
				join(checkout, "packages", "ci-gh-actions", "node_modules", "leftover"),
				{ recursive: true },
			);
			write(
				join(
					checkout,
					"packages",
					"ci-gh-actions",
					"node_modules",
					"leftover",
					"package.json",
				),
				'{"name":"leftover"}\n',
			);
			write(join(checkout, "package.json"), '{"private":true}\n');
			write(join(checkout, "pnpm-workspace.yaml"), WORKSPACE_LAYOUT);
			write(
				join(checkout, "packages", "ci-gh-actions", "package.json"),
				'{"name":"@hobo/ci-gh-actions","private":true}\n',
			);
			write(join(payload, ".hobo-ci-deps-key"), `${key}\n`);
			mkdirSync(join(payload, "packages", "ci-gh-actions"), {
				recursive: true,
			});
			write(
				join(payload, "node_modules", ".modules.yaml"),
				`${JSON.stringify({ storeDir: "/pnpm-store/v10", virtualStoreDir: ".pnpm" }, null, 2)}\n`,
			);
			link(
				join(payload, "packages", "ci-gh-actions", "node_modules"),
				"../../node_modules",
			);
			const env = {
				...process.env,
				HOBO_CI_DEPS_LAYER: key,
				HOBO_CI_DEPS_EXPECTED_KEY: key,
				HOBO_CI_DEPS_PAYLOAD: payload,
			};
			for (const override of [
				{ HOBO_CI_DEPS_EXPECTED_KEY: "wrong" },
				{ HOBO_CI_DEPS_LAYER: "wrong" },
			]) {
				const stale = run(process.execPath, [script, "link"], checkout, {
					...env,
					...override,
				});
				assert.equal(stale.status, 0, stale.stderr);
				assert.ok(
					existsSync(
						join(
							checkout,
							"packages",
							"ci-gh-actions",
							"node_modules",
							"leftover",
							"package.json",
						),
					),
				);
			}
			const linked = run(
				process.execPath,
				["--experimental-strip-types", script, "link"],
				checkout,
				env,
			);
			assert.equal(linked.status, 0, `${linked.stderr}\n${linked.stdout}`);
			assert.equal(
				lstatSync(
					join(checkout, "packages", "ci-gh-actions", "node_modules"),
				).isSymbolicLink(),
				true,
			);
		} finally {
			rmSync(temporary, { recursive: true, force: true });
		}
	});

	it("reads the payload key when HOBO_CI_DEPS_LAYER is unset", () => {
		const temporary = mkdtempSync(
			join(tmpdir(), "hobo-deps-layer-payload-key-"),
		);
		try {
			const checkout = join(temporary, "checkout");
			const payload = join(temporary, "payload");
			mkdirSync(join(checkout, "packages", "ci-gh-actions"), {
				recursive: true,
			});
			write(join(checkout, "package.json"), '{"private":true}\n');
			write(join(checkout, "pnpm-workspace.yaml"), WORKSPACE_LAYOUT);
			write(
				join(checkout, "packages", "ci-gh-actions", "package.json"),
				'{"name":"@hobo/ci-gh-actions","private":true}\n',
			);
			write(
				join(checkout, "packages", "ci", "package.json"),
				'{"name":"@hobo/ci-core","private":true}\n',
			);
			write(join(payload, ".hobo-ci-deps-key"), `${key}\n`);
			write(
				join(payload, "node_modules", ".modules.yaml"),
				`${JSON.stringify({ storeDir: "/pnpm-store/v10", virtualStoreDir: ".pnpm" }, null, 2)}\n`,
			);
			write(
				join(payload, "node_modules", ".pnpm", "oxc-transform", "package.json"),
				'{"name":"oxc-transform","version":"0.162.0","main":"index.js"}\n',
			);
			write(
				join(payload, "node_modules", ".pnpm", "oxc-transform", "index.js"),
				"module.exports = {};\n",
			);
			write(
				join(payload, "node_modules", ".pnpm", "turbo", "package.json"),
				'{"name":"turbo","version":"2.11.10","bin":{"turbo":"bin.js"}}\n',
			);
			write(
				join(payload, "node_modules", ".pnpm", "turbo", "bin.js"),
				'#!/usr/bin/env node\nconsole.log("turbo-test");\n',
			);
			chmodSync(
				join(payload, "node_modules", ".pnpm", "turbo", "bin.js"),
				0o755,
			);
			link(
				join(payload, "node_modules", "oxc-transform"),
				".pnpm/oxc-transform",
			);
			link(join(payload, "node_modules", "turbo"), ".pnpm/turbo");
			link(join(payload, "node_modules", ".bin", "turbo"), "../turbo/bin.js");
			link(
				join(
					payload,
					"packages",
					"ci-gh-actions",
					"node_modules",
					"@hobo",
					"ci-core",
				),
				"../../../ci",
			);
			const {
				HOBO_CI_DEPS_LAYER: _layer,
				GITHUB_OUTPUT: _output,
				...inherited
			} = process.env;
			const env = {
				...inherited,
				HOBO_CI_DEPS_EXPECTED_KEY: key,
				HOBO_CI_DEPS_PAYLOAD: payload,
			};
			const linked = run(
				process.execPath,
				["--experimental-strip-types", script, "link"],
				checkout,
				env,
			);
			assert.equal(linked.status, 0, linked.stderr);
			const checked = run(
				process.execPath,
				["--experimental-strip-types", script, "check", "--require"],
				checkout,
				env,
			);
			assert.equal(checked.status, 0, checked.stderr);
			assert.match(checked.stdout, /match=true/);
		} finally {
			rmSync(temporary, { recursive: true, force: true });
		}
	});

	it("names the missing checkout file when the sparse tree cannot hash", () => {
		const temporary = mkdtempSync(join(tmpdir(), "hobo-deps-layer-miss-"));
		try {
			const checkout = join(temporary, "checkout");
			mkdirSync(checkout);
			const checked = run(
				process.execPath,
				["--experimental-strip-types", script, "check"],
				checkout,
				{ ...process.env, HOBO_CI_DEPS_LAYER: key },
			);
			assert.equal(checked.status, 0, checked.stderr);
			assert.match(checked.stdout, /miss \(checkout-key\)/);
			assert.match(checked.stdout, /checkout=unavailable/);
			assert.match(
				checked.stderr,
				/deps layer checkout-key unavailable:.*ENOENT|no such file/i,
			);
		} finally {
			rmSync(temporary, { recursive: true, force: true });
		}
	});
});
