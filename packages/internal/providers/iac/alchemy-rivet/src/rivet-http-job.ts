/* oxlint-disable anti-slop/no-runtime-typeof */
import { types } from "node:util";
import { AlchemyIacError } from "@hobo/iac-alchemy/errors";
import {
	createJobWitHost,
	type JobWitHost,
} from "@hobo/runtime-core/job-wit-host";
import {
	createRivetJobClient,
	isRivetJobBinding,
	type RivetJobBinding,
	type RivetJobClientOptions,
	type RivetJobTransport,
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

type JobPort = ReturnType<typeof createRivetJobClient>;

export type RivetJobHttpEntrypoint = () => (
	request: Request,
) => Response | Promise<Response>;
export interface RivetHttpJobApplication {
	readonly http: RivetHttpBinding<RivetJobHttpEntrypoint>;
	readonly job: RivetJobBinding;
	readonly port: JobPort;
	readonly wit: JobWitHost;
}
export interface RivetHttpJobOptions {
	readonly actorName: string;
	readonly job: RivetJobBinding;
	readonly transport: RivetJobTransport;
	readonly verifyScope: (
		claim: Readonly<{
			httpActorName: string;
			job: RivetJobBinding;
			transport: RivetJobTransport;
		}>,
	) => boolean;
	readonly authorizeHttp: (
		claim: RivetHttpRequestObservation,
	) => boolean | Promise<boolean>;
	readonly verifyJob: RivetJobClientOptions["verify"];
	readonly maxInFlight: number;
	readonly timeoutMs: number;
	readonly application: (
		port: JobPort,
		wit: JobWitHost,
	) => (request: Request) => Response | Promise<Response>;
}
const captures = new WeakMap<
	RivetHttpJobApplication,
	{
		readonly verify: () => boolean;
		readonly http: RivetHttpJobApplication["http"];
		readonly job: RivetJobBinding;
		readonly port: JobPort;
		readonly wit: JobWitHost;
	}
>();
export function isRivetHttpJobApplication(
	input: RivetHttpJobApplication,
): boolean {
	try {
		const captured = captures.get(input);
		return (
			captured !== undefined &&
			input.http === captured.http &&
			input.job === captured.job &&
			input.port === captured.port &&
			isRivetHttpBinding(captured.http) &&
			captured.verify()
		);
	} catch {
		return false;
	}
}
export function createRivetHttpJobApplication(
	options: RivetHttpJobOptions,
): RivetHttpJobApplication {
	const fields = [
		"actorName",
		"job",
		"transport",
		"verifyScope",
		"authorizeHttp",
		"verifyJob",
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
		job,
		transport,
		verifyScope,
		authorizeHttp,
		verifyJob,
		maxInFlight,
		timeoutMs,
		application,
	} = options;
	if (
		!/^[A-Za-z0-9._:-]{1,128}$/u.test(actorName) ||
		!isRivetJobBinding(job) ||
		typeof transport !== "object" ||
		transport === null ||
		types.isProxy(transport) ||
		typeof verifyScope !== "function" ||
		types.isProxy(verifyScope) ||
		typeof authorizeHttp !== "function" ||
		types.isProxy(authorizeHttp) ||
		typeof verifyJob !== "function" ||
		types.isProxy(verifyJob) ||
		typeof application !== "function" ||
		types.isProxy(application) ||
		job.actorName === actorName
	)
		throw new AlchemyIacError(
			"RIVET_SOURCE_INVALID",
			"a distinct job actor and application are required",
		);
	const send = Object.getOwnPropertyDescriptor(transport, "submit");
	if (
		!send ||
		!Object.hasOwn(send, "value") ||
		typeof send.value !== "function" ||
		types.isProxy(send.value)
	)
		throw new AlchemyIacError(
			"RIVET_SOURCE_INVALID",
			"the job transport must have a stable method",
		);
	const matchesTransport = () => {
		const current = Object.getOwnPropertyDescriptor(transport, "submit");
		return (
			current !== undefined &&
			Object.hasOwn(current, "value") &&
			current.value === send.value
		);
	};
	const scope = Object.freeze({
		httpActorName: actorName,
		job,
		transport,
	});
	const verify = () => {
		try {
			return (
				isRivetJobBinding(job) &&
				matchesTransport() &&
				isRivetSynchronousTrue(verifyScope(scope)) &&
				isRivetJobBinding(job) &&
				matchesTransport()
			);
		} catch {
			return false;
		}
	};
	if (!verify())
		throw new AlchemyIacError(
			"RIVET_SOURCE_UNVERIFIED",
			"the job transport scope is unavailable",
		);
	const port = createRivetJobClient({
		binding: job,
		transport,
		maxInFlight,
		timeoutMs,
		verify: (claim) =>
			verify() && isRivetSynchronousTrue(verifyJob(claim)) && verify(),
	});
	const wit = createJobWitHost(port, { maxInFlight, timeoutMs, verify });
	const entrypoint: RivetJobHttpEntrypoint = () => {
		if (!verify())
			throw new AlchemyIacError(
				"RIVET_SOURCE_UNVERIFIED",
				"the job transport scope is unavailable",
			);
		const handler = application(port, wit);
		if (
			isRivetAsyncResult(handler) ||
			typeof handler !== "function" ||
			types.isProxy(handler)
		)
			throw new TypeError("rivet_job.invalid_application");
		return handler;
	};
	const http = createRivetHttpActor({
		actorName,
		entrypoint,
		verifyEntrypoint: verify,
		authorizationCoverage: "admission-and-response",
		authorize: authorizeHttp,
	});
	const result = Object.freeze({ http, job, port, wit });
	captures.set(result, { http, job, port, wit, verify });
	return result;
}
/* oxlint-enable anti-slop/no-runtime-typeof */
