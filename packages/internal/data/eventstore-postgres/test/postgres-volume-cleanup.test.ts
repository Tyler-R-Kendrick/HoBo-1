import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import {
	PINNED_POSTGRES_IMAGE,
	startLane,
	systemProbe,
} from "./support/postgres-lane.js";

it.skipIf(!systemProbe().dockerReady())(
	"removes the disposable Postgres volume when the lane stops",
	async () => {
		const lane = await startLane({
			kind: "container",
			image: PINNED_POSTGRES_IMAGE,
		});
		if (!lane.url || !("containerId" in lane) || !lane.containerId)
			throw new Error("Postgres container lane did not start");
		try {
			const inspect = spawnSync(
				"docker",
				["inspect", lane.containerId, "--format", "{{json .Mounts}}"],
				{ encoding: "utf8" },
			);
			expect(inspect.status, inspect.stderr).toBe(0);
			const mounts = JSON.parse(inspect.stdout) as {
				Type: string;
				Name?: string;
			}[];
			const volumes = mounts
				.filter((mount) => mount.Type === "volume")
				.map((mount) => mount.Name)
				.filter((name): name is string => name !== undefined);
			expect(volumes.length).toBeGreaterThan(0);
			await lane.stop();
			for (const volume of volumes)
				expect(
					spawnSync("docker", ["volume", "inspect", volume], {
						stdio: "ignore",
					}).status,
				).not.toBe(0);
		} finally {
			await lane.stop();
		}
	},
	120_000,
);
