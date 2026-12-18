/**
 * The default Hostinger Yard catalog: what Hostinger *can* allocate, per slot.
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
 * factories `./slots.ts` ships, and it is deliberately narrow because Hostinger
 * is a hosting-plan business rather than an infrastructure primitives business.
 * Four slots the hyperscaler catalogs carry are absent rather than filled with
 * a near-miss: Hostinger sells no object store, no managed cache, no managed
 * queue and no managed secret store, so `bucket`, `kv`, `queue`, `topic` and
 * `secretRef` have no rows. An empty slot is a gap an author can see; a row
 * pointing at "an S3 bucket you rent somewhere else" would be a portability
 * lie.
 *
 * `hostingerYardSpec()` emits raw row-shaped data rather than a `Yard`: this is a
 * layer-2 provider package, so it may import `@hobo/core` and nothing else HoBo
 * — `@hobo/yards` (layer 3) is the package that parses these rows into a
 * canonical, deduplicated set. The rows are sorted by
 * `(profile, productId, connectivityId)`, the same canonical order
 * `parseYardBindings` imposes, so the hand-off is byte-stable.
 *
 * Determinism: no clock, no randomness, no environment reads. Two calls with
 * the same options are deep-equal.
 *
 * HONEST SCOPE — what deploys: this package registers no Resource Definitions
 * for the `hostinger.*` product ids, so a deploy attempted against this Yard
 * fails closed at resolution (`YARD_BINDING_PRODUCT_UNKNOWN`) until definitions
 * land. It does ship bearer-token resolvers, but for 2 of the 5 ids only
 * (`HOSTINGER_RESOLVED_PRODUCT_IDS`), and those *adopt and converge* an
 * instance you already bought rather than creating one — allocation on this
 * provider is a billing order, which no resolver here will place. They are
 * proven against an injected fake transport; no live Hostinger call has been
 * made from this repo.
 */
import {
	type SlotCatalog,
	type YardBindingRow,
	yardBindingRows,
} from "@hobo/core/provider-mapping";

import { DEFAULT_REGIONS } from "./manifest.js";
import {
	dnsZone,
	mysql,
	staticSite,
	vps,
	vpsWorker,
	webHosting,
} from "./slots.js";

export type HostingerSlotCatalog = SlotCatalog;
export type HostingerYardBindingRow = YardBindingRow;
export interface HostingerYardSpec {
	readonly provider: "hostinger";
	readonly regions: readonly string[];
	readonly bindings: readonly HostingerYardBindingRow[];
}

export interface HostingerYardSpecOptions {
	readonly regions?: readonly string[];
}

export const HOSTINGER_DEFAULT_BINDINGS: HostingerSlotCatalog = Object.freeze({
	web: Object.freeze([vps(), webHosting(), staticSite()]),
	api: Object.freeze([dnsZone()]),
	service: Object.freeze([vpsWorker()]),
	data: Object.freeze([mysql()]),
});

export function hostingerYardSpec(
	options?: HostingerYardSpecOptions,
): HostingerYardSpec {
	return Object.freeze({
		provider: "hostinger",
		regions: Object.freeze([...(options?.regions ?? DEFAULT_REGIONS)]),
		bindings: yardBindingRows(HOSTINGER_DEFAULT_BINDINGS),
	});
}
