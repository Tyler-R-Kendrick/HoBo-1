import { bindle } from "@hobo/bindles";

import { images } from "./images.ts";
import { nodPort } from "./ingress.mts";

export default bindle("nod", (b) => {
	const postgres = b.container({ image: images.postgres });
	const browser = b.container({ image: images.browser });
	const workspace = b.container({ image: images.workspace });
	const runtime = b.container({ image: images.node });
	const inference = b.container({ image: images.inference });
	const modelApi = b.container({ image: images.node }).dependsOn(inference);
	const server = b
		.container({ image: images.server })
		.dependsOn(postgres, browser, workspace, runtime, modelApi);
	const ingress = b
		.container({
			image: images.node,
			endpoints: { http: { port: nodPort, external: true } },
		})
		.dependsOn(server);
	return {
		postgres,
		browser,
		workspace,
		runtime,
		inference,
		"model-api": modelApi,
		server,
		ingress,
	};
});
