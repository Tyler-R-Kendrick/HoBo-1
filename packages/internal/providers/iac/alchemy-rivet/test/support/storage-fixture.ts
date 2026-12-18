/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import * as Effect from "effect/Effect";
import { setup } from "rivetkit";
import type { RawAccess } from "rivetkit/db";
import { expect } from "vitest";
import type { createRivetBindleBucketMappers } from "../../src/rivet-bindle-bucket-mapper.js";
import type { createRivetBindleKvMappers } from "../../src/rivet-bindle-kv-mapper.js";
import type {
	RivetHttpKvApplication,
	RivetHttpKvApplicationOptions,
} from "../../src/rivet-kv-application.js";
import {
	createRivetAsyncKvActor,
	migrateRivetAsyncKv,
} from "../../src/rivet-kv-runtime.js";

const digest = (letter: string) => `sha256:${letter.repeat(64)}`;
export async function storageFixture<
	Application extends { readonly application: RivetHttpKvApplication },
>(
	create: (
		options: Omit<RivetHttpKvApplicationOptions, "application">,
		verify: () => boolean,
	) => Application,
) {
	const sqlite = new DatabaseSync(":memory:");
	const execute = async (query: string, ...args: SQLInputValue[]) =>
		sqlite.prepare(query).all(...args);
	const database = {
		execute,
		transaction: async <T>(run: (tx: RawAccess) => Promise<T>) => {
			sqlite.exec("BEGIN IMMEDIATE");
			try {
				const value = await run({ execute } as RawAccess);
				sqlite.exec("COMMIT");
				return value;
			} catch (error) {
				sqlite.exec("ROLLBACK");
				throw error;
			}
		},
	} as RawAccess;
	await migrateRivetAsyncKv(database);
	let allowed = true;
	let calls = 0;
	const storage = createRivetAsyncKvActor({
		actorName: "storage",
		semanticDigest: digest("d"),
		verifyIngress: ({ actorKey }) => actorKey[0] === "tenant-a",
		authorize: () => true,
	});

	const application = create(
		{
			actorName: "web",
			storage,
			transport: {
				actorName: "storage",
				actorId: "actor-1",
				actorKey: ["tenant-a"],
				semanticDigest: storage.semanticDigest,
				verifyTransport: () => allowed,
				fetch: async (path, init) => {
					calls++;
					return storage.handle(
						{ name: "storage", key: ["tenant-a"], db: database },
						new Request(`https://kv.test${path}`, init),
					);
				},
			},
			verifyScope: () => allowed,
			authorize: ({ actorKey }) => actorKey[0] === "tenant-a",
		},
		() => allowed,
	);
	const registry = setup({
		use: { web: application.application.http.actor, storage: storage.actor },
		noWelcome: true,
	});
	const source = {
		main: "/src/kv-app.ts",
		resourceName: "web",
		kind: "web" as const,
		actorName: "web",
		sourceDigest: digest("a"),
		sourceFence: {
			sourceDigest: digest("a"),
			environmentDigest: storage.semanticDigest,
			proofRef: "host:source",
			verify: () => allowed,
		},
		registry,
		binding: application.application.http,
		verifySource: () => allowed,
	};
	const mapperOptions = {
		application,
		source,
		poolDigest: digest("b"),
		isolationDigest: digest("c"),
		poolHost: {
			deployExternal: () => Effect.void,
			deployDockerfile: () => Effect.void,
			deployCrate: () => Effect.void,
		},
		verifyPool: () => allowed,
	};
	return {
		sqlite,
		storage,
		application,
		mapperOptions,
		calls: () => calls,
		revoke: () => {
			allowed = false;
		},
	};
}

type StorageMapper =
	| ReturnType<typeof createRivetBindleBucketMappers>["bucket"]
	| ReturnType<typeof createRivetBindleKvMappers>["kv"];

export function expectInvalidStoragePermissions(
	mapper: StorageMapper,
	kind: "bucket" | "kv",
	name: string,
	allow: [string, string],
) {
	const invalidAllow = [allow[0], "delete"];
	Object.defineProperty(invalidAllow, "every", { value: () => true });
	Object.defineProperty(invalidAllow, "includes", { value: () => true });
	const invalidInput = {
		bindleName: "shop",
		declaration: {
			kind,
			name,
			stableId: `${kind}:${name}`,
			declaredAllow: invalidAllow,
			dependsOn: [],
			annotations: [],
		},
		requirements: {},
		entrypoint: undefined,
		dependencyDeclarations: {},
	};
	expect(() => mapper.validate?.(invalidInput)).toThrow(
		"BINDLE_GRAPH_UNSUPPORTED",
	);
	expect(() =>
		mapper.build({
			...invalidInput,
			dependencies: {},
			bindingDependencies: {},
		}),
	).toThrow("BINDLE_GRAPH_UNSUPPORTED");
	let getterCalled = false;
	const getterAllow = [...allow];
	Object.defineProperty(getterAllow, "0", {
		enumerable: true,
		get() {
			getterCalled = true;
			return allow[0];
		},
	});
	expect(() =>
		mapper.validate?.({
			...invalidInput,
			declaration: {
				...invalidInput.declaration,
				declaredAllow: getterAllow,
			},
		}),
	).toThrow("BINDLE_GRAPH_UNSUPPORTED");
	expect(getterCalled).toBe(false);
	return invalidInput;
}
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */
