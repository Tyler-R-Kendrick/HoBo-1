import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(
	fileURLToPath(new URL(".", import.meta.url)),
	"../../..",
);

export function resolveSourceDateEpoch(): string {
	const raw = process.env.SOURCE_DATE_EPOCH?.trim();
	if (!raw) {
		return "2024-01-01T00:00:00.000Z";
	}
	if (/^\d+$/.test(raw)) {
		return new Date(Number.parseInt(raw, 10) * 1000).toISOString();
	}
	return raw;
}

export function resolveHelloBindleRoot(): string {
	return join(
		REPO_ROOT,
		"packages/internal/runtime/componentize/test/fixtures/hello-bindle",
	);
}

export async function buildHelloBindleComponent() {
	const { componentizeHelloBindle, parseSourceDateEpoch } = await import(
		"@hobo/runtime-componentize"
	);
	return componentizeHelloBindle({
		sourceRoot: resolveHelloBindleRoot(),
		sourceDateEpoch: parseSourceDateEpoch(resolveSourceDateEpoch()),
	});
}

export function emitEvidence(payload: Record<string, string>): void {
	console.log(JSON.stringify(payload));
}

export { REPO_ROOT };
