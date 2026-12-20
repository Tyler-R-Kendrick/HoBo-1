import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { CredentialResolver } from "@hobo/cd-core";
import { withoutSecretEnv } from "@hobo/ci";
import { vercelPlatformDrift } from "@hobo/cloud-vercel";
import {
	type CommandModule,
	type CommandResult,
	compileProjectManifest,
	createPlanCommand,
	type YardRuntime,
} from "@hobo/commands";
import {
	createRegistryFromProviders,
	lowerManifest,
} from "@hobo/control-plane";
import type { TrustedVault } from "@hobo-labs/core";

import { relayYardRegistryProvider } from "./ci-relay-delivery.js";
import { runCiRelayDeploy } from "./ci-relay-deploy.js";
import { relayCommitSnapshot } from "./ci-relay-snapshot.js";

export { relayCommitSnapshot } from "./ci-relay-snapshot.js";

import { loadRelayJoinedYards, loadRelayYard } from "./ci-relay-yard.js";
import { ownerSecretStoreBindingStore } from "./ci-secret-store.js";
import { parseJsonValue } from "./json.js";
import { loadOwnerDeployCredentials } from "./owner-deploy-credentials.js";
import type { OwnerStoreEntries } from "./owner-store-session.js";

export function relayProjectDirFor(projectDir: string): string | undefined {
	for (const candidate of [projectDir, path.join(projectDir, "..", "relay")])
		if (existsSync(path.join(candidate, "deploy", "yard.ts")))
			return path.resolve(candidate);
	return undefined;
}

function refused(
	code: string,
	message: string,
	remediation: readonly string[],
): CommandResult {
	return {
		ok: false,
		status: "rejected",
		code,
		message,
		remediation,
		data: { command: "ci" },
	};
}

function projectOf(input: Parameters<CommandModule["run"]>[0]): string {
	return input.context.projectDir ?? input.flags.cwd ?? input.context.cwd;
}

export function createCiRelayPlanCommand(
	runtime: YardRuntime,
	fallback: CommandModule,
): CommandModule {
	return {
		implemented: true,
		async run(input) {
			const relayDir = relayProjectDirFor(projectOf(input));
			if (relayDir === undefined) return fallback.run(input);
			const relay = await loadRelayYard(relayDir);
			if (relay === undefined) return fallback.run(input);
			const joined = await loadRelayJoinedYards(relayDir, relay);
			const registry = createRegistryFromProviders([
				relayYardRegistryProvider(relay),
				...joined.map((yard) => relayYardRegistryProvider(yard, true)),
			]);
			input.emitProgress(
				`placing on the relay's Yards: ${[relay, ...joined].map((yard) => yard.name).join(", ")}`,
			);
			return createPlanCommand({ runtime: { ...runtime, registry } }).run(
				input,
			);
		},
	};
}

export function gitHead(
	dir: string,
): Promise<{ ref: string; sha: string } | undefined> {
	const git = (args: readonly string[]) =>
		new Promise<string | undefined>((resolve) =>
			execFile(
				"git",
				[...args],
				{ cwd: dir, env: withoutSecretEnv(process.env) },
				(error, stdout) => resolve(error ? undefined : String(stdout).trim()),
			),
		);
	return (async () => {
		const sha = await git(["rev-parse", "HEAD"]);
		if (!sha) return undefined;
		let ref = await git(["rev-parse", "--abbrev-ref", "HEAD"]);
		if (!ref || ref === "HEAD") ref = await git(["branch", "--show-current"]);
		const envRef = process.env.GITHUB_HEAD_REF?.trim();
		if ((!ref || ref === "HEAD") && envRef) ref = envRef;
		if (!ref || ref === "HEAD") return undefined;
		return { ref, sha };
	})();
}

export async function relayPlatformDrift(
	relayDir: string,
	readConfig: () => Promise<string> = () =>
		readFile(path.join(relayDir, "vercel.json"), "utf8"),
): Promise<readonly string[]> {
	const manifest = await compileProjectManifest(relayDir);
	if (manifest === null) return ["the relay project has no loadable Bindle"];
	const config = parseJsonValue(await readConfig());
	return vercelPlatformDrift(config, lowerManifest(manifest));
}

export async function relayCommitPlatformDrift(
	relayDir: string,
	sha: string,
): Promise<readonly string[]> {
	const snapshot = await relayCommitSnapshot(relayDir, sha);
	try {
		return await relayPlatformDrift(snapshot.dir);
	} finally {
		await snapshot.close().catch(() => undefined);
	}
}

export interface CiRelayUpOwnerSession {
	readonly channel?: (
		cwd: string,
	) => import("./ci-relay-preflight.js").RelayPreflight["owner"];
	readonly credentials: (cwd: string) => CredentialResolver;
	readonly entries: (cwd: string) => OwnerStoreEntries;
}

