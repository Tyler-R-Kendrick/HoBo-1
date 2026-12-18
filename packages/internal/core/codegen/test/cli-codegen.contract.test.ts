import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import pact from "../contracts/cli-codegen.pact.json" with { type: "json" };
import {
	defaultCodegenLayout,
	runCodegen,
	writeFixtureProject,
} from "../src/index.js";

it("honors the CLI codegen check contract for clean and modified output", async () => {
	expect(pact.consumer.name).toBe("@hobo/commands");
	expect(pact.provider.name).toBe("@hobo/codegen");
	const [clean, drift] = pact.interactions;
	if (!clean || !drift) throw new Error("Missing check interactions");
	const projectRoot = await mkdtemp(join(tmpdir(), "hobo-codegen-contract-"));
	try {
		await writeFixtureProject(projectRoot);
		const generated = await runCodegen({ projectRoot, check: false });
		const report = await runCodegen({ projectRoot, ...clean.request.body });
		expect(report).toMatchObject(clean.response.body);
		expect(report.checked).toEqual(generated.written);
		const file = join(projectRoot, defaultCodegenLayout().files.apiTree);
		await writeFile(file, "modified\n");
		await expect(
			runCodegen({ projectRoot, ...drift.request.body }),
		).rejects.toMatchObject(drift.response.body);
		expect(await readFile(file, "utf8")).toBe("modified\n");
	} finally {
		await rm(projectRoot, { recursive: true, force: true });
	}
});
