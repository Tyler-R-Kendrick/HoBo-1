/* oxlint-disable anti-slop/no-unknown-returns */
import { randomUUID } from "node:crypto";
import type { DurableObjectStorage } from "@alchemy.run/rivet";
import {
	type BindleResourceGraph,
	compileBindleKvGrants,
} from "@hobo/runtime-core/bindle-kv-grants";
import {
	type AsyncKvWitHost,
	type BindleKvClaim,
	createBindleKvScope,
} from "@hobo/runtime-core/bindle-kv-host";
import {
	type BindleAsyncImports,
	instantiateBindleAsync,
} from "@hobo/runtime-core/bindle-storage-component";
import { bindStartedWebSocketApplication } from "@hobo/runtime-core/bindle-websocket-application";
import { compileBindleWebSocketGrant } from "@hobo/runtime-core/bindle-websocket-grants";
import {
	assertWebSocketCallbackLimits,
	type WebSocketCallbackLimits,
} from "@hobo/runtime-core/websocket-component-callbacks";
import {
	createWebSocketWitHost,
	type WebSocketWitHostOptions,
} from "@hobo/runtime-core/websocket-wit-host";
import {
	createRivetDurableObjectKvPort,
	type RivetDurableObjectKvOptions,
} from "./rivet-durable-object-kv.js";
import {
	createRivetWebSocketOutboundDriver,
	type RivetWebSocketOutboundOptions,
} from "./rivet-websocket-outbound.js";

type Hosts = {
	readonly websocket: ReturnType<typeof createWebSocketWitHost>["wit"];
	readonly kv: AsyncKvWitHost;
};
type Component = {
	readonly digest: string;
	readonly imports: readonly string[];
	readonly instantiate: (
		imports: BindleAsyncImports<Hosts>,
	) => unknown | Promise<unknown>;
};
type WebSocketApplicationStart = ReturnType<
	typeof bindStartedWebSocketApplication
>;
export type RivetWebSocketKvActivation =
	| Exclude<WebSocketApplicationStart, { readonly status: "started" }>
	| (Extract<WebSocketApplicationStart, { readonly status: "started" }> & {
			readonly host: ReturnType<typeof createWebSocketWitHost>;
	  });

export function captureRivetWebSocketKvGraph(
	input: BindleResourceGraph,
	resourceName: string,
	allowConnect = false,
): BindleResourceGraph {
	const socketGrant = compileBindleWebSocketGrant(input);
	if (socketGrant.allow.includes("connect") && !allowConnect)
		throw new TypeError("rivet_websocket_kv.unsupported_connect");
	const grants = compileBindleKvGrants(input);
	const grant = grants[0];
	const app = input.resources[input.applicationName];
	const edges = input.edges.filter(
		(edge) => edge.from === input.applicationName,
	);
	if (
		!grant ||
		grants.length !== 1 ||
		grant.resourceName !== resourceName ||
		!app ||
		app.dependsOn.length !== 1 ||
		app.dependsOn[0] !== "kv" ||
		edges.length !== 1 ||
		edges[0]?.to !== grant.resourceName
	)
		throw new TypeError("rivet_websocket_kv.unsupported_graph");
	return Object.freeze({
		bindleName: input.bindleName,
		applicationName: input.applicationName,
		resources: Object.freeze({
			[input.applicationName]: Object.freeze({
				name: input.applicationName,
				kind: "websocket",
				declaredAllow: socketGrant.allow,
				dependsOn: Object.freeze(["kv"]),
			}),
			[grant.resourceName]: Object.freeze({
				name: grant.resourceName,
				kind: "kv",
				declaredAllow: grant.allow,
				dependsOn: Object.freeze([]),
			}),
		}),
		edges: Object.freeze([
			Object.freeze({ from: input.applicationName, to: grant.resourceName }),
		]),
	});
}

export async function startRivetWebSocketKvActivation(options: {
	readonly graph: BindleResourceGraph;
	readonly resourceName: string;
	readonly storage: Pick<DurableObjectStorage, "get" | "put" | "delete">;
	readonly storageOptions: RivetDurableObjectKvOptions;
	readonly scopeLimits: {
		readonly maxInFlight: number;
		readonly timeoutMs: number;
		readonly verify: (claim: BindleKvClaim) => boolean;
	};
	readonly socketLimits: WebSocketWitHostOptions["limits"];
	readonly callbackLimits: WebSocketCallbackLimits;
	readonly component: Component;
	readonly verify: (component: Component, hosts: Readonly<Hosts>) => boolean;
	readonly startupTimeoutMs?: number;
	readonly outbound?: RivetWebSocketOutboundOptions | undefined;
}): Promise<RivetWebSocketKvActivation> {
	const callbackLimits = Object.freeze({ ...options.callbackLimits });
	assertWebSocketCallbackLimits(callbackLimits);
	const graph = captureRivetWebSocketKvGraph(
		options.graph,
		options.resourceName,
		options.outbound !== undefined,
	);
	const socketGrant = compileBindleWebSocketGrant(graph);
	const host = createWebSocketWitHost({
		scope: randomUUID(),
		limits: options.socketLimits,
		allow: socketGrant.allow,
		outboundDriver:
			options.outbound === undefined
				? undefined
				: createRivetWebSocketOutboundDriver({
						...options.outbound,
						frameBytes: options.socketLimits.frameBytes,
					}),
	});
	const port = createRivetDurableObjectKvPort(
		options.storage,
		options.storageOptions,
	);
	const kv = createBindleKvScope(
		graph,
		options.resourceName,
		port,
		options.scopeLimits,
	);
	try {
		const start = await instantiateBindleAsync(
			{ websocket: host.wit, kv: kv.wit },
			{
				component: options.component,
				verify: options.verify,
				timeoutMs: options.startupTimeoutMs ?? 30_000,
			},
		);
		const result = bindStartedWebSocketApplication(host, start, callbackLimits);
		if (result.status !== "started") {
			host.retire();
			kv.revoke();
			return result;
		}
		return { ...result, host } as const;
	} catch (error) {
		host.retire();
		kv.revoke();
		throw error;
	}
}
