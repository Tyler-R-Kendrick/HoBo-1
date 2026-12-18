import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	constants,
	cpSync,
	mkdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
	decidePagesDeploy,
	githubPagesSource,
	requirePagesDeployedHead,
} from "../../../scripts/lib/release-pages-stale.mts";
import { loadReleasePagesPathFilters } from "../../../scripts/lib/release-path-filters.mts";

const root = resolve(import.meta.dirname, "../../..");

function required(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is required`);
	return value;
}

const candidate = join(required("RUNNER_TEMP"), "candidate");
const dist = join(candidate, "site");
const bundle = join(candidate, "hobo-release-cli.tgz");
const manifest = join(candidate, "manifest.json");

const digestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const candidateManifest = z.strictObject({
	source: z.string().regex(/^[0-9a-f]{40}$/u),
	site: digestSchema,
	cli: digestSchema,
});

function sha256File(path: string): string {
	return `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
}

function assertSite(directory: string): void {
	for (const file of [
		"index.html",
		".nojekyll",
		"examples/runtime/manifest.json",
	]) {
		if (!statSync(join(directory, file)).isFile()) {
			throw new Error(`Pages candidate is missing ${file}`);
		}
	}
}

function assemble(): void {
	mkdirSync(candidate, { recursive: true });
	const copy = {
		recursive: true,
		force: false,
		errorOnExist: true,
		mode: constants.COPYFILE_FICLONE,
	};
	cpSync(join(root, "apps/site/dist"), dist, copy);
	assertSite(dist);
}

function checkedOutRevision(): string {
	const revision = required("GITHUB_SHA");
	const head = execFileSync("git", ["rev-parse", "HEAD"], {
		cwd: root,
		encoding: "utf8",
	}).trim();
	if (!/^[0-9a-f]{40}$/u.test(revision) || head !== revision) {
		throw new Error(`Pages checkout ${head} does not match ${revision}`);
	}
	return revision;
}

async function record(): Promise<void> {
	const source = checkedOutRevision();
	const { siteTree } = await import(
		"../../../scripts/release/create-github-release.mts"
	);
	assertSite(dist);
	const sealed = {
		source,
		site: siteTree(dist).digest,
		cli: sha256File(bundle),
	};
	writeFileSync(manifest, `${JSON.stringify(sealed)}\n`, { flag: "wx" });
}

async function publish(): Promise<void> {
	const revision = checkedOutRevision();
	const repository = required("GITHUB_REPOSITORY");
	const token = required("GITHUB_TOKEN");
	const source = githubPagesSource({
		repository,
		token,
		apiUrl: process.env.GITHUB_API_URL,
	});
	const decision = await decidePagesDeploy({
		head: revision,
		source,
		filters: loadReleasePagesPathFilters(root),
		force:
			process.env.PAGES_FORCE === "true" ||
			Number(process.env.GITHUB_RUN_ATTEMPT) > 1,
	});
	console.log(
		`pages: ${decision.deploy ? "deploy" : "skip"} ${revision}: ${decision.reason}`,
	);
	if (!decision.deploy) return;

	execFileSync(
		"gh",
		[
			"attestation",
			"verify",
			manifest,
			"--repo",
			repository,
			"--signer-workflow",
			`${repository}/.github/workflows/cd-site.yml`,
			"--source-ref",
			"refs/heads/main",
			"--source-digest",
			revision,
		],
		{ stdio: "inherit", env: { ...process.env, GH_TOKEN: token } },
	);

	const sealed = candidateManifest.parse(
		JSON.parse(readFileSync(manifest, "utf8")),
	);
	const cliDigest = sha256File(bundle);
	if (sealed.source !== revision || sealed.cli !== cliDigest) {
		throw new Error("Pages manifest does not match the source and release CLI");
	}
	const { restoreCliBundle } = await import(
		"../../../scripts/release/release-freight-cli.mts"
	);
	restoreCliBundle({ root, bundle, digest: cliDigest, revision });

	const { siteTree } = await import(
		"../../../scripts/release/create-github-release.mts"
	);
	assertSite(dist);
	if (siteTree(dist).digest !== sealed.site)
		throw new Error("Pages tree does not match the manifest");

	const home = required("HOBO_RELEASE_CD_HOME");
	const { qualifySiteCandidate, promoteSiteStable } = await import(
		"../../../scripts/release/deploy-site.mts"
	);
	await qualifySiteCandidate({ dist, home });
	const output = process.env.GITHUB_OUTPUT;
	if (output) appendFileSync(output, "candidate-recorded=true\n");
	await requirePagesDeployedHead({ head: revision, source });
	await promoteSiteStable({ home });
}

switch (process.argv[2]) {
	case "assemble":
		assemble();
		break;
	case "record":
		await record();
		break;
	case "publish":
		await publish();
		break;
	default:
		throw new Error("Expected assemble, record, or publish");
}
