import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { bindle } from "@hobo/bindles";
import { must } from "@hobo/core/total-access";
import { describe, expect, it } from "vitest";
import {
	discoverWaspEnv,
	isWaspWebAppAnnotation,
	waspApp,
	waspRootFromAnnotations,
} from "../src/index.js";

describe("@hobo/bindles-wasp", () => {
	it("waspApp(root) is a thin marker; bindle attaches webapp annotation", () => {
		const definition = bindle((b) => {
			const db = b.container({ image: "postgres:16-alpine" });
			const web = b
				.web(
					waspApp(
						"packages/internal/providers/bindles/wasp/test/fixtures/project",
					),
				)
				.dependsOn(db);
			return { db, web };
		});
		const root = waspRootFromAnnotations(
			must(definition.resources.web, "definition.resources.web").annotations,
		);
		expect(root).toBe(
			"packages/internal/providers/bindles/wasp/test/fixtures/project",
		);
		expect(
			definition.resources.web?.annotations.some(isWaspWebAppAnnotation),
		).toBe(true);
		expect(JSON.stringify(definition)).not.toMatch(/hobo\/opensaas-/u);
		expect(JSON.stringify(definition)).not.toMatch(/sourceUrl/u);
	});

	it("discoverWaspEnv reads .env examples from the Wasp project fixture", async ({
		onTestFinished,
	}) => {
		const root = await mkdtemp(path.join(tmpdir(), "hobo-wasp-"));
		onTestFinished(() => rm(root, { recursive: true, force: true }));
		const project = path.join(root, "project");
		await mkdir(project);
		await writeFile(
			path.join(project, ".env.server.example"),
			"DATABASE_URL=\nSTRIPE_API_KEY=\nAWS_S3_FILES_BUCKET=\n",
		);
		await writeFile(
			path.join(project, ".env.client.example"),
			"REACT_APP_PUBLIC_URL=\n",
		);
		const discovered = await discoverWaspEnv(root, "project");
		expect(discovered.absRoot).toBe(project);
		expect(discovered.generalEnv).toContain("DATABASE_URL");
		expect(discovered.serverExampleKeys).toContain("STRIPE_API_KEY");
		expect(discovered.serverExampleKeys).toContain("AWS_S3_FILES_BUCKET");
		expect(discovered.suggestedDeps.some((d) => d.kind === "container")).toBe(
			true,
		);
		expect(discovered.suggestedDeps.some((d) => d.kind === "external")).toBe(
			true,
		);
	});
});
