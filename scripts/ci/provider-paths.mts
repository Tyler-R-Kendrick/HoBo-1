import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const providers = [
	"aws-emulator",
	"cloudflare-workerd",
	"cloudflare-container",
	"pricing-gate",
] as const;
type Lane = (typeof providers)[number];

const shared = [
	"packages/internal/economics/broker/**",
	"packages/internal/economics/backend-routing/**",
	"packages/internal/*/core/**",
	"packages/internal/core/**",
	"packages/**/package.json",
	"apps/*/package.json",
	"tools/*/package.json",
	"examples/*/package.json",
	"external/ts-autocode",
	"tools/pins/siblings.json",
	"scripts/dev/ensure-ts-autocode-links.mts",
	"pnpm-workspace.yaml",
	"packages/internal/data/core/**",
	"packages/internal/data/sqlite/**",
	"packages/internal/runtime/core/**",
	"packages/internal/providers/runtime/rivet/**",
	"packages/internal/testing/conformance/**",
	"packages/internal/runtime/wit/**",
];
const alchemy = [
	"packages/internal/providers/iac/alchemy/**",
	"packages/internal/providers/iac/alchemy-contracts/src/**",
	"packages/internal/providers/iac/alchemy-contracts/tsconfig.json",
];
const rivet = "packages/internal/providers/iac/alchemy-rivet/**";
const integration = [
	"test/iac-alchemy-core-boundary.test.ts",
	"test/iac-alchemy-integration.test.ts",
];
const events = [
	"packages/internal/manifest/provider/**",
	"packages/internal/data/events/src/pricing-event-contracts.ts",
	"packages/internal/data/events/test/pricing-upcaster-gate.test.ts",
	"packages/internal/data/events/corpus/golden-replay-baseline.json",
	"packages/internal/economics/dispatcher/**",
];
const models = [
	"!packages/**/model/*.tla",
	"!packages/**/model/*.cfg",
	"!packages/**/model/check-*.mts",
];

function workflow(lane: Lane) {
	return (
		".github/workflows/" +
		(lane === "pricing-gate" ? "pricing-ci" : lane) +
		".yml"
	);
}

function providerPaths(lane: Lane, push: boolean) {
	const pricing = "packages/internal/economics/pricing/**";
	const awsYard = "packages/internal/providers/cloud/aws-yard/**";
	const cloudflareYard = "packages/internal/providers/cloud/cloudflare-yard/**";
	if (lane === "pricing-gate") {
		const shards = [
			push
				? "scripts/ci/lanes/pricing-gate.sh"
				: "scripts/ci/lanes/pricing-gate.*",
			"scripts/ci/cli-shard-by-duration.ts",
			"scripts/ci/rivet-shard-seconds.json",
			"scripts/ci/rivet-vitest-shard.config.ts",
		];
		return [
			pricing,
			...shared,
			"packages/internal/runtime/wasm/test/wasmtime-global-setup.ts",
			...alchemy,
			awsYard,
			cloudflareYard,
			...integration,
			rivet,
			...(push
				? ["tools/rivet-composition/**", ...events, ...shards]
				: [...shards, ...events]),
			"scripts/ci/pricing-check.mts",
			workflow(lane),
			...models,
		];
	}
	const aws = lane === "aws-emulator";
	const cloud = "packages/internal/providers/cloud/";
	const r2 = "packages/internal/providers/data/object-r2/**";
	return [
		pricing,
		`${cloud}aws-sigv4/**`,
		...(aws ? [] : [r2]),
		...shared,
		...alchemy,
		aws ? awsYard : cloudflareYard,
		...integration,
		...(aws ? [] : ["test/iac-alchemy-cloudflare-catalog.test.ts"]),
		rivet,
		...events,
		`${cloud + (aws ? "aws" : "cloudflare")}/**`,
		"pnpm-lock.yaml",
		"package.json",
		"turbo.json",
		"tsconfig.base.json",
		"vitest.config.ts",
		"scripts/ci/vitest-max-workers.mts",

		workflow(lane),
		".github/actions/provider-setup/action.yml",
		".github/actions/provider-cache/action.yml",
		"scripts/ci/provider-push.mts",
		`scripts/ci/lanes/${lane}.sh`,
		`scripts/ci/lanes/${lane}.json`,
		`!${aws ? cloudflareYard : awsYard}`,
		`!${cloud}${aws ? "cloudflare" : "aws"}/**`,
		...(aws ? [`!${r2}`] : []),
		"!packages/internal/providers/cd/s3/**",
		...models,
	];
}

function providerFiles(root: string) {
	const changes = new Map<string, string>();
	for (const lane of providers) {
		const json = join(root, `scripts/ci/lanes/${lane}.json`);
		const source = readFileSync(json, "utf8");
		const config = JSON.parse(source) as { id: string; paths: string[] };
		if (config.id !== lane || !Array.isArray(config.paths))
			throw new Error(`Unexpected lane ${json}`);
		config.paths = providerPaths(lane, false);
		const rendered = `${JSON.stringify(config, null, 2)}\n`;
		if (rendered !== source) changes.set(json, rendered);
		const yaml = join(root, workflow(lane));
		const original = readFileSync(yaml, "utf8");
		const block = /^ {4}paths:\n(?: {6}- "[^\n]*"\n)+(?=^ {0,4}\S|^$)/gmu;
		if (original.match(block)?.length !== 1)
			throw new Error(`Expected one push path list in ${yaml}`);
		const output = original.replace(
			block,
			() =>
				"    paths:\n" +
				providerPaths(lane, true)
					.map((path) => `      - ${JSON.stringify(path)}\n`)
					.join(""),
		);
		if (output !== original) changes.set(yaml, output);
	}
	return changes;
}

export function syncProviderPaths(root: string, write = false) {
	const changes = providerFiles(root);
	if (write) {
		for (const [file, output] of changes) writeFileSync(file, output);
	} else if (changes.size)
		throw new Error(
			"Run node scripts/ci/provider-paths.mts --write for " +
				[...changes.keys()].join(", "),
		);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
	syncProviderPaths(process.cwd(), process.argv[2] === "--write");
