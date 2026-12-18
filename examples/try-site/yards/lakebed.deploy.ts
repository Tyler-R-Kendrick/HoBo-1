import {
	LAKEBED_CAPSULE_PRODUCT_ID,
	LAKEBED_PROVIDER_TARGET,
} from "@hobo/cloud-lakebed";
import { yard } from "@hobo/yards/catalog";

export default yard(LAKEBED_PROVIDER_TARGET, {
	provider: LAKEBED_PROVIDER_TARGET,
	bindings: [
		{ profile: "web.hosted/v1", productId: LAKEBED_CAPSULE_PRODUCT_ID },
	],
});
