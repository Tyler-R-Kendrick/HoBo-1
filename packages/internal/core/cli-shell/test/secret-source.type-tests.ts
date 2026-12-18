import {
	parseSecretSource,
	readSecretSource,
	type SecretSource,
} from "../src/index.js";

export function argvStringsAreNoSecretSource(
	argv: readonly string[],
	stdin: AsyncIterable<Uint8Array>,
): Promise<string>[] {
	const reader = { cwd: ".", stdin };
	const raw = argv[0] ?? "-";
	// @ts-expect-error
	const unparsed: SecretSource = raw;
	return [
		// @ts-expect-error
		readSecretSource("--token-file", raw, reader),
		// @ts-expect-error
		readSecretSource("--token-file", unparsed.toString(), reader),
		readSecretSource(
			"--token-file",
			parseSecretSource("--token-file", raw),
			reader,
		),
	];
}
