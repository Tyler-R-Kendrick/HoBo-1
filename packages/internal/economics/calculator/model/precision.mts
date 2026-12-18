const unit = 10n ** 512n;
const limit = unit * unit;
export function removeBlock(value: string, factor: string) {
	return `(ite (= (mod ${value} ${factor}) 0) (div ${value} ${factor}) ${value})`;
}
function trim(value: string, width: number): string {
	if (width < 1) return value;
	const next = `z${width}`;
	return `(let ((${next} ${removeBlock(value, String(10n ** BigInt(width)))})) ${trim(next, width / 2)})`;
}
export const precisionPredicate = `
(define-fun commercialPrecision ((x Real)) Bool
 (let ((m (ite (< x 0) (- x) x)))
 (and (< m ${limit}.0)
  (let ((scaled (* m ${unit}.0)))
   (and (is_int scaled)
        (or (< scaled ${limit}.0) (is_int m)
            (< ${trim("(to_int scaled)", 256)} ${limit})))))))`;

type Bound = { whole: number; scale: number };
type Estimate = Bound | undefined;
function combine(op: string, left: Estimate, right: Estimate): Estimate {
	if (!left || !right) return;
	if (op === "*")
		return { whole: left.whole + right.whole, scale: left.scale + right.scale };
	const carry = op === "+" || op === "-" ? 1 : 0;
	return {
		whole: Math.max(left.whole, right.whole) + carry,
		scale: Math.max(left.scale, right.scale),
	};
}
export function decimalBounds() {
	const known = new Map<string, Bound>();
	function record(id: string, formula: string) {
		const tokens = formula.match(/[()]|[^()\s]+/g) ?? [];
		let cursor = 0;
		function read(): Estimate {
			const token = tokens[cursor++];
			if (!token) throw new Error("missing proof term");
			if (token !== "(") {
				if (!/^\d+(\.\d+)?$/.test(token)) return known.get(token);
				const [whole, fraction] = token.split(".");
				return { whole: whole?.length ?? 1, scale: fraction?.length ?? 0 };
			}
			const op = tokens[cursor++];
			const args: Estimate[] = [];
			while (tokens[cursor] !== ")") args.push(read());
			cursor++;
			if (op === "ite" && args.length === 3)
				return combine(op, args[1], args[2]);
			if (
				op &&
				["*", "+", "-", "larger", "smaller"].includes(op) &&
				args.length
			)
				return args.reduce((a, b) => combine(op, a, b));
			return undefined;
		}
		const estimate = read();
		if (cursor !== tokens.length) throw new Error("trailing proof term");
		if (
			estimate &&
			estimate.scale <= 512 &&
			estimate.whole + estimate.scale <= 1024
		)
			known.set(id, estimate);
	}
	return { record, certified: (id: string) => known.has(id) };
}
