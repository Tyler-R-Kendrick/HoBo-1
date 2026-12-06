import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export default async function setup() {
	const directory = await mkdtemp(join(tmpdir(), "hobo-alchemy-test-profile-"));
	const previous = process.env.ALCHEMY_HOME;
	process.env.ALCHEMY_HOME = directory;
	return async () => {
		if (previous === undefined) delete process.env.ALCHEMY_HOME;
		else process.env.ALCHEMY_HOME = previous;
		await rm(directory, { recursive: true, force: true });
	};
}
