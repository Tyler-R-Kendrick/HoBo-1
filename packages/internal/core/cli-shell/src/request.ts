import { type CliRequest, type ParseArgvOptions, parseArgv } from "./parse.js";
import { type CliRunResult, renderError } from "./render.js";
import { helpText } from "./verbs.js";

export function parseCliRequest(
	argv: readonly string[],
	options: ParseArgvOptions = {},
):
	| { readonly request: CliRequest & { readonly verb: string } }
	| { readonly result: CliRunResult } {
	try {
		const request = parseArgv(argv, options);
		if (!request.verb)
			return { result: { exitCode: 0, stdout: helpText(), stderr: "" } };
		return { request: { ...request, verb: request.verb } };
	} catch (error) {
		return {
			result: renderError(error, {
				verb: null,
				flags: {
					json: false,
					verbose: false,
					cwd: options.cwd ?? process.cwd(),
				},
			}),
		};
	}
}
