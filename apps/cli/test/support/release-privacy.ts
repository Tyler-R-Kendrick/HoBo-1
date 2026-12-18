import { createSecretKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import {
	parseReleaseActionResponse,
	type ReleaseActionIntent,
	type ReleaseActionRequest,
	type ReleaseActionRole,
	type ReleaseActionVerb,
} from "@hobo/cd-core/service";
import { createCdTelemetry } from "@hobo/cd-core/telemetry";
import { constantTimeEqual } from "@hobo/core/constant-time";
import { createMemorySecretsPort } from "@hobo/identity-core";
import { capabilityForTool, createHoboMcpServer } from "@hobo/mcp";
import type { CdReleaseOperators } from "../../src/cd-operators.js";
import { openCdRuntime } from "../../src/cd-runtime.js";
import { startCdServer } from "../../src/cd-serve.js";
import { createComposedHoboCli } from "../../src/cli.js";
import {
	createDurableHostingCredentialScopeReplayStore,
	createHostingCredentialScopeIssuer,
	createHostingCredentialScopeVerifier,
	createVerifiedHostingCredentialLease,
} from "../../src/hosting-credential-scope.js";
import { handleMcpMessage } from "../../src/mcp-stdio.js";
import { createOwnerStoreSessions } from "../../src/owner-store-session.js";

const digest = (v: string) => sha256Digest(new TextEncoder().encode(v));
const app = "checkout";
const subjectId = digest("2.4.0");
const targetId = digest("production");
const planDigest = digest("signed-output");
const evidenceDigest = digest("provider-readback");
const credentialRef = "owner://RELEASE_ACCESS";
const roles = {
	"inspect-source": "reader",
	adopt: "proposal-agent",
	propose: "proposal-agent",
	approve: "approver",
	reject: "approver",
	execute: "executor",
	pause: "executor",
	resume: "executor",
	retry: "executor",
	recover: "incident-operator",
	"resolve-uncertain": "incident-operator",
} as const satisfies Record<ReleaseActionVerb, ReleaseActionRole>;
export const privacyVerbs = Object.keys(roles).filter(
	(v): v is ReleaseActionVerb => Object.hasOwn(roles, v),
);
function input(
	verb: ReleaseActionVerb,
	idempotencyKey: string,
	expectedVersion: number,
): ReleaseActionRequest {
	const write = {
		v: 1 as const,
		app,
		subjectId,
		idempotencyKey,
		expectedVersion,
		reason: "approved transfer",
	};
	switch (verb) {
		case "inspect-source":
			return {
				v: 1,
				app,
				verb,
				subjectId: "registry",
				params: { subscription: "stable" },
			};
		case "adopt":
			return {
				...write,
				verb,
				subjectId: "registry",
				params: { candidateId: subjectId },
			};
		case "propose":
			return { ...write, verb, params: { targetId } };
		case "resolve-uncertain":
			return {
				...write,
				verb,
				params: { planDigest, evidenceDigest, outcome: "accepted" },
			};
		default:
			return { ...write, verb, params: { planDigest } };
	}
}

export async function privacyOperator(home: string, tenant: string) {
	const cwd = join(home, tenant);
	await mkdir(cwd);
	const at = Date.now();
	const now = () => at;
	const sessionMarker = `sensitive-${tenant}-operator`;
	const secretMarker = `private-${tenant}-credential`;
	const urlMarker = `https://private.example.test/${tenant}/download?key=${secretMarker}`;
	const project = `${tenant}-project`;
	const actor = { kind: "user", id: `${tenant}-operator` } as const;
	const identity = {
		tenantId: tenant,
		providerId: "fixture",
		providerAccountId: `${tenant}-account`,
		nativeAccountRef: `fixture:${tenant}`,
	};
	const key = generateKeyPairSync("ed25519");
	const port = createMemorySecretsPort();
	const sessions = createOwnerStoreSessions({
		async signIn() {
			return {
				kind: "owner",
				owner: {
					id: "infisical",
					chosen: true,
					missing: [],
					handOffSignIn: undefined,
					opened: {
						id: "infisical",
						port,
						reference: (name) => `owner://${name}`,
					},
					infisicalFolder: undefined,
					unopened: undefined,
					stage: async () => {
						throw new Error("no stage");
					},
				},
			};
		},
	});
	const credentials = sessions.credentials(cwd, "cd");
	const opened = await openCdRuntime({
		cwd,
		home: cwd,
		env: { HOBO_TENANT: tenant },
		simulate: true,
		now,
		credentials,
	});
	if (!opened.ok) throw new Error("runtime unavailable");
	const runtime = opened.value;
	const logs: string[] = [];
	const authorized: string[] = [];
	const observed: string[] = [];
	const controls = {
		active: true,
		version: 1,
		approved: 1,
		changeAt: "",
		withhold: false,
		dispatches: 0,
	};
	const sourceId = digest(`${tenant}-source`);
	const approvalId = digest(`${tenant}-approval`);
	const scope = {
		...identity,
		credentialRef,
		operationId: "review",
		nowMs: at,
	};
	const verifier = createHostingCredentialScopeVerifier({
		trust: [
			{
				issuerId: "issuer",
				keyId: "key",
				publicKey: key.publicKey,
				identities: [identity],
			},
		],
		replayStore: createDurableHostingCredentialScopeReplayStore({
			tenantId: tenant,
			actor,
			store: runtime.store,
			fenceToken: 1n,
		}),
		nowMs: now,
	});
	const rotate = async () => {
		sessions.invalidate?.(cwd, "cd");
		controls.version++;
		await port.put("RELEASE_ACCESS", secretMarker + controls.version);
		await sessions.establish(cwd, "cd");
	};
	const review = async () => {
		const credential = (await credentials.resolve(credentialRef, "review"))
			.token;
		const version = String(controls.version);
		const issuer = createHostingCredentialScopeIssuer({
			issuerId: "issuer",
			keyId: "key",
			privateKey: key.privateKey,
			bindings: [
				{
					identity,
					credentialRef,
					credentialVersion: version,
					credential,
					evidenceRef: "inventory://release",
					observedAtMs: at - 1,
					validUntilMs: at + 600000,
				},
			],
		});
		const verified = await createVerifiedHostingCredentialLease({
			request: scope,
			attest: issuer.attest,
			verifier,
			async resolveCredential() {
				return {
					version,
					material: (await credentials.resolve(credentialRef, "review")).token,
				};
			},
		});
		controls.approved = controls.version;
		return verified;
	};
	await port.put("RELEASE_ACCESS", `${secretMarker}1`);
	await sessions.establish(cwd, "cd");
	let lease = await review();
	const admit = async (operationId: string) => {
		if (!controls.active || controls.version !== controls.approved)
			return false;
		const resolved = await credentials.resolve(credentialRef, operationId);
		if (!constantTimeEqual(resolved.token, await lease.resolveCredential()))
			return false;
		await lease.verifyCredentialScope({
			...scope,
			operationId,
			credentialRef: lease.credentialRef,
		});
		return true;
	};
	async function boundary(stage: string) {
		if (controls.changeAt === stage) {
			controls.changeAt = "";
			await rotate();
		}
	}
	async function commit(command: ReleaseActionIntent) {
		controls.dispatches++;
		await boundary("dispatch");
		if (!(await admit(command.operationId))) throw new Error(urlMarker);
		authorized.push(command.operationId);
		await boundary("receipt");
		if (controls.withhold) throw new Error(urlMarker);
		return { ok: true as const, value: [approvalId] };
	}
	const options: CdReleaseOperators = {
		cutover: {
			administer: async () => ({ ok: false, reason: "RELEASE_HOLD" }),
			async admitted(command, ctx) {
				await boundary("cutover");
				return (
					command.subject.tenant === ctx.tenant &&
					ctx.tenant === tenant &&
					command.subject.planDigest === planDigest &&
					command.subject.targetId === targetId
				);
			},
		},
		async reprice() {
			await boundary("pricing");
			return {
				planDigest,
				costMinor: 10,
				ceilingMinor: 10,
				currency: "USD",
				reviewedCurrency: "USD",
			};
		},
		cursorKey: createSecretKey(randomBytes(32)),
		requestsPerMinute: 1000,
		async authenticate({ value, kind }) {
			if (
				kind !== "bearer" ||
				!controls.active ||
				!sessions.status(cwd, "cd").established
			)
				return;
			const tests = ["valid", "account", "project", "tenant", "actor", "audit"];
			const variant = tests.find(
				(name) => value === `Bearer ${sessionMarker}-${name}`,
			);
			if (!variant) return;
			const currentProject = variant === "project" ? "crossed" : project;
			const account =
				variant === "account" ? "crossed" : identity.providerAccountId;
			if (account !== identity.providerAccountId) {
				try {
					await lease.verifyCredentialScope({
						...scope,
						providerAccountId: account,
						credentialRef: lease.credentialRef,
					});
				} catch {
					return;
				}
			}
			return {
				tenant: variant === "tenant" ? "foreign" : tenant,
				kind,
				audience: "cd-operator",
				authorityDigest: digest(
					JSON.stringify([project, account, controls.version]),
				),
				principal: variant === "actor" ? { kind: "user", id: "other" } : actor,
				apps: currentProject === project ? [app] : ["another"],
			};
		},
		bind: () => ({
			async role(principal, { verb }) {
				return principal.id === actor.id && principal.kind === actor.kind
					? roles[verb]
					: undefined;
			},
			async current({ subjectId: subject, verb }) {
				await boundary("selection");
				return {
					tenant,
					app,
					subjectId: subject,
					version: controls.approved,
					generation: controls.approved,
					targetId,
					stepId: "publish",
					planDigest,
					expiresAt: at + 600000,
					proposer: { kind: "user", id: "requester" },
					state:
						verb === "resolve-uncertain"
							? "uncertain"
							: verb === "resume"
								? "paused"
								: verb === "retry"
									? "retryable"
									: "ready",
					retrySafe: true,
				};
			},
			async authorize(request) {
				const allowed = await admit(request.verb);
				await boundary("authorization");
				return { allowed, reason: allowed ? "AUTHORIZED" : "REVOKED" };
			},
			async providerEvidence() {
				await boundary("readback");
				return { status: "accepted", evidenceDigest };
			},
			sources: {
				async inspect() {
					observed.push(sourceId);
					await boundary("inspection");
					return { ok: true, value: [sourceId] };
				},
			},
			releases: { adopt: commit },
			decisions: { review: commit },
			controller: { dispatch: commit },
		}),
	};
	const server = await startCdServer({
		runtime,
		host: "127.0.0.1",
		port: 0,
		log: (line) => logs.push(line),
		operators: options,
	});
	async function post(
		verb: ReleaseActionVerb,
		who = "valid",
		idempotencyKey: string = verb,
		version = controls.approved,
		signal?: AbortSignal,
	) {
		const url = `${server.url}/v1/cd/actions/${verb}`;
		const response = await fetch(url, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${sessionMarker}-${who}`,
			},
			body: JSON.stringify(input(verb, idempotencyKey, version)),
			...(signal ? { signal } : undefined),
		});
		const raw = await response.text();
		logs.push(url, raw);
		return {
			status: response.status,
			value: parseReleaseActionResponse(JSON.parse(raw)),
		};
	}
	async function dashboard(path: string, who = "valid") {
		const response = await fetch(`${server.url}/v1/cd/${path}`, {
			headers: { authorization: `Bearer ${sessionMarker}-${who}` },
			redirect: "error",
		});
		const body = await response.text();
		logs.push(body);
		return response.status;
	}
	async function privateObservations() {
		const cli = createComposedHoboCli();
		const refusal = await cli.run(["cd", "propose", "--app", app, "--json"], {
			cwd,
			env: {},
		});
		logs.push(refusal.stdout, refusal.stderr);
		const server = createHoboMcpServer({ cli });
		const { port, resource, verb } = capabilityForTool("cd");
		const auth = {
			tenant,
			subject: "operator",
			principal: actor,
			scope: [{ port, resource, verbs: [verb] }],
		};
		const call = await handleMcpMessage(
			server,
			auth,
			JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "attest", arguments: { cwd } },
			}),
		);
		logs.push(JSON.stringify(call));
		const telemetry = createCdTelemetry({ tenant, store: runtime.store, now });
		logs.push(JSON.stringify(await telemetry.collect(runtime.ctx)));
		return { authorized: server.authorizedTools(auth), response: call?.result };
	}
	async function history() {
		const events = [];
		for await (const { event } of runtime.store.readAll({ tenant }))
			events.push(event);
		return events;
	}
	return {
		tenant,
		actor,
		sessionMarker,
		secretMarker,
		urlMarker,
		approvalId,
		sourceId,
		controls,
		authorized,
		observed,
		logs,
		post,
		rotate,
		history,
		privateObservations,
		dashboard,
		async approve() {
			lease = await review();
		},
		revoke() {
			sessions.invalidate?.(cwd, "cd");
		},
		async close() {
			await server.close();
			await sessions.close();
		},
	};
}
