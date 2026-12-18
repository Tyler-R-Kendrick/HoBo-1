import { describe, expect, it } from "vitest";
import { classifyPackage, validateBoundaryImports } from "../src/boundaries.js";

const PACKAGE_DIRECTORY_TIERS: readonly (readonly [
	dir: string,
	tier: string,
])[] = [
	["packages/internal/providers/secrets/1password", "adapter:2"],
	["packages/internal/providers/identity/better-auth", "adapter:2"],
	["packages/internal/providers/secrets/bitwarden", "adapter:2"],
	["packages/internal/providers/data/drizzle", "adapter:2"],
	["packages/internal/providers/bindles/hono", "adapter:2"],
	["packages/internal/providers/secrets/infisical", "adapter:2"],
	["packages/internal/providers/secrets/openbao", "adapter:2"],
	["packages/internal/providers/secrets/opensesame", "adapter:2"],
	["tools/agent-skills", "tooling:5"],
	["packages/internal/identity/auth-adapter-contract", "contract:1"],
	["packages/internal/identity/auth-md", "package:3"],
	["packages/internal/economics/backend-routing", "contract:1"],
	["packages/internal/manifest/bindings", "contract:1"],
	["packages/internal/core/bindles", "package:3"],
	["packages/internal/economics/broker", "package:3"],
	["packages/internal/core/camps", "package:3"],
	["packages/internal/manifest/matrix", "package:3"],
	["packages/internal/manifest/profiles", "contract:1"],
	["packages/internal/cd/core", "package:3"],
	["packages/internal/providers/cd/argocd", "package:3"],
	["packages/internal/providers/cd/gitops", "package:3"],
	["packages/internal/providers/cd/kube-fleet", "package:3"],
	["packages/internal/providers/cd/vercel", "package:3"],
	["packages/internal/ci/core", "package:3"],
	["packages/internal/providers/ci/ado", "package:3"],
	["packages/internal/ci/agent", "package:3"],
	["packages/internal/providers/ci/cf", "package:3"],
	["packages/internal/providers/ci/dagger", "package:3"],
	["packages/internal/providers/ci/gh-actions", "package:3"],
	["tools/ci-guard", "tooling:5"],
	["apps/relay", "package:3"],
	["packages/internal/core/claims", "contract:1"],
	["packages/internal/core/commands", "package:3"],
	["packages/internal/core/control-plane", "package:3"],
	["packages/internal/providers/cloud/defaults", "package:3"],
	["packages/internal/runtime/componentize", "package:3"],
	["packages/internal/testing/conformance", "package:3"],
	["packages/internal/ui/connect", "package:3"],
	["packages/internal/providers/runtime/connectivity", "package:3"],
	["packages/internal/providers/agents/acp", "adapter:2"],
	["packages/internal/providers/agents/firecrawl", "adapter:2"],
	["packages/internal/providers/agents/claude", "adapter:2"],
	["packages/internal/providers/agents/codex", "adapter:2"],
	["packages/internal/providers/agents/copilot", "adapter:2"],
	["packages/internal/providers/agents/cursor", "adapter:2"],
	["packages/internal/providers/agents/gemini", "adapter:2"],
	["packages/internal/providers/agents/grok", "adapter:2"],
	["packages/internal/providers/agents/swe-shared", "adapter:2"],
	["packages/internal/testing/contract-harness", "package:0"],
	["packages/internal/core/contracts", "package:3"],
	["packages/internal/ui/control-api", "package:3"],
	["packages/internal/ui/widgets", "package:3"],
	["apps/claude-app", "package:3"],
	["packages/internal/providers/bindles/convex", "package:3"],
	["packages/internal/core/kernel", "core:0"],
	["packages/internal/data/cqrs", "package:3"],
	["packages/internal/data/core", "contract:1"],
	["packages/internal/data/mongodb", "contract:1"],
	["packages/internal/data/postgres", "contract:1"],
	["packages/internal/data/sqlite", "contract:1"],
	["packages/internal/economics/dispatcher", "package:3"],
	["packages/internal/training/evals", "package:3"],
	["packages/internal/data/events", "package:3"],
	["packages/internal/providers/iac/alchemy-rivet", "package:3"],
	["packages/internal/fleet/core", "contract:1"],
	["packages/internal/fleet/agent", "package:3"],
	["packages/internal/fleet/authority", "package:3"],
	["packages/internal/fleet/nats", "package:3"],
	["packages/internal/fleet/p2p", "package:3"],
	["tools/fuzz", "tooling:5"],
	["apps/cli", "package:3"],
	["apps/cd", "package:3"],
	["apps/ci", "package:3"],
	["packages/internal/providers/iac/alchemy", "adapter:2"],
	["packages/internal/providers/iac/crossplane", "adapter:2"],
	["packages/internal/providers/iac/pulumi", "adapter:2"],
	["packages/internal/providers/iac/terraform", "adapter:2"],
	["packages/internal/identity/core", "package:3"],
	["packages/internal/core/junctions", "package:3"],
	["packages/internal/data/kv", "contract:1"],
	["packages/internal/core/management", "package:3"],
	["packages/internal/manifest/capability", "contract:1"],
	["packages/internal/manifest/declaration", "contract:1"],
	["packages/internal/manifest/plan", "contract:1"],
	["packages/internal/manifest/request", "contract:1"],
	["tools/manifest-round-trip", "tooling:5"],
	["apps/mcp", "package:3"],
	["packages/internal/providers/packs/better-auth", "adapter:2"],
	["packages/internal/providers/packs/framework", "adapter:2"],
	["packages/internal/providers/packs/postgres-oci", "adapter:2"],
	["packages/internal/providers/packs/valkey-oci", "adapter:2"],
	["packages/internal/core/patterns", "package:3"],
	["packages/internal/core/policy", "package:3"],
	["packages/internal/economics/pricing", "package:3"],
	["packages/internal/manifest/provider", "package:3"],
	["packages/internal/core/redaction", "contract:1"],
	["packages/internal/providers/runners/agent37", "adapter:2"],
	["packages/internal/providers/training/agentv", "adapter:2"],
	["packages/internal/providers/cloud/aws", "adapter:2"],
	["packages/internal/providers/training/ax", "adapter:2"],
	["packages/internal/providers/cloud/azure", "adapter:2"],
	["packages/internal/providers/cloud/browser-wasm", "adapter:2"],
	["packages/internal/providers/policy/cedar", "adapter:2"],
	["packages/internal/providers/cloud/cloudflare", "adapter:2"],
	["packages/internal/providers/cloud/config", "adapter:2"],
	["packages/internal/providers/data/convex", "adapter:2"],
	["packages/internal/providers/cloud/digitalocean", "adapter:2"],
	["packages/internal/providers/cloud/flux", "adapter:2"],
	["packages/internal/providers/cloud/gcp", "adapter:2"],
	["packages/internal/providers/cloud/github", "adapter:2"],
	["packages/internal/providers/cloud/hetzner", "adapter:2"],
	["packages/internal/providers/cloud/hostinger", "adapter:2"],
	["packages/internal/providers/cloud/kafka", "adapter:2"],
	["packages/internal/providers/cloud/kubernetes", "adapter:2"],
	["packages/internal/providers/cloud/lakebed", "adapter:2"],
	["packages/internal/providers/cloud/local", "adapter:2"],
	["packages/internal/providers/data/neon", "adapter:2"],
	["packages/internal/providers/cloud/netlify", "adapter:2"],
	["packages/internal/providers/cloud/npm", "adapter:2"],
	["packages/internal/providers/cloud/oci-registry", "adapter:2"],
	["packages/internal/providers/policy/opa", "adapter:2"],
	["packages/internal/providers/data/prisma-postgres", "adapter:2"],
	["packages/internal/providers/cloud/railway", "adapter:2"],
	["packages/internal/providers/cloud/ttl-sh", "adapter:2"],
	["packages/internal/providers/data/turso", "adapter:2"],
	["packages/internal/providers/data/upstash", "adapter:2"],
	["packages/internal/providers/cloud/vercel", "adapter:2"],
	["packages/internal/providers/data/vercel-blob", "adapter:2"],
	["packages/internal/providers/cloud/webernetes", "adapter:2"],
	["packages/internal/providers/runners/blacksmith", "adapter:2"],
	["packages/internal/providers/runners/depot", "adapter:2"],
	["packages/internal/providers/runners/github", "adapter:2"],
	["packages/internal/providers/data/object-r2", "contract:1"],
	["packages/internal/manifest/recipes", "package:3"],
	["tools/redaction-test-harness", "tooling:5"],
	["packages/internal/core/registry", "package:3"],
	["packages/internal/observability/replay", "package:3"],
	["packages/internal/cd/resolver-components", "package:3"],
	["packages/internal/runtime/core", "package:3"],
	["packages/internal/runtime/browser", "adapter:2"],
	["packages/internal/providers/runtime/celld", "adapter:2"],
	["packages/internal/runtime/cloud-native", "adapter:2"],
	["packages/internal/providers/runtime/dapr", "adapter:2"],
	["packages/internal/runtime/local", "adapter:2"],
	["packages/internal/runtime/oci", "adapter:2"],
	["packages/internal/providers/runtime/rivet", "adapter:2"],
	["packages/internal/runtime/wasm", "adapter:2"],
	["tools/schema-tools", "tooling:5"],
	["packages/internal/core/sdk", "package:3"],
	["packages/internal/identity/secret-store-claim", "package:3"],
	["tools/stage-gate", "tooling:5"],
	["packages/internal/core/stations", "package:3"],
	["packages/internal/observability/status-page", "package:3"],
	["packages/internal/data/eventstore-postgres", "package:3"],
	["packages/internal/data/eventstore-sqlite", "package:3"],
	["packages/internal/testing/core", "package:3"],
	["packages/internal/core/trails", "package:3"],
	["packages/internal/training/core", "package:3"],
	["packages/internal/training/pipeline", "package:3"],
	["packages/internal/manifest/trust", "contract:1"],
	["packages/internal/providers/bindles/wasp", "package:3"],
	["packages/internal/runtime/wit", "contract:1"],
	["packages/internal/core/yards", "package:3"],
];

