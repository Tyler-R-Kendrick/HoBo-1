import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmod,
	copyFile,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";

test("Cursor setup seeds image runtimes and validates a mounted bot bootstrap", async () => {
	const root = await mkdtemp(join(tmpdir(), "hobo-cursor-bootstrap-"));
	try {
		const botStore = join(root, "bot", "t3-babysit");
		const bootstrap = join(botStore, "bootstrap.sh");
		const fakeHome = join(root, "image-home");
		const bin = join(root, "bin");
		await mkdir(bin, { recursive: true });
		await mkdir(join(root, "scripts/dev"), { recursive: true });
		await mkdir(join(root, ".github/actions/install-sjq"), { recursive: true });
		await writeFile(
			join(root, "scripts/dev/bootstrap.sh"),
			"#!/bin/bash\nexit 0\n",
		);
		await writeFile(
			join(root, ".github/actions/install-sjq/install-pinned-sjq.sh"),
			"#!/bin/bash\nexit 0\n",
		);
		for (const [command, body] of [
			["pnpm", "exit 0"],
			["grok", "exit 0"],
			["t3", "printf '0.1.15\\n'"],
			["uname", "printf '%s\\n' \"$HOBO_TEST_ARCH\""],
		] as const) {
			const file = join(bin, command);
			await writeFile(file, `#!/bin/bash\n${body}\n`);
			await chmod(file, 0o755);
		}
		const bundle = join(root, "bundle", "runtime");
		await mkdir(bundle, { recursive: true });
		await writeFile(join(bundle, "t3"), "#!/bin/bash\nprintf '0.1.15\\n'\n");
		await chmod(join(bundle, "t3"), 0o755);
		const vendor = join(fakeHome, "vendor-cache", "v0.1.15");
		await mkdir(vendor, { recursive: true });
		const x64 = join(vendor, "t3-0.1.15-linux-x64.tar.gz");
		const arm = join(vendor, "t3-0.1.15-linux-arm64.tar.gz");
		const packed = spawnSync(
			"tar",
			["-czf", x64, "-C", join(root, "bundle"), "runtime"],
			{ encoding: "utf8" },
		);
		assert.equal(packed.status, 0, packed.stderr);
		await copyFile(x64, arm);
		const digest = createHash("sha256")
			.update(await readFile(x64))
			.digest("hex");
		let source = await readFile(
			new URL("../../.cursor/install.sh", import.meta.url),
			"utf8",
		);
		const storeLine = "T3_BOT_STORE=/cursor/stores/bot/t3-babysit";
		assert.equal(source.split(storeLine).length, 2);
		source = source.replace(
			storeLine,
			`T3_BOT_STORE=${JSON.stringify(botStore)}`,
		);
		source = source.replaceAll("${HOME}", fakeHome);
		for (const key of ["X64", "ARM64"]) {
			const pin = new RegExp(`T3_RUNTIME_SHA256_${key}=[a-f0-9]{64}`, "u");
			assert.match(source, pin);
			source = source.replace(pin, `T3_RUNTIME_SHA256_${key}=${digest}`);
		}
		const installer = join(root, "install.sh");
		await writeFile(installer, source);
		const run = (arch: string) =>
			spawnSync("bash", [installer], {
				cwd: root,
				encoding: "utf8",
				env: {
					...process.env,
					HOBO_TEST_ARCH: arch,
					PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
				},
			});
		for (const arch of ["x86_64", "aarch64"]) {
			await rm(join(fakeHome, ".t3"), { recursive: true, force: true });
			const result = run(arch);
			assert.equal(result.status, 0, result.stderr);
			assert.equal(
				(
					await readFile(
						join(fakeHome, ".t3/runtime/versions/0.1.15/.install-complete"),
						"utf8",
					)
				).trim(),
				"0.1.15",
			);
		}
		assert.notEqual(run("unsupported").status, 0);
		await rm(arm);
		assert.notEqual(run("aarch64").status, 0);
		await writeFile(x64, "corrupt");
		assert.notEqual(run("x86_64").status, 0);
		await mkdir(botStore, { recursive: true });
		let result = run("x86_64");
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /missing or not executable/);
		await writeFile(bootstrap, "#!/bin/bash\nexit 1\n");
		await chmod(bootstrap, 0o644);
		result = run("x86_64");
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /missing or not executable/);
		await chmod(bootstrap, 0o755);
		result = run("x86_64");
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /bootstrap failed/);
		await writeFile(bootstrap, "#!/bin/bash\nprintf 'bootstrap-ok\\n'\n");
		result = run("x86_64");
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /bootstrap-ok/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
