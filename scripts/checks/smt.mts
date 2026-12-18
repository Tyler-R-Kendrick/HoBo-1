export type CheckResult = "sat" | "unsat" | "unknown";

export const sat: CheckResult = "sat";
export const unsat: CheckResult = "unsat";
export const unknown: CheckResult = "unknown";

export interface Sort {
	readonly kind:
		| "Bool"
		| "Int"
		| "Real"
		| "String"
		| "BitVec"
		| "FloatingPoint"
		| "RoundingMode"
		| "Array"
		| "Declared";
	readonly smt: string;
	readonly width?: number;
	readonly domain?: Sort;
	readonly range?: Sort;
}

export class Term {
	constructor(
		readonly sort: Sort,
		readonly smt: string,
	) {}

	toString(): string {
		return this.smt;
	}
}

export type Value = Term | boolean | number | bigint | string;

export type Operand = Value | null | undefined;

type Literal =
	| { readonly kind: "term"; readonly value: Term }
	| { readonly kind: "bool"; readonly value: boolean }
	| { readonly kind: "string"; readonly value: string }
	| { readonly kind: "int"; readonly value: bigint }
	| { readonly kind: "real"; readonly value: number };

type NumberLiteral = Extract<Literal, { kind: "int" | "real" }>;

function decode(value: Operand): Literal | undefined {
	if (value instanceof Term) return { kind: "term", value };
	if (value === true || value === false) return { kind: "bool", value };
	if (isText(value)) return { kind: "string", value };
	if (isBig(value)) return { kind: "int", value };
	if (isNumber(value))
		return Number.isInteger(value)
			? { kind: "int", value: BigInt(value) }
			: { kind: "real", value };
	return undefined;
}

function numberOf(value: Operand): NumberLiteral | undefined {
	if (value instanceof Term) return undefined;
	const decoded = decode(value);
	return decoded?.kind === "int" || decoded?.kind === "real"
		? decoded
		: undefined;
}

export interface Backend {
	run(commands: string): Promise<string>;
	close(): void;
}

class ProofExit extends Error {
	constructor(readonly status: number) {
		super(`exit ${status}`);
	}
}

interface RunState {
	env: Record<string, string | undefined>;
	out: string[];
	err: string[];
	sorts: Map<string, string>;
	consts: Map<string, string>;
	backend: Backend;
	open?: Solver | undefined;
}

let current: RunState | undefined;

function state(): RunState {
	if (!current) throw new Error("SMT terms need an active proof run");
	return current;
}

export interface RunOutput {
	status: number;
	stdout: string;
	stderr: string;
}

export async function runProof(
	proof: () => Promise<void>,
	env: Record<string, string | undefined>,
	backend: Backend,
): Promise<RunOutput> {
	const run: RunState = {
		env,
		out: [],
		err: [],
		sorts: new Map(),
		consts: new Map(),
		backend,
	};
	current = run;
	let status = 0;
	try {
		await proof();
	} catch (error) {
		if (error instanceof ProofExit) status = error.status;
		else {
			status = 1;
			run.err.push(
				`${error instanceof Error ? (error.stack ?? error.message) : error}\n`,
			);
		}
	} finally {
		current = undefined;
	}
	if (run.open) await backend.run("(pop 1)");
	return { status, stdout: run.out.join(""), stderr: run.err.join("") };
}

export function env(name: string): string | undefined {
	return state().env[name];
}

export function print(...values: unknown[]): void {
	state().out.push(`${values.map((value) => `${value}`).join(" ")}\n`);
}

export function exit(code = 0): never {
	throw new ProofExit(code);
}

export function fail(message: string): never {
	state().err.push(`${message}\n`);
	throw new ProofExit(1);
}

