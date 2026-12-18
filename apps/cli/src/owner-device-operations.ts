import "@hobo-labs/platform-sdk/storage/sqlite/install";
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { Writable } from "node:stream";
import { promisify } from "node:util";
import { applyEgressToProcess } from "@hobo/ci";
import { capabilityForTool, scopeAuthorizesCapability } from "@hobo/mcp";
import { isJsonObject } from "./json.js";
import { composeHoboMcp } from "./mcp-serve.js";
import { localOperatorAuth } from "./mcp-stdio.js";
import {
	CHOOSE_SECRET_STORE_TOOL,
	type ClientRequest,
} from "./mcp-store-choice.js";
import {
	deliverPaired,
	preflightRelay,
	type Status,
} from "./owner-device-delivery.js";
import {
	checkOwnerSignal,
	OwnerDeviceFailure,
	ownerFailure,
	readOwnerSession,
} from "./owner-device-failure.js";
import { type DeviceOptions, withOwnerDevice } from "./owner-device-host.js";
import { recoverStore } from "./owner-device-recovery.js";
import {
	type DeviceStorePolicy,
	hasDeviceStore,
} from "./owner-device-store.js";
import { checkoutHeadOf } from "./vercel-prebuilt.js";

export type { DeviceNotice } from "./owner-device-host.js";

async function verifyCheckout(cwd: string, revision: string) {
	const git = async (args: string[]) =>
		(
			await promisify(execFile)("git", args, {
				cwd,
				encoding: "utf8",
				timeout: 30000,
			})
		).stdout.trim();
	if (
		(await git(["rev-parse", "--show-prefix"])) !== "apps/relay/" ||
		(await checkoutHeadOf(cwd)) !== revision ||
		(await git([
			"status",
			"--porcelain",
			"--untracked-files=normal",
			"--ignore-submodules=none",
		]))
	)
		throw new OwnerDeviceFailure("HOBO_OWNER_CHECKOUT_CHANGED");
}

type Family = "ci";
type Invocation = { cwd: string; family: Family };
export async function runPairedOperations(
	server: ReturnType<typeof composeHoboMcp>,
	scope: Invocation,
	request: ClientRequest,
	signal: AbortSignal,
	revision: string,
	report: (status: Status, code?: string) => void,
	check: () => Promise<void>,
	storePolicy: DeviceStorePolicy = "ephemeral",
) {
	if (!/^[0-9a-f]{40}$/.test(revision))
		throw new OwnerDeviceFailure("HOBO_OWNER_REVISION_INVALID");
	const auth = localOperatorAuth();
	if (
		!scopeAuthorizesCapability(
			auth.scope,
			capabilityForTool(CHOOSE_SECRET_STORE_TOOL),
		) ||
		server.server.authorizeTool(scope.family, auth)
	)
		throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
	server.session.support = {
		formElicitation: true,
		urlElicitation: false,
		apps: false,
	};
	server.session.request = request;
	checkOwnerSignal(signal);
	const consent = await request("elicitation/create", {
		mode: "form",
		message:
			storePolicy === "remember"
				? "Review the relay targets and revision. Continuing allows HoBo to remember this project’s store sign-in on this host until you forget it or the provider revokes it."
				: storePolicy === "reuse-only"
					? "Review the relay targets and revision. HoBo will only use the existing store connection."
					: "Review the relay targets and revision above.",
		requestedSchema: {
			type: "object",
			properties: {
				approved: {
					type: "boolean",
					title: "Deploy preview and then production if preview qualifies",
				},
			},
			required: ["approved"],
		},
	});
	checkOwnerSignal(signal);
	if (
		!isJsonObject(consent) ||
		consent.action !== "accept" ||
		!isJsonObject(consent.content) ||
		consent.content.approved !== true
	)
		throw new OwnerDeviceFailure("HOBO_OWNER_CONSENT_DECLINED");
	if (
		storePolicy !== "ephemeral" &&
		!server.sessions.status(scope.cwd, scope.family).established
	) {
		let reusable = false;
		try {
			const present = await readOwnerSession(
				() => hasDeviceStore(scope.cwd),
				signal,
			);
			if (present) reusable = await server.resumePairedStore();
			checkOwnerSignal(signal);
			if (!reusable && (present || storePolicy === "reuse-only"))
				throw new OwnerDeviceFailure("HOBO_OWNER_REUSE_UNAVAILABLE");
		} catch (error) {
			const failure = ownerFailure(
				error instanceof Error ? error : undefined,
				"HOBO_OWNER_PERSISTENCE_UNAVAILABLE",
			);
			report("refused", failure.code);
			throw failure;
		}
	}
	if (!server.sessions.status(scope.cwd, scope.family).established) {
		if (storePolicy === "reuse-only") {
			report("refused", "HOBO_OWNER_REUSE_UNAVAILABLE");
			throw new OwnerDeviceFailure("HOBO_OWNER_REUSE_UNAVAILABLE");
		}
		const result = await recoverStore(request, signal, async (prompt) => {
			server.session.request = prompt;
			try {
				return await server.session.storeChoice?.callTool(
					CHOOSE_SECRET_STORE_TOOL,
					{ ...scope, reselect: true },
					{ formElicitation: true, apps: false },
					prompt,
				);
			} finally {
				server.session.request = request;
			}
		});
		checkOwnerSignal(signal);
		if (
			result?.structuredContent?.status !== "established" ||
			!server.sessions.status(scope.cwd, scope.family).established
		) {
			const detail = result?.structuredContent;
			const known = [
				"HOBO_CI_BITWARDEN_NEEDS_API_KEY",
				"HOBO_CI_BITWARDEN_API_KEY_REJECTED",
				"HOBO_CI_BITWARDEN_API",
				"HOBO_CI_BITWARDEN_ACCOUNT",
				"HOBO_CI_BITWARDEN_ORGANIZATION",
				"HOBO_CI_BITWARDEN_NOT_APPROVED",
				"HOBO_OWNER_STORE_UNAVAILABLE",
				"HOBO_OWNER_SESSION_CHANGED",
			].find((code) => code === detail?.code);
			report(
				"refused",
				known ??
					(detail?.status === "invalid"
						? "HOBO_STORE_INVALID"
						: detail?.status === "write-guard-unavailable"
							? "HOBO_STORE_GUARD"
							: "HOBO_OWNER_SIGN_IN"),
			);
			throw new OwnerDeviceFailure("HOBO_OWNER_SIGN_IN");
		}
	}
	checkOwnerSignal(signal);
	if (storePolicy === "remember") {
		try {
			await server.rememberPairedStore();
		} catch (error) {
			const failure = ownerFailure(
				error instanceof Error ? error : undefined,
				"HOBO_OWNER_PERSISTENCE_FAILED",
			);
			report("refused", failure.code);
			throw failure;
		}
	}
	checkOwnerSignal(signal);
	report("connected");
	return deliverPaired(
		request,
		signal,
		report,
		check,
		() => server.sessions.status(scope.cwd, scope.family).established,
		(target) =>
			server.server.callTool(
				scope.family,
				{
					cwd: scope.cwd,
					args: [
						"deploy",
						"--ref",
						"main",
						"--sha",
						revision,
						"--target",
						target,
						"--build",
						"prebuilt",
						"--provision",
						"--wait",
					],
				},
				auth,
				{ signal },
			),
	);
}

