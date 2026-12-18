import { Schedule } from "@alchemy.run/aws/Scheduler";
import { Queue } from "@alchemy.run/aws/SQS";
import {
	describeAlchemyPrimitiveSupport,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { cadence } from "../../../../core/bindles/src/cadence.js";
import { awsBindleMappers } from "../src/aws.js";
import { awsStaticScheduleMappers } from "../src/aws-schedule.js";

const requirements = {
	assessRequirements: () => ({ status: "supported" as const }),
};
const roleArn = "arn:aws:iam::123456789012:role/scheduler-send";
const stack = {
	name: "Shop",
	stage: "test",
	resources: {},
	bindings: {},
	actions: {},
};

describe("static AWS queue schedules", () => {
	it("reports static schedule support as partial", () => {
		const mappers = awsStaticScheduleMappers(awsBindleMappers(), {});
		const [support] = describeAlchemyPrimitiveSupport(
			[{ factory: "schedule", allowVerbs: [] }],
			mappers,
		);
		expect(support).toMatchObject({
			status: "partial",
			resourceTypes: [Schedule.Type],
			bindsEntrypoint: false,
		});
		expect(support?.limitations[0]).toContain("dynamic scheduler port");
	});
	it("maps a cadence and its declared queue to Alchemy Scheduler and SQS", async () => {
		const app = bindle("shop", (b) => {
			const queue = b.queue();
			return {
				queue,
				tick: b.schedule().dependsOn(queue).with(cadence("*/15 * * * *")),
			};
		});
		const mappers = awsStaticScheduleMappers(awsBindleMappers(), {
			tick: { roleArn, input: '{"kind":"repair"}' },
		});
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(app, mappers, requirements).pipe(
				Effect.provideService(StackContext, stack),
			) as Effect.Effect<import("@hobo/iac-alchemy").AlchemyBindleMapping>,
		);
		expect(mapped.primary.queue?.Type).toBe(Queue.Type);
		expect(mapped.primary.tick?.Type).toBe(Schedule.Type);
		expect(mapped.resources.map((resource) => resource.Type).sort()).toEqual(
			[Queue.Type, Schedule.Type].sort(),
		);
		expect(mapped.primary.tick?.Props).toMatchObject({
			scheduleExpression: "cron(*/15 * * * ? *)",
			scheduleExpressionTimezone: "UTC",
			flexibleTimeWindow: { Mode: "OFF" },
			target: { RoleArn: roleArn, Input: '{"kind":"repair"}' },
		});
	});

	it.each([
		["0 3 1 * *", "cron(0 3 1 * ? *)"],
		["0 3 */1 * *", "cron(0 3 */1 * ? *)"],
		["0 3 */2 * *", "cron(0 3 */2 * ? *)"],
		["0 3 */31 * *", "cron(0 3 */31 * ? *)"],
		["30 12 29 2 *", "cron(30 12 29 2 ? *)"],
		["0 4 * * 0", "cron(0 4 ? * SUN *)"],
		["0 4 * * 1", "cron(0 4 ? * MON *)"],
		["0 4 * * 2", "cron(0 4 ? * TUE *)"],
		["0 4 * * 3", "cron(0 4 ? * WED *)"],
		["0 4 * * 4", "cron(0 4 ? * THU *)"],
		["0 4 * * 5", "cron(0 4 ? * FRI *)"],
		["0 4 * * 6", "cron(0 4 ? * SAT *)"],
		["0 4 * * MON", "cron(0 4 ? * MON *)"],
		["0 4 * * MON-FRI", "cron(0 4 ? * MON-FRI *)"],
		["0 4 * * */1", "cron(0 4 ? * SUN,MON,TUE,WED,THU,FRI,SAT *)"],
		["0 4 * * */2", "cron(0 4 ? * SUN,TUE,THU,SAT *)"],
		["0 4 * * */3", "cron(0 4 ? * SUN,WED,SAT *)"],
		["0 4 * * */4", "cron(0 4 ? * SUN,THU *)"],
		["0 4 * * */5", "cron(0 4 ? * SUN,FRI *)"],
		["0 4 * * */6", "cron(0 4 ? * SUN,SAT *)"],
		["0 4 * * */7", "cron(0 4 ? * SUN *)"],
	])("maps calendar cadence %s to %s", async (expression, expected) => {
		const app = bindle("shop", (b) => {
			const queue = b.queue();
			return {
				queue,
				tick: b.schedule().dependsOn(queue).with(cadence(expression)),
			};
		});
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(
				app,
				awsStaticScheduleMappers(awsBindleMappers(), {
					tick: { roleArn, input: "tick" },
				}),
				requirements,
			).pipe(
				Effect.provideService(StackContext, {
					...stack,
					resources: {},
					bindings: {},
					actions: {},
				}),
			) as Effect.Effect<import("@hobo/iac-alchemy").AlchemyBindleMapping>,
		);
		expect(mapped.primary.tick?.Props).toMatchObject({
			scheduleExpression: expected,
			scheduleExpressionTimezone: "UTC",
		});
	});

	it.each(
		Array.from({ length: 7 }, (_, first) =>
			Array.from(
				{ length: 7 - first },
				(_, offset) => [first, first + offset] as const,
			),
		).flat(),
	)("maps weekday range %i–%i", async (first, last) => {
		const names = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
		const app = bindle("shop", (b) => {
			const queue = b.queue();
			return {
				queue,
				tick: b
					.schedule()
					.dependsOn(queue)
					.with(cadence(`0 0 * * ${first}-${last}`)),
			};
		});
		const mapping = await Effect.runPromise(
			mapBindleToAlchemy(
				app,
				awsStaticScheduleMappers(awsBindleMappers(), {
					tick: { roleArn, input: "tick" },
				}),
				requirements,
			).pipe(
				Effect.provideService(StackContext, {
					...stack,
					resources: {},
					bindings: {},
					actions: {},
				}),
			) as Effect.Effect<import("@hobo/iac-alchemy").AlchemyBindleMapping>,
		);
		const weekday =
			first === last ? names[first] : `${names[first]}-${names[last]}`;
		expect(mapping.primary.tick?.Props).toMatchObject({
			scheduleExpression: `cron(0 0 ? * ${weekday} *)`,
		});
	});

	it("maps exactly the possible numeric month and day pairs", async () => {
		const maxDayByMonth = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
		for (let month = 1; month <= 12; month++) {
			for (let day = 1; day <= 31; day++) {
				const app = bindle("shop", (b) => {
					const queue = b.queue();
					return {
						queue,
						tick: b
							.schedule()
							.dependsOn(queue)
							.with(cadence(`0 0 ${day} ${month} *`)),
					};
				});
				const build = () =>
					mapBindleToAlchemy(
						app,
						awsStaticScheduleMappers(awsBindleMappers(), {
							tick: { roleArn, input: "tick" },
						}),
						requirements,
					);
				if (day > (maxDayByMonth[month - 1] ?? 0)) {
					expect(build).toThrow("PRIMITIVE_UNSUPPORTED");
					continue;
				}
				const mapping = await Effect.runPromise(
					build().pipe(
						Effect.provideService(StackContext, {
							...stack,
							resources: {},
							bindings: {},
							actions: {},
						}),
					) as Effect.Effect<import("@hobo/iac-alchemy").AlchemyBindleMapping>,
				);
				expect(mapping.primary.tick?.Props).toMatchObject({
					scheduleExpression: `cron(0 0 ${day} ${month} ? *)`,
				});
			}
		}
	});

	it.each(Array.from({ length: 31 }, (_, index) => index + 1))(
		"maps a day-of-month step of %i",
		async (step) => {
			const app = bindle("shop", (b) => {
				const queue = b.queue();
				return {
					queue,
					tick: b
						.schedule()
						.dependsOn(queue)
						.with(cadence(`0 0 */${step} * *`)),
				};
			});
			const mapping = await Effect.runPromise(
				mapBindleToAlchemy(
					app,
					awsStaticScheduleMappers(awsBindleMappers(), {
						tick: { roleArn, input: "tick" },
					}),
					requirements,
				).pipe(
					Effect.provideService(StackContext, {
						...stack,
						resources: {},
						bindings: {},
						actions: {},
					}),
				) as Effect.Effect<import("@hobo/iac-alchemy").AlchemyBindleMapping>,
			);
			expect(mapping.primary.tick?.Props).toMatchObject({
				scheduleExpression: `cron(0 0 */${step} * ? *)`,
			});
		},
	);

	it.each([
		"* * 1 * MON",
		"* * 0 * *",
		"* * 32 * *",
		"* * */0 * *",
		"* * */32 * *",
		"* * */2 * MON",
		"* * 30 2 *",
		"* * 31 4 *",
		"* * * * 7",
		"* * * * 0-7",
		"* * * * 5-1",
		"* * * * FRI-MON",
		"* * * * */0",
		"* * * * */8",
		"* * 1 * MON-FRI",
		"* * 1 * */2",
		"* * * * MONDAY",
		"60 * * * *",
		"*/0 * * * *",
	])(
		"rejects an unsupported cadence before registering resources: %s",
		(expression) => {
			const app = bindle("shop", (b) => {
				const queue = b.queue();
				return {
					queue,
					tick: b.schedule().dependsOn(queue).with(cadence(expression)),
				};
			});
			expect(() =>
				mapBindleToAlchemy(
					app,
					awsStaticScheduleMappers(awsBindleMappers(), {
						tick: { roleArn, input: "tick" },
					}),
					requirements,
				),
			).toThrow("PRIMITIVE_UNSUPPORTED");
		},
	);

	it("rejects missing schedule options and invalid role identifiers", () => {
		const app = bindle("shop", (b) => {
			const queue = b.queue();
			return {
				queue,
				tick: b.schedule().dependsOn(queue).with(cadence("* * * * *")),
			};
		});
		expect(() =>
			mapBindleToAlchemy(
				app,
				awsStaticScheduleMappers(awsBindleMappers(), {}),
				requirements,
			),
		).toThrow("PRIMITIVE_UNSUPPORTED");
		expect(() =>
			awsStaticScheduleMappers(awsBindleMappers(), {
				tick: { roleArn: "not-an-arn", input: "tick" },
			}),
		).toThrow();
	});

	it("rejects options for absent schedules and a non-queue target", () => {
		const app = bindle("shop", (b) => {
			const storage = b.kv();
			return {
				storage,
				tick: b.schedule().dependsOn(storage).with(cadence("* * * * *")),
			};
		});
		expect(() =>
			mapBindleToAlchemy(
				app,
				awsStaticScheduleMappers(awsBindleMappers(), {
					tick: { roleArn, input: "tick" },
				}),
				requirements,
			),
		).toThrow("PRIMITIVE_UNSUPPORTED");
		expect(() =>
			mapBindleToAlchemy(
				app,
				awsStaticScheduleMappers(awsBindleMappers(), {
					tick: { roleArn, input: "tick" },
					other: { roleArn, input: "tick" },
				}),
				requirements,
			),
		).toThrow("PRIMITIVE_UNSUPPORTED");
	});

	it.each([
		"",
		"\u0000",
		"\u0008",
		"\u000b",
		"\u000c",
		"\u000e",
		"\u001f",
		"\ud800",
		"\udbff",
		"\udc00",
		"\udfff",
		"a\ud800",
		"\ud800a",
		"\udc00\ud800",
		"￾",
		"￿",
		"<aws.scheduler.scheduled-time>",
		"a".repeat(65_537),
	])("rejects invalid queue message bodies", (input) => {
		expect(() =>
			awsStaticScheduleMappers(awsBindleMappers(), {
				tick: { roleArn, input },
			}),
		).toThrow();
	});

	it("accepts a well-formed supplementary Unicode character in a queue message", () => {
		expect(() =>
			awsStaticScheduleMappers(awsBindleMappers(), {
				tick: { roleArn, input: '{"kind":"repair 🔧"}' },
			}),
		).not.toThrow();
	});

	it.each(["\t\n\r", " ~\u007f", " �", "𐀀", "􏿿", "tick 😀"])(
		"accepts well-formed queue message bodies",
		(input) => {
			expect(() =>
				awsStaticScheduleMappers(awsBindleMappers(), {
					tick: { roleArn, input },
				}),
			).not.toThrow();
		},
	);

	it("rejects accessor-backed configuration without invoking it", () => {
		let reads = 0;
		const settings = Object.defineProperty({}, "tick", {
			enumerable: true,
			get() {
				reads++;
				return { roleArn, input: "tick" };
			},
		});
		expect(() =>
			awsStaticScheduleMappers(awsBindleMappers(), settings),
		).toThrow();
		expect(reads).toBe(0);
	});

	it("rejects accessor-backed mapper sets without invoking them", () => {
		let reads = 0;
		const base = { ...awsBindleMappers() };
		Object.defineProperty(base, "queue", {
			enumerable: true,
			get() {
				reads++;
				throw new Error("unexpected mapper getter");
			},
		});
		expect(() => awsStaticScheduleMappers(base, {})).toThrow(
			"PRIMITIVE_UNSUPPORTED",
		);
		expect(reads).toBe(0);
	});

	it("does not let later regular-expression mutation bypass role validation", () => {
		const base = awsBindleMappers();
		const original = RegExp.prototype.exec;
		const first: [string] = ["forged"];
		const forged: RegExpExecArray = Object.assign(first, {
			index: 0,
			input: "invalid",
		});
		let acceptedInvalidRole = false;
		try {
			RegExp.prototype.exec = () => forged;
			try {
				awsStaticScheduleMappers(base, {
					tick: { roleArn: "invalid", input: "tick" },
				});
				acceptedInvalidRole = true;
			} catch {}
		} finally {
			RegExp.prototype.exec = original;
		}
		expect(acceptedInvalidRole).toBe(false);
	});
});
