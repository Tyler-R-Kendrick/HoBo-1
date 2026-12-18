import type {
	ArtifactStore,
	CdFactories,
	CiArtifactReader,
	CiEventReader,
	RailEventReader,
	SubscriptionDriver,
} from "../../ports.js";
import { createGitDriver } from "./git.js";
import { createCiDriver } from "./hobo-ci.js";
import { createRailDriver } from "./hobo-rail.js";
import { createHttpIndexDriver } from "./http-index.js";
import type { HttpIndexResolution } from "./https-resolution.js";
import { createOciDriver } from "./oci.js";

type CiReaders = {
	artifacts?: Pick<ArtifactStore, "put" | "get">;
	readCiEvents?: CiEventReader;
	readCiArtifact?: CiArtifactReader;
};
type RailReaders = { readRailEvents?: RailEventReader };

export const createSubscriptionDrivers = (
	d: Parameters<CdFactories["createSubscriptionDrivers"]>[0] & {
		readonly httpIndexResolution?: HttpIndexResolution;
	},
): readonly SubscriptionDriver[] => {
	const http = { http: d.http, credentials: d.credentials };
	const ci: CiReaders = {};
	if (d.artifacts) ci.artifacts = d.artifacts;
	if (d.readCiEvents) ci.readCiEvents = d.readCiEvents;
	if (d.readCiArtifact) ci.readCiArtifact = d.readCiArtifact;
	const rail: RailReaders = {};
	if (d.readRailEvents) rail.readRailEvents = d.readRailEvents;
	const drivers: SubscriptionDriver[] = [
		createOciDriver(
			d.registrySources
				? { ...http, registrySources: d.registrySources }
				: http,
		),
		createGitDriver(http),
		...(d.registrySources ? [d.registrySources.createPackageDriver(http)] : []),
		createHttpIndexDriver(
			d.httpIndexResolution
				? { ...http, httpIndexResolution: d.httpIndexResolution }
				: http,
		),
		createCiDriver(ci),
		createRailDriver(rail),
	];
	return drivers;
};

export {
	createGitDriver,
	fetchRequest,
	lsRefsRequest,
	treeDigest,
} from "./git.js";
export type {
	GitReleaseBindings,
	GitReleaseDriver,
	GitReleaseSelection,
	ResolvedGitRelease,
} from "./git-release.js";
export {
	CI_PASSED,
	CI_RESULT_EVENT,
	ciOutputs,
	createCiDriver,
} from "./hobo-ci.js";
export { createRailDriver, railCoordinate } from "./hobo-rail.js";
export { createHttpIndexDriver } from "./http-index.js";
export {
	type HttpIndexResolution,
	type HttpsSelection,
	resolveHttpsSelection,
} from "./https-resolution.js";
export type {
	HttpsSourceTransport,
	RegistrySourceTransport,
} from "./https-transport.js";
export {
	createOciDriver,
	OCI_ATTESTATION_TYPES,
	OCI_CREATED_ANNOTATION,
	OCI_MANIFEST_ACCEPT,
	OCI_REVISION_ANNOTATION,
	parseOciLocator,
} from "./oci.js";
export type {
	OciDescriptor,
	OciDriver,
	OciResolution,
	OciResolutionBindings,
	OciSelection,
} from "./oci-resolution.js";
export { PrivateSourceOrigins } from "./private-origins.js";
export { createRegistryTransport } from "./registry-transport.js";
