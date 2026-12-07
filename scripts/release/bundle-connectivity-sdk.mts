import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { rewriteStagedSdkDirectory } from "./rewrite-sdk-specifiers.mts";

const ports = {
	"@hobo/cloud-aws": {
		exports: { route53: "route53", "route53-signing": "route53-signing" },
		helpers: [],
		types: [],
	},
	"@hobo/cloud-cloudflare": {
		exports: { dns: "dns", "traffic-routing": "traffic-routing" },
		helpers: ["traffic-routing-offerings"],
		types: [],
	},
	"@hobo/cloud-lakebed": {
		exports: { "traffic-routing": "traffic-routing" },
		helpers: ["json", "traffic-routing-offerings"],
		types: ["delivery-coverage"],
	},
	"@hobo/cloud-netlify": {
		exports: { "traffic-routing": "traffic-routing-offerings" },
		helpers: [],
		types: ["delivery-coverage"],
	},
	"@hobo/cloud-vercel": {
		exports: { "traffic-routing": "traffic-routing" },
		helpers: ["traffic-routing-offerings"],
		types: ["delivery-coverage"],
	},
} as const;

type Manifest = {
	name: string;
	dependencies?: Record<string, string>;
	imports?: Record<string, { types: string; default: string }>;
};

function localName(workspace: string): string {
	return workspace.slice("@hobo/".length);
}

export function prepareConnectivitySdkManifest<T extends Manifest>(
	manifest: T,
): T {
	const dependencies = { ...manifest.dependencies };
	const imports = { ...manifest.imports };
	for (const [workspace, port] of Object.entries(ports)) {
		if (dependencies[workspace] !== "workspace:*")
			throw new Error(`Missing connectivity port dependency ${workspace}`);
		delete dependencies[workspace];
		const name = localName(workspace);
		for (const [entry, file] of Object.entries(port.exports)) {
			const target = `./dist/ports/${name}/${file}`;
			imports[`#${name}/${entry}`] = {
				types: `${target}.d.ts`,
				default: `${target}.js`,
			};
		}
	}
	dependencies["@hobo/aws-sigv4"] = "workspace:*";
	return { ...manifest, dependencies, imports };
}

export function bundleConnectivitySdk(
	staged: string,
	findPackageDir: (name: string) => string,
): void {
	const dist = join(staged, "dist");
	const paths: Record<string, string> = {};
	for (const [workspace, port] of Object.entries(ports)) {
		const name = localName(workspace);
		paths[workspace] = `#${name}`;
		const source = findPackageDir(workspace);
		const target = join(dist, "ports", name);
		mkdirSync(target, { recursive: true });
		const declarationOnly: readonly string[] = port.types;
		for (const entry of [
			...Object.values(port.exports),
			...port.helpers,
			...declarationOnly,
		]) {
			const extensions = declarationOnly.includes(entry)
				? [".d.ts"]
				: [".js", ".d.ts"];
			for (const extension of extensions) {
				const file = entry + extension;
				const output = join(source, "dist", file);
				copyFileSync(output, join(target, file));
				if (existsSync(`${output}.map`))
					copyFileSync(`${output}.map`, join(target, `${file}.map`));
			}
		}
	}
	rewriteStagedSdkDirectory(dist, paths);
}
