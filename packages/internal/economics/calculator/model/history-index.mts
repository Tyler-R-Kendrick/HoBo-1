export function historyIndex() {
	const levels = new Map<bigint, Map<string | null, bigint>>();
	let size = 0n;
	return (parent: bigint, signal: string | null) => {
		let children = levels.get(parent);
		if (!children) {
			children = new Map();
			levels.set(parent, children);
		}
		const found = children.get(signal);
		if (found !== undefined) return found;
		size += 1n;
		children.set(signal, size);
		return size;
	};
}
