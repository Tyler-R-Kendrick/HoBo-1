import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
export const witRoot = resolve(packageRoot, "../../../runtime/wit");
const requireFromWit = createRequire(join(witRoot, "package.json"));
const { componentize } = await import(
	pathToFileURL(requireFromWit.resolve("componentize-qjs")).href
);
const { transpile, writeFiles } = await import(
	pathToFileURL(requireFromWit.resolve("@bytecodealliance/jco-transpile")).href
);
export async function compileProbe(
	directory: string,
	witPath: string,
	guest: string,
	asyncImports: readonly string[],
) {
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
		asyncImports,
		asyncExports: ["run"],
		wasiShim: false,
	});
	await writeFiles(compiled.files, { baseDir: directory });
	const { instantiate } = await import(
		pathToFileURL(join(directory, "probe.js")).href
	);
	return { built, instantiate };
}
