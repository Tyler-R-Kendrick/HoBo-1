import { fileURLToPath } from "node:url";
import { Yard } from "@hobo/yard-cloudflare";
import { sourceFence } from "../checkout/source.js";

const main = fileURLToPath(
	new URL("../stations/cloudflare/src/worker.ts", import.meta.url),
);
export default Yard({
	primitives: {
		workerModules: { station: main },
		sourceFence: sourceFence(
			{
				resourceType: "Cloudflare.Worker",
				resourceId: "station",
				bindleName: "environment-station",
				applicationName: "station",
				sourcePath: main,
				sourceKind: "worker",
			},
			[main],
		),
	},
});
