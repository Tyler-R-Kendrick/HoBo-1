export function localFleetRequest(argv: readonly string[]): boolean {
	if (argv[0] !== "fleet") return false;
	const words = argv.slice(argv[1] === "--json" ? 2 : 1);
	return (
		words.length === 0 ||
		words[0] === "help" ||
		words.includes("--help") ||
		words.includes("-h") ||
		(words.length === 1 && words[0] === "logout")
	);
}
