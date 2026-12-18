import { camp } from "@hobo/camps";
import { junction } from "@hobo/junctions";
import { defineStation, registerProviderYard } from "@hobo/yards";
import { yard } from "@hobo/yards/catalog";
import { empty } from "effect/Layer";

const observed = new Map();
export const writes = [];
export const state = { substitute: false, mismatch: false, builds: 0 };

export function fault(kind, enabled) {
	if (kind === "substitute") state.substitute = enabled;
	else if (kind === "mismatch") state.mismatch = enabled;
	else throw new Error("Unexpected fault");
}
function register(name, provider, env) {
	const bindings = [
		{
			profile: "runtime.web/v1",
			productId: provider + ".web/v1",
			properties: { resource: name + "-web" },
		},
		{
			profile: "runtime.container/v1",
			productId: provider + ".container/v1",
			properties: { resource: name + "-api" },
		},
	];
	return registerProviderYard(
		yard(name, { provider, regions: ["local"], camps: [camp(env)], bindings }),
		{
			providers: () => empty,
			mappings: {
				container: {
					build() {
						state.builds++;
						throw new Error("No builds");
					},
				},
			},
		},
	);
}
const yards = [
	register("north", "jade", "staging"),
	register("south", "oak", "production"),
];
export const station = defineStation("team", {
	yards,
	isolation: { tenant: "local" },
});
export const junctions = [junction("shop-link", { yards })];
export const deliveries = yards.flatMap((yard) =>
	yard.bindings.map(({ productId, properties }) => ({
		yard,
		productId,
		mode: "prebuilt",
		kinds: [productId.endsWith(".web/v1") ? "static" : "oci"],
		projectionDigest: async ({ artifactDigest }) =>
			state.substitute ? "sha256:" + "9".repeat(64) : artifactDigest,
		prepare(release) {
			const physicalId = properties.resource;
			const { artifactDigest, freight, image, app } = release;
			return {
				observe: async () => {
					const prior = observed.get(physicalId);
					if (state.mismatch && prior)
						return { ...prior, physicalId: "unexpected" };
					return prior;
				},
				apply: async () => {
					writes.push({
						physicalId,
						artifactDigest,
						freight,
						image,
						files: [...app.files.keys()],
					});
					observed.set(physicalId, { physicalId, artifactDigest, ready: true });
					return physicalId;
				},
			};
		},
	})),
);
