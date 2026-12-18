import type { JournalReceipt } from "@hobo/economics-calculator";

type Tree<T> = { value: T } | { left: Tree<T>; right: Tree<T> };
type Page<T> = { children: Page<T>[]; values: T[] };
export class Tape<T> {
	private readonly root: Page<T> = { children: [], values: [] };
	length = 0n;
	private locate(index: bigint) {
		let page = this.root;
		while (index >= 256n) {
			const d = Number(index % 256n);
			page = page.children[d] ??= { children: [], values: [] };
			index = index / 256n;
		}
		return { page, d: Number(index) };
	}
	push(value: T) {
		const index = this.length;
		const { page, d } = this.locate(index);
		page.values[d] = value;
		this.length++;
		return index;
	}
	get(index: bigint) {
		if (index < 0n || index >= this.length) return undefined;
		const { page, d } = this.locate(index);
		return page.values[d];
	}
	receipt(): JournalReceipt<T> {
		if (this.length <= 4294967295n) return Array.from(this);
		return { blocks: [this.range(0n, this.length)] };
	}
	private range(start: bigint, end: bigint): Tree<T> {
		if (end - start === 1n) {
			const value = this.get(start);
			if (value === undefined) throw new RangeError("missing receipt entry");
			return { value };
		}
		const mid = (start + end) / 2n;
		return { left: this.range(start, mid), right: this.range(mid, end) };
	}
	*[Symbol.iterator]() {
		for (let i = 0n; i < this.length; i++) {
			const value = this.get(i);
			if (value === undefined) throw new RangeError("missing tape entry");
			yield value;
		}
	}
}
