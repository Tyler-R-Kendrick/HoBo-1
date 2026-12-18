/* oxlint-disable anti-slop/no-runtime-typeof */
import { types } from "node:util";
import { AlchemyIacError } from "@hobo/iac-alchemy/errors";
import {
	createSchedulerWitHost,
	type SchedulerWitHost,
} from "@hobo/runtime-core/scheduler-wit-host";
import {
	createRivetSchedulerClient,
	isRivetSchedulerBinding,
	type RivetSchedulerBinding,
	type RivetSchedulerClientOptions,
	type RivetSchedulerTransport,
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

type SchedulerPort = ReturnType<typeof createRivetSchedulerClient>;

export type RivetSchedulerHttpEntrypoint = () => (
	request: Request,
) => Response | Promise<Response>;
export interface RivetHttpSchedulerApplication {
	readonly http: RivetHttpBinding<RivetSchedulerHttpEntrypoint>;
	readonly scheduler: RivetSchedulerBinding;
	readonly port: SchedulerPort;
	readonly wit: SchedulerWitHost;
}
export interface RivetHttpSchedulerOptions {
	readonly actorName: string;
	readonly scheduler: RivetSchedulerBinding;
	readonly transport: RivetSchedulerTransport;
	readonly verifyScope: (
		claim: Readonly<{
			httpActorName: string;
			scheduler: RivetSchedulerBinding;
			transport: RivetSchedulerTransport;
		}>,
	) => boolean;
	readonly authorizeHttp: (
		claim: RivetHttpRequestObservation,
	) => boolean | Promise<boolean>;
	readonly verifySchedule: RivetSchedulerClientOptions["verify"];
	readonly maxInFlight: number;
	readonly timeoutMs: number;
	readonly application: (
		port: SchedulerPort,
		wit: SchedulerWitHost,
	) => (request: Request) => Response | Promise<Response>;
}
const captures = new WeakMap<
	RivetHttpSchedulerApplication,
	{
		readonly verify: () => boolean;
		readonly http: RivetHttpSchedulerApplication["http"];
		readonly scheduler: RivetSchedulerBinding;
		readonly port: SchedulerPort;
		readonly wit: SchedulerWitHost;
	}
>();
export function isRivetHttpSchedulerApplication(
	input: RivetHttpSchedulerApplication,
): boolean {
	try {
		const captured = captures.get(input);
		return (
			captured !== undefined &&
			input.http === captured.http &&
			input.scheduler === captured.scheduler &&
			input.port === captured.port &&
			input.wit === captured.wit &&
			isRivetHttpBinding(captured.http) &&
			captured.verify()
		);
	} catch {
		return false;
	}
}
export function createRivetHttpSchedulerApplication(
	options: RivetHttpSchedulerOptions,
): RivetHttpSchedulerApplication {
	const fields = [
		"actorName",
		"scheduler",
		"transport",
		"verifyScope",
		"authorizeHttp",
		"verifySchedule",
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
		Reflect.ownKeys(options).length !== fields.length
	)
		throw new AlchemyIacError(
			"RIVET_SOURCE_INVALID",
			"application options must be own data",
		);
	for (const fieldName of fields) {
		const field = Object.getOwnPropertyDescriptor(options, fieldName);
		if (field?.enumerable !== true || !Object.hasOwn(field, "value"))
			throw new AlchemyIacError(
				"RIVET_SOURCE_INVALID",
				"application options must be own data",
			);
	}
	const {
		actorName,
		scheduler,
		transport,
		verifyScope,
		authorizeHttp,
		verifySchedule,
		maxInFlight,
		timeoutMs,
		application,
	} = options;
	if (
		!/^[A-Za-z0-9._:-]{1,128}$/u.test(actorName) ||
		!isRivetSchedulerBinding(scheduler) ||
		typeof transport !== "object" ||
		transport === null ||
		types.isProxy(transport) ||
		typeof verifyScope !== "function" ||
		types.isProxy(verifyScope) ||
		typeof authorizeHttp !== "function" ||
		types.isProxy(authorizeHttp) ||
		typeof verifySchedule !== "function" ||
		types.isProxy(verifySchedule) ||
		typeof application !== "function" ||
		types.isProxy(application) ||
		scheduler.actorName === actorName
	)
		throw new AlchemyIacError(
			"RIVET_SOURCE_INVALID",
			"a distinct scheduler actor and application are required",
		);
	const send = Object.getOwnPropertyDescriptor(transport, "every");
	const sendCron = Object.getOwnPropertyDescriptor(transport, "cron");
	if (
		!send ||
		!sendCron ||
		!Object.hasOwn(sendCron, "value") ||
		typeof sendCron.value !== "function" ||
		types.isProxy(sendCron.value) ||
		!Object.hasOwn(send, "value") ||
		typeof send.value !== "function" ||
		types.isProxy(send.value)
	)
		throw new AlchemyIacError(
			"RIVET_SOURCE_INVALID",
			"the scheduler transport must have a stable method",
		);
	const matchesTransport = () => {
		const current = Object.getOwnPropertyDescriptor(transport, "every");
		const currentCron = Object.getOwnPropertyDescriptor(transport, "cron");
		return (
			currentCron !== undefined &&
			Object.hasOwn(currentCron, "value") &&
			currentCron.value === sendCron.value &&
			current !== undefined &&
			Object.hasOwn(current, "value") &&
			current.value === send.value
		);
	};
	const scope = Object.freeze({
		httpActorName: actorName,
		scheduler,
		transport,
	});
	const verify = () => {
		try {
			return (
				isRivetSchedulerBinding(scheduler) &&
				matchesTransport() &&
				isRivetSynchronousTrue(verifyScope(scope)) &&
				isRivetSchedulerBinding(scheduler) &&
				matchesTransport()
			);
		} catch {
			return false;
		}
	};
	if (!verify())
		throw new AlchemyIacError(
			"RIVET_SOURCE_UNVERIFIED",
			"the scheduler transport scope is unavailable",
		);
	const port = createRivetSchedulerClient({
		binding: scheduler,
		transport,
		maxInFlight,
		timeoutMs,
		verify: (claim) =>
			verify() && isRivetSynchronousTrue(verifySchedule(claim)) && verify(),
	});
	const wit = createSchedulerWitHost(port, { maxInFlight, timeoutMs, verify });
	const entrypoint: RivetSchedulerHttpEntrypoint = () => {
		if (!verify())
			throw new AlchemyIacError(
				"RIVET_SOURCE_UNVERIFIED",
				"the scheduler transport scope is unavailable",
			);
		const handler = application(port, wit);
		if (
			isRivetAsyncResult(handler) ||
			typeof handler !== "function" ||
			types.isProxy(handler)
		)
			throw new TypeError("rivet_scheduler.invalid_application");
		return handler;
	};
	const http = createRivetHttpActor({
		actorName,
		entrypoint,
		verifyEntrypoint: verify,
		authorizationCoverage: "admission-and-response",
		authorize: authorizeHttp,
	});
	const result = Object.freeze({ http, scheduler, port, wit });
	captures.set(result, { http, scheduler, port, wit, verify });
	return result;
}
/* oxlint-enable anti-slop/no-runtime-typeof */
