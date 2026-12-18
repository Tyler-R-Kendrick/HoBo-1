import { ok, strictEqual } from "node:assert/strict";

const nameSymbols = new Map(
	Object.entries({
		"[a-z0-9]": "01ag",
		"[0-9a-z]": "01ag",
		"[a-f0-9]": "01a",
		"[0-9a-f]": "01a",
		"[a-z0-9_-]": "01ag_-",
		"[\\-0-9_a-z]": "01ag_-",
	}),
);
type Edge = { to: number; symbol: string };
type Fragment = { start: number; end: number };
function machine(expression: string) {
	ok(expression.startsWith("/^") && expression.endsWith("$/"));
	const text = expression
		.slice(2, -2)
		.replaceAll("(?:", "(")
		.replace(/\((\[[^\]]+\])\)(?=\{)/g, "$1")
		.replace(
			/(\[[^\]]+\])\{(\d+)(?:,(\d+))?\}/g,
			(_, atom: string, start: string, end?: string) => {
				const min = Number(start),
					max = Number(end ?? start);
				ok(min <= max && max <= 128);
				return atom.repeat(min) + `${atom}?`.repeat(max - min);
			},
		);
	const edges: Edge[][] = [];
	function state() {
		edges.push([]);
		return edges.length - 1;
	}
	function edge(from: number, to: number, symbol = "") {
		const list = edges[from];
		ok(list);
		list.push({ to, symbol });
	}
	let i = 0;
	function sequence(): Fragment {
		const start = state();
		let end = start;
		while (i < text.length && text[i] !== ")" && text[i] !== "|") {
			let atom: Fragment;
			if (text[i] === "(") {
				i++;
				atom = choice();
				strictEqual(text[i++], ")");
			} else {
				const symbol = [
					...nameSymbols.keys(),
					"[A-Z]",
					"[0-9]",
					"[1-9]",
					"0",
					"-",
					"\\.",
				].find((x) => text.startsWith(x, i));
				ok(symbol, text.slice(i));
				i += symbol.length;
				atom = { start: state(), end: state() };
				edge(atom.start, atom.end, symbol);
			}
			const out = state();
			edge(end, atom.start);
			edge(atom.end, out);
			const repeat = text[i];
			if (repeat === "?" || repeat === "*" || repeat === "+") {
				i++;
				if (repeat !== "+") edge(end, out);
				if (repeat !== "?") edge(atom.end, atom.start);
			}
			end = out;
		}
		return { start, end };
	}
	function choice(): Fragment {
		const start = state(),
			end = state();
		for (;;) {
			const part = sequence();
			edge(start, part.start);
			edge(part.end, end);
			if (text[i] !== "|") break;
			i++;
		}
		return { start, end };
	}
	const root = choice();
	strictEqual(i, text.length);
	function closure(initial: number[]) {
		const result = new Set(initial);
		for (const from of result)
			for (const e of edges[from] ?? []) if (!e.symbol) result.add(e.to);
		return [...result].sort((a, b) => a - b);
	}
	function step(states: number[], c: string) {
		const next: number[] = [];
		for (const from of states)
			for (const e of edges[from] ?? []) {
				const matches =
					e.symbol === "[A-Z]"
						? c === "A"
						: e.symbol === "[0-9]"
							? c === "0" || c === "1"
							: e.symbol === "[1-9]"
								? c === "1"
								: e.symbol === "\\."
									? c === "."
									: c === e.symbol;
				if (matches || nameSymbols.get(e.symbol)?.includes(c)) next.push(e.to);
			}
		return closure(next);
	}
	return {
		initial: closure([root.start]),
		step,
		accept: (states: number[]) => states.includes(root.end),
	};
}
type Phase =
	| "initial"
	| "sign"
	| "zero"
	| "integer"
	| "point"
	| "fraction"
	| "invalid";
function advance(phase: Phase, c: string): Phase {
	if (phase === "initial" && c === "-") return "sign";
	if (c === "." && (phase === "zero" || phase === "integer")) return "point";
	if (c !== "0" && c !== "1") return "invalid";
	if (phase === "point" || phase === "fraction") return "fraction";
	if (phase === "integer") return "integer";
	if (phase === "initial" || phase === "sign")
		return c === "0" ? "zero" : "integer";
	return "invalid";
}
function counterexample(language: string, forbidden: string) {
	const include = machine(language),
		exclude = machine(forbidden);
	type Product = {
		a: number[];
		b: number[];
		phase: Phase;
		negative: boolean;
		positiveDigit: boolean;
	};
	const pending: Product[] = [
		{
			a: include.initial,
			b: exclude.initial,
			phase: "initial",
			negative: false,
			positiveDigit: false,
		},
	];
	const visited = new Set<string>();
	for (const s of pending) {
		const id = JSON.stringify(s);
		if (visited.has(id)) continue;
		visited.add(id);
		const complete =
			s.phase === "zero" || s.phase === "integer" || s.phase === "fraction";
		if (
			(include.accept(s.a) && !exclude.accept(s.b)) !==
			(complete && (!s.negative || s.positiveDigit))
		)
			return true;
		for (const c of ["0", "1", "-", ".", "A", "other"]) {
			pending.push({
				a: include.step(s.a, c),
				b: exclude.step(s.b, c),
				phase: advance(s.phase, c),
				negative: s.negative || (s.phase === "initial" && c === "-"),
				positiveDigit: s.positiveDigit || c === "1",
			});
		}
	}
	return false;
}
export function verifyLanguage(language: string, forbidden: string) {
	strictEqual(counterexample(language, forbidden), false);
	strictEqual(
		counterexample(language.replace("[1-9]", "[0-9]"), forbidden),
		true,
	);
	strictEqual(counterexample(language, forbidden.replace("0+", "0")), true);
	strictEqual(
		counterexample(language.replace("[0-9]+", "[0-9]*"), forbidden),
		true,
	);
	console.log(
		"Decimal parser language verified by exhaustive product reachability",
	);
}