export const BoolSort = (): Sort => ({ kind: "Bool", smt: "Bool" });
export const IntSort = (): Sort => ({ kind: "Int", smt: "Int" });
export const RealSort = (): Sort => ({ kind: "Real", smt: "Real" });
export const StringSort = (): Sort => ({ kind: "String", smt: "String" });
export const BitVecSort = (width: number): Sort => ({
	kind: "BitVec",
	smt: `(_ BitVec ${width})`,
	width,
});
export const Float64 = (): Sort => ({
	kind: "FloatingPoint",
	smt: "(_ FloatingPoint 11 53)",
});
export const ArraySort = (domain: Sort, range: Sort): Sort => ({
	kind: "Array",
	smt: `(Array ${domain.smt} ${range.smt})`,
	domain,
	range,
});
export const SetSort = (element: Sort): Sort => ArraySort(element, BoolSort());

export function DeclareSort(name: string): Sort {
	state().sorts.set(name, `(declare-sort ${name} 0)`);
	return { kind: "Declared", smt: name };
}

export function EnumSort(
	name: string,
	values: readonly string[],
): [Sort, Term[]] {
	state().sorts.set(
		name,
		`(declare-datatypes ((${name} 0)) ((${values.map((value) => `(${value})`).join(" ")})))`,
	);
	const sort: Sort = { kind: "Declared", smt: name };
	return [sort, values.map((value) => new Term(sort, value))];
}

const THEORY = new Set([
	"distinct",
	"and",
	"or",
	"not",
	"xor",
	"ite",
	"true",
	"false",
	"select",
	"store",
	"div",
	"mod",
	"abs",
	"to_real",
	"to_int",
	"is_int",
]);

function symbol(name: string): string {
	if (THEORY.has(name)) return `${name}_`;
	return /^[A-Za-z_][A-Za-z0-9_.!]*$/u.test(name) ? name : `|${name}|`;
}

export function Const(name: string, sort: Sort): Term {
	const id = symbol(name);
	const declaration = `(declare-fun ${id} () ${sort.smt})`;
	const run = state();
	const previous = run.consts.get(id);
	if (previous !== undefined && previous !== declaration)
		throw new Error(`${name} is already declared with another sort`);
	run.consts.set(id, declaration);
	return new Term(sort, id);
}

const many =
	(make: (name: string) => Term) =>
	(names: string): Term[] =>
		names.split(/\s+/u).filter(Boolean).map(make);

export const Bool = (name: string): Term => Const(name, BoolSort());
export const Int = (name: string): Term => Const(name, IntSort());
export const Real = (name: string): Term => Const(name, RealSort());
// biome-ignore lint/suspicious/noShadowRestrictedNames: SMT-LIB sort constructor
export const String = (name: string): Term => Const(name, StringSort());
export const BitVec = (name: string, width: number): Term =>
	Const(name, BitVecSort(width));
export const Bools = many(Bool);
export const Ints = many(Int);
export const Reals = many(Real);
export const Strings = many(String);
export const BitVecs = (names: string, width: number): Term[] =>
	many((name) => BitVec(name, width))(names);
export const Consts = (names: string, sort: Sort): Term[] =>
	many((name) => Const(name, sort))(names);
// biome-ignore lint/suspicious/noShadowRestrictedNames: SMT-LIB sort constructor
export const Array = (name: string, domain: Sort, range: Sort): Term =>
	Const(name, ArraySort(domain, range));

export type FuncDecl = ((...args: Value[]) => Term) & { readonly smt: string };

// biome-ignore lint/suspicious/noShadowRestrictedNames: SMT-LIB sort constructor
export function Function(name: string, ...sorts: Sort[]): FuncDecl {
	const id = symbol(name);
	const range = sorts.at(-1);
	if (!range) throw new Error(`${name} needs a range sort`);
	const domain = sorts.slice(0, -1);
	state().consts.set(
		id,
		`(declare-fun ${id} (${domain.map((sort) => sort.smt).join(" ")}) ${range.smt})`,
	);
	const apply = (...args: Value[]) =>
		new Term(
			range,
			`(${id} ${args.map((arg, index) => lift(arg, domain[index]).smt).join(" ")})`,
		);
	return Object.assign(apply, { smt: id });
}

function integer(value: number | bigint): string {
	const text = BigInt(value).toString();
	return text.startsWith("-") ? `(- ${text.slice(1)})` : text;
}

