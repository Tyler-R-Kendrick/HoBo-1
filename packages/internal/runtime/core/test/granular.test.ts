import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "vitest";
import {
	defineGrounding,
	description,
	generateDeclaredRegistrations,
	getTrainable,
	intent,
	PENDING_GROUNDINGS,
	resetTrainables,
	resolveDeclared,
	returns,
	scanDeclaredTrainables,
	trainable,
	training,
} from "../src/index.js";
import type { JsonValue } from "../src/json.js";

const TYPESCRIPT_LOADER = fileURLToPath(
	new URL("../../../../../scripts/lib/ts-loader.mts", import.meta.url),
);

afterEach(() => {
	resetTrainables();
});

interface DecoratorBag {
	readonly kind: string;
}

function decoratorContext<T>(bag: DecoratorBag): T {
	return bag as never;
}

test("stage-3: @intent/@returns + bare @trainable class compose and register", async () => {
	class Program {
		trainableMethod(name?: string): string {
			return name ? `Hello, ${name}!` : "Hello World!";
		}
	}
	const metadata: Record<PropertyKey, JsonValue> = {};
	const methodContext = decoratorContext<
		ClassMethodDecoratorContext<
			Program,
			(this: Program, input?: string) => string
		>
	>({
		kind: "method",
		name: "trainableMethod",
		metadata,
	});
	returns("Hello World! or Hello, <name>! when supplied")(
		Program.prototype.trainableMethod,
		methodContext,
	);
	intent("Produce a simple hello-world program")(
		Program.prototype.trainableMethod,
		methodContext,
	);
	trainable(
		Program,
		decoratorContext<ClassDecoratorContext>({
			kind: "class",
			name: "Program",
			metadata,
		}),
	);

	const record = getTrainable("Program.trainableMethod");
	assert.ok(record);
	assert.equal(record.fact.intent, "Produce a simple hello-world program");
	assert.equal(record.fact.contractRef, "decl://Program.trainableMethod");
	assert.equal(
		record.fact.output.returns?.description,
		"Hello World! or Hello, <name>! when supplied",
	);
	assert.deepEqual(record.fact.rubric, {});
	const run = resolveDeclared<string | undefined, string>(
		"Program.trainableMethod",
	);
	assert.equal(await run("Ada"), "Hello, Ada!");
});

test("stage-3 syntax: @intent decorates a class method under exactOptionalPropertyTypes", () => {
	const fixture = new URL("./fixtures/todo-api.ts", import.meta.url).href;
	const loaded = spawnSync(
		process.execPath,
		[
			"--import",
			TYPESCRIPT_LOADER,
			"--input-type=module",
			"--eval",
			`const { createIntent } = await import(${JSON.stringify(fixture)}); process.stdout.write(String(createIntent));`,
		],
		{ encoding: "utf8" },
	);

	assert.equal(loaded.stderr, "");
	assert.equal(loaded.stdout, "Create a todo from text");
});

test("stage-3: bare @trainable class with NO other decorators infers everything", async () => {
	class Greeter {
		greet(name?: string): string {
			return name ? `Hi ${name}` : "Hi";
		}
	}
	trainable(
		Greeter,
		decoratorContext<ClassDecoratorContext>({
			kind: "class",
			name: "Greeter",
			metadata: {},
		}),
	);

	const record = getTrainable("Greeter.greet");
	assert.ok(record);
	assert.match(record.fact.intent, /^Inferred: implement Greeter\.greet/);
	assert.equal(record.fact.contractRef, "decl://Greeter.greet");
	assert.equal(
		await resolveDeclared<string, string>("Greeter.greet")("Bo"),
		"Hi Bo",
	);
});

function pendingParam(method: string, name: ReturnType<typeof description>) {
	return {
		[PENDING_GROUNDINGS]: new Map([
			[method, { intent: "Greet", params: { name } }],
		]),
	};
}

interface Loop {
	self?: Loop;
}

test("a field's example reaches the options as given and is lowered to JSON at registration", () => {
	class Greeter {
		greet(name: string): string {
			return name;
		}
	}
	const example = { name: "Ada", greet: () => "hi" };
	trainable(
		Greeter,
		decoratorContext<ClassDecoratorContext>({
			kind: "class",
			name: "Greeter",
			metadata: pendingParam("greet", description("Who", example)),
		}),
	);
	const record = getTrainable("Greeter.greet");
	assert.ok(record);
	assert.equal(record.options.params?.name?.example, example);
	assert.equal(record.fact.params.name?.exampleJson, '{"name":"Ada"}');
});

test("a function example is dropped when lowered, as JSON.stringify drops it", () => {
	class Clock {
		now(zone: string): string {
			return zone;
		}
	}
	const example = () => "UTC";
	trainable(
		Clock,
		decoratorContext<ClassDecoratorContext>({
			kind: "class",
			name: "Clock",
			metadata: pendingParam("now", description("Who", example)),
		}),
	);
	const record = getTrainable("Clock.now");
	assert.ok(record);
	assert.equal(record.options.params?.name?.example, example);
	assert.equal(record.fact.params.name?.exampleJson, "");
});

