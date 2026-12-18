type Tree<T> = { value: T } | { left: Tree<T>; right: Tree<T> };
type Block<T> = { width: bigint; tree: Tree<T> };
export type JournalLog<T> = { length: bigint; blocks: readonly Block<T>[] };

export function emptyLog<T>(): JournalLog<T> {
	return { length: 0n, blocks: [] };
}

export function append<T>(log: JournalLog<T>, value: T): JournalLog<T> {
	const blocks = log.blocks.slice();
	let width = 1n;
	let tree: Tree<T> = { value };
	let previous = blocks.at(-1);
	while (previous && previous.width === width) {
		tree = { left: previous.tree, right: tree };
		width *= 2n;
		blocks.pop();
		previous = blocks.at(-1);
	}
	blocks.push({ width, tree });
	return { length: log.length + 1n, blocks };
}

function* orderedTree<T>(
	node: Tree<T>,
	order: ((a: T, b: T) => number) | undefined,
): Generator<T, void> {
	if ("value" in node) {
		yield node.value;
		return;
	}
	const left = orderedTree(node.left, order);
	const right = orderedTree(node.right, order);
	if (!order) {
		yield* left;
		yield* right;
		return;
	}
	let a = left.next();
	let b = right.next();
	while (!a.done || !b.done) {
		if (b.done || (!a.done && order(a.value, b.value) <= 0)) {
			if (a.done) break;
			yield a.value;
			a = left.next();
		} else {
			yield b.value;
			b = right.next();
		}
	}
}

export function* records<T>(
	log: JournalLog<T>,
	order?: (a: T, b: T) => number,
): Generator<T, void> {
	let root: Tree<T> | undefined;
	for (const block of log.blocks)
		root = root ? { left: root, right: block.tree } : block.tree;
	if (root) yield* orderedTree(root, order);
}
export type JournalReceipt<T> = T[] | { blocks: Tree<T>[] };

export function receipt<T>(log: JournalLog<T>): JournalReceipt<T> {
	if (log.length <= 4294967295n) return Array.from(records(log));
	return { blocks: log.blocks.map((block) => block.tree) };
}

export function* journalEntries<T>(
	result: JournalReceipt<T>,
): Generator<T, void> {
	if (Array.isArray(result)) {
		yield* result;
		return;
	}
	for (const tree of result.blocks) yield* orderedTree(tree, undefined);
}
