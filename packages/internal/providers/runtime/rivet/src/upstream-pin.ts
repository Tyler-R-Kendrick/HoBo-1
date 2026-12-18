export const RIVETKIT_PIN = {
	packageName: "rivetkit",
	version: "3.1.3",
	license: "Apache-2.0",
	enginesNode: "^22.20.0 || >=24.5.0",
	integrity:
		"sha512-XLYpOMF+QnTo+htuHPIl84aRKAi7BB6PUCo4UO1mHiJKpKSyRnR24t/NOZDuf8uCPIaGqhEiX2/6Rd+DqZdswg==",
	checkedAt: "2026-12-13",
	source: "https://registry.npmjs.org/rivetkit/3.1.3",
} as const;

export const RIVET_ENGINE_PIN = {
	image: "rivetdev/engine",
	tag: "3.1.3",
	indexDigest:
		"sha256:b8c5a9baa498978777835076bd22121b9242995ccebc8cdac0cc10d7802a56a0",
	checkedAt: "2026-12-13",
	source: "https://hub.docker.com/v2/repositories/rivetdev/engine/tags/3.1.3",
} as const;

export function rivetEngineImageRef(): string {
	return `${RIVET_ENGINE_PIN.image}:${RIVET_ENGINE_PIN.tag}@${RIVET_ENGINE_PIN.indexDigest}`;
}