describe("package directory tier parity", () => {
	it.each(PACKAGE_DIRECTORY_TIERS)(
		"preserves the %s layer %s after moving internal workspaces",
		(dir, tier) => {
			const { kind, layer } = classifyPackage(dir);
			expect(`${kind}:${layer}`).toBe(tier);
		},
	);
});

describe("apps and tools", () => {
	it("places an app on the same layer as the composition roots it replaces", () => {
		expect(classifyPackage("apps/cli")).toEqual({ kind: "package", layer: 3 });
		expect(classifyPackage("apps/cli/src").kind).toBe("unknown");
	});

	it("classifies a tools/<name> package as tooling", () => {
		expect(classifyPackage("tools/schema-tools")).toEqual({
			kind: "tooling",
			layer: 5,
		});
		expect(classifyPackage("tools/schema-tools/src").kind).toBe("unknown");
	});

	it("admits tooling only as a devDependency target", () => {
		const dev = validateBoundaryImports([
			{ from: "packages/internal/core/kernel", to: "tools/fuzz", dev: true },
			{
				from: "packages/internal/providers/cloud/aws",
				to: "tools/fuzz",
				dev: true,
			},
			{
				from: "packages/internal/core/commands",
				to: "tools/schema-tools",
				dev: true,
			},
			{ from: "apps/cli", to: "tools/stage-gate", dev: true },
		]);
		expect(dev.errors).toEqual([]);

		const runtime = validateBoundaryImports([
			{ from: "packages/internal/core/commands", to: "tools/schema-tools" },
			{ from: "tools/fuzz", to: "tools/schema-tools" },
		]);
		expect(runtime.errors).toEqual([
			"tooling may be only a devDependency target: packages/internal/core/commands -> tools/schema-tools",
			"tooling may be only a devDependency target: tools/fuzz -> tools/schema-tools",
		]);
		expect(runtime.violations.map((violation) => violation.rule)).toEqual([
			"outward-dependency",
			"outward-dependency",
		]);
	});

	it("lets tooling and apps depend inward at runtime", () => {
		const issues = validateBoundaryImports([
			{ from: "tools/schema-tools", to: "packages/internal/core/kernel" },
			{
				from: "tools/stage-gate",
				to: "packages/internal/runtime/componentize",
			},
			{ from: "apps/cli", to: "packages/internal/core/commands" },
			{ from: "apps/cli", to: "packages/internal/providers/cloud/cloudflare" },
		]);
		expect(issues.errors).toEqual([]);
	});
});