export interface CiRelayUpDeps {
	readonly owner?: CiRelayUpOwnerSession;
	readonly deploy?: typeof runCiRelayDeploy;
	readonly head?: typeof gitHead;
	readonly snapshot?: typeof relayCommitSnapshot;
	readonly platformDrift?: typeof relayPlatformDrift;
	readonly env?: NodeJS.ProcessEnv;
	readonly ownerSession?: TrustedVault;
	readonly ownerSettings?: Parameters<
		typeof loadOwnerDeployCredentials
	>[0]["ownerSettings"];
	readonly openOwnerStore?: Parameters<
		typeof loadOwnerDeployCredentials
	>[0]["open"];
}

export function createCiRelayUpCommand(
	credentials: TrustedVault,
	fallback: CommandModule,
	deps: CiRelayUpDeps = {},
): CommandModule {
	return {
		implemented: true,
		async run(input) {
			const relayDir = relayProjectDirFor(projectOf(input));
			if (relayDir === undefined) return fallback.run(input);
			if (deps.ownerSettings || deps.ownerSession) {
				credentials.drop("VERCEL_TOKEN");
				credentials.drop("VERCEL_TEAM_ID");
			}
			await loadOwnerDeployCredentials({
				cwd: input.context.cwd,
				env: deps.env ?? process.env,
				credentials,
				...(deps.ownerSession
					? { ownerSession: deps.ownerSession }
					: undefined),
				...(deps.ownerSettings
					? { ownerSettings: deps.ownerSettings }
					: undefined),
				...(deps.openOwnerStore ? { open: deps.openOwnerStore } : undefined),
			});
			if (!credentials.has("VERCEL_TOKEN"))
				return refused(
					"HOBO_CI_UP_VERCEL_NOT_CONNECTED",
					"The relay deploys to the Vercel project hobo-ci, and no Vercel connection is in your secret store.",
					[
						"Run hobo cd up once: it connects HoBo's Vercel account and keeps the token in your secret store, where hobo ci up reads it.",
					],
				);
			const head = await (deps.head ?? gitHead)(relayDir);
			if (head === undefined)
				return refused(
					"HOBO_CI_UP_NO_BRANCH",
					"hobo ci up deploys the current branch, and this checkout is not on one.",
					[
						"Check out a local branch, or use hobo ci deploy --managed --ref <ref> --sha <full-commit>.",
					],
				);

			let snapshot: Awaited<ReturnType<typeof relayCommitSnapshot>>;
			try {
				snapshot = await (deps.snapshot ?? relayCommitSnapshot)(
					relayDir,
					head.sha,
				);
			} catch {
				return refused(
					"HOBO_CI_UP_SOURCE_UNAVAILABLE",
					"Cannot inspect the relay's committed source before deployment.",
					[
						"Make the selected commit and its project dependencies available locally, then retry.",
					],
				);
			}
			try {
				let drift: readonly string[];
				try {
					drift = await (deps.platformDrift ?? relayPlatformDrift)(
						snapshot.dir,
					);
				} catch {
					return refused(
						"HOBO_CI_UP_SOURCE_UNAVAILABLE",
						"Cannot inspect the relay's committed source before deployment.",
						[
							"Make the selected commit and its project dependencies available locally, then retry.",
						],
					);
				}
				if (drift.length > 0)
					return refused(
						"HOBO_CI_UP_PLATFORM_DRIFT",
						`The relay's committed vercel.json does not hold what its plan asks: ${drift.join("; ")}.`,
						[
							"Commit a vercel.json that matches the relay's Bindle, then run hobo ci up again.",
						],
					);
				input.emitProgress(
					`delivering ${head.ref}@${head.sha.slice(0, 12)} to the relay's preview on Vercel`,
				);
				const team = credentials.reveal("VERCEL_TEAM_ID");
				const values = {
					ref: head.ref,
					sha: head.sha,
					target: "preview",
					team,
				};
				const sessionKey = projectOf(input);
				return await (deps.deploy ?? runCiRelayDeploy)({
					cwd: snapshot.dir,
					values,
					env: deps.env ?? process.env,
					credentials,
					...(deps.owner !== undefined
						? {
								owner: deps.owner.channel?.(sessionKey),
								ownerCredentials: deps.owner.credentials(sessionKey),
								bindingStore: ownerSecretStoreBindingStore(
									deps.owner.entries(sessionKey),
								),
							}
						: undefined),
					emitProgress: input.emitProgress,
				});
			} finally {
				await snapshot.close().catch(() => undefined);
			}
		},
	};
}
