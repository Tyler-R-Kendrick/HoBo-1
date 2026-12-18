/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-object-parameters, anti-slop/no-unknown-returns */
import { types } from "node:util";
import type { JobPort } from "@hobo/core/job";
import {
	type BindleJobGrant,
	type BindleResourceGraph,
	compileBindleJobGrants,
} from "./bindle-resource-grants.js";
import { createJobWitHost, type JobWitHost } from "./job-wit-host.js";
import { synchronousResult } from "./synchronous-result.js";

export interface BindleJobBinding {
	readonly resourceName: string;
	readonly port: JobPort;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
}
export interface BindleJobClaim {
	readonly bindleName: string;
	readonly applicationName: string;
	readonly grant: BindleJobGrant;
	readonly port: JobPort;
	readonly attemptId: string;
}
function invalid(): never {
	throw new TypeError("bindle_job.invalid_binding");
}
function own(value: unknown, key: string): unknown {
	if (typeof value !== "object" || value === null || types.isProxy(value))
		return invalid();
	const field = Object.getOwnPropertyDescriptor(value, key);
	if (!field?.enumerable || !Object.hasOwn(field, "value")) return invalid();
	return field.value;
}
export function createBindleJobWitHost(
	graph: BindleResourceGraph,
	bindings: readonly BindleJobBinding[],
	options: Readonly<{ verify: (claim: BindleJobClaim) => boolean }>,
) {
	const grants = compileBindleJobGrants(graph);
	const bindleName = own(graph, "bindleName");
	const applicationName = own(graph, "applicationName");
	const verify = own(options, "verify");
	if (
		typeof bindleName !== "string" ||
		typeof applicationName !== "string" ||
		typeof verify !== "function" ||
		types.isProxy(verify) ||
		!Array.isArray(bindings) ||
		types.isProxy(bindings) ||
		Object.getPrototypeOf(bindings) !== Array.prototype ||
		bindings.length !== grants.length ||
		Reflect.ownKeys(bindings).length !== bindings.length + 1
	)
		return invalid();
	const entries: { name: string; port: JobPort; host: JobWitHost }[] = [];
	let active = true;
	let quarantined = false;
	for (let index = 0; index < bindings.length; index++) {
		const binding = own(bindings, String(index));
		const name = own(binding, "resourceName");
		const port = own(binding, "port");
		const maxInFlight = own(binding, "maxInFlight");
		const timeoutMs = own(binding, "timeoutMs");
		let grant: BindleJobGrant | undefined;
		for (let i = 0; i < grants.length; i++)
			if (grants[i]?.resourceName === name) grant = grants[i];
		let duplicate = false;
		for (let i = 0; i < entries.length; i++)
			if (entries[i]?.name === name || entries[i]?.port === port)
				duplicate = true;
		if (
			typeof name !== "string" ||
			!grant ||
			duplicate ||
			typeof port !== "object" ||
			port === null ||
			types.isProxy(port) ||
			typeof own(port, "submit") !== "function" ||
			typeof maxInFlight !== "number" ||
			typeof timeoutMs !== "number"
		)
			return invalid();
		const jobPort = port as JobPort;
		const host = createJobWitHost(jobPort, {
			maxInFlight,
			timeoutMs,
			verify(attemptId) {
				if (!active || quarantined) return false;
				try {
					const decision: unknown = synchronousResult(
						verify(
							Object.freeze({
								bindleName,
								applicationName,
								grant,
								port: jobPort,
								attemptId,
							}),
						),
					);
					if (
						(typeof decision === "object" && decision !== null) ||
						typeof decision === "function"
					)
						quarantined = true;
					return decision === true && active;
				} catch {
					return false;
				}
			},
		});
		Object.defineProperty(entries, String(entries.length), {
			value: { name, port: jobPort, host },
			enumerable: true,
			configurable: true,
			writable: true,
		});
	}
	return Object.freeze({
		grants,
		job(name: string): JobWitHost {
			for (let i = 0; i < entries.length; i++) {
				const entry = entries[i];
				if (entry?.name === name) return entry.host;
			}
			return invalid();
		},
		revoke() {
			active = false;
			for (let i = 0; i < entries.length; i++) entries[i]?.host.revoke();
		},
	});
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-object-parameters, anti-slop/no-unknown-returns */
