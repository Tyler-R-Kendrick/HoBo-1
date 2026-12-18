import {
	isJsonNumber,
	isJsonObject,
	isJsonString,
	parseJsonTree,
} from "../json-inspect.js";

export type LaunchSource = "site" | "checkout" | "release";
export const releaseId = /^sha256:[a-f0-9]{64}$/;
const folder = /^(?:\.\/|\/)?[a-zA-Z0-9_][\w.-]*(?:\/[a-zA-Z0-9_][\w.-]*)*\/?$/;

export function launchSteps(
	source: LaunchSource,
	value: string,
	workspace: boolean,
) {
	const cli = workspace ? "pnpm --silent hobo" : "hobo";
	const command = (title: string, args: string) => ({
		title,
		line: `${cli} ${args} --json`,
	});
	if (!value || value.length > 512 || /\s/.test(value)) return [];
	if (source === "release") {
		if (!releaseId.test(value)) return [];
		return [
			command("Check the retained release", `cd releases show ${value}`),
			command("Preview the destination", `deploy camp enroll ${value}`),
		];
	}
	if (!folder.test(value)) return [];
	const path = `--cwd ${value}`;
	if (source === "checkout") {
		return [command("Inspect the checkout offline", `inspect source ${path}`)];
	}
	return [
		command("Preview the file set", `up ${path} --what-if`),
		command("Start the site", `up ${path}`),
		command("Stop when finished", `down ${path}`),
	];
}

function siteRecord(raw: string) {
	if (!raw || raw.length > 16384) return;
	const result = parseJsonTree(raw);
	if (
		!isJsonObject(result) ||
		result.ok !== true ||
		result.verb !== "up" ||
		result.code !== "HOBO_OK"
	)
		return;
	const data = result.data;
	if (!isJsonObject(data) || data.command !== "up" || data.mode !== "local")
		return;
	const site = data.staticSite;
	if (!isJsonObject(site) || site.entry !== "index.html") return;
	if (
		!isJsonNumber(site.files) ||
		!Number.isSafeInteger(site.files) ||
		site.files < 1 ||
		!isJsonNumber(site.bytes) ||
		!Number.isSafeInteger(site.bytes) ||
		site.bytes < 1
	)
		return;
	if (
		!isJsonString(data.contentFingerprint) ||
		!releaseId.test(data.contentFingerprint) ||
		!isJsonString(data.projectDir) ||
		!data.projectDir
	)
		return;
	return { status: result.status, data, files: site.files, bytes: site.bytes };
}

export function readLaunch(
	preview: string,
	started: string,
	folderName: string,
) {
	try {
		const plan = siteRecord(preview);
		const live = siteRecord(started);
		if (
			!plan ||
			!live ||
			plan.status !== "ok" ||
			plan.data.whatIf !== true ||
			live.status !== "deployed"
		)
			return;
		const data = live.data;
		const root = data.projectDir;
		const path = folderName.replace(/^\.\//, "").replace(/\/$/, "");
		if (
			!folder.test(folderName) ||
			!isJsonString(root) ||
			!(path.startsWith("/") ? path === root : root.endsWith(`/${path}`)) ||
			plan.data.projectDir !== root ||
			plan.data.contentFingerprint !== data.contentFingerprint ||
			plan.files !== live.files ||
			plan.bytes !== live.bytes ||
			!isJsonString(data.bindleName) ||
			!data.bindleName ||
			plan.data.bindle !== data.bindleName ||
			!isJsonString(data.deploymentId) ||
			!data.deploymentId ||
			data.providerId !== "@hobo/provider-local-host" ||
			data.componentHost !== "local" ||
			!isJsonObject(data.probe) ||
			data.probe.status !== 200
		)
			return;
		const url = data.primaryUrl;
		if (
			!isJsonString(url) ||
			!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(url) ||
			Number(new URL(url).port) < 1024
		)
			return;
		return { url, files: live.files, reused: data.reused === true };
	} catch {
		return;
	}
}
