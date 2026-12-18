import { randomUUID } from "node:crypto";
import { composeCdHost } from "./cd-host.js";
import {
	type CdListenerAccess,
	type CdListenerInput,
	sanitizedCdHealth,
	startCdListener,
} from "./cd-listener.js";
import type { CdReleaseOperators } from "./cd-operators.js";
import type { CdRuntime } from "./cd-runtime.js";

export type { CdListenerAccess, CdOperatorRequest } from "./cd-listener.js";

export type CdServer = Readonly<{
	url: string;
	port: number;
	reconcilers: number;
	refusals: readonly string[];
	reload(input: CdServerInput): Promise<void>;
	close(signal?: AbortSignal): Promise<void>;
}>;

type CdServerInput = Readonly<{
	runtime: CdRuntime;
	host: string;
	port: number;
	log: (line: string) => void;
	access?: CdListenerAccess;
	operators?: CdReleaseOperators;
}>;
async function composeListener(input: CdServerInput) {
	const { runtime } = input;
	const { config } = runtime;
	const issuerReady = () => {
		try {
			return (
				input.access?.kind !== "authenticated" ||
				runtime.issuerReady?.() === true
			);
		} catch {
			return false;
		}
	};
	let refused: readonly string[] = [];
	let host: Awaited<ReturnType<typeof composeCdHost>>;
	try {
		host = await composeCdHost({
			...(input.operators ? { operators: input.operators } : undefined),
			runtime,
			holderId: `hobo-serve-cd:${config.stationId}:${randomUUID()}`,
			principalId: `hobo-serve-cd:${config.stationId}`,
			fleetPassLease: true,
			health: (report) => {
				const health = sanitizedCdHealth(report);
				const checks = [...health.checks];
				if (refused.length > 0)
					checks.push({
						name: "conductor",
						ok: false,
						detail: "conductor could not be composed",
					});
				const signingReady = issuerReady();
				if (!signingReady)
					checks.push({
						name: "issuer",
						ok: false,
						detail: "signing key unavailable",
					});
				return {
					ok: health.ok && refused.length === 0 && signingReady,
					checks,
				};
			},
		});
	} catch {
		throw new Error("The CD service topology could not be read.");
	}
	const { service, refusals } = host;
	refused = refusals;
	const options: CdListenerInput = {
		host: input.host,
		...(host.handleOperatorAction
			? { handleOperatorAction: host.handleOperatorAction }
			: undefined),
		...(host.drainOperatorActions
			? { drainOperatorActions: host.drainOperatorActions }
			: undefined),
		port: input.port,
		access: input.access ?? { kind: "loopback" },
		...(runtime.publicOrigin === undefined
			? undefined
			: { runtimeOrigin: runtime.publicOrigin }),
		...(runtime.issuerKeyId === undefined
			? undefined
			: { issuerKeyId: runtime.issuerKeyId }),
		service: { ...service, ready: () => service.ready() && issuerReady() },
		api: {
			pathPrefix: host.pathPrefix,
			handle: (request, signal) => host.handle(request, signal),
		},
		simulated: config.simulate,
		refusals,
		onRequestError: (detail) =>
			input.log(`hobo serve cd: request failed: ${detail}`),
	};
	return { host, options };
}

export async function startCdServer(input: CdServerInput): Promise<CdServer> {
	let { runtime } = input;
	try {
		const { config } = runtime;
		let { host, options } = await composeListener(input);
		const { refusals } = host;
		const listener = await startCdListener(options);

		try {
			input.log(
				`hobo serve cd: listening (store=${config.store.backend}${config.simulate ? " SIMULATED" : ""}) reconcilers=${host.reconcilers}${refusals.length > 0 ? ` refused=${refusals.length}` : ""}`,
			);
		} catch (error) {
			await listener.close().catch(() => {});
			throw error;
		}
		let closing: Promise<void> | undefined;
		return Object.freeze({
			url: listener.url,
			port: listener.port,
			get reconcilers() {
				return host.reconcilers;
			},
			get refusals() {
				return host.refusals;
			},
			async reload(next: CdServerInput) {
				if (next.runtime === runtime)
					throw new Error("Expected a fresh release runtime");
				const old = runtime;
				try {
					if (
						closing ||
						next.runtime.config.tenant !== runtime.config.tenant ||
						next.host !== input.host ||
						next.port !== input.port
					)
						throw new Error("Release host identity changed");
					const candidate = await composeListener(next);
					await listener.reload(candidate.options);
					runtime = next.runtime;
					host = candidate.host;
				} catch (error) {
					await next.runtime.close();
					throw error;
				}
				await old.close();
			},
			close(signal?: AbortSignal) {
				closing ??= (async () => {
					try {
						await listener.close(signal);
					} finally {
						await runtime.close();
					}
				})();
				return closing;
			},
		});
	} catch (error) {
		await runtime.close();
		throw error;
	}
}
