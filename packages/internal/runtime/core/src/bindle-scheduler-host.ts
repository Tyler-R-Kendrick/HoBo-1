/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-object-parameters, anti-slop/no-unknown-returns */
import { types } from "node:util";
import type { SchedulerPort } from "@hobo/core";
import {
	type BindleResourceGraph,
	type BindleScheduleGrant,
	compileBindleScheduleGrants,
} from "./bindle-resource-grants.js";
import {
	createSchedulerWitHost,
	type SchedulerWitHost,
} from "./scheduler-wit-host.js";
import { synchronousResult } from "./synchronous-result.js";

export interface BindleSchedulerBinding {
	readonly resourceName: string;
	readonly port: SchedulerPort;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
}
export interface BindleSchedulerClaim {
	readonly bindleName: string;
	readonly applicationName: string;
	readonly grant: BindleScheduleGrant;
	readonly port: SchedulerPort;
	readonly scheduleId: string;
}
function invalid(): never {
	throw new TypeError("bindle_scheduler.invalid_binding");
}
function own(value: unknown, key: string): unknown {
	if (typeof value !== "object" || value === null || types.isProxy(value))
		return invalid();
	const field = Object.getOwnPropertyDescriptor(value, key);
	if (!field?.enumerable || !Object.hasOwn(field, "value")) return invalid();
	return field.value;
}
export function createBindleSchedulerWitHost(
	graph: BindleResourceGraph,
	bindings: readonly BindleSchedulerBinding[],
	options: Readonly<{ verify: (claim: BindleSchedulerClaim) => boolean }>,
) {
	const grants = compileBindleScheduleGrants(graph);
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
	const entries: {
		name: string;
		port: SchedulerPort;
		host: SchedulerWitHost;
	}[] = [];
	let active = true;
	let quarantined = false;
	for (let index = 0; index < bindings.length; index++) {
		const binding = own(bindings, String(index));
		const name = own(binding, "resourceName");
		const port = own(binding, "port");
		const maxInFlight = own(binding, "maxInFlight");
		const timeoutMs = own(binding, "timeoutMs");
		let grant: BindleScheduleGrant | undefined;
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
			typeof own(port, "every") !== "function" ||
			typeof maxInFlight !== "number" ||
			typeof timeoutMs !== "number"
		)
			return invalid();
		const schedulerPort = port as SchedulerPort;
		const host = createSchedulerWitHost(schedulerPort, {
			maxInFlight,
			timeoutMs,
			verify(scheduleId) {
				if (!active || quarantined) return false;
				try {
					const decision: unknown = synchronousResult(
						verify(
							Object.freeze({
								bindleName,
								applicationName,
								grant,
								port: schedulerPort,
								scheduleId,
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
			value: { name, port: schedulerPort, host },
			enumerable: true,
			configurable: true,
			writable: true,
		});
	}
	return Object.freeze({
		grants,
		scheduler(name: string): SchedulerWitHost {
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