function decimal(value: number | bigint): string {
	const number = numberOf(value);
	if (!number) throw new Error(`${value} is not a real`);
	if (number.kind === "int")
		return integer(number.value).replace(/(\d+)/u, "$1.0");
	if (!Number.isFinite(number.value)) throw new Error(`${value} is not a real`);
	const text = Math.abs(number.value).toString();
	if (/e/iu.test(text)) throw new Error(`${value} needs an exact real literal`);
	return number.value < 0 ? `(- ${text})` : text;
}

function fraction(value: string): string {
	return value.includes("/")
		? `(/ ${value
				.split("/")
				.map((part) => decimal(Number(part)))
				.join(" ")})`
		: decimal(Number(value));
}

export const IntVal = (value: number | bigint): Term =>
	new Term(IntSort(), integer(value));
export const RealVal = (value: number | bigint | string): Term => {
	const decoded = decode(value);
	if (decoded?.kind === "string")
		return new Term(RealSort(), fraction(decoded.value));
	if (decoded?.kind === "int" || decoded?.kind === "real")
		return new Term(RealSort(), decimal(decoded.value));
	throw new Error(`${value} is not a real`);
};
export const BoolVal = (value: boolean): Term =>
	new Term(BoolSort(), value ? "true" : "false");
export const StringVal = (value: string): Term =>
	new Term(StringSort(), `"${value.replaceAll('"', '""')}"`);
export const BitVecVal = (value: number | bigint, width: number): Term => {
	const modulus = 1n << BigInt(width);
	const bits = ((BigInt(value) % modulus) + modulus) % modulus;
	return new Term(BitVecSort(width), `(_ bv${bits} ${width})`);
};

export function lift(value: Value, sort?: Sort): Term {
	if (value instanceof Term) {
		if (sort?.kind === "Real" && value.sort.kind === "Int")
			return ToReal(value);
		return value;
	}
	const decoded = decode(value);
	if (!decoded) throw new Error(`${value} is not an SMT value`);
	switch (decoded.kind) {
		case "term":
			return decoded.value;
		case "bool":
			return BoolVal(decoded.value);
		case "string":
			return StringVal(decoded.value);
		case "real":
			return RealVal(decoded.value);
		case "int":
			if (sort?.kind === "Real") return RealVal(decoded.value);
			if (sort?.kind === "BitVec")
				return BitVecVal(decoded.value, sort.width ?? 0);
			return IntVal(decoded.value);
	}
}

function isTerm(value: Operand | readonly Term[]): value is Term {
	return value instanceof Term;
}

function unify(values: readonly Value[]): Term[] {
	const terms = values.filter(isTerm);
	const real =
		terms.some((term) => term.sort.kind === "Real") ||
		values.some((value) => numberOf(value)?.kind === "real");
	const sort = real ? RealSort() : terms[0]?.sort;
	return values.map((value) => lift(value, sort));
}

function apply(op: string, terms: readonly Term[], sort: Sort): Term {
	return new Term(sort, `(${op} ${terms.map((term) => term.smt).join(" ")})`);
}

function flat(values: readonly (Value | readonly Value[])[]): Value[] {
	return values.flatMap((value) =>
		globalThis.Array.isArray(value) ? value : [value],
	);
}

function boolean(
	op: "and" | "or",
	values: readonly (Value | readonly Value[])[],
): Term {
	const terms = flat(values).map((value) => lift(value));
	if (terms.length === 0) return BoolVal(op === "and");
	if (terms.length === 1 && terms[0]) return terms[0];
	return apply(op, terms, BoolSort());
}

export const And = (...values: (Value | readonly Value[])[]): Term =>
	boolean("and", values);
export const Or = (...values: (Value | readonly Value[])[]): Term =>
	boolean("or", values);

export function Not(value: Value): Term {
	const term = lift(value);
	return term.sort.kind === "BitVec"
		? apply("bvnot", [term], term.sort)
		: apply("not", [term], BoolSort());
}

export const Implies = (premise: Value, conclusion: Value): Term =>
	apply("=>", [lift(premise), lift(conclusion)], BoolSort());

