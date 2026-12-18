import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const action = ".github/actions/ci-runner-preflight";
const version = readFileSync(
	join(
		repo,
		"packages/internal/providers/ci/gh-actions/deploy/ci-runner/mise-version.txt",
	),
	"utf8",
).trim();

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "hobo-hosted-mise-"));
	const bin = join(root, "bin");
	const actionDir = join(root, action);
	const versionPath = join(
		root,
		"packages/internal/providers/ci/gh-actions/deploy/ci-runner/mise-version.txt",
	);
	for (const directory of [
		bin,
		actionDir,
		dirname(versionPath),
		join(root, "scripts/lib"),
	])
		mkdirSync(directory, { recursive: true });
	copyFileSync(
		join(repo, action, "hosted-toolchain.sh"),
		join(actionDir, "hosted-toolchain.sh"),
	);
	copyFileSync(
		join(repo, "scripts/lib/mise-path.sh"),
		join(root, "scripts/lib/mise-path.sh"),
	);
	mkdirSync(join(root, "scripts/ci"));
	copyFileSync(
		join(repo, "scripts/ci/runner-preflight.mts"),
		join(root, "scripts/ci/runner-preflight.mts"),
	);
	copyFileSync(
		join(repo, "scripts/lib/ci-runner-contract.mts"),
		join(root, "scripts/lib/ci-runner-contract.mts"),
	);
	writeFileSync(
		join(root, "mise.toml"),
		'[tools]\nnode = "24"\nz3 = "4.15.4"\n',
	);
	writeFileSync(versionPath, `${version}\n`);
	const installer = join(root, "installer.sh");
	const installerBody = `#!/bin/sh
cat > "$MISE_INSTALL_PATH" <<'MISE'
#!/bin/sh
printf 'target\\n' >> "$HOBO_MISE_TEST_USED"
case "$1" in
  --version) echo '${version} linux-x64' ;;
  bin-paths) dirname "$0" ;;
  install) printf '%s\n' "$*" >> "$HOBO_MISE_TEST_USED" ;;
  trust) exit 0 ;;
  *) exit 1 ;;
esac
MISE
chmod +x "$MISE_INSTALL_PATH"
`;
	writeFileSync(installer, installerBody);
	const digest = createHash("sha256").update(installerBody).digest("hex");
	writeFileSync(
		join(actionDir, "mise-installer.sha256"),
		`${digest}  mise-v${version}-install.sh\n`,
	);
	const curl = join(bin, "curl");
	writeFileSync(
		curl,
		`#!/bin/sh
out=''
url=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    --retry) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
printf '%s\\n' "$url" >> "$HOBO_MISE_TEST_CURL_LOG"
case "$url" in
  https://mise.jdx.dev/v*/install.sh) cp "$HOBO_MISE_TEST_INSTALLER" "$out" ;;
  file://*) cat "\${url#file://}" ;;
  *) exit 22 ;;
esac
`,
	);
	chmodSync(curl, 0o755);
	const preinstalled = join(bin, "mise");
	writeFileSync(
		preinstalled,
		`#!/bin/sh
printf 'preinstalled\\n' >> "$HOBO_MISE_TEST_USED"
case "$1" in
  --version) echo '${version} linux-x64' ;;
  bin-paths) dirname "$0" ;;
  trust|install) exit 0 ;;
  *) exit 1 ;;
esac
`,
	);
	chmodSync(preinstalled, 0o755);
	const target = join(root, "tools", "mise");
	mkdirSync(dirname(target), { recursive: true });
	const output = join(root, "github-path");
	writeFileSync(output, "");
	const curlLog = join(root, "curl.log");
	const used = join(root, "used.log");
	const run = (
		installPath = target,
		runnerEnvironment = "github-hosted",
		jobTools = "all",
	) =>
		spawnSync("bash", [join(actionDir, "hosted-toolchain.sh")], {
			cwd: root,
			encoding: "utf8",
			env: {
				...process.env,
				PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
				HOME: join(root, "home"),
				RUNNER_ENVIRONMENT: runnerEnvironment,
				HOBO_CI_BOAT_DISPATCH: "",
				HOBO_CI_JOB_TOOLS: jobTools,
				GITHUB_PATH: output,
				MISE_INSTALL_PATH: installPath,
				MISE_INSTALL_ATTEMPTS: "1",
				MISE_INSTALL_RETRY_DELAY: "0",
				HOBO_MISE_TEST_CURL_LOG: curlLog,
				HOBO_MISE_TEST_INSTALLER: installer,
				HOBO_MISE_TEST_USED: used,
			},
		});
	return {
		root,
		installer,
		versionPath,
		target,
		output,
		curlLog,
		used,
		preinstalled,
		run,
	};
}

