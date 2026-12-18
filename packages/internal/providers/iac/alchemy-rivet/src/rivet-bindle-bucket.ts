import type { BindleForAlchemy } from "@hobo/iac-alchemy/bindle-contract";
import {
	type BindleBucketGrant,
	type BindleResourceGraph,
	compileBindleBucketGrants,
} from "@hobo/runtime-core/bindle-bucket-grants";
import {
	type AsyncBucketPort,
	type AsyncBucketWitHost,
	type BindleBucketClaim,
	createBindleBucketScope,
} from "@hobo/runtime-core/bindle-bucket-host";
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

export interface RivetBindleBucketApplicationOptions
	extends Omit<RivetHttpKvApplicationOptions, "application"> {
	readonly graph: BindleResourceGraph;
	readonly resourceName: string;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
	readonly verifyBucket: (claim: BindleBucketClaim) => boolean;
	readonly application: (
		store: AsyncBucketPort,
		wit: AsyncBucketWitHost,
	) => (request: Request) => Response | Promise<Response>;
}
export interface RivetBindleBucketApplication {
	readonly application: RivetHttpKvApplication;
	readonly grant: BindleBucketGrant;
}
interface Capture {
	readonly application: RivetHttpKvApplication;
	readonly grant: BindleBucketGrant;
	readonly bindleName: string;
	readonly applicationName: string;
}
const applications = new WeakMap<RivetBindleBucketApplication, Capture>();
const apply = Reflect.apply;
const weakGet = WeakMap.prototype.get;
const weakSet = WeakMap.prototype.set;
export function inspectRivetBindleBucketApplication(
	input: RivetBindleBucketApplication,
): Capture | undefined {
	try {
		return apply(weakGet, applications, [input]);
	} catch {
		return undefined;
	}
}
export function createRivetBindleBucketApplication(
	options: RivetBindleBucketApplicationOptions,
): RivetBindleBucketApplication {
	const { grant, snapshot, validated } = prepareStorage(
		options,
		"bucket",
		compileBindleBucketGrants,
	);
	const {
		graph: _graph,
		resourceName,
		maxInFlight,
		timeoutMs,
		verifyBucket,
		application,
		...httpOptions
	} = validated;
	const bound = createRivetHttpKvApplication({
		...httpOptions,
		application: (client) => {
			const scoped = createBindleBucketScope(snapshot, resourceName, client, {
				maxInFlight,
				timeoutMs,
				verify: verifyBucket,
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
export function bindRivetBindleBucketEntrypoint<Requirements>(
	bindle: BindleForAlchemy<RivetHttpEntrypoint, Requirements>,
	application: RivetBindleBucketApplication,
): BindleForAlchemy<RivetHttpEntrypoint, Requirements> {
	const captured = inspectRivetBindleBucketApplication(application);
	return bindStorageEntrypoint(bindle, captured, "bucket");
}
