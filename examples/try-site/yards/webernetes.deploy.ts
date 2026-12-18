import {
	PROVIDER_TARGET,
	WEBERNETES_POD_PRODUCT_ID,
} from "@hobo/cloud-webernetes";
import { yard } from "@hobo/yards/catalog";

export default yard(PROVIDER_TARGET, {
	provider: PROVIDER_TARGET,
	bindings: [
		{ profile: "web.hosted/v1", productId: WEBERNETES_POD_PRODUCT_ID },
	],
});
