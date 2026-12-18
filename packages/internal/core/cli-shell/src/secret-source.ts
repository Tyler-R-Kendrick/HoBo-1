import { readFile } from "node:fs/promises";
import path from "node:path";

import {
	checkSecretSource,
	type ParsedSecretSource,
} from "./_generated/cue/clishell/parse.js";
import { UsageError } from "./errors.js";

export type SecretSource = ParsedSecretSource;

export const STANDARD_INPUT_SECRET_SOURCE = "-";

export type SecretSourceReader = Readonly<{
	cwd: string;
	stdin: AsyncIterable<string | Uint8Array>;
}>;

export type SecretOptionDeclaration = Readonly<{ type: "string" }>;

export function secretOption(): SecretOptionDeclaration {
	return { type: "string" };
}

export function parseSecretSource(option: string, raw: string): SecretSource {
	const checked = checkSecretSource(raw);
	if (checked.ok) return checked.value;
	throw new UsageError(
		`Option "${option}" takes a file path, or - to read standard input.`,
		[
			`Save the secret to a file readable only by you and pass ${option} <path>, or pass ${option} - and paste it on standard input.`,
		],
	);
}

export function refuseSecretOnCommandLine(
	option: string,
	fileOption: string,
): UsageError {
	return new UsageError(
		`${option} is refused: a secret never goes on a command line.`,
		[
			`Save the secret to a file readable only by you and pass ${fileOption} <path>, or pass ${fileOption} - and paste it on standard input.`,
		],
	);
}

export async function readSecretSource(
	option: string,
	source: SecretSource,
	reader: SecretSourceReader,
): Promise<string> {
	const text =
		source === STANDARD_INPUT_SECRET_SOURCE
			? await readStandardInput(reader.stdin)
			: await readSecretFile(option, path.resolve(reader.cwd, source));
	const secret = text.trim();
	if (secret === "")
		throw new UsageError(`${option} named an empty secret.`, [
			`Write the secret to the file ${option} names, or paste it on standard input with ${option} -.`,
		]);
	return secret;
}

async function readSecretFile(option: string, file: string): Promise<string> {
	try {
		return await readFile(file, "utf8");
	} catch (error) {
		const code =
			error instanceof Error && "code" in error ? String(error.code) : "";
		throw new UsageError(
			`${option} names a file that could not be read${code ? ` (${code})` : ""}.`,
			[
				`Pass ${option} naming a readable file, or ${option} - for standard input.`,
			],
		);
	}
}

async function readStandardInput(
	stdin: AsyncIterable<string | Uint8Array>,
): Promise<string> {
	const decoder = new TextDecoder();
	let text = "";
	for await (const chunk of stdin)
		text +=
			chunk instanceof Uint8Array
				? decoder.decode(chunk, { stream: true })
				: chunk;
	return text + decoder.decode();
}