export const Xor = (left: Value, right: Value): Term =>
	apply("xor", [lift(left), lift(right)], BoolSort());

export function If(condition: Value, then: Value, otherwise: Value): Term {
	const [left, right] = unify([then, otherwise]);
	if (!left || !right) throw new Error("If needs two branches");
	return apply("ite", [lift(condition), left, right], left.sort);
}

function quantifier(
	kind: "forall" | "exists",
	bound: readonly Term[],
	body: Value,
): Term {
	const binders = bound
		.map((term) => `(${term.smt} ${term.sort.smt})`)
		.join(" ");
	return new Term(BoolSort(), `(${kind} (${binders}) ${lift(body).smt})`);
}

export const ForAll = (bound: Term | readonly Term[], body: Value): Term =>
	quantifier("forall", isTerm(bound) ? [bound] : bound, body);
export const Exists = (bound: Term | readonly Term[], body: Value): Term =>
	quantifier("exists", isTerm(bound) ? [bound] : bound, body);

export const ToReal = (value: Value): Term =>
	apply("to_real", [lift(value)], RealSort());
export const ToInt = (value: Value): Term =>
	apply("to_int", [lift(value)], IntSort());

export function Select(array: Term, index: Value): Term {
	if (!array.sort.domain || !array.sort.range)
		throw new Error(`${array} is not an array`);
	return apply(
		"select",
		[array, lift(index, array.sort.domain)],
		array.sort.range,
	);
}

export function Store(array: Term, index: Value, value: Value): Term {
	if (!array.sort.domain || !array.sort.range)
		throw new Error(`${array} is not an array`);
	return apply(
		"store",
		[array, lift(index, array.sort.domain), lift(value, array.sort.range)],
		array.sort,
	);
}

export function K(domain: Sort, value: Value): Term {
	const term = lift(value);
	const sort = ArraySort(domain, term.sort);
	return new Term(sort, `((as const ${sort.smt}) ${term.smt})`);
}

export const IsSubset = (left: Term, right: Term): Term =>
	apply("subset", [left, right], BoolSort());
export const SetIntersect = (left: Term, right: Term): Term =>
	apply("intersection", [left, right], left.sort);

export const Concat = (...values: Value[]): Term => {
	const terms = values.map((value) => lift(value, StringSort()));
	return terms.length === 1 && terms[0]
		? terms[0]
		: apply("str.++", terms, StringSort());
};
export const Length = (value: Value): Term =>
	apply("str.len", [lift(value, StringSort())], IntSort());
export const Contains = (haystack: Value, needle: Value): Term =>
	apply(
		"str.contains",
		[lift(haystack, StringSort()), lift(needle, StringSort())],
		BoolSort(),
	);
export const PrefixOf = (prefix: Value, whole: Value): Term =>
	apply(
		"str.prefixof",
		[lift(prefix, StringSort()), lift(whole, StringSort())],
		BoolSort(),
	);

export function LShR(value: Term, shift: Value): Term {
	return apply("bvlshr", [value, lift(shift, value.sort)], value.sort);
}

export const RNE = (): Term =>
	new Term({ kind: "RoundingMode", smt: "RoundingMode" }, "RNE");

export function FPVal(value: number | bigint, sort: Sort): Term {
	if (sort.kind !== "FloatingPoint")
		throw new Error("FPVal needs a floating-point sort");
	return new Term(sort, `((_ to_fp 11 53) RNE ${decimal(value)})`);
}
export const fpAdd = (mode: Term, left: Term, right: Term): Term =>
	apply("fp.add", [mode, left, right], left.sort);
export const fpEQ = (left: Term, right: Term): Term =>
	apply("fp.eq", [left, right], BoolSort());

type Numeric = number | bigint;

function exact(value: bigint): Numeric {
	return value >= BigInt(Number.MIN_SAFE_INTEGER) &&
		value <= BigInt(Number.MAX_SAFE_INTEGER)
		? Number(value)
		: value;
}

