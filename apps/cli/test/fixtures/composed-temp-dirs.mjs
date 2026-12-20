import { readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	createDefaultYardRuntime,
	selectPulumiEstateAdapter,
} from "../../dist/compose.js";
import { removeOwnedDirsOnSignals } from "../../dist/owned-temp-dir.js";

const [mode, report, dataDir] = process.argv.slice(2);
removeOwnedDirsOnSignals();
const runtime = createDefaultYardRuntime(
	dataDir === undefined || dataDir === "default" ? {} : { dataDir },
);
const lane = {
	HOBO_PULUMI_LIVE: "1",
	HOBO_PULUMI_BIN: join(tmpdir(), "no-pulumi"),
};
const workDir = process.env.HOBO_PULUMI_WORKDIR;
selectPulumiEstateAdapter({
	store: runtime.store,
	env: workDir === undefined ? lane : { ...lane, HOBO_PULUMI_WORKDIR: workDir },
});
if (report !== undefined) {
	const made = readdirSync(tmpdir()).filter((name) =>
		name.startsWith("hobo-pulumi-live-"),
	);
	writeFileSync(report, JSON.stringify(made));
}

if (mode === "throw") throw new Error("the composed run failed");
if (mode === "wait") setInterval(() => {}, 1000);