type WireState = { integer: number; zero: boolean; fraction: number };
function wireCounterexample(source: string, pattern: string) {
	const cue = machine(`/${source}/`);
	const js = machine(`/${pattern}/`);
	const currency = source.includes("[A-Z]");
	const decimal = source.includes("\\.");
	const invalid: WireState = { integer: -1, zero: false, fraction: -1 };
	function transition(s: WireState, c: string): WireState {
		if (s.integer < 0) return invalid;
		if (currency)
			return c === "A" && s.integer < 3
				? { ...s, integer: s.integer + 1 }
				: invalid;
		if (c === "." && decimal && s.integer > 0 && s.fraction < 0)
			return { ...s, fraction: 0 };
		if (c !== "0" && c !== "1") return invalid;
		if (s.fraction >= 0)
			return s.fraction < 36 ? { ...s, fraction: s.fraction + 1 } : invalid;
		if (s.zero || s.integer === (decimal ? 60 : 40)) return invalid;
		return { ...s, integer: s.integer + 1, zero: s.integer === 0 && c === "0" };
	}
	const pending = [
		{
			cue: cue.initial,
			js: js.initial,
			state: { integer: 0, zero: false, fraction: -1 },
		},
	];
	const seen = new Set<string>();
	for (const n of pending) {
		const key = JSON.stringify(n);
		if (seen.has(key)) continue;
		seen.add(key);
		const accept = currency
			? n.state.integer === 3
			: n.state.integer > 0 && n.state.fraction !== 0;
		if (cue.accept(n.cue) !== accept || js.accept(n.js) !== accept) return true;
		for (const c of ["0", "1", "A", ".", "-", "other"])
			pending.push({
				cue: cue.step(n.cue, c),
				js: js.step(n.js, c),
				state: transition(n.state, c),
			});
	}
	return false;
}
export function verifyWireLanguage(source: string, pattern: string) {
	strictEqual(wireCounterexample(source, pattern), false);
	for (const [a, b] of [
		["{3}", "{2}"],
		["[1-9]", "[0-9]"],
		["0,39", "0,40"],
		["0,59", "0,58"],
		["1,36", "0,36"],
		["1,36", "1,35"],
	] as const) {
		if (!source.includes(a)) continue;
		strictEqual(wireCounterexample(source, pattern.replace(a, b)), true);
		strictEqual(wireCounterexample(source.replace(a, b), pattern), true);
	}
}

function mismatch(
	source: string,
	pattern: string,
	kind: "name" | "digest" | "signature",
) {
	const a = machine(`/${source}/`),
		b = machine(`/${pattern}/`);
	const limit = kind === "name" ? 63 : kind === "digest" ? 64 : 128;
	const pending = [{ left: a.initial, right: b.initial, n: 0 }];
	const seen = new Set<string>();
	for (const state of pending) {
		const key = JSON.stringify(state);
		if (seen.has(key)) continue;
		seen.add(key);
		const valid = kind === "name" ? state.n >= 1 : state.n === limit;
		if (a.accept(state.left) !== valid || b.accept(state.right) !== valid)
			return true;
		for (const c of ["0", "1", "a", "g", "_", "-", "A", "other"]) {
			const allowed =
				kind === "name" ? (state.n === 0 ? "01ag" : "01ag_-") : "01a";
			pending.push({
				left: a.step(state.left, c),
				right: b.step(state.right, c),
				n:
					state.n >= 0 && state.n < limit && allowed.includes(c)
						? state.n + 1
						: -1,
			});
		}
	}
	return false;
}
export function identifierPattern(source: string) {
	const kind =
		source === "^[a-z0-9][a-z0-9_-]{0,62}$"
			? "name"
			: source === "^[a-f0-9]{64}$"
				? "digest"
				: "signature";
	const pattern =
		kind === "name"
			? "^[0-9a-z](?:[\\-0-9_a-z]){0,62}$"
			: source.replace("[a-f0-9]", "(?:[0-9a-f])");
	strictEqual(mismatch(source, pattern, kind), false);
	const mutant =
		kind === "name"
			? pattern.replace("62", "63")
			: pattern.replace("0-9a-f", "0-9a-z");
	strictEqual(mismatch(source, mutant, kind), true);
	return pattern;
}
