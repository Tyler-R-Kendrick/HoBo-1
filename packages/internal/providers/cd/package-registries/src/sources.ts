import { ArtifactKind, type RegistrySources } from "@hobo/cd-core";
import { ociKey, purlKey } from "@hobo/cd-core/sources";
import type { NpmContent } from "./npm.js";

export type { NpmContent } from "./npm.js";

import {
	createPackageRegistryDriver,
	packagePurl,
	parsePackageLocator,
} from "./packages.js";

export {
	createPackageRegistryDriver,
	packagePurl,
	parsePackageLocator,
} from "./packages.js";

const PACKAGE_ECOSYSTEMS: Readonly<Record<string, string>> = Object.freeze({
	npm: "npm",
	nuget: "nuget",
	pypi: "pypi",
	maven: "maven",
	cargo: "cargo",
	gem: "rubygems",
});
const GIT_HOSTS: ReadonlySet<string> = new Set([
	"github",
	"gitlab",
	"bitbucket",
]);

export const registrySources: RegistrySources = {
	purlKey: registryPurlKey,
	createPackageDriver: createPackageRegistryDriver,
	validatePackage(subscription) {
		const result = parsePackageLocator(subscription);
		return result.ok ? [] : result.reasons;
	},
	packageKey(subscription) {
		const result = parsePackageLocator(subscription);
		if (!result.ok) return undefined;
		return registryPurlKey(
			packagePurl(result.value.ecosystem, result.value.name, "0"),
		);
	},
	classifyPurl(type) {
		if (type === "docker")
			return { kind: ArtifactKind.OCI_IMAGE, ecosystem: "oci" };
		if (GIT_HOSTS.has(type))
			return { kind: ArtifactKind.SOURCE_TREE, ecosystem: "git" };
		const ecosystem = Object.hasOwn(PACKAGE_ECOSYSTEMS, type)
			? PACKAGE_ECOSYSTEMS[type]
			: undefined;
		return ecosystem ? { kind: ArtifactKind.PACKAGE, ecosystem } : undefined;
	},
	normalizeOci(host, repository) {
		if (host !== "docker.io" && host !== "index.docker.io")
			return { host, repository };
		return {
			host: "registry-1.docker.io",
			repository: repository.includes("/")
				? repository
				: `library/${repository}`,
		};
	},
};

export function createRegistrySources(npmContent: NpmContent): RegistrySources {
	return {
		...registrySources,
		createPackageDriver: (deps) =>
			createPackageRegistryDriver({ ...deps, npmContent }),
	};
}

export function registryPurlKey(value: string): string | undefined {
	const key = purlKey(value, registrySources);
	if (!key) return undefined;
	if (key.startsWith("pkg:docker/")) {
		const repositoryUrl = /[?&]repository_url=([^&#]+)/.exec(value)?.[1];
		try {
			return ociKey(
				repositoryUrl
					? decodeURIComponent(repositoryUrl)
					: `docker.io/${key.slice("pkg:docker/".length)}`,
				registrySources,
			);
		} catch {
			return undefined;
		}
	}
	return key.startsWith("pkg:pypi/") ? key.replace(/[-_.]+/g, "-") : key;
}