describe("hosted mise bootstrap", () => {
	it("does not install tools excluded from the job's preflight", () => {
		const f = fixture();
		try {
			const result = f.run(f.target, "github-hosted", "");
			assert.equal(result.status, 0, result.stderr);
			assert.match(readFileSync(f.used, "utf8"), /^install --locked node$/mu);
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	it("installs a scoped tool when the job requests it", () => {
		const f = fixture();
		try {
			const result = f.run(f.target, "github-hosted", "z3");
			assert.equal(result.status, 0, result.stderr);
			assert.match(
				readFileSync(f.used, "utf8"),
				/^install --locked node z3$/mu,
			);
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	it("uses a verified versioned installer when the mutable installer cannot fetch release checksums", () => {
		const f = fixture();
		try {
			const result = f.run();
			assert.equal(result.status, 0, result.stderr);
			assert.ok(existsSync(f.target));
			assert.match(readFileSync(f.used, "utf8"), /^install --locked$/mu);
			assert.ok(
				readFileSync(f.output, "utf8").split("\n").includes(dirname(f.target)),
			);
			assert.ok(
				readFileSync(f.curlLog, "utf8").includes(
					`https://mise.jdx.dev/v${version}/install.sh`,
				),
			);
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	it("installs the pinned mise on a self-hosted runner whose image has none", () => {
		const f = fixture();
		try {
			rmSync(f.preinstalled);
			const result = f.run(f.target, "self-hosted");
			assert.equal(result.status, 0, result.stderr);
			assert.ok(existsSync(f.target));
			assert.ok(
				readFileSync(f.output, "utf8").split("\n").includes(dirname(f.target)),
			);
			assert.ok(
				readFileSync(f.curlLog, "utf8").includes(
					`https://mise.jdx.dev/v${version}/install.sh`,
				),
			);
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	it("leaves a self-hosted runner that already has mise alone", () => {
		const f = fixture();
		try {
			const result = f.run(f.target, "self-hosted");
			assert.equal(result.status, 0, result.stderr);
			assert.equal(existsSync(f.target), false);
			assert.equal(existsSync(f.curlLog), false);
			assert.equal(readFileSync(f.output, "utf8"), "");
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	it("refuses to execute a versioned installer whose pinned digest does not match", () => {
		const f = fixture();
		try {
			writeFileSync(f.installer, "#!/bin/sh\nexit 0\n");
			const result = f.run();
			assert.notEqual(result.status, 0);
			assert.equal(existsSync(f.target), false);
			assert.match(result.stderr, /checksum|digest/u);
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	it("refuses an unpinned installer version", () => {
		const f = fixture();
		try {
			writeFileSync(f.versionPath, "9999.0.0\n");
			const result = f.run();
			assert.notEqual(result.status, 0);
			assert.equal(existsSync(f.target), false);
			assert.match(result.stderr, /checksum|digest/u);
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	it("uses the explicit installation when another mise is already on PATH", () => {
		const f = fixture();
		try {
			writeFileSync(
				f.target,
				`#!/bin/sh\nprintf 'target\\n' >> "$HOBO_MISE_TEST_USED"\ncase "$1" in --version) echo '${version} linux-x64' ;; bin-paths) dirname "$0" ;; trust|install) exit 0 ;; *) exit 1 ;; esac\n`,
			);
			chmodSync(f.target, 0o755);
			const result = f.run();
			assert.equal(result.status, 0, result.stderr);
			assert.equal(existsSync(f.curlLog), false);
			assert.match(readFileSync(f.used, "utf8"), /^target\n/u);
			assert.doesNotMatch(readFileSync(f.used, "utf8"), /preinstalled/u);
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	it("rejects a relative installation path before downloading", () => {
		const f = fixture();
		try {
			const result = f.run("relative/mise");
			assert.notEqual(result.status, 0);
			assert.match(result.stderr, /absolute/u);
			assert.equal(existsSync(f.curlLog), false);
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	it("keeps the repository installer digest tied to the pinned version", () => {
		const pin = readFileSync(
			join(repo, action, "mise-installer.sha256"),
			"utf8",
		).trim();
		assert.match(
			pin,
			new RegExp(
				`^[0-9a-f]{64}  mise-v${version.replaceAll(".", "\\.")}-install\\.sh$`,
				"u",
			),
		);
	});
});
