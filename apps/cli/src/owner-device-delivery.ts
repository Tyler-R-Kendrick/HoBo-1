import { isJsonObject, isJsonString } from "./json.js";
import type { composeHoboMcp } from "./mcp-serve.js";
import type { ClientRequest } from "./mcp-store-choice.js";
import {
	checkOwnerSignal,
	OwnerDeviceFailure,
} from "./owner-device-failure.js";

type Server = ReturnType<typeof composeHoboMcp>["server"];
type Reply = Awaited<ReturnType<Server["callTool"]>>;
type Target = "preview" | "production";
export type Status =
	| "connected"
	| "running"
	| "refused"
	| "failed"
	| "completed"
	| "paused";
type Report = (status: Status, code?: string) => void;
const beforeDispatch = new Map([
	[
		"HOBO_CI_RELAY_PROJECTION_REQUIRED",
		"Connect the Bitwarden workload projection to this CI session.",
	],
	[
		"HOBO_CI_RELAY_CONFIG_INCOMPLETE",
		"Complete the missing or invalid relay entries in your selected store.",
	],
	[
		"HOBO_CI_RELAY_CONFIG_UNVERIFIED",
		"Verify access to the selected store and the current relay binding.",
	],
	[
		"HOBO_CI_RELAY_PLACEMENT_INVALID",
		"Correct the relay origin, team and project binding.",
	],
	[
		"HOBO_CI_DEPLOY_YARD_UNREADABLE",
		"Check the Yard module and its dependencies.",
	],
	[
		"HOBO_CI_SECRET_STORE_NOT_CONNECTED",
		"Your store is connected. The relay has no runtime configuration binding. Signing in again will not create it.",
	],
	[
		"HOBO_CI_SECRET_STORE_BINDING_INVALID",
		"Correct the relay configuration binding in the owner store.",
	],
	[
		"HOBO_CI_DEPLOY_AUTH_REQUIRED",
		"Check access to the Vercel deployment credential in the owner store.",
	],
	[
		"HOBO_CI_DEPLOY_VERIFY_ORIGIN_UNSET",
		"Configure the production verification origin.",
	],
]);

export async function preflightRelay(cwd: string, revision: string) {
	await import("./typescript-loader.js");
	const { runCiRelayDeploy } = await import("./ci-relay-deploy.js");
	for (const target of ["preview", "production"]) {
		const result = await runCiRelayDeploy({
			cwd,
			env: {},
			values: {
				target,
				ref: "main",
				sha: revision,
				build: "prebuilt",
				provision: true,
				wait: true,
				"dry-run": true,
			},
			emitProgress: () => {},
		});
		if (result.status !== "dry-run" || result.code !== "HOBO_CI_DEPLOY_PLANNED")
			throw new OwnerDeviceFailure("HOBO_OWNER_PREFLIGHT_FAILED");
	}
}

function deliveryOf(reply: Reply) {
	const output = reply.output;
	return isJsonObject(output) && isJsonObject(output.data)
		? output.data.delivery
		: undefined;
}

export async function deliverPaired(
	request: ClientRequest,
	signal: AbortSignal,
	report: Report,
	check: () => Promise<void>,
	connected: () => boolean,
	send: (target: Target) => Promise<Reply>,
) {
	const outcomes: { ok: boolean; code: string }[] = [];
	let preview: string | undefined;
	for (const target of ["preview", "production"] as const) {
		for (;;) {
			checkOwnerSignal(signal);
			if (!connected())
				throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CLOSED");
			let code = "HOBO_LOCAL_CHECK_FAILED";
			let correction: string | undefined =
				"Restore the approved checkout and its dependencies.";
			try {
				await check();
				checkOwnerSignal(signal);
				if (!connected())
					throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CLOSED");
				report("running");
				checkOwnerSignal(signal);
				correction = undefined;
				code = "HOBO_DEPLOYMENT_UNCONFIRMED";
				const reply = await send(target);
				checkOwnerSignal(signal);
				if (!connected())
					throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CLOSED");
				const delivery = deliveryOf(reply);
				const freight =
					isJsonObject(delivery) &&
					delivery.node === target &&
					delivery.state === "PROMOTED"
						? delivery.freightId
						: undefined;
				if (
					reply.ok &&
					reply.code === "HOBO_CI_DEPLOYED" &&
					isJsonString(freight) &&
					freight.trim() &&
					(target === "preview" || freight === preview)
				) {
					preview = freight;
					outcomes.push({ ok: true, code: reply.code });
					report("completed", reply.code);
					break;
				}
				if (!reply.ok && /^HOBO_[A-Z_]{1,80}$/.test(reply.code)) {
					code = reply.code;
					if (delivery === undefined) correction = beforeDispatch.get(code);
				}
			} catch {
				checkOwnerSignal(signal);
			}
			checkOwnerSignal(signal);
			if (!connected())
				throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CLOSED");
			report("paused", code);
			const retry = correction !== undefined;
			const reply = await request("elicitation/create", {
				mode: "form",
				paused: true,
				retry,
				target,
				code,
				message: retry
					? `${correction} No ${target} deployment was dispatched. Retry only after correcting the issue.`
					: `The ${target} result is unconfirmed. Check the delivery journal and Vercel before starting another deployment. HoBo will not replay this request.`,
				requestedSchema: { type: "object", properties: {} },
			});
			checkOwnerSignal(signal);
			if (!retry || !isJsonObject(reply) || reply.action !== "accept") {
				report("failed", code);
				throw new OwnerDeviceFailure(
					retry
						? "HOBO_OWNER_DELIVERY_STOPPED"
						: "HOBO_OWNER_DELIVERY_UNCERTAIN",
				);
			}
		}
		checkOwnerSignal(signal);
	}
	return outcomes;
}
