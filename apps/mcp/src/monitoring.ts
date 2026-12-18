import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { checkObservationSource } from "./_generated/cue/mcp_observations/parse.js";
import {
	type AuthContext,
	scopeAuthorizesCapability,
	type ToolCallInput,
} from "./auth.js";
import { capabilityForTool } from "./tool-surface.js";

export type MonitoringProfile =
	| "governance-observer"
	| "delivery-advisor"
	| "sre"
	| "ci-reader"
	| "ci-publisher";

function principalChain(
	node: AuthContext["principal"]["delegatedBy"],
	depth = 0,
): AuthContext["principal"]["delegatedBy"] {
	if (!node) return;
	if (depth >= 8 || !node.id || !node.kind)
		throw new Error("Invalid monitoring delegation");
	const parent = principalChain(node.delegatedBy, depth + 1);
	return Object.freeze({
		id: node.id,
		kind: node.kind,
		...(parent ? { delegatedBy: parent } : undefined),
	});
}

export function restrictMonitoring(
	auth: AuthContext,
	options: {
		profile: MonitoringProfile;
		cwd: string;
		camp: string;
		version?: string;
		isCurrent: () => boolean;
	},
): AuthContext {
	const { cwd, camp, profile, isCurrent } = options;
	const delegatedBy = principalChain(auth.principal.delegatedBy);
	const {
		tenant,
		subject,
		principal: { id, kind },
	} = auth;
	if (
		auth.monitoring ||
		!isAbsolute(cwd) ||
		!camp ||
		camp.trim() !== camp ||
		camp.includes(",") ||
		camp.startsWith("-") ||
		!tenant ||
		!subject ||
		!kind ||
		options.version === "" ||
		!id
	)
		throw new Error(
			"A monitoring grant requires one verified workspace, identity and Camp",
		);
	const ci = profile === "ci-reader" || profile === "ci-publisher";
	const tool = ci ? "ci" : "deploy";
	const validProfile =
		ci ||
		profile === "sre" ||
		profile === "delivery-advisor" ||
		profile === "governance-observer";
	const names = new Set<string>();
	for (const entry of auth.scope) {
		const name = entry.resource.slice("tool:".length);
		const domain =
			checkObservationSource(name).ok &&
			((profile === "governance-observer" &&
				(name.startsWith("governance-") || name.startsWith("agent-"))) ||
				(profile === "delivery-advisor" &&
					[
						"monitoring-health",
						"monitoring-releases",
						"monitoring-slo",
						"monitoring-compare",
					].includes(name)) ||
				(profile === "sre" && name.startsWith("monitoring-")));
		if (
			validProfile &&
			(name === tool || domain) &&
			scopeAuthorizesCapability([entry], capabilityForTool(name))
		)
			names.add(name);
	}
	const scope = Object.freeze(
		Array.from(names, (name) => {
			const { port, resource, verb } = capabilityForTool(name);
			return Object.freeze({ port, resource, verbs: Object.freeze([verb]) });
		}),
	);
	const actions = Object.freeze(
		profile === "sre" ? ["status", "logs"] : ["status"],
	);
	function current() {
		try {
			return isCurrent() === true;
		} catch {
			return false;
		}
	}
	function permits(caller: AuthContext, name: string) {
		return (
			names.has(name) &&
			caller.tenant === tenant &&
			caller.subject === subject &&
			caller.principal.id === id &&
			caller.principal.kind === kind &&
			caller.principal.delegatedBy === delegatedBy &&
			current()
		);
	}
	return Object.freeze({
		...auth,
		principal: Object.freeze({
			id,
			kind,
			...(delegatedBy ? { delegatedBy } : undefined),
		}),
		scope,
		monitoring: Object.freeze({
			cwd,
			camp,
			version: options.version ?? randomUUID(),
			actions,
			permits,
			resolve(
				caller: AuthContext,
				name: string,
				input: ToolCallInput,
			): ToolCallInput | undefined {
				if (
					name !== tool ||
					!permits(caller, name) ||
					Object.keys(input).some(
						(key) => !["cwd", "camp", "args"].includes(key),
					) ||
					(input.cwd !== undefined && input.cwd !== cwd) ||
					(input.camp !== undefined && (ci || input.camp !== camp)) ||
					!Array.isArray(input.args) ||
					input.args.length !== 1
				)
					return;
				const action = input.args[0];
				if (!actions.includes(action)) return;
				return ci ? { cwd, args: [action] } : { cwd, camp, args: [action] };
			},
		}),
	});
}
