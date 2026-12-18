import { scanDeclaredTrainables as groundingScan } from "ts-autocode-grounding";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { mayHoldMarkedClass } from "../src/marker-prefilter.js";
import { slow } from "./support/slow.js";

describe("the marker prefilter", () => {
	const ambient = (decorator: string) =>
		`${decorator}\nexport declare class Esc {\n  run(): string;\n}\n`;

	it("passes every file grounding's scanner finds a marked class in, escaped spellings included", () => {
		for (const decorator of [
			"@trainable",
			"@component({ intent: 'x' })",
			"@ trainable",
			"@/* note */ trainable",
			"@\\u0074rainable",
			"@\\u{74}rainable",
			"@tr\\u0061inable",
			"@\\u0063omponent",
			"@\\u{0063}omponent()",
			"@\u200Btrainable",
			"@\u0085trainable",
			"@// note\rtrainable",
			"@// note\u2028trainable",
			"@// note\u2029trainable",
			"@\n<<<<<<< ours\ntrainable",
			"@\n||||||| base\n=======\n>>>>>>> theirs\ntrainable",
			"@\n=======\nx\n>>>>>>> theirs\ntrainable",
		]) {
			const source = ambient(decorator);
			expect(groundingScan(source).length, decorator).toBe(1);
			expect(mayHoldMarkedClass(source), decorator).toBe(true);
		}
	});

	it("takes what TypeScript's scanner takes for whitespace and a line terminator, and nothing else", () => {
		const mismatches: string[] = [];
		for (let code = 0; code <= 0xffff; code++) {
			if ((code >= 0xd800 && code <= 0xdfff) || code === 0x40) continue;
			const char = String.fromCharCode(code);
			if (
				mayHoldMarkedClass(ambient(`@${char}trainable`)) !==
				ts.isWhiteSpaceLike(code)
			)
				mismatches.push(`U+${code.toString(16)} after @`);
			if (
				mayHoldMarkedClass(ambient(`@// note${char}trainable`)) !==
				ts.isLineBreak(code)
			)
				mismatches.push(`U+${code.toString(16)} after a line comment`);
		}
		expect(mismatches).toEqual([]);
	});

	it(
		"reads a file in time linear in its length",
		() => {
			const cases: readonly (readonly [string, string])[] = [
				["conflict markers with no end", "@\n||||||| x\n".repeat(32_000)],
				["unterminated block comments", "@/*".repeat(125_000)],
				[
					"line comments on one line, then whitespace",
					`${"@//".repeat(62_500)}\n${" ".repeat(187_500)}x`,
				],
				[
					"line comments on one line, then one long escape",
					`${"@//".repeat(62_500)}\n\\u{${"0".repeat(187_500)}74}rainablex`,
				],
			];
			for (const [label, text] of cases) {
				const started = performance.now();
				expect(mayHoldMarkedClass(text), label).toBe(false);
				expect(performance.now() - started, label).toBeLessThan(2_000);
			}
		},
		slow(30_000),
	);

	it("skips a file that only names a marker without decorating with it", () => {
		for (const prefix of [
			"const component = 1;",
			"import { trainable } from '@hobo/runtime-core';",
			"@trainables",
			"@trainable_x",
			"@\\u0074rainableX",
			"@(trainable)",
			"@\n<<<<<<<ours\ntrainable",
			"@ <<<<<<< ours\ntrainable",
		]) {
			const source = ambient(prefix);
			expect(groundingScan(source).length, prefix).toBe(0);
			expect(mayHoldMarkedClass(source), prefix).toBe(false);
		}
	});
});
