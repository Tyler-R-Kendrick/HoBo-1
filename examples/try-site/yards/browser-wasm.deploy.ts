import {
	BROWSER_WASM_GUEST_PRODUCT_ID,
	PROVIDER_TARGET,
} from "@hobo/cloud-browser-wasm";
import { yard } from "@hobo/yards/catalog";

export default yard(PROVIDER_TARGET, {
	provider: PROVIDER_TARGET,
	bindings: [
		{ profile: "web.hosted/v1", productId: BROWSER_WASM_GUEST_PRODUCT_ID },
	],
});