function numeric(
	left: NumberLiteral,
	right: NumberLiteral,
	ints: (a: bigint, b: bigint) => bigint,
	floats: (a: number, b: number) => number,
): Numeric {
	return left.kind === "int" && right.kind === "int"
		? exact(ints(left.value, right.value))
		: floats(Number(left.value), Number(right.value));
}

function numbers(
	left: Operand,
	right: Operand,
): [NumberLiteral, NumberLiteral] | undefined {
	const a = numberOf(left);
	const b = a && numberOf(right);
	return a && b ? [a, b] : undefined;
}

function arithmetic(op: "+" | "-" | "*", left: Value, right: Value): Term {
	const [a, b] = unify([left, right]);
	if (!a || !b) throw new Error("arithmetic needs two operands");
	if (a.sort.kind === "BitVec") {
		const name = { "+": "bvadd", "-": "bvsub", "*": "bvmul" }[op];
		return apply(name, [a, b], a.sort);
	}
	if (a.sort.kind === "String" && op === "+")
		return apply("str.++", [a, b], a.sort);
	return apply(op, [a, b], a.sort);
}

export function add<T>(left: readonly T[], right: readonly T[]): T[];
export function add(left: string, right: string): string;
export function add(left: Value, right: Value): Value;
export function add<T>(
	left: Value | readonly T[],
	right: Value | readonly T[],
): Value | T[] {
	if (isList(left) && isList(right)) return [...left, ...right];
	if (isList(left) || isList(right))
		throw new Error("add needs two lists or two values");
	const a = decode(left);
	const b = decode(right);
	if (a?.kind === "string" && b?.kind === "string") return a.value + b.value;
	const pair = numbers(left, right);
	if (pair)
		return numeric(
			...pair,
			(x, y) => x + y,
			(x, y) => x + y,
		);
	return arithmetic("+", left, right);
}

export function sub(left: Value, right: Value): Value {
	const pair = numbers(left, right);
	if (pair)
		return numeric(
			...pair,
			(a, b) => a - b,
			(a, b) => a - b,
		);
	return arithmetic("-", left, right);
}

export function mul(left: Value, right: Value): Value {
	const pair = numbers(left, right);
	if (pair)
		return numeric(
			...pair,
			(a, b) => a * b,
			(a, b) => a * b,
		);
	return arithmetic("*", left, right);
}

export function div(left: Value, right: Value): Value {
	const pair = numbers(left, right);
	if (pair) return Number(pair[0].value) / Number(pair[1].value);
	const [a, b] = unify([left, right]);
	if (!a || !b) throw new Error("division needs two operands");
	if (a.sort.kind === "BitVec") return apply("bvsdiv", [a, b], a.sort);
	return apply(a.sort.kind === "Int" ? "div" : "/", [a, b], a.sort);
}

export function mod(left: Value, right: Value): Value {
	const pair = numbers(left, right);
	if (pair)
		return numeric(
			...pair,
			(a, b) => ((a % b) + b) % b,
			(a, b) => ((a % b) + b) % b,
		);
	const [a, b] = unify([left, right]);
	if (!a || !b) throw new Error("modulo needs two operands");
	return apply(a.sort.kind === "BitVec" ? "bvsmod" : "mod", [a, b], a.sort);
}

export function neg(value: Value): Value {
	const number = numberOf(value);
	if (number)
		return number.kind === "int" ? exact(-number.value) : -number.value;
	const term = lift(value);
	return apply(term.sort.kind === "BitVec" ? "bvneg" : "-", [term], term.sort);
}

export function bxor(left: Term, right: Value): Term;
export function bxor(left: Value, right: Value): Value;
export function bxor(left: Value, right: Value): Value {
	const pair = numbers(left, right);
	if (pair) return exact(BigInt(pair[0].value) ^ BigInt(pair[1].value));
	const [a, b] = unify([left, right]);
	if (!a || !b) throw new Error("xor needs two operands");
	return a.sort.kind === "BitVec" ? apply("bvxor", [a, b], a.sort) : Xor(a, b);
}

