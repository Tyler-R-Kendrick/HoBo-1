/**
 * The default DigitalOcean Yard catalog: what DigitalOcean *can* allocate, per
 * slot.
 *
 * A Yard declares allocatable capacity. It is not a mapping, not a pool, not a
 * selection, and not a record of what an app uses — so a slot holds a *list*,
 * and several entries in one slot are the normal case, with selection
 * (ADR-0151) picking among them later against the requirements the app
 * actually states. Collapsing a slot to a single value would quietly make this
 * module the selector, which is exactly the decision the Yard is not allowed to
 * take.
 *
 * HONEST SCOPE — how full this catalog is: it is built strictly from the typed
 * factories `./slots.ts` ships. Two slots the hyperscaler catalogs carry are
 * *absent* rather than filled with a near-miss: DigitalOcean sells no
 * first-party queue and no first-party secret store, so `queue`, `topic` and
 * `secretRef` have no rows. An empty slot is a gap an author can see; a row
 * pointing at a product that does not exist is a portability lie.
 *
 * `digitaloceanYardSpec()` emits raw row-shaped data rather than a `Yard`: this
 * is a layer-2 provider package, so it may import `@hobo/core` and nothing else
 * HoBo — `@hobo/yards` (layer 3) is the package that parses these rows into a
 * canonical, deduplicated set. The rows are sorted by
 * `(profile, productId, connectivityId)`, the same canonical order
 * `parseYardBindings` imposes, so the hand-off is byte-stable.
 *
 * Determinism: no clock, no randomness, no environment reads. Two calls with
 * the same options are deep-equal.
 *
 * HONEST SCOPE — what deploys: this package registers no Resource Definitions
 * for the `digitalocean.*` product ids, so a deploy attempted against this Yard
 * fails closed at resolution (`YARD_BINDING_PRODUCT_UNKNOWN`) until definitions
 * land. It does ship resolvers, but for 12 of the 16 ids only
 * (`DIGITALOCEAN_RESOLVED_PRODUCT_IDS`), and those are proven against an
 * injected fake transport — no live DigitalOcean call has been made from this
 * repo.
 */
import {
	type SlotCatalog,
	type YardBindingRow,
	yardBindingRows,
} from "@hobo/core/provider-mapping";

import { DEFAULT_REGIONS } from "./manifest.js";
import {
	appPlatform,
	blockStorage,
	droplet,
	dropletWorker,
	functions,
	kubernetesCluster,
	loadBalancer,
	managed,
	managedValkey,
	spaces,
} from "./slots.js";

export type DigitalOceanSlotCatalog = SlotCatalog;
export type DigitalOceanYardBindingRow = YardBindingRow;
export interface DigitalOceanYardSpec {
	readonly provider: "digitalocean";
	readonly regions: readonly string[];
	readonly bindings: readonly DigitalOceanYardBindingRow[];
}

export interface DigitalOceanYardSpecOptions {
	readonly regions?: readonly string[];
}

export const DIGITALOCEAN_DEFAULT_BINDINGS: DigitalOceanSlotCatalog =
	Object.freeze({
		web: Object.freeze([
			appPlatform.service(),
			appPlatform.staticSite(),
			droplet(),
			kubernetesCluster(),
		]),
		api: Object.freeze([loadBalancer()]),
		service: Object.freeze([
			appPlatform.worker(),
			appPlatform.job(),
			functions(),
			dropletWorker(),
		]),
		data: Object.freeze([
			managed.postgres(),
			managed.mysql(),
			managed.mongodb(),
			managed.opensearch(),
		]),
		kv: Object.freeze([managedValkey()]),
		bucket: Object.freeze([spaces(), blockStorage()]),
	});

export function digitaloceanYardSpec(
	options?: DigitalOceanYardSpecOptions,
): DigitalOceanYardSpec {
	return Object.freeze({
		provider: "digitalocean",
		regions: Object.freeze([...(options?.regions ?? DEFAULT_REGIONS)]),
		bindings: yardBindingRows(DIGITALOCEAN_DEFAULT_BINDINGS),
	});
}
