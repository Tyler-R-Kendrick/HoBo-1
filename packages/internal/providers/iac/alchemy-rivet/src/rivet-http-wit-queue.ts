/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters */
import { types } from "node:util";
import { AlchemyIacError } from "@hobo/iac-alchemy/errors";
import type {
	DurableQueueHostOptions,
	DurableQueueWitHost,
} from "@hobo/runtime-core/durable-queue-host";
import { createRemoteDurableQueueWitHost } from "@hobo/runtime-core/remote-durable-queue-host";
import {
	isRivetDurableQueueBinding,
	type RivetDurableQueueBinding,
} from "@hobo/runtime-rivet";
import {
	isRivetAsyncResult,
	isRivetSynchronousTrue,
} from "./rivet-composition-support.js";
import {
	createRivetHttpActor,
	isRivetHttpBinding,
	type RivetHttpBinding,
	type RivetHttpRequestObservation,
} from "./rivet-runtime.js";

export type RivetQueueHttpEntrypoint = () => (
	request: Request,
) => Response | Promise<Response>;
export interface RivetHttpWitQueueApplication {
	readonly http: RivetHttpBinding<RivetQueueHttpEntrypoint>;
	readonly queue: RivetDurableQueueBinding;
	readonly host: DurableQueueWitHost;
}
export interface RivetHttpWitQueueOptions {
	readonly actorName: string;
	readonly queue: RivetDurableQueueBinding;
	readonly transport: DurableQueueWitHost;
	readonly verifyScope: (
		claim: Readonly<{
			httpActorName: string;
			queue: RivetDurableQueueBinding;
			transport: DurableQueueWitHost;
		}>,
	) => boolean;
	readonly authorizeHttp: (
		claim: RivetHttpRequestObservation,
	) => boolean | Promise<boolean>;
	readonly authorizeQueue: DurableQueueHostOptions["authorize"];
	readonly now: () => number;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
	readonly application: (
		queue: DurableQueueWitHost,
	) => (request: Request) => Response | Promise<Response>;
}
const applications = new WeakMap<
	RivetHttpWitQueueApplication,
	{
		readonly http: RivetHttpWitQueueApplication["http"];
		readonly queue: RivetDurableQueueBinding;
		readonly host: DurableQueueWitHost;
		readonly verify: () => boolean;
	}
>();

export function isRivetHttpWitQueueApplication(
	value: unknown,
): value is RivetHttpWitQueueApplication {
	try {
		if (typeof value !== "object" || value === null || types.isProxy(value))
			return false;
		const app = value as RivetHttpWitQueueApplication;
		const record = applications.get(app);
		return (
			record !== undefined &&
			app.http === record.http &&
			app.queue === record.queue &&
			app.host === record.host &&
			isRivetHttpBinding(record.http) &&
			isRivetDurableQueueBinding(record.queue) &&
			record.verify()
		);
	} catch {
		return false;
	}
}
export function createRivetHttpWitQueueApplication(
	options: RivetHttpWitQueueOptions,
): RivetHttpWitQueueApplication {
	const names = [
		"actorName",
		"queue",
		"transport",
		"verifyScope",
		"authorizeHttp",
		"authorizeQueue",
		"now",
		"maxInFlight",
		"timeoutMs",
		"application",
	];
	if (
		typeof options !== "object" ||
		options === null ||
		types.isProxy(options) ||
		(Object.getPrototypeOf(options) !== Object.prototype &&
			Object.getPrototypeOf(options) !== null) ||
		Reflect.ownKeys(options).length !== names.length
	)
		throw new AlchemyIacError(
			"RIVET_SOURCE_INVALID",
			"application options must be own data",
		);
	for (const name of names) {
		const field = Object.getOwnPropertyDescriptor(options, name);
		if (field?.enumerable !== true || !Object.hasOwn(field, "value"))
			throw new AlchemyIacError(
				"RIVET_SOURCE_INVALID",
				"application options must be own data",
			);
	}
	const {
		actorName,
		queue,
		transport,
		verifyScope,
		authorizeHttp,
		authorizeQueue,
		now,
		maxInFlight,
		timeoutMs,
		application,
	} = options;
	if (
		typeof actorName !== "string" ||
		!/^[A-Za-z0-9._:-]{1,128}$/u.test(actorName) ||
		!isRivetDurableQueueBinding(queue) ||
		queue.actorName === actorName ||
		typeof verifyScope !== "function" ||
		types.isProxy(verifyScope) ||
		typeof authorizeHttp !== "function" ||
		types.isProxy(authorizeHttp) ||
		typeof authorizeQueue !== "function" ||
		types.isProxy(authorizeQueue) ||
		typeof application !== "function" ||
		types.isProxy(application)
	)
		throw new AlchemyIacError(
			"RIVET_SOURCE_INVALID",
			"a queue, application and host authorities are required",
		);
	const scope = Object.freeze({ httpActorName: actorName, queue, transport });
	const verify = () => {
		try {
			return (
				isRivetDurableQueueBinding(queue) &&
				isRivetSynchronousTrue(verifyScope(scope)) &&
				isRivetDurableQueueBinding(queue)
			);
		} catch {
			return false;
		}
	};
	if (!verify())
		throw new AlchemyIacError(
			"RIVET_SOURCE_UNVERIFIED",
			"the host did not verify the queue transport scope",
		);
	const host = createRemoteDurableQueueWitHost(transport, {
		limits: queue.limits,
		now,
		maxInFlight,
		timeoutMs,
		async authorize(claim) {
			if (!verify()) return false;
			if (
				claim.method !== "limits" &&
				!queue.allow.includes(
					claim.method === "enqueue" ? "enqueue" : "dequeue",
				)
			)
				return false;
			return (await authorizeQueue(claim)) === true && verify();
		},
	});
	const entrypoint: RivetQueueHttpEntrypoint = () => {
		if (!verify())
			throw new AlchemyIacError(
				"RIVET_SOURCE_UNVERIFIED",
				"queue transport scope is unavailable",
			);
		const handler = application(host);
		if (
			isRivetAsyncResult(handler) ||
			typeof handler !== "function" ||
			types.isProxy(handler)
		)
			throw new TypeError("rivet_queue.invalid_application");
		return handler;
	};
	const http = createRivetHttpActor({
		actorName,
		entrypoint,
		verifyEntrypoint: verify,
		authorizationCoverage: "admission-and-response",
		authorize: authorizeHttp,
	});
	const result = Object.freeze({ http, queue, host });
	applications.set(result, { http, queue, host, verify });
	return result;
}
