import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import {
	NAMED_BINDING_KINDS,
	renderNamedBindleImports,
} from "../src/named-bindings.js";

it("compiles the canonical named interfaces for every supported kind", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-named-kinds-"));
	try {
		const kinds = Object.keys(NAMED_BINDING_KINDS) as Array<
			keyof typeof NAMED_BINDING_KINDS
		>;
		const imports = renderNamedBindleImports(
			kinds.map((kind) => ({ name: kind, kind })),
		);
		await writeFile(
			join(directory, "probe.wit"),
			`package hobo:named-kinds@0.1.0; world probe { ${imports} export run: async func() -> string; }`,
		);
		const source = `${kinds.map((kind) => `import {} from '${kind}';`).join("\n")}\nexport async function run() { return 'ok'; }`;
		const require = createRequire(import.meta.url);
		const { componentize } = await import(
			pathToFileURL(require.resolve("componentize-qjs")).href
		);
		const built = await componentize({
			witPath: directory,
			jsSource: source,
			world: "probe",
			stubWasi: true,
		});
		expect(built.component.byteLength).toBeGreaterThan(0);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}, 120_000);
