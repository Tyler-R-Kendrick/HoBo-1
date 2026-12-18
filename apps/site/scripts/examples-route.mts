import { runProtectedJob } from "../src/lib/examples/live/connection/job.js";
import { isJsonObject, parseJsonTree } from "../src/lib/json-inspect.js";

try {
	let text = "";
	for await (const chunk of process.stdin.setEncoding("utf8")) {
		text += chunk;
		if (text.length > 16384) throw Error();
	}
	const body = parseJsonTree(text);
	if (!isJsonObject(body)) throw Error();
	const result = await runProtectedJob(body);
	process.stdout.write(JSON.stringify(result) + "\n");
} catch {
	process.stderr.write(
		"HoBo could not verify or run the protected job. Check OIDC trust, repository access, provider and budget.\n",
	);
	process.exitCode = 1;
}
