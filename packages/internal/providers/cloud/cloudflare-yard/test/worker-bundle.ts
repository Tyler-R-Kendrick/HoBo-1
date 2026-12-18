import * as Bundle from "alchemy/Bundle/Bundle";
import * as Effect from "effect/Effect";
export function bundleWorker(
	input: string,
	dir: string,
	entryFileNames: string,
) {
	return Effect.runPromise(
		Bundle.build(
			{
				input,
				platform: "node",
				resolve: { conditionNames: [...Bundle.NODE_CONDITION_NAMES] },
				plugins: [],
			},
			{ dir, format: "esm", entryFileNames, codeSplitting: false },
		),
	);
}
