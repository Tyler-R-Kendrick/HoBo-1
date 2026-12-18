import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { build } from "esbuild";
import { strToU8, type Zippable, zipSync } from "fflate";
import { checkout, materialize } from "../src/lib/examples/live/bindles.js";
import {
	campBinary,
	compile,
	compilePacking,
	compileRelay,
	greetingHandlers,
} from "../src/lib/examples/live/build-worker.js";
import { filename } from "../src/lib/examples/live/github/workflow.js";

const name = "HoBo-examples.zip";
writeFileSync("dist/examples/" + filename, materialize(checkout));
const files: Zippable = {};
const relay = await compileRelay();
const greeting = greetingHandlers();
const packing = await compilePacking();
writeFileSync("dist/examples/gateway.mjs", await compile("browser"));
for (const [file, entry] of [
	["examples", "scripts/examples-live.mts"],
	["route", "scripts/examples-route.mts"],
	["cloud", "src/lib/examples/live/cloud/worker.ts"],
]) {
	const result = await build({
		entryPoints: [entry],
		platform: "node",
		target: "node22",
		format: "esm",
		bundle: true,
		write: false,
		define: { "process.env.HOBO_CI_RELEASE_BUILD": '"1"' },
		banner: {
			js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
		},
		plugins: [
			{
				name: "precompiled-relay",
				setup(builder) {
					builder.onLoad({ filter: /[/\\]live[/\\]build-worker\.ts$/ }, () => ({
						contents:
							"export const greetingHandlers=()=>" +
							JSON.stringify(greeting) +
							";export const compileRelay = () => " +
							JSON.stringify(relay) +
							";export const compilePacking=()=>" +
							JSON.stringify(packing) +
							";export const campBinary=()=>Buffer.from(" +
							JSON.stringify(campBinary().toString("base64")) +
							",'base64')" +
							";",
					}));
				},
			},
		],
	});
	files["HoBo/scripts/" + file + ".mjs"] = result.outputFiles[0].contents;
}
for (const file of readdirSync("dist", {
	recursive: true,
	withFileTypes: true,
})) {
	if (!file.isFile() || file.name === name) continue;
	const path = join(file.parentPath, file.name);
	files["HoBo/dist/" + relative("dist", path).split(sep).join("/")] =
		readFileSync(path);
}
files["HoBo/Start.cmd"] = strToU8(
	'@echo off\r\ncd /d "%~dp0"\r\nnode scripts/examples.mjs\r\npause\r\n',
);
files["HoBo/Start.command"] = [
	strToU8(
		'#!/bin/sh\ncd "$(dirname "$0")" || exit 1\nnode scripts/examples.mjs\n',
	),
	{ os: 3, attrs: 0o100755 << 16 },
];
files["HoBo/README.txt"] = strToU8(`HoBo live examples

Install Node.js 22.18 or newer from https://nodejs.org and unzip the entire folder.
On Windows open Start.cmd. On macOS open Start.command. On Linux run node scripts/examples.mjs.
Open http://127.0.0.1:4321/HoBo/examples/ in your browser. Keep this window open.
Only select services you trust. Review the provider's terms and prices before continuing.
Copy any claim links and relay keys before stopping the server with Ctrl+C.
Open GitHub & keys to connect one test repository. Anonymous launches need no account.
Unlock a private Infisical folder to save or restore an App and reuse keys. Otherwise this session is temporary.
Disconnect locks the store. Remove the App on GitHub and revoke saved keys at their providers to end access.
For GitHub Actions job identity, see https://github.com/Hobo-Labs/HoBo/blob/main/apps/site/README.md#protected-github-actions-jobs
`);
files["HoBo/LICENSE"] = readFileSync("../../LICENSE");
writeFileSync("dist/examples/" + name, zipSync(files, { level: 6 }));
