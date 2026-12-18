import { spawnSync } from "node:child_process";

import { GIT_OUTPUT_MAX_BUFFER } from "../lib/git-output.ts";

const staged = spawnSync(
	"git",
	["diff", "--cached", "--name-only", "--diff-filter=ACMR"],
	{ encoding: "utf8", maxBuffer: GIT_OUTPUT_MAX_BUFFER },
);
if (staged.status !== 0) process.exit(staged.status ?? 1);
const files = staged.stdout.split(/\r?\n/).filter(Boolean);
const generated = files.filter((file) =>
	/(^|\/)(generated|_generated(?:-assets)?|src\/gen)(\/|$)/.test(file),
);
if (generated.length === 0) process.exit(0);
const schema = files.some((file) => /\.(proto|cue|wit)$/.test(file));
const generator = files.some(
	(file) =>
		/(^|\/)buf(\.gen)?\.yaml$/.test(file) ||
		/^packages\/internal\/providers\/ci\/vercel\/scripts\/generate-(assets|proxy-bundle|offers)\.mts$/.test(
			file,
		) ||
		/^packages\/internal\/providers\/ci\/vercel\/offers\/[^/]+\.provider\.yaml$/.test(
			file,
		) ||
		/^tools\/schema-tools\/(src\/(?!_generated\/)|package\.json)/.test(file) ||
		/^tools\/cue-ts\/[^/]+\.(go|mod|sum)$/.test(file) ||
		/^packages\/internal\/runtime\/wit\/(src\/(?!generated\/)|scripts\/|wit-lock\.json)/.test(
			file,
		),
);
if (schema || generator) process.exit(0);

const relayAsset = "apps/relay/src/_generated-assets/relay-assets.ts";
const relayInput = files.some(
	(file) =>
		file ===
			"packages/internal/providers/ci/gh-actions/templates/hobo-ci-host.yml" ||
		file === "packages/internal/providers/ci/gh-actions/src/bootstrap.ts",
);
if (relayInput && generated.every((file) => file === relayAsset))
	process.exit(0);

const relayOffers = "apps/relay/src/_generated-assets/relay-offers.ts";
const relayOfferInput = files.some(
	(file) =>
		file === "apps/relay/scripts/generate-offers.mts" ||
		/^apps\/relay\/offers\/[^/]+\.provider\.yaml$/.test(file),
);
if (relayOfferInput && generated.every((file) => file === relayOffers))
	process.exit(0);

const protobufOutputs = generated.every((file) =>
	/^(?:packages\/internal\/(?:providers\/)?[^/]+\/[^/]+|packages\/[^/]+|apps\/[^/]+|tools\/[^/]+)\/src\/_generated\//.test(
		file,
	),
);
if (protobufOutputs) {
	const check = spawnSync(
		process.execPath,
		[
			"--import",
			"./scripts/lib/ts-loader.mts",
			"tools/schema-tools/src/cli.ts",
			"--check",
			"--json",
		],
		{ encoding: "utf8" },
	);
	let status = "";
	try {
		status = (JSON.parse(check.stdout) as { status?: string }).status ?? "";
	} catch {
		status = "";
	}
	if (status === "CLEAN") {
		console.error(
			"Generated protobuf outputs staged without a source change; codegen reports CLEAN, so they match their schemas. Allowing.",
		);
		process.exit(0);
	}
	console.error(
		`Generated protobuf outputs staged without a source change, and codegen reports ${status || "an unreadable result"}.`,
	);
}
const checkedGenerators = [
	{
		output: relayAsset,
		script: "scripts/generate-assets.mts",
		name: "Relay assets",
	},
	{
		output: "apps/relay/src/_generated-assets/sandbox-proxy-bundle.ts",
		script: "scripts/generate-proxy-bundle.mts",
		name: "Sandbox proxy bundle",
	},
];
for (const { output, script, name } of checkedGenerators) {
	if (!generated.every((file) => file === output)) continue;
	const check = spawnSync(
		process.execPath,
		["--import", "../../scripts/lib/ts-loader.mts", script, "--check"],
		{ cwd: "apps/relay", encoding: "utf8" },
	);
	if (check.status === 0) {
		console.error(
			`${name} staged without a generator change; the generator reports it matches its sources. Allowing.`,
		);
		process.exit(0);
	}
	console.error(
		`${name} staged without a generator change, and the generator reports drift.`,
	);
}
console.error(
	"Generated outputs changed without matching protobuf/CUE source or generator change:",
);
for (const file of generated) console.error(`- ${file}`);
console.error(
	"Edit schema/generator sources, then run the relevant codegen command.",
);
process.exit(1);
