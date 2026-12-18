import { equal, peak, plus, times, within } from "./kernel.js";
import { Tape } from "./tape.js";

const kernel = { plus, times, peak, within, equal };
export type Instruction =
	| { op: "literal"; value: bigint }
	| { op: "input"; slot: bigint; width: number }
	| { op: keyof typeof kernel; a: bigint; b: bigint };
export class Program {
	readonly code = new Tape<Instruction>();
	readonly widths = new Tape<number>();
	private put(i: Instruction) {
		return this.code.push(i);
	}
	literal(x: bigint | number | boolean | string) {
		return this.put({ op: "literal", value: BigInt(x) });
	}
	input(width: number) {
		return this.put({ op: "input", width, slot: this.widths.push(width) });
	}
	plus(a: bigint, b: bigint) {
		return this.put({ op: "plus", a, b });
	}
	times(a: bigint, b: bigint) {
		return this.put({ op: "times", a, b });
	}
	peak(a: bigint, b: bigint) {
		return this.put({ op: "peak", a, b });
	}
	within(a: bigint, b: bigint) {
		return this.put({ op: "within", a, b });
	}
	equal(a: bigint, b: bigint) {
		return this.put({ op: "equal", a, b });
	}
	sum(xs: bigint[]) {
		return xs.reduce((a, b) => this.plus(a, b), this.literal(0));
	}
	all(xs: bigint[]) {
		return xs.reduce((a, b) => this.times(a, b), this.literal(1));
	}
	not(x: bigint) {
		return this.equal(x, this.literal(0));
	}
}
type Algebra<T> = {
	literal: (x: bigint) => T;
	input: (slot: bigint, width: number) => T;
} & Record<keyof typeof kernel, (a: T, b: T) => T>;
export function interpret<T>(code: Iterable<Instruction>, algebra: Algebra<T>) {
	const registers = new Tape<T>();
	function read(index: bigint) {
		const value = registers.get(index);
		if (value === undefined) throw new RangeError("unbound register");
		return value;
	}
	for (const i of code) {
		if (i.op === "literal") registers.push(algebra.literal(i.value));
		else if (i.op === "input") registers.push(algebra.input(i.slot, i.width));
		else registers.push(algebra[i.op](read(i.a), read(i.b)));
	}
	return read;
}
export function evaluate(
	code: Iterable<Instruction>,
	choices: readonly { slot: string; digit: number }[],
) {
	return interpret<bigint>(code, {
		...kernel,
		literal: (value) => value,
		input(slot, width) {
			const x =
				choices.find((entry) => entry.slot === String(slot))?.digit ?? 0;
			if (!Number.isInteger(x) || x < 0 || x >= width)
				throw new RangeError("invalid choice");
			return BigInt(x);
		},
	});
}