export async function runOwnerDevice(
	options: Omit<DeviceOptions, "scope"> & {
		cwd: string;
		revision: string;
		storePolicy?: DeviceStorePolicy;
		report?: (status: Status, code?: string) => void;
	},
) {
	const signal = options.signal ?? new AbortController().signal;
	checkOwnerSignal(signal);
	let policy = options.storePolicy;
	let cwd: string;
	try {
		cwd = realpathSync(options.cwd);
	} catch {
		throw new OwnerDeviceFailure("HOBO_OWNER_CHECKOUT_CHANGED");
	}
	const revision = options.revision;
	if (
		options.storePolicy !== undefined &&
		!["ephemeral", "remember", "reuse-only"].includes(options.storePolicy)
	)
		throw new OwnerDeviceFailure("HOBO_OWNER_POLICY_INVALID");
	if (
		options.storePolicy === "remember" ||
		options.storePolicy === "reuse-only"
	) {
		let available = false;
		try {
			available = await readOwnerSession(() => hasDeviceStore(cwd), signal);
			if (available) policy = "reuse-only";
		} catch (error) {
			const failure = ownerFailure(
				error instanceof Error ? error : undefined,
				"HOBO_OWNER_PERSISTENCE_UNAVAILABLE",
			);
			options.report?.("refused", failure.code);
			throw failure;
		}
		if (options.storePolicy === "reuse-only" && !available) {
			options.report?.("refused", "HOBO_OWNER_REUSE_UNAVAILABLE");
			throw new OwnerDeviceFailure("HOBO_OWNER_REUSE_UNAVAILABLE");
		}
	}
	if (!/^[0-9a-f]{40}$/.test(revision))
		throw new OwnerDeviceFailure("HOBO_OWNER_REVISION_INVALID");
	const check = () => verifyCheckout(cwd, revision);
	try {
		await check();
		checkOwnerSignal(signal);
		await preflightRelay(cwd, revision);
		checkOwnerSignal(signal);
	} catch (error) {
		throw ownerFailure(
			error instanceof Error ? error : undefined,
			"HOBO_OWNER_PREFLIGHT_FAILED",
		);
	}
	const scope = [
		"HoBo CI relay · Vercel preview → production",
		cwd,
		`main @ ${revision}`,
		"Prebuilt deployment with provisioning and readiness checks",
	].join("\n");
	applyEgressToProcess(process.env);
	return withOwnerDevice(
		{ ...options, scope },
		async (request, signal, progress) => {
			const output = new Writable({
				write(_chunk, _encoding, done) {
					done();
				},
			});
			const mcp = composeHoboMcp({
				output,
				projectDir: cwd,
				remote: true,
				ephemeralOwner: true,
			});
			try {
				const outcomes = await runPairedOperations(
					mcp,
					{ cwd, family: "ci" },
					request,
					signal,
					revision,
					(status, code) => {
						progress(`HoBo · ${status}${code ? ` · ${code}` : ""}`);
						options.report?.(status, code);
					},
					check,
					policy,
				);
				await request("elicitation/create", {
					mode: "form",
					finished: true,
					message:
						"Preview and production qualified. Your store remains connected until you end the session or it expires.",
					requestedSchema: { type: "object", properties: {} },
				});
				return outcomes;
			} finally {
				await mcp.close();
				output.destroy();
			}
		},
	);
}
