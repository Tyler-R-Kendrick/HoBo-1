import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export function createRelayProject(
	relayDir: string,
	linkModules: (target: string) => void,
): string {
	const scratch = resolve(relayDir, "../../.tmp");
	mkdirSync(scratch, { recursive: true });
	const project = mkdtempSync(join(scratch, "ci-relay-"));
	try {
		for (const declaration of [
			"src/bindle.ts",
			"deploy/connections.ts",
			"deploy/delivery.ts",
			"deploy/yard.ts",
		]) {
			const target = join(project, declaration);
			mkdirSync(dirname(target), { recursive: true });
			copyFileSync(join(relayDir, declaration), target);
		}
		linkModules(join(project, "node_modules"));
		return project;
	} catch (error) {
		rmSync(project, { recursive: true, force: true });
		throw error;
	}
}
