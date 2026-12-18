import { createSecretKey, randomUUID, X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import { create } from "@bufbuild/protobuf";
import { type CredentialResolver, ReasonRecordSchema } from "@hobo/cd-core";
import { parseDigest, sha256Digest } from "@hobo/cd-core/artifacts";
import {
	createReleaseContinuation,
	parseReadRequest,
	type ReleaseActionPorts,
} from "@hobo/cd-core/service";
import type { CdOperatorGrant } from "./_generated/cue/hobo/types.js";
import type { CdOperatorRequest } from "./cd-listener.js";
import type { CdReleaseOperators } from "./cd-operators.js";
import { withOwnerJournalFleet } from "./cd-owner-journal.js";
import {
	activeProductionGrant,
	parseProductionGrants,
	resolveAwsCredential,
} from "./cd-production-authority.js";
import type {
	ProductionController,
	ProductionProposalInventory,
} from "./cd-production-controller.js";
import type { ProductionInputs } from "./cd-production-inputs.js";
import { releaseWithinBudget } from "./cd-release-capacity.js";
import { createCdOwnerSessions } from "./cd-release-session.js";
import { type CdRuntime, openCdRuntime } from "./cd-runtime.js";
import { startCdServer } from "./cd-serve.js";
import { CD_SVID_SIGNING_KEY } from "./cd-svid-issuer.js";
import type { ServeControlCommandDeps } from "./serve-control-command.js";

type ServeInput = Parameters<
	NonNullable<ServeControlCommandDeps["serveCd"]>
>[0];
type Bindings = Readonly<{
	inputs?: ProductionInputs;
	controller?: ProductionController;
}>;
type Reader = (entry: string) => Promise<string>;

function unavailable(): never {
	throw new Error("Release host unavailable");
}

function releaseRoute(request: CdOperatorRequest) {
	if (request.method === "POST")
		return /^\/v1\/cd\/actions\/[a-z-]+$/u.test(request.path);
	if (request.method !== "GET") return false;
	const result = parseReadRequest({ ...request, body: new Uint8Array() });
	if (!result.ok || result.value.kind !== "read") return false;
	const route = result.value.route;
	return (
		["releases", "release", "releasePlan", "releaseOperation"].includes(
			route.kind,
		) ||
		(route.kind === "stream" && route.releases)
	);
}

function refused(code: string) {
	return {
		ok: false as const,
		reasons: [
			create(ReasonRecordSchema, {
				code,
				message: "No matching release authority",
				remediation: "Check the pinned release and approved host bindings.",
			}),
		],
	};
}

function bindActions(
	runtime: CdRuntime,
	grants: WeakMap<AbortSignal, CdOperatorGrant>,
	{ inputs, controller }: Bindings,
): Omit<ReleaseActionPorts, "tenant" | "journal"> {
	const controls = controller?.bind(runtime);
	return {
		...(controls?.proposals ? { proposals: controls.proposals } : undefined),
		async role(actor, scope, ctx) {
			const grant = ctx.signal && grants.get(ctx.signal);
			if (
				!grant ||
				actor.kind !== "user" ||
				actor.id !== grant.actor ||
				!grant.apps.includes(scope.app) ||
				ctx.now() >= grant.expiresAt
			)
				return;
			return grant.role;
		},
		async current(request, ctx) {
			if (request.verb !== "inspect-source" && request.verb !== "adopt")
				return controls?.current(request, ctx);
			const grant = ctx.signal && grants.get(ctx.signal);
			if (
				!inputs ||
				!grant ||
				(request.verb === "inspect-source" &&
					request.params.subscription !== request.subjectId)
			)
				return;
			const pin = await inputs.inspect(request.app, request.subjectId, ctx);
			if (!pin) return;
			const candidate = parseDigest(pin.candidateId);
			const release = parseDigest(pin.releaseId);
			if (!candidate || !release) return;
			return {
				tenant: ctx.tenant,
				app: request.app,
				subjectId: request.subjectId,
				version: 1,
				generation: 1,
				stepId: request.subjectId,
				targetId: candidate,
				planDigest: release,
				expiresAt: grant.expiresAt,
				state: "ready",
			};
		},
		async authorize(request, subject, ctx) {
			if (request.verb === "inspect-source" || request.verb === "adopt") {
				if (
					!inputs ||
					(request.verb === "adopt" &&
						request.params.candidateId !== subject.targetId)
				)
					return { allowed: false, reason: "STALE_PLAN" };
				return { allowed: true, reason: "AUTHORIZED" };
			}
			return controls
				? controls.authorize(request, subject, ctx)
				: { allowed: false, reason: "REVOKED" };
		},
		async providerEvidence(id, ctx) {
			return controls
				? controls.providerEvidence(id, ctx)
				: { status: "unknown" };
		},
		sources: {
			async inspect(request, ctx) {
				if (
					!inputs ||
					request.verb !== "inspect-source" ||
					request.params.subscription !== request.subjectId
				)
					return refused("SOURCE_DENIED");
				const pin = await inputs.inspect(request.app, request.subjectId, ctx);
				const candidate = pin && parseDigest(pin.candidateId);
				const release = pin && parseDigest(pin.releaseId);
				return candidate && release
					? { ok: true, value: [candidate, release] }
					: refused("SOURCE_PENDING");
			},
		},
		releases: {
			async adopt({ request, subject }, ctx) {
				if (
					!inputs ||
					request.verb !== "adopt" ||
					subject.targetId !== request.params.candidateId
				)
					return refused("STALE_PLAN");
				const adopted = await inputs.adopt(
					runtime,
					request.app,
					request.subjectId,
					request.params.candidateId,
					ctx,
				);
				if (!adopted.ok) return adopted;
				if (adopted.value.releaseId !== subject.planDigest)
					return refused("UNKNOWN_OUTCOME");
				return { ok: true, value: [subject.planDigest] };
			},
		},
		decisions: controls?.decisions ?? {
			review: async () => refused("UNSUPPORTED"),
		},
		controller: controls?.controller ?? {
			dispatch: async () => refused("UNSUPPORTED"),
		},
	};
}

function grantIdentity(grant: CdOperatorGrant) {
	return sha256Digest(Buffer.from(JSON.stringify(grant)));
}

export async function productionAccess(read: Reader, tenant: string) {
	const authority = async () =>
		parseProductionGrants(await read("HOBO_CD_OPERATOR_HOST"), tenant);
	const initial = await authority();
	if (!initial) return unavailable();
	const { origin } = initial;
	const [key, cert, mac] = await Promise.all(
		[
			"HOBO_CD_OPERATOR_TLS_KEY",
			"HOBO_CD_OPERATOR_TLS_CERT",
			"HOBO_CD_OPERATOR_CURSOR_KEY",
		].map(read),
	);
	if (!key || !cert || !mac || !/^[a-f0-9]{64}$/u.test(mac))
		return unavailable();
	const certificate = new X509Certificate(cert);
	const hostname = new URL(origin).hostname.replace(/^\[|\]$/gu, "");
	if (
		!(isIP(hostname)
			? certificate.checkIP(hostname)
			: certificate.checkHost(hostname)) ||
		Date.now() < Date.parse(certificate.validFrom) ||
		Date.now() >= Date.parse(certificate.validTo)
	)
		return unavailable();
	const cursorKey = createSecretKey(Buffer.from(mac, "hex"));
	const grants = new WeakMap<AbortSignal, CdOperatorGrant>();
	const authenticate: CdReleaseOperators["authenticate"] = async (
		{ kind, value },
		signal,
	) => {
		if (
			kind !== "bearer" ||
			signal.aborted ||
			!/^Bearer [!-~]{32,8192}$/iu.test(value)
		)
			return;
		const digest = sha256Digest(Buffer.from(value.slice(7)));
		const latest = await authority().catch(() => undefined);
		if (!latest || latest.origin !== origin || signal.aborted) return;
		const grant = latest.grants.find((g) => g.sessionDigest === digest);
		if (!grant || !activeProductionGrant(grant, Date.now())) return;
		grants.set(signal, grant);
		return {
			kind,
			tenant,
			audience: "cd-operator",
			principal: { kind: "user", id: grant.actor },
			apps: grant.apps,
			authorityDigest: grantIdentity(grant),
		};
	};
	return {
		origin,
		access: {
			kind: "authenticated" as const,
			publicOrigin: origin,
			tls: { key, cert },
			async authorizeOperator(request: CdOperatorRequest) {
				const value = request.headers.authorization;
				if (
					!releaseRoute(request) ||
					!value ||
					request.headers.cookie !== undefined ||
					request.headers.host !== new URL(origin).host
				)
					return false;
				return Boolean(
					await authenticate(
						{ kind: "bearer", value },
						AbortSignal.timeout(5000),
					),
				);
			},
		},
		operators(runtime: CdRuntime, bindings: Bindings): CdReleaseOperators {
			if (
				runtime.config.simulate ||
				runtime.config.tenant !== tenant ||
				runtime.publicOrigin !== origin ||
				(bindings.inputs && bindings.inputs.tenant !== tenant)
			)
				return unavailable();
			const actions = bindActions(runtime, grants, bindings);
			const c = bindings.controller;
			const follow =
				c &&
				createReleaseContinuation({
					tenant,
					app: c.app,
					store: runtime.store,
					holderId: randomUUID(),
					async restore(identity, signal) {
						const latest = await authority();
						if (!latest || latest.origin !== origin || signal.aborted) return;
						const grant = latest.grants.find(
							(g) => grantIdentity(g) === identity,
						);
						if (!grant || !activeProductionGrant(grant, runtime.ctx.now()))
							return;
						grants.set(signal, grant);
						return { kind: "user", id: grant.actor };
					},
					ports: {
						...actions,
						async authorize(request, subject, ctx) {
							const decision = await actions.authorize(request, subject, ctx);
							if (
								!decision.allowed ||
								!(await releaseWithinBudget(request, ctx, c.reprice))
							)
								return { allowed: false, reason: "REVOKED" };
							return decision;
						},
						controller: {
							...actions.controller,
							async dispatch(command, ctx) {
								const grant = ctx.signal && grants.get(ctx.signal);
								if (
									!grant ||
									!ctx.signal ||
									ctx.signal.aborted ||
									!(await c.cutover?.admitted(command, ctx))
								)
									return refused("REVOKED");
								const current = await authority();
								if (
									!current ||
									current.origin !== origin ||
									!current.grants.some(
										(g) =>
											grantIdentity(g) === grantIdentity(grant) &&
											activeProductionGrant(g, ctx.now()),
									)
								)
									return refused("REVOKED");
								return actions.controller.dispatch(command, ctx);
							},
						},
					},
				});
			return {
				origin,
				cursorKey,
				authenticate,
				...(follow ? { advanceReviewedRelease: follow.tick } : undefined),
				...(c?.reprice ? { reprice: c.reprice } : undefined),
				...(c?.cutover ? { cutover: c.cutover } : undefined),
				...(c?.details ? { details: c.details } : undefined),
				bind(instance) {
					if (instance !== runtime) return unavailable();
					if (!follow) return actions;
					return {
						...actions,
						controller: {
							async dispatch(command, ctx) {
								const grant = ctx.signal && grants.get(ctx.signal);
								if (!grant) return refused("REVOKED");
								if (
									command.request.verb === "execute" ||
									command.request.verb === "recover"
								)
									return follow.submit(command, ctx, grantIdentity(grant));
								return actions.controller.dispatch(command, ctx);
							},
						},
					};
				},
			};
		},
	};
}

export async function serveProductionCd(
	input: ServeInput & { proposalInventory?: ProductionProposalInventory },
) {
	if (input.simulate || input.topologyFiles?.length) return unavailable();
	const sessions = createCdOwnerSessions(input);
	try {
		const { cwd, env, hoboHome } = input;
		const established = await sessions.establish(cwd, "cd");
		if (established.status !== "established") return unavailable();
		const credentials = sessions.credentials(cwd, "cd");
		const read: Reader = async (entry) => {
			const value = (
				await credentials.resolve(`owner://${entry}`, "cd-operator")
			).token;
			if (!value || Buffer.byteLength(value) > 1048576) return unavailable();
			return value;
		};
		const tenant = env.HOBO_TENANT?.trim() || "local";
		const prepare = async () => {
			const access = await productionAccess(read, tenant);
			const { openProductionInputs } = await import(
				"./cd-production-inputs.js"
			);
			const { openProductionController } = await import(
				"./cd-production-controller.js"
			);
			const inputs = await openProductionInputs(hoboHome, credentials);
			if (inputs && inputs.tenant !== tenant) return unavailable();
			const controller = await openProductionController(
				hoboHome,
				tenant,
				credentials,
				input.proposalInventory,
			);
			if (!inputs && !controller) return unavailable();
			const allowed = new Set([
				...(inputs?.credentialRefs ?? []),
				...(controller?.credentialRefs ?? []),
			]);
			const restricted: CredentialResolver = {
				async resolve(ref, scope) {
					if (
						!allowed.has(ref) ||
						/^owner:\/\/HOBO_CD_(?:OPERATOR|RELEASE|SVID)/iu.test(ref)
					)
						return unavailable();
					if (controller?.awsCredentialRef === ref) {
						if (
							!controller.awsCredentialScope ||
							scope !== controller.awsCredentialScope
						)
							return unavailable();
						return resolveAwsCredential(credentials, ref, scope);
					}
					return credentials.resolve(ref, scope);
				},
			};
			const journal = await withOwnerJournalFleet(env, cwd);
			const station = controller?.runtime.yardEnrollment?.station;
			if (
				station &&
				journal.env.HOBO_STATION?.trim() &&
				station !== journal.env.HOBO_STATION.trim()
			)
				return unavailable();
			const opened = await openCdRuntime({
				...inputs?.runtime,
				...controller?.runtime,
				env: station ? { ...journal.env, HOBO_STATION: station } : journal.env,
				home: hoboHome,
				cwd,
				credentials: restricted,
				simulate: false,
				publicOrigin: access.origin,
				async readSecret(entry) {
					return entry === CD_SVID_SIGNING_KEY
						? read(entry)
						: journal.readSecret?.(entry);
				},
			});
			if (!opened.ok) return unavailable();
			const runtime = opened.value;
			let operators: CdReleaseOperators;
			try {
				operators = access.operators(runtime, {
					...(inputs ? { inputs } : undefined),
					...(controller ? { controller } : undefined),
				});
			} catch (error) {
				await runtime.close();
				throw error;
			}
			return { runtime, access: access.access, operators };
		};
		const endpoint = { host: input.host, port: input.port, log: input.log };
		const server = await startCdServer({ ...(await prepare()), ...endpoint });
		const { port, url } = server;
		let closing: Promise<void> | undefined;
		let refreshing: Promise<void> | undefined;
		async function replace() {
			const candidate = await prepare();
			if (closing) return candidate.runtime.close();
			await server.reload({ ...candidate, ...endpoint });
		}
		return {
			port,
			url,
			reload() {
				if (closing) return Promise.reject(new Error("Release host draining"));
				refreshing ??= replace().finally(() => {
					refreshing = undefined;
				});
				return refreshing;
			},
			close() {
				closing ??= (async () => {
					try {
						await refreshing?.catch(() => undefined);
						await server.close();
					} finally {
						await sessions.close();
					}
				})();
				return closing;
			},
		};
	} catch (error) {
		await sessions.close();
		throw error;
	}
}
