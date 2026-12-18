import { depsBuildDockerReserve } from "../../packages/internal/providers/ci/gh-actions/src/isolated-worker/deps-build-docker-reserve.js";

const reserve = depsBuildDockerReserve();
process.stdout.write(
	`${reserve.dockerDataRoot} ${reserve.dockerDataRootBytes}\n`,
);