export function bor(left: Value, right: Value): Value {
	const pair = numbers(left, right);
	if (pair) return exact(BigInt(pair[0].value) | BigInt(pair[1].value));
	const [a, b] = unify([left, right]);
	if (!a || !b) throw new Error("or needs two operands");
	return a.sort.kind === "BitVec" ? apply("bvor", [a, b], a.sort) : Or(a, b);
}

export function band(left: Value, right: Value): Value {
	const pair = numbers(left, right);
	if (pair) return exact(BigInt(pair[0].value) & BigInt(pair[1].value));
	const [a, b] = unify([left, right]);
	if (!a || !b) throw new Error("and needs two operands");
	return a.sort.kind === "BitVec" ? apply("bvand", [a, b], a.sort) : And(a, b);
}

function compare(op: "<" | "<=" | ">" | ">=", left: Value, right: Value): Term {
	const [a, b] = unify([left, right]);
	if (!a || !b) throw new Error("comparison needs two operands");
	if (a.sort.kind === "BitVec") {
		const name = { "<": "bvslt", "<=": "bvsle", ">": "bvsgt", ">=": "bvsge" }[
			op
		];
		return apply(name, [a, b], BoolSort());
	}
	return apply(op, [a, b], BoolSort());
}

export function eq(left: Term, right: Value): Term;
export function eq(left: Value, right: Term): Term;
export function eq(left: Operand, right: Operand): boolean | Term;
export function eq(left: Operand, right: Operand): boolean | Term {
	if (!isTerm(left) && !isTerm(right)) {
		const pair = numbers(left, right);
		if (pair)
			return (
				numeric(
					...pair,
					(a, b) => (a === b ? 1n : 0n),
					(a, b) => (a === b ? 1 : 0),
				) === 1
			);
		return left === right;
	}
	if (
		left === null ||
		left === undefined ||
		right === null ||
		right === undefined
	)
		return false;
	const [a, b] = unify([left, right]);
	if (!a || !b) throw new Error("equality needs two operands");
	return apply("=", [a, b], BoolSort());
}

export function ne(left: Term, right: Value): Term;
export function ne(left: Value, right: Term): Term;
export function ne(left: Operand, right: Operand): boolean | Term;
export function ne(left: Operand, right: Operand): boolean | Term {
	const equal = eq(left, right);
	return isTerm(equal) ? apply("not", [equal], BoolSort()) : !equal;
}

const ordered =
	(op: "<" | "<=" | ">" | ">=", test: (a: number, b: number) => boolean) =>
	(left: Value, right: Value): Term => {
		const pair = numbers(left, right);
		return pair
			? BoolVal(test(Number(pair[0].value), Number(pair[1].value)))
			: compare(op, left, right);
	};

export const lt = ordered("<", (a, b) => a < b);
export const le = ordered("<=", (a, b) => a <= b);
export const gt = ordered(">", (a, b) => a > b);
export const ge = ordered(">=", (a, b) => a >= b);

function balanced(text: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let start = -1;
	let quoted = false;
	for (let index = 0; index < text.length; index += 1) {
		const char = text[index];
		if (char === '"') quoted = !quoted;
		if (quoted) continue;
		if (char === "(") {
			if (depth === 0) start = index;
			depth += 1;
		} else if (char === ")") {
			depth -= 1;
			if (depth === 0) parts.push(text.slice(start, index + 1));
		}
	}
	return parts;
}

export class Model {
	constructor(readonly entries: readonly [string, string][]) {}

	toString(): string {
		return `[${this.entries.map(([name, value]) => `${name} = ${value}`).join(", ")}]`;
	}
}

function parseModel(text: string): Model {
	const body = text.trim().replace(/^\(/u, "").replace(/\)$/u, "");
	const entries: [string, string][] = [];
	for (const definition of balanced(body)) {
		const match =
			/^\(define-fun\s+(\S+)\s+\((.*?)\)\s+(\S+|\([^)]*\))\s+([\s\S]*)\)$/u.exec(
				definition,
			);
		if (match?.[1] && match[4] !== undefined && match[2] === "")
			entries.push([
				match[1].replace(/^\|(.*)\|$/u, "$1"),
				match[4].trim().replace(/\s+/gu, " "),
			]);
	}
	return new Model(entries);
}

