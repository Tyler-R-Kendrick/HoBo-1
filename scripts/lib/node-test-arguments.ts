import { fileURLToPath } from "node:url";

const TYPESCRIPT_LOADER = fileURLToPath(
	new URL("./ts-loader.mts", import.meta.url),
);

export function nodeTestArguments(
	files: readonly string[],
	maxWorkers: number,
): string[] {
	return [
		"--import",
		TYPESCRIPT_LOADER,
		"--test",
		`--test-concurrency=${maxWorkers}`,
		...files,
	];
}
