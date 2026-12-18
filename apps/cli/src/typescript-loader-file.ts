import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function typescriptLoaderFile(): string {
	const built = fileURLToPath(
		new URL("./typescript-loader.js", import.meta.url),
	);
	return existsSync(built)
		? built
		: fileURLToPath(new URL("./typescript-loader.ts", import.meta.url));
}