export class Solver {
	private readonly assertions: string[] = [];
	private timeout?: number | undefined;

	add(...values: (Value | readonly Value[])[]): void {
		for (const value of flat(values)) this.assertions.push(lift(value).smt);
	}

	set(options: { timeout?: number }): void {
		this.timeout = options.timeout;
	}

	private script(): string {
		const run = state();
		const tokens = new Set(this.assertions.join(" ").split(/[\s()]+/u));
		const consts = [...run.consts]
			.filter(([id]) => tokens.has(id))
			.map(([, declaration]) => declaration);
		const strategy =
			this.timeout === undefined
				? "default"
				: `(try-for default ${this.timeout})`;
		return [
			...(run.open ? ["(pop 1)"] : []),
			"(push 1)",
			...run.sorts.values(),
			...consts,
			...this.assertions.map((assertion) => `(assert ${assertion})`),
			`(check-sat-using ${strategy})`,
		].join("\n");
	}

	async check(): Promise<CheckResult> {
		const run = state();
		const script = this.script();
		run.open = undefined;
		const answer = (await run.backend.run(script)).trim();
		run.open = this;
		if (answer !== "sat" && answer !== "unsat" && answer !== "unknown")
			throw new Error(`unexpected solver answer: ${answer}`);
		return answer;
	}

	private async reopen(): Promise<void> {
		if (state().open !== this) await this.check();
	}

	async model(): Promise<Model> {
		await this.reopen();
		return parseModel(await state().backend.run("(get-model)"));
	}

	async reasonUnknown(): Promise<string> {
		await this.reopen();
		const answer = await state().backend.run("(get-info :reason-unknown)");
		return /"([^"]*)"/u.exec(answer)?.[1] ?? answer.trim();
	}
}

export function at<T>(container: readonly T[], index: number): T;
export function at(container: string, index: number): string;
export function at<T>(container: Readonly<Record<string, T>>, index: string): T;
export function at(container: Term, index: Value): Term;
export function at<T>(
	container: Term | string | readonly T[] | Readonly<Record<string, T>>,
	index: Value,
): Term | string | T | undefined {
	if (container instanceof Term) return Select(container, index);
	if (isList(container)) return container[position(container.length, index)];
	if (isText(container)) return container[position(container.length, index)];
	return container[`${index}`];
}

function position(length: number, index: Value): number {
	const offset = Number(index);
	return offset < 0 ? length + offset : offset;
}

function isList<T, U>(value: U | readonly T[]): value is readonly T[] {
	return globalThis.Array.isArray(value);
}

function isText<T>(value: T): value is T & string {
	return Object(value) !== value && Object(value) instanceof globalThis.String;
}

function isNumber<T>(value: T): value is T & number {
	return Object(value) !== value && Object(value) instanceof globalThis.Number;
}

function isBig<T>(value: T): value is T & bigint {
	return Object(value) !== value && Object(value) instanceof globalThis.BigInt;
}

export function range(start: number, stop?: number, step = 1): number[] {
	const [from, to] = stop === undefined ? [0, start] : [start, stop];
	const values: number[] = [];
	for (let value = from; step > 0 ? value < to : value > to; value += step)
		values.push(value);
	return values;
}

export function pow(base: Value, exponent: Value): Value {
	const pair = numbers(base, exponent);
	if (pair)
		return numeric(
			...pair,
			(a, b) => a ** b,
			(a, b) => a ** b,
		);
	const [a, b] = unify([base, exponent]);
	if (!a || !b) throw new Error("power needs two operands");
	return apply("^", [a, b], a.sort);
}

export function floordiv(left: Numeric, right: Numeric): Numeric {
	const pair = numbers(left, right);
	if (!pair) throw new Error("floordiv needs two numbers");
	return numeric(
		...pair,
		(a, b) => (a - (((a % b) + b) % b)) / b,
		(a, b) => Math.floor(a / b),
	);
}

export function printError(...values: unknown[]): void {
	state().err.push(`${values.map((value) => `${value}`).join(" ")}\n`);
}
