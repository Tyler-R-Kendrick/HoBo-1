import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { bundleWorker } from "./worker-bundle.js";
import { createWorkerd } from "./workerd.js";

it("runs a verified async notification component against workerd email", async () => {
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
	const directory = await mkdtemp(
		join(tmpdir(), "hobo-cf-notification-component-"),
	);
	try {
		const original = await readFile(
			join(witRoot, "wit/deps/hobo-notification/hobo-notification.wit"),
			"utf8",
		);
		const witPath = join(directory, "probe.wit");
		await writeFile(
			witPath,
			`${original}\nworld bridge-test { import notification; export run: async func() -> string; }\n`,
		);
		const interfaceName = "hobo:notification/notification@0.1.0";
		const built = await componentize({
			witPath,
			jsSource: `import { send } from '${interfaceName}';
export async function run() {
 const outcome = await send({attemptId:'abcdefghijklmnop',body:'hello'});
 const invalid = await send({attemptId:'bad',body:'hello'});
 return outcome.tag + ':' + (outcome.tag === 'rejected' ? outcome.val : '') + ':' + invalid.tag + ':' + invalid.val;
}`,
			world: "bridge-test",
			stubWasi: true,
		});
		const binary = join(directory, "probe.wasm");
		await writeFile(binary, built.component);
		const compiled = await transpile(binary, {
			name: "probe",
			instantiation: "async",
			asyncMode: "jspi",
			asyncImports: [`${interfaceName}#send`],
			asyncExports: ["run"],
			wasiShim: false,
		});
		const output = join(directory, "compiled");
		await writeFiles(compiled.files, { baseDir: output });
		const app = join(directory, "app");
		await bundleWorker(
			join(root, "test/fixtures/cloudflare-notification-component-app.ts"),
			app,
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
		const workerd = createWorkerd({
			compatibilityDate: "2026-01-01",
			compatibilityFlags: ["nodejs_compat"],
			email: {
				send_email: [
					{
						name: "HOBO_NOTIFY_mail",
						allowed_sender_addresses: ["sender@example.com"],
						destination_address: "recipient@example.com",
					},
				],
			},
			modules: [
				{ type: "ESModule", path: "entry.js", contents: entry },
				{
					type: "ESModule",
					path: "application.js",
					contents: await readFile(join(app, "main.js"), "utf8"),
				},
				{
					type: "ESModule",
					path: "probe.js",
					contents: await readFile(join(output, "probe.js"), "utf8"),
				},
				...componentModules,
			],
		});
		try {
			const allowed = await workerd.dispatchFetch("https://app.test/");
			expect(await allowed.text()).toBe("accepted::rejected:invalid-argument");
			const denied = await workerd.dispatchFetch("https://app.test/deny");
			expect(await denied.text()).toBe(
				"rejected:unauthorized:rejected:invalid-argument",
			);
		} finally {
			await workerd.dispose();
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}, 120_000);
