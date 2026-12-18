import type { BindleForAlchemy } from "@hobo/iac-alchemy/bindle-contract";
import {
	type BindleKvGrant,
	type BindleResourceGraph,
	compileBindleKvGrants,
} from "@hobo/runtime-core/bindle-kv-grants";
import {
	type AsyncKvPort,
	type AsyncKvWitHost,
	type BindleKvClaim,
	createBindleKvScope,
} from "@hobo/runtime-core/bindle-kv-host";
import {
	bindStorageEntrypoint,
	prepareStorage,
} from "./rivet-bindle-storage.js";
import {
	createRivetHttpKvApplication,
	type RivetHttpKvApplication,
	type RivetHttpKvApplicationOptions,
} from "./rivet-kv-application.js";
import type { RivetHttpEntrypoint } from "./rivet-runtime.js";

export interface RivetBindleKvApplicationOptions
	extends Omit<RivetHttpKvApplicationOptions, "application"> {
	readonly graph: BindleResourceGraph;
	readonly resourceName: string;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
	readonly verifyKv: (claim: BindleKvClaim) => boolean;
	readonly application: (
		store: AsyncKvPort,
		wit: AsyncKvWitHost,
	) => (request: Request) => Response | Promise<Response>;
}
export interface RivetBindleKvApplication {
	readonly application: RivetHttpKvApplication;
	readonly grant: BindleKvGrant;
}
interface Capture {
	readonly application: RivetHttpKvApplication;
	readonly grant: BindleKvGrant;
	readonly bindleName: string;
	readonly applicationName: string;
}
const applications = new WeakMap<RivetBindleKvApplication, Capture>();
const apply = Reflect.apply;
const weakGet = WeakMap.prototype.get;
const weakSet = WeakMap.prototype.set;
export function inspectRivetBindleKvApplication(
	input: RivetBindleKvApplication,
): Capture | undefined {
	try {
		return apply(weakGet, applications, [input]);
	} catch {
		return undefined;
	}
}
export function createRivetBindleKvApplication(
	options: RivetBindleKvApplicationOptions,
): RivetBindleKvApplication {
	const { grant, snapshot, validated } = prepareStorage(
		options,
		"kv",
		compileBindleKvGrants,
	);
	const {
		graph: _graph,
		resourceName,
		maxInFlight,
		timeoutMs,
		verifyKv,
		application,
		...httpOptions
	} = validated;
	const bound = createRivetHttpKvApplication({
		...httpOptions,
		application: (client) => {
			const scoped = createBindleKvScope(snapshot, resourceName, client, {
				maxInFlight,
				timeoutMs,
				verify: verifyKv,
			});
			return application(scoped.store, scoped.wit);
		},
	});
	const result = Object.freeze({ application: bound, grant });
	apply(weakSet, applications, [
		result,
		Object.freeze({
			application: bound,
			grant,
			bindleName: snapshot.bindleName,
			applicationName: snapshot.applicationName,
		}),
	]);
	return result;
}
export function bindRivetBindleKvEntrypoint<Requirements>(
	bindle: BindleForAlchemy<RivetHttpEntrypoint, Requirements>,
	application: RivetBindleKvApplication,
): BindleForAlchemy<RivetHttpEntrypoint, Requirements> {
	const captured = inspectRivetBindleKvApplication(application);
	return bindStorageEntrypoint(bindle, captured, "kv");
}
