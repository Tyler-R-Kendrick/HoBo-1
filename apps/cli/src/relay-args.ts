export function withoutRelayFlag(args: readonly string[]): string[] {
	const kept: string[] = [];
	for (let index = 0; index < args.length; index += 1) {
		const token = args[index] ?? "";
		if (token === "--") {
			kept.push(...args.slice(index));
			break;
		}
		if (token === "--relay") {
			index += 1;
			continue;
		}
		if (token.startsWith("--relay=")) continue;
		kept.push(token);
	}
	return kept;
}
