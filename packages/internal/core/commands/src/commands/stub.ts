import { resolve } from "node:path";

import { toJson } from "@bufbuild/protobuf";
import {
	type CodegenEngine,
	CodegenError,
	CodegenReportSchema,
	describeTrainables,
	runCodegen,
	selectProjectCodegenEngine,
	TrainableStubSchema,
} from "@hobo/codegen";
import type { JsonObject } from "@hobo/core";
import type { CommandModule } from "../shell/registry.js";

export interface StubCommandOptions {
	readonly engine?: CodegenEngine;
}

export function createStubCommand(
	options: StubCommandOptions = {},
): CommandModule {
	return {
		run: async ({ context, flags }) => {
			const projectRoot = resolve(context.projectDir ?? context.cwd);
			const engine =
				options.engine ?? (await selectProjectCodegenEngine(projectRoot));
			try {
				const result = await runCodegen(
					{ projectRoot, check: flags.check },
					{ engine },
				);
				const stubs = await describeTrainables(engine, projectRoot);
				return {
					ok: true,
					status: "ok",
					code: "HOBO_OK",
					message: `hobo stub ok (${stubs.length} contract-backed trainable stubs)`,
					data: {
						command: "stub",
						trainables: stubs.map((stub) => toJson(TrainableStubSchema, stub)),
						...(toJson(CodegenReportSchema, result) as JsonObject),
					},
				};
			} catch (error) {
				if (error instanceof CodegenError) {
					return {
						ok: false,
						status: "error",
						code: error.code,
						message: error.message,
						remediation: [
							"Run `hobo stub` (or `hobo codegen`) to rewrite the checked-in src/_generated/ tree, including the trainable stubs.",
						],
						data: { command: "stub", detail: error.detail },
					};
				}
				throw error;
			}
		},
	};
}
