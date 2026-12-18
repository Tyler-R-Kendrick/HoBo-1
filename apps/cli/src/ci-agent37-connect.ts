import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import type { OwnerChannel } from "@hobo/ci";
import {
	parseCiProjectConfig,
	selectCiEnvironment,
} from "@hobo/ci-gh-actions/project-config";
import type { CommandResult } from "@hobo/commands";
import { AGENT37_API_KEY_REF } from "@hobo/runners-agent37";
import { z } from "zod";
import { writeCiConnectConfig } from "./ci-connect.js";
import { loadOptionalHoboRelays } from "./hobo-config.js";
import {
	cloneAsJson,
	isJsonArray,
	isJsonObject,
	parseJsonObject,
	parseJsonValue,
} from "./json.js";
import type { OwnerStoreEntries } from "./owner-store-session.js";

const AGENT37_CAPTURE_NAME = AGENT37_API_KEY_REF.slice("owner://".length);
const dashboard = "https://www.agent37.com/dashboard/cloud/api-keys";

const settings = z.strictObject({
	region: z.enum(["us", "eu", "ap-south"]).default("us"),
	type: z.enum(["vm", "default", "performance"]).default("vm"),
	size: z.enum(["2x4", "4x8", "4x16"]).default("2x4"),
	maxBoxes: z.number().int().min(1).max(8).default(4),
	monthlyBudgetUsd: z.number().min(0).max(100).multipleOf(0.01).default(2),
	dedicatedWorkspace: z.literal(true).default(true),
});
const accepted = z.object({ action: z.literal("accept"), content: settings });
const size = {
	"2x4": { cpu: 2, memory: 4, disk: 20 },
	"4x8": { cpu: 4, memory: 8, disk: 20 },
	"4x16": { cpu: 4, memory: 16, disk: 20 },
};

interface Options {
	readonly cwd: string;
	readonly config: string | undefined;
	readonly environment: string | undefined;
	readonly poolSettings: string | undefined;
	readonly dryRun: boolean;
	readonly owner:
		| Partial<
				Pick<
					OwnerChannel,
					"askForm" | "privateCaptureAllowed" | "openUrl" | "captureSecret"
				>
		  >
		| undefined;
	readonly entries: OwnerStoreEntries | undefined;
}

function refused(code: string, message: string): CommandResult {
	return { ok: false, status: "rejected", code, message };
}

async function readSettings(options: Options) {
	if (options.poolSettings !== undefined) {
		return settings.safeParse(
			parseJsonValue(
				await readFile(resolve(options.cwd, options.poolSettings), "utf8"),
			),
		).data;
	}
	if (options.dryRun || options.owner?.askForm === undefined)
		return settings.parse({});
	const { $schema: _dialect, ...schema } = z.toJSONSchema(settings, {
		io: "input",
	});
	return accepted.safeParse(
		await options.owner.askForm({
			mode: "form",
			message:
				"Choose settings for a disabled Agent37 CI pool in a dedicated workspace. Review the proposal before enabling it.",
			requestedSchema: parseJsonObject(JSON.stringify(schema)),
		}),
	).data?.content;
}

function newProvider(pool: z.output<typeof settings>) {
	return {
		id: "agent37-runners",
		kind: "agent37",
		connectionRef: "agent37-ci",
		runsOn: "hobo-agent37",
		enabled: false,
		pool: {
			minBoxes: 0,
			maxBoxes: pool.maxBoxes,
			type: pool.type,
			size: size[pool.size],
			region: pool.region,
			template: "agent37-ubuntu@1",
			idleTtlSeconds: 600,
			jobTimeoutSeconds: 1800,
			labels: ["hobo-agent37"],
			network: {
				allow: [
					"github.com",
					"api.github.com",
					"codeload.github.com",
					"objects.githubusercontent.com",
					"pkg-containers.githubusercontent.com",
					"*.actions.githubusercontent.com",
					"ghcr.io",
					"registry.npmjs.org",
				],
			},
			budget: {
				limitMicros: Math.round(pool.monthlyBudgetUsd * 1_000_000),
				period: "month",
				maxCreatesPerHour: 60,
			},
		},
	};
}

