import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { bundleWorker } from "./worker-bundle.js";
import { createWorkerd } from "./workerd.js";

it.each([
	{
		kind: "kv",
		interfaceName: "hobo:keyvalue/store@0.1.0",
		dependency: "hobo-keyvalue",
		operations: ["get", "set", "delete"],
		fixture: "cloudflare-kv-component-app.ts",
	},
	{
		kind: "r2",
		interfaceName: "hobo:blobstore/store@0.1.0",
		dependency: "hobo-blobstore",
		operations: ["read", "write", "delete"],
		fixture: "cloudflare-r2-component-app.ts",
	},
])(
	"runs a verified $kind component through the workerd proxy and native storage",
	async (scenario) => {
		const root = dirname(dirname(fileURLToPath(import.meta.url)));
		const witRoot = resolve(root, "../../../runtime/wit");
		const requireFromWit = createRequire(join(witRoot, "package.json"));
		const { componentize } = await import(
			pathToFileURL(requireFromWit.resolve("componentize-qjs")).href
		);
		const { transpile, writeFiles } = await import(
			pathToFileURL(requireFromWit.resolve("@bytecodealliance/jco-transpile"))
				.href
		);
		const directory = await mkdtemp(join(tmpdir(), "hobo-cf-kv-component-"));
		try {
			const original = await readFile(
				join(
					witRoot,
					"wit/deps",
					scenario.dependency,
					`${scenario.dependency}.wit`,
				),
				"utf8",
			);
			const witPath = join(directory, "probe.wit");
			await writeFile(
				witPath,
				`${original}\nworld bridge-test { import store; export run: async func() -> string; }\n`,
			);
			const interfaceName = scenario.interfaceName;
			const maxBody = new Uint8Array(20_480).fill(37);
			const maxDigest = `sha256:${createHash("sha256").update(maxBody).digest("hex")}`;
			const oversizedDigest = `sha256:${createHash("sha256")
				.update(new Uint8Array(20_481))
				.digest("hex")}`;
			const guest =
				scenario.kind === "kv"
					? `import { get, set } from '${interfaceName}';
export async function run() {
 const written = await set('component-key', new Uint8Array([4, 5]));
 const denied = await get('component-key');
 return written.tag + ':' + denied.tag + ':' + denied.val;
}`
					: `import { read, write, delete as remove } from '${interfaceName}';
export async function run() {
 const value = await read('component-object');
 const denied = await remove('component-object');
 const maximum = { name:'component-maximum', contentType:'application/octet-stream', digest:'${maxDigest}', size:20480n, body:new Uint8Array(20480).fill(37) };
 const maxWritten = await write(maximum);
 const maxRead = await read(maximum.name);
 const oversized = { name:'component-oversized', contentType:'application/octet-stream', digest:'${oversizedDigest}', size:20481n, body:new Uint8Array(20481) };
 const rejected = await write(oversized);
 return value.tag + ':' + value.val.body[0] + ':' + denied.tag + ':' + denied.val + ':' + maxWritten.tag + ':' + maxRead.tag + ':' + maxRead.val.body.length + ':' + maxRead.val.body[20479] + ':' + rejected.tag + ':' + rejected.val;
}`;
			const built = await componentize({
				witPath,
				jsSource: guest,
				world: "bridge-test",
				stubWasi: true,
			});
			const binary = join(directory, "probe.wasm");
			await writeFile(binary, built.component);
			const compiled = await transpile(binary, {
				name: "probe",
				instantiation: "async",
				asyncMode: "jspi",
				asyncImports: scenario.operations.map(
					(operation) => `${interfaceName}#${operation}`,
				),
				asyncExports: ["run"],
				wasiShim: false,
			});
			const output = join(directory, "compiled");
			await writeFiles(compiled.files, { baseDir: output });
			const bundleDirectory = join(directory, "app");
			await bundleWorker(
				join(root, "test/fixtures", scenario.fixture),
				bundleDirectory,
				"main.js",
			);
			const names = (await readdir(output))
				.filter((name) => name.endsWith(".wasm"))
				.sort();
			if (names.length === 0) throw new Error("component has no core modules");
			const imports = names
				.map((name, index) => `import module${index} from './${name}';`)
				.join("\n");
			const mappings = names
				.map((name, index) => `${JSON.stringify(name)}: module${index}`)
				.join(",");
			const digest = `sha256:${createHash("sha256").update(built.component).digest("hex")}`;
			const entry = `import { createProbe } from './application.js';\nimport { instantiate } from './probe.js';\n${imports}\nexport default createProbe(instantiate, {${mappings}}, ${JSON.stringify(digest)});`;
			const componentModules = await Promise.all(
				names.map(async (name) => ({
					type: "CompiledWasm" as const,
					path: name,
					contents: await readFile(join(output, name)),
				})),
			);
			const proxyNames = [
				`cloudflare-${scenario.kind}-proxy`,
				`cloudflare-${scenario.kind}-protocol`,
				"cloudflare-capacity",
				"cloudflare-native-promise",
				"cloudflare-native-await",
				"cloudflare-byte-stream",
				"cloudflare-web-options",
			];
			const proxyModules = await Promise.all(
				proxyNames.map(async (name) => ({
					type: "ESModule" as const,
					path: `${name}.js`,
					contents: stripTypeScriptTypes(
						(
							await readFile(join(root, "src", `${name}.ts`), "utf8")
						).replaceAll(
							"@hobo/iac-alchemy/worker-boundary",
							"./worker-boundary.js",
						),
						{ mode: "transform" },
					),
				})),
			);
			const boundaryRoot = resolve(root, "../../iac/alchemy/src");
			for (const name of [
				"worker-boundary",
				"async-boundary",
				"code-unit-order",
			]) {
				proxyModules.push({
					type: "ESModule",
					path: `${name}.js`,
					contents: stripTypeScriptTypes(
						await readFile(join(boundaryRoot, `${name}.ts`), "utf8"),
						{ mode: "transform" },
					),
				});
			}
			const workerd = createWorkerd({
				compatibilityDate: "2026-01-01",
				workers: [
					{
						name: "app",
						compatibilityFlags: ["nodejs_compat"],
						modules: [
							{ type: "ESModule", path: "entry.js", contents: entry },
							{
								type: "ESModule",
								path: "application.js",
								contents: await readFile(
									join(bundleDirectory, "main.js"),
									"utf8",
								),
							},
							{
								type: "ESModule",
								path: "probe.js",
								contents: await readFile(join(output, "probe.js"), "utf8"),
							},
							...componentModules,
						],
						serviceBindings: { HOBO_RESOURCE_0: "proxy" },
					},
					{
						name: "proxy",
						modules: proxyModules,
						...(scenario.kind === "kv"
							? {
									kvNamespaces: { HOBO_KV_NAMESPACE: "namespace" },
									bindings: {
										HOBO_KV_MODE: "write-only",
										HOBO_KV_ALLOW: "set",
									},
								}
							: {
									r2Buckets: { HOBO_R2_BUCKET: "bucket" },
									bindings: { HOBO_R2_ALLOW: "read,write" },
								}),
					},
				],
			});
			try {
				if (scenario.kind === "r2") {
					const bucket = await workerd.getR2Bucket("HOBO_R2_BUCKET", "proxy");
					await bucket.put("component-object", new Uint8Array([4, 5]), {
						httpMetadata: { contentType: "application/octet-stream" },
					});
				}
				const app = await workerd.getWorker("app");
				const response = await app.fetch("https://app.test/");
				expect(response.status, await response.clone().text()).toBe(200);
				expect(await response.text()).toBe(
					scenario.kind === "kv"
						? "ok:denied:forbidden"
						: "ok:4:denied:forbidden:ok:ok:20480:37:denied:invalid-argument",
				);
				if (scenario.kind === "kv") {
					const namespace = await workerd.getKVNamespace(
						"HOBO_KV_NAMESPACE",
						"proxy",
					);
					expect(
						new Uint8Array(
							(await namespace.get("component-key", "arrayBuffer")) ??
								new ArrayBuffer(0),
						),
					).toEqual(new Uint8Array([4, 5]));
				} else {
					const bucket = await workerd.getR2Bucket("HOBO_R2_BUCKET", "proxy");
					expect(await bucket.head("component-object")).not.toBeNull();
					const maximum = await bucket.get("component-maximum");
					if (!maximum)
						throw new Error("maximum-sized object was not persisted");
					expect(new Uint8Array(await maximum.arrayBuffer())).toEqual(maxBody);
					expect(await bucket.head("component-oversized")).toBeNull();
				}
			} finally {
				await workerd.dispose();
			}
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	},
	240_000,
);
