import { defineConfig } from "oxlint";
import { NOT_LINTED_GLOBS } from "./scripts/lib/lint-scope.mts";

export default defineConfig({
	ignorePatterns: [...NOT_LINTED_GLOBS],
	categories: { correctness: "off" },
	jsPlugins: [
		{ name: "anti-slop", specifier: "./tools/oxlint/anti-slop/index.ts" },
	],
	rules: {
		"eslint/no-constant-binary-expression": "error",
		"eslint/no-delete-var": "error",
		"eslint/no-empty-static-block": "error",
		"eslint/no-invalid-regexp": "error",
		"eslint/no-iterator": "error",
		"eslint/no-unassigned-vars": "error",
		"eslint/no-unused-expressions": "error",
		"oxc/bad-array-method-on-arguments": "error",
		"oxc/bad-char-at-comparison": "error",
		"oxc/bad-comparison-sequence": "error",
		"oxc/bad-match-all-arg": "error",
		"oxc/bad-min-max-func": "error",
		"oxc/bad-object-literal-comparison": "error",
		"oxc/bad-replace-all-arg": "error",
		"oxc/const-comparisons": "error",
		"oxc/double-comparisons": "error",
		"oxc/erasing-op": "error",
		"oxc/missing-throw": "error",
		"oxc/number-arg-out-of-range": "error",
		"oxc/only-used-in-recursion": "error",
		"oxc/uninvoked-array-callback": "error",
		"typescript/no-unnecessary-parameter-property-assignment": "error",
		"typescript/prefer-as-const": "error",
		"unicorn/no-empty-file": "error",
		"unicorn/no-new-array": "error",
		"unicorn/no-unnecessary-await": "error",
		"unicorn/prefer-string-starts-ends-with": "error",
		"anti-slop/no-chained-type-assertions": "error",
		"anti-slop/no-conditional-empty-object-spread": "error",
		"anti-slop/no-known-value-widening": "error",
		"anti-slop/no-module-mocking": "error",
		"anti-slop/no-object-parameters": "error",
		"anti-slop/no-reflect-apply": "error",
		"anti-slop/no-reflect-get": "error",
		"anti-slop/no-runtime-typeof": "error",
		"anti-slop/no-shape-in-symbol-names": "error",
		"anti-slop/no-unknown-parameters": "error",
		"anti-slop/no-unknown-returns": "error",
		"anti-slop/no-unknown-type-aliases": "error",
		"anti-slop/no-unsafe-dictionary-type": "error",
		"anti-slop/no-widen-then-assert": "error",
		"no-restricted-imports": [
			"error",
			{
				paths: [
					{
						name: "node:sqlite",
						message:
							"Open SQLite through openSqlite from @hobo/core/sqlite; only the @hobo/data-node-sqlite plugin binds node:sqlite.",
					},
				],
			},
		],
	},
	overrides: [
		{
			files: [
				"packages/internal/providers/data/node-sqlite/src/**",
				"**/test/**",
				"**/tests/**",
				"**/contracts/**",
				"**/*.test.ts",
				"**/*.test.mts",
				"scripts/**",
			],
			rules: {
				"no-restricted-imports": "off",
			},
		},
		{
			files: [
				"packages/internal/*/*/src/domain/**/*.ts",
				"packages/internal/*/*/src/host/**/*.ts",
				"packages/internal/providers/*/*/src/domain/**/*.ts",
				"packages/internal/providers/*/*/src/host/**/*.ts",
				"apps/*/src/domain/**/*.ts",
				"apps/*/src/host/**/*.ts",
				"packages/internal/ci/core/src/cluster/**/*.ts",
				"packages/internal/providers/iac/alchemy/src/**/*.ts",
			],
			jsPlugins: [
				{
					name: "anti-slop-effect",
					specifier: "./tools/oxlint/anti-slop/effect/index.ts",
				},
			],
			rules: {
				"anti-slop-effect/no-service-constructor-imports": "error",
			},
		},
	],
});