test("a BigInt or circular example fails when the method registers, not when it is decorated", () => {
	const circular: Loop = {};
	circular.self = circular;
	for (const [label, example] of [
		["BigInt", 10n],
		["circular", circular],
	] as const) {
		class Counter {
			count(n: number): number {
				return n;
			}
		}
		const decorated = trainable(
			Counter.prototype.count,
			decoratorContext<
				ClassMethodDecoratorContext<
					Counter,
					(this: Counter, input: number) => number
				>
			>({
				kind: "method",
				name: "count",
				metadata: pendingParam("count", description("How many", example)),
			}),
		);
		assert.throws(
			() => decorated.call(new Counter(), 1),
			TypeError,
			`${label}: registration lowers the example`,
		);
		resetTrainables();
	}
});

test("description() doubles as a FieldDescription value for stage-3 params maps", () => {
	const field = description("Optional person to greet");
	assert.equal(field.description, "Optional person to greet");
	training(async (name?: string) => name ?? "world", {
		methodRef: "hello",
		intent: "Say hello.",
		contract: { input: { name: "string?" }, output: { greeting: "string" } },
		params: { name: field },
	});
	assert.equal(
		getTrainable("hello")?.fact.params.name?.description,
		"Optional person to greet",
	);
});

const AMBIENT = `
@trainable
export declare class Program {
  @intent("Produce a simple hello-world program")
  @returns("Hello World! or Hello, <name>! when supplied")
  trainableMethod(
    @description("Optional person to greet")
    name?: string,
  ): string;
}
`;

test("scanDeclaredTrainables parses the ambient @trainable declare class", () => {
	const [declared] = scanDeclaredTrainables(AMBIENT);
	assert.ok(declared);
	assert.equal(declared.className, "Program");
	assert.equal(declared.ambient, true);
	const [op] = declared.operations;
	assert.ok(op);
	assert.equal(op.methodRef, "Program.trainableMethod");
	assert.equal(op.intent, "Produce a simple hello-world program");
	assert.equal(op.inferredIntent, false);
	assert.equal(op.returns, "Hello World! or Hello, <name>! when supplied");
	assert.equal(op.contractRef, "decl://Program.trainableMethod");
	assert.equal(op.outputType, "string");
	assert.deepEqual(op.parameters, [
		{
			name: "name",
			optional: true,
			type: "string",
			description: "Optional person to greet",
		},
	]);
});

test("scan: every decorator optional — bare @trainable declare class still scans", () => {
	const [declared] = scanDeclaredTrainables(`
@trainable
export declare class Plain {
  greet(name?: string): string;
}
`);
	assert.ok(declared);
	const [op] = declared.operations;
	assert.ok(op);
	assert.equal(op.inferredIntent, true);
	assert.match(op.intent, /^Inferred: implement Plain\.greet/);
	assert.deepEqual(op.parameters, [
		{ name: "name", optional: true, type: "string" },
	]);
});

test("generateDeclaredRegistrations emits a grounded, runnable defineGrounding", async () => {
	const [declared] = scanDeclaredTrainables(AMBIENT);
	assert.ok(declared);
	const generated = generateDeclaredRegistrations(declared);
	assert.match(generated, /^\/\/ Generated by hobo codegen — do not edit\.$/mu);
	assert.match(
		generated,
		/^\/\/ Registrations for the ambient @trainable class Program$/mu,
	);
	assert.match(
		generateDeclaredRegistrations(declared, { file: "src/program.ts" }),
		/^\/\/ Registrations for the ambient @trainable class Program in src\/program\.ts$/mu,
	);
	assert.match(generated, /defineGrounding\(/);
	assert.match(generated, /"methodRef": "Program\.trainableMethod"/);

	const runtime = await import("../src/index.js");
	const imported = generated.match(
		/^import \{ ([^}]+) \} from "@hobo\/runtime-core";$/mu,
	);
	assert.ok(imported, "the stub imports from @hobo/runtime-core");
	for (const name of (imported[1] ?? "").split(",").map((n) => n.trim())) {
		assert.ok(
			Object.hasOwn(runtime, name),
			`@hobo/runtime-core exports ${name}`,
		);
	}

	const optionsJson = generated.slice(
		generated.indexOf("defineGrounding(") + "defineGrounding(".length,
		generated.lastIndexOf(");"),
	);
	const options = JSON.parse(optionsJson);
	const declaredFn = defineGrounding(options);
	assert.equal(declaredFn.methodRef, "Program.trainableMethod");
	assert.equal(
		getTrainable("Program.trainableMethod")?.fact.contractRef,
		"decl://Program.trainableMethod",
	);
});
