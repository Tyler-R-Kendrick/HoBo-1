import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import {
	ACTIONLINT_ARCHIVES,
	ACTIONLINT_VERSION,
	actionlintArchiveFor,
	actionlintCacheRoot,
	ensureActionlint,
	sha256Of,
} from "../ci/actionlint.mts";

const ROOT = join(import.meta.dirname, "..", "..");
const TARGET = "linux-x64";

function fakeRelease(work: string): Uint8Array {
	const contents = join(work, "contents");
	mkdirSync(contents, { recursive: true });
	writeFileSync(
		join(contents, "actionlint"),
		'#!/bin/sh\necho fake actionlint "$@"\n',
	);
	writeFileSync(join(contents, "LICENSE.txt"), "MIT\n");
	const archive = join(work, "release.tar.gz");
	execFileSync("tar", [
		"-czf",
		archive,
		"-C",
		contents,
		"actionlint",
		"LICENSE.txt",
	]);
	return readFileSync(archive);
}

describe("the actionlint pin", () => {
	it("pins one checksummed release archive per supported runner platform", () => {
		assert.deepEqual(Object.keys(ACTIONLINT_ARCHIVES).sort(), [
			"darwin-arm64",
			"darwin-x64",
			"linux-arm64",
			"linux-x64",
		]);
		for (const archive of Object.values(ACTIONLINT_ARCHIVES)) {
			assert.match(
				archive.name,
				new RegExp(
					`^actionlint_${ACTIONLINT_VERSION.replaceAll(".", "\\.")}_(linux|darwin)_(amd64|arm64)\\.tar\\.gz$`,
				),
			);
			assert.match(archive.sha256, /^[0-9a-f]{64}$/);
		}
	});

	it("refuses a platform that has no pin", () => {
		assert.throws(
			() => actionlintArchiveFor("win32-x64"),
			/not pinned for win32-x64/,
		);
	});

	it("caches under XDG_CACHE_HOME when it is absolute, else ~/.cache", () => {
		assert.equal(
			actionlintCacheRoot({ XDG_CACHE_HOME: "/x" }),
			"/x/hobo-actionlint",
		);
		assert.equal(
			actionlintCacheRoot({ XDG_CACHE_HOME: "relative", HOME: "/h" }),
			"/h/.cache/hobo-actionlint",
		);
	});
});

describe("ensureActionlint", () => {
	let work = "";
	let release: Uint8Array = new Uint8Array();

	before(() => {
		work = mkdtempSync(join(tmpdir(), "hobo-actionlint-"));
		release = fakeRelease(work);
	});

	after(() => {
		rmSync(work, { recursive: true, force: true });
	});

	it("downloads the pinned archive once, unpacks only the binary, and reuses the cache", async () => {
		const cacheRoot = join(work, "cache-ok");
		const archives = {
			[TARGET]: { name: "release.tar.gz", sha256: sha256Of(release) },
		};
		const asked: string[] = [];
		const fetchBytes = async (url: string) => {
			asked.push(url);
			return release;
		};

		const binary = await ensureActionlint({
			target: TARGET,
			cacheRoot,
			fetchBytes,
			archives,
			releaseUrl: "https://example.invalid/v0",
		});
		assert.equal(binary, join(cacheRoot, sha256Of(release), "actionlint"));
		assert.deepEqual(readdirSync(join(cacheRoot, sha256Of(release))), [
			"actionlint",
		]);
		assert.equal(
			execFileSync(binary, ["-x"], { encoding: "utf8" }),
			"fake actionlint -x\n",
		);
		assert.deepEqual(asked, ["https://example.invalid/v0/release.tar.gz"]);

		const again = await ensureActionlint({
			target: TARGET,
			cacheRoot,
			fetchBytes,
			archives,
		});
		assert.equal(again, binary);
		assert.equal(asked.length, 1);
		assert.deepEqual(readdirSync(cacheRoot), [sha256Of(release)]);
	});

	it("refuses bytes that do not match the pin and caches nothing", async () => {
		const cacheRoot = join(work, "cache-bad");
		const archives = {
			[TARGET]: { name: "release.tar.gz", sha256: "0".repeat(64) },
		};
		await assert.rejects(
			ensureActionlint({
				target: TARGET,
				cacheRoot,
				fetchBytes: async () => release,
				archives,
			}),
			/has sha256 [0-9a-f]{64}, but the pin is 0{64}/,
		);
		assert.equal(existsSync(cacheRoot), false);
	});

	it("refuses an archive without the binary and leaves no staging directory", async () => {
		const contents = join(work, "empty");
		mkdirSync(contents, { recursive: true });
		writeFileSync(join(contents, "README.md"), "no binary\n");
		const tarball = join(work, "empty.tar.gz");
		execFileSync("tar", ["-czf", tarball, "-C", contents, "README.md"]);
		const bytes = readFileSync(tarball);
		const cacheRoot = join(work, "cache-empty");
		await assert.rejects(
			ensureActionlint({
				target: TARGET,
				cacheRoot,
				fetchBytes: async () => bytes,
				archives: {
					[TARGET]: { name: "empty.tar.gz", sha256: sha256Of(bytes) },
				},
			}),
			/could not unpack actionlint from empty\.tar\.gz/,
		);
		assert.deepEqual(readdirSync(cacheRoot), []);
	});
});

describe("the actionlint configuration and gate", () => {
	const config = readFileSync(join(ROOT, ".github", "actionlint.yaml"), "utf8");

	it("declares the fleet's self-hosted runner labels", () => {
		const declared = [...config.matchAll(/^ {4}- (hobo[\w-]*)$/gmu)].map(
			(match) => match[1],
		);
		assert.deepEqual(declared.sort(), [
			"hobo",
			"hobo-agent37",
			"hobo-arc",
			"hobo-local-host",
			"hobo-trunk",
		]);
	});

	it("ignores only the local-action syntax everywhere and one known finding in release-hobo.yml", () => {
		assert.match(
			config,
			/ref is missing'\n {2}\.github\/workflows\/release-hobo\.yml:\n/u,
		);
		assert.equal((config.match(/^ {6}- '/gmu) ?? []).length, 2);
	});

	it("runs in the CI fabric contract guard lane, which the attested plan runs", () => {
		const lane = readFileSync(
			join(ROOT, "scripts", "ci", "lanes", "ci-guard.sh"),
			"utf8",
		);
		assert.match(
			lane,
			/^node --experimental-strip-types --no-warnings scripts\/ci\/actionlint\.mts$/mu,
		);
		const plan: {
			jobs: {
				id: string;
				lanes?: string[];
				steps: { name?: string; run?: string; local: string }[];
			}[];
		} = JSON.parse(
			readFileSync(join(ROOT, "scripts", "ci", "attested-jobs.json"), "utf8"),
		);
		const guard = plan.jobs.find((job) => job.id === "ci-guard");
		assert.deepEqual(guard?.lanes, ["ci-guard"]);
		assert.equal(
			guard?.steps.find((step) => step.name === "Run lanes")?.local,
			"run",
		);
	});
});
