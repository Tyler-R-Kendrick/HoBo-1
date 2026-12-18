import type { Digest } from "@hobo/cd-core";
import {
	createReleaseActionEndpoint,
	createReleaseActionService,
	type ReleaseActionIntent,
	type ReleaseActionPorts,
	type ReleaseActionRole,
} from "@hobo/cd-core/service";
import { MemoryEventStore, pinned, T0 } from "@hobo/cd-core/testing/artifacts";
import type { CdReleaseClient } from "../../src/cd-release-session.js";

export const candidate = pinned(
	"sha256:5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03",
);
export const release = pinned(
	"sha256:77aacabfe306347c214e6d0bc7edb91e760ea0e393afdb7ce7eb5c3be9475824",
);
export const plan = pinned(`sha256:${"a".repeat(64)}`);
export const target = pinned(`sha256:${"b".repeat(64)}`);
const origin = "https://operator.example.test";
const creator = { kind: "user", id: "proposer" } as const;
type Example = Readonly<{
	app: string;
	release: Digest;
	target: Digest;
	candidate: Digest;
	plan: Digest;
	subscription: string;
	provider: string;
	member: Readonly<{
		key: string;
		os: string;
		arch: string;
		type: string;
		entry: string;
		revision?: Readonly<{
			provider: string;
			account: string;
			project: string;
			id: string;
		}>;
		content?: string;
	}>;
}>;
const sample: Example = {
	app: "checkout",
	plan,
	target,
	candidate,
	release,
	subscription: "npm",
	provider: "managed",
	member: {
		arch: "universal",
		content: candidate,
		entry: "index.html",
		key: "web",
		os: "portable",
		type: "static",
	},
};
export function operatorFixture(example: Example = sample) {
	const { app, plan, target, candidate, release, member } = example;
	const journal = new MemoryEventStore();
	const effects: ReleaseActionIntent[] = [];
	const history: string[] = [];
	let actor = "proposer";
	let dropped = false;
	let approved = false;
	let state = "accepted";

	const grant = new Map<string, ReleaseActionRole>([
		["proposer", "proposal-agent"],
		["reviewer", "approver"],
		["runner", "executor"],
		["responder", "incident-operator"],
	]);
	const tenant = "north";

	const proof = async () => ({ ok: true, value: [candidate] }) as const;
	const ports: ReleaseActionPorts = {
		tenant,
		journal,
		role: async (principal) => grant.get(principal.id),
		current: async (request) => ({
			tenant,
			app,
			subjectId: request.subjectId,
			version:
				request.verb === "propose"
					? 0
					: request.verb === "execute" || request.verb === "recover"
						? 2
						: 1,
			generation: 1,
			targetId: target,
			stepId: "publish",
			planDigest: plan,
			expiresAt: T0 + 60000,
			proposer: creator,
			state:
				request.verb === "resume"
					? "paused"
					: request.verb === "retry"
						? "retryable"
						: request.verb === "resolve-uncertain"
							? "uncertain"
							: "ready",
			retrySafe: true,
		}),
		authorize: async (request) => {
			if (request.verb === "execute" && !approved)
				return { allowed: false, reason: "APPROVAL_REQUIRED" };
			if (
				request.verb === "inspect-source" &&
				request.params.subscription !== example.subscription
			)
				return { allowed: false, reason: "WRONG_TARGET" };
			if (request.verb === "adopt" && request.params.candidateId !== candidate)
				return { allowed: false, reason: "WRONG_TARGET" };
			if (request.verb === "propose" && request.subjectId !== release)
				return { allowed: false, reason: "WRONG_TARGET" };
			if (
				"planDigest" in request.params &&
				request.verb !== "resolve-uncertain" &&
				request.subjectId !== release
			)
				return { allowed: false, reason: "WRONG_TARGET" };
			return { allowed: true, reason: "AUTHORIZED" };
		},
		providerEvidence: async () => ({
			status: "accepted",
			evidenceDigest: candidate,
		}),
		sources: {
			inspect: async () => ({ ok: true, value: [candidate, release] }),
		},
		releases: {
			adopt: async (command) => {
				effects.push(command);
				return { ok: true, value: [release] };
			},
		},
		decisions: {
			review: async (command) => {
				effects.push(command);
				if (command.request.verb === "approve") approved = true;
				return { ok: true, value: [plan] };
			},
		},
		controller: {
			dispatch: async (command) => {
				effects.push(command);

				return proof();
			},
		},
	};
	const start = () =>
		createReleaseActionEndpoint(createReleaseActionService(ports), () => T0);
	let endpoint = start();
	function read(path: string) {
		const command = effects.find(
			(op) => path === `/v1/cd/operations/${op.operationId}`,
		);
		const current =
			command?.request.verb === "recover"
				? "2.3.0"
				: (member.revision?.id ?? "2.4.0");
		const record = {
			app,
			version: "2.4.0",
			releaseId: release,
			recordedAt: new Date(T0).toISOString(),
			withdrawn: false,
		};
		const view = {
			v: 1,
			...record,
			identity: { v: 1, app, version: record.version, members: [member] },
			health: "healthy",
			assurance: member.revision ? "provider-revision" : "identical-bytes",
			desired: [
				{
					targetId: target,
					stepId: "publish",
					memberKey: member.key,
					provider: example.provider,
					revision: current,
					evidenceRefs: [candidate],
					dependencyIds: [],
				},
			],
			observed: {
				targetId: target,
				revision: current,
				observedAt: T0,
				exposure: { unit: "assignments", numerator: 1, denominator: 1 },
			},
		};
		if (path === "/v1/cd/releases") return { v: 1, items: [record] };
		if (path === `/v1/cd/releases/${release}`) return view;
		if (path === `/v1/cd/plans/${plan}`)
			return {
				...view,
				planId: plan,
				generation: 1,
				pendingApprovals: approved ? 0 : 1,
				reasons: approved ? [] : ["APPROVAL_REQUIRED"],
			};
		if (!command) throw new Error("Unknown operation");
		return {
			...view,
			planId: plan,
			operationId: command.operationId,
			state,
			stateVersion: 2,
		};
	}
	const client: Pick<CdReleaseClient, "credentials" | "fetch"> = {
		credentials: {
			resolve: async (ref, scope) => {
				if (
					ref !== "owner://HOBO_CD_OPERATOR_SESSION" ||
					scope !== "cd-operator"
				)
					throw new Error("Wrong scope");
				return { token: JSON.stringify({ origin, token: actor }) };
			},
		},
		fetch: async (input, init) => {
			const request = new Request(input, init);
			const url = new URL(request.url);
			if (
				url.origin !== origin ||
				request.redirect !== "manual" ||
				request.headers.get("authorization") !== `Bearer ${actor}`
			)
				throw new Error("Missing bound session");
			history.push(`${request.method} ${url.pathname}${url.search}`);
			if (request.method === "GET")
				return Response.json({ ok: true, value: read(url.pathname) });
			const verb = url.pathname.split("/").at(-1);
			if (
				!verb ||
				url.pathname !== `/v1/cd/actions/${verb}` ||
				request.method !== "POST"
			)
				throw new Error("Wrong path");
			const receipt = await endpoint.invoke(
				verb,
				new Uint8Array(await request.arrayBuffer()),
				{ tenant, principal: { kind: "user", id: actor }, now: () => T0 },
			);
			if (dropped) {
				dropped = false;
				throw new Error("CANARY_LOST_RESPONSE");
			}
			if (!(receipt.body instanceof Uint8Array))
				throw new Error("Unexpected streaming response");
			return new Response(new TextDecoder().decode(receipt.body), {
				status: receipt.status,
				headers: receipt.headers,
			});
		},
	};
	return {
		client,
		effects,
		history,
		actor(id: string) {
			actor = id;
		},
		drop() {
			dropped = true;
		},
		restart() {
			endpoint = start();
		},
		state(value: string) {
			state = value;
		},
	};
}