async function connectCredential(options: Options): Promise<boolean> {
	const { entries, owner } = options;
	if (entries === undefined) return false;
	if (await entries.read(AGENT37_CAPTURE_NAME)) return true;
	if (
		owner?.privateCaptureAllowed !== true ||
		owner.openUrl === undefined ||
		owner.captureSecret === undefined
	)
		return false;
	await owner.openUrl(
		dashboard,
		"Create a dedicated CI-only Agent37 API key.",
		AGENT37_CAPTURE_NAME,
	);
	const value = await owner.captureSecret({
		name: AGENT37_CAPTURE_NAME,
		title: "Agent37 API key",
		instructions: "Paste the API key in HoBo's private capture page.",
	});
	if (!value) return false;
	await entries.write(AGENT37_CAPTURE_NAME, value);
	return true;
}

export async function runCiAgent37Connect(
	options: Options,
): Promise<CommandResult> {
	const configPath = resolve(options.cwd, options.config ?? ".hobo/ci.json");
	const relay = (
		await loadOptionalHoboRelays(options.cwd).catch(() => undefined)
	)?.ci;
	let source: string;
	let selected: ReturnType<typeof selectCiEnvironment>;
	try {
		source = await readFile(configPath, "utf8");
		selected = selectCiEnvironment(
			parseCiProjectConfig(source, undefined, relay),
			options.environment,
		);
	} catch {
		return refused(
			"HOBO_CI_CONFIG_INVALID",
			"Agent37 needs a valid CI project and environment. Run hobo ci enable first or choose an existing environment.",
		);
	}

	const document = parseJsonObject(source);
	const environments = isJsonObject(document.environments)
		? document.environments
		: undefined;
	const environment = environments?.[selected.name];
	const existing = selected.policy.providers.some(
		(provider) => provider.kind === "agent37",
	);
	if (existing && options.poolSettings !== undefined) {
		return refused(
			"HOBO_CI_AGENT37_ALREADY_CONFIGURED",
			"This environment already has an Agent37 pool. Edit the existing pool in the CI configuration.",
		);
	}

	let proposal: ReturnType<typeof newProvider> | undefined;
	let next: string | undefined;
	if (!existing) {
		if (
			!isJsonObject(environments) ||
			!isJsonObject(environment) ||
			!isJsonObject(environment.policy) ||
			!isJsonArray(environment.policy.providers)
		) {
			return refused(
				"HOBO_CI_CONFIG_INVALID",
				"Agent37 needs an inline providers list in the selected CI environment.",
			);
		}
		const authoredEnvironment = parseJsonObject(JSON.stringify(environment));
		const authoredPolicy = parseJsonObject(JSON.stringify(environment.policy));
		const providers = environment.policy.providers;
		const pool = await readSettings(options).catch(() => undefined);
		if (pool === undefined) {
			return refused(
				"HOBO_CI_AGENT37_SETTINGS_REQUIRED",
				"Choose valid Agent37 pool settings or pass --pool-settings with a settings JSON file.",
			);
		}
		proposal = newProvider(pool);
		next = `${JSON.stringify(
			Object.assign(Object.create(null), document, {
				environments: Object.assign(Object.create(null), environments, {
					[selected.name]: Object.assign(
						Object.create(null),
						authoredEnvironment,
						{
							policy: Object.assign(Object.create(null), authoredPolicy, {
								providers: [...providers, proposal],
							}),
						},
					),
				}),
			}),
			null,
			2,
		)}\n`;
		try {
			parseCiProjectConfig(next, undefined, relay);
		} catch {
			return refused(
				"HOBO_CI_AGENT37_SETTINGS_INVALID",
				"The proposed Agent37 pool does not satisfy the CI runner policy. Check the region, box type, size and capacity.",
			);
		}
	}
	if (!options.dryRun) {
		if (!(await connectCredential(options).catch(() => false))) {
			return refused(
				"HOBO_CI_AGENT37_CREDENTIAL_REQUIRED",
				`Connect the owner's store through HoBo MCP and capture ${AGENT37_API_KEY_REF} privately. Use --dry-run to preview the pool without credentials.`,
			);
		}
		if (next !== undefined) {
			if (
				(await readFile(configPath, "utf8").catch(() => undefined)) !== source
			) {
				return refused(
					"HOBO_CI_CONFIG_CHANGED",
					"The CI configuration changed during Agent37 setup. Review it and run the command again.",
				);
			}
			await writeCiConnectConfig(configPath, next);
		}
	}
	return {
		message: existing
			? "The selected environment already has an Agent37 pool. Its configuration was preserved."
			: options.dryRun
				? "Preview of a disabled Agent37 pool."
				: "Saved a disabled Agent37 pool for review.",
		data: {
			configPath,
			environment: selected.name,
			credentialRef: AGENT37_API_KEY_REF,
			...(proposal === undefined
				? undefined
				: { provider: cloneAsJson(proposal) }),
		},
	};
}
