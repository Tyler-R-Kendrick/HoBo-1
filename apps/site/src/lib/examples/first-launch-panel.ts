import { type LaunchSource, launchSteps, readLaunch } from "./first-launch.js";

function control(id: string) {
	const element = document.getElementById(id);
	if (!element) throw new Error("Missing first launch control");
	return element;
}

const flows = {
	site: {
		label: "Public folder",
		value: "./dist",
		hint: "Use a dedicated folder with an index.html and public assets only.",
		title: "On this computer",
		summary:
			"Preview the files first. Starting serves them on the local Yard until you stop it. No hosting account needed.",
	},
	checkout: {
		label: "Checked-out folder",
		value: "./my-app",
		hint: "Clone the repository locally first. Enter a folder path, never a repository URL or token.",
		title: "Inspect before running",
		summary:
			"Review the detected source and requirements. For source code, use your trusted CI build. Choose Prebuilt website for a static export or Retained CD release for an adopted package.",
	},
	release: {
		label: "Retained release ID",
		value: "",
		hint: "Use the sha256 ID of the adopted release from your CD journal. Keep credentials in your owner store.",
		title: "Configured Yard",
		summary:
			"Use your project’s CD home and single-Camp owner profile. Check the bindings and predecessor Set in the preview. Only the reviewed command from data.next enrolls a destination. Delivery still requires a separate proposal, approval and execution.",
	},
};

export function connectFirstLaunch() {
	const source = control("source");
	const field = control("value");
	const workspace = control("workspace");
	const plan = control("plan");
	const result = control("result");
	if (
		!(
			source instanceof HTMLSelectElement &&
			field instanceof HTMLInputElement &&
			workspace instanceof HTMLInputElement &&
			plan instanceof HTMLTextAreaElement &&
			result instanceof HTMLTextAreaElement
		)
	)
		throw new Error("Missing launch fields");
	const outcome = control("outcome");
	const notice = control("notice");
	const steps = control("steps");
	const choice = (): LaunchSource =>
		source.value === "checkout" || source.value === "release"
			? source.value
			: "site";
	const clear = () => {
		plan.value = "";
		result.value = "";
		outcome.textContent = "";
	};
	const commands = () => {
		clear();
		notice.textContent = "";
		const kind = choice();
		const list = launchSteps(kind, field.value, workspace.checked);
		control("receipt").hidden = kind !== "site" || !list.length;
		field.setAttribute("aria-invalid", String(!list.length && !!field.value));
		control("problem").textContent =
			list.length || !field.value
				? ""
				: kind === "release"
					? "Use sha256 followed by a colon and 64 lowercase hexadecimal digits."
					: "Use a simple folder path without spaces, hidden folders or parent steps.";
		steps.replaceChildren();
		for (const { title, line } of list) {
			const item = document.createElement("li");
			item.textContent = title;
			const row = document.createElement("div");
			const code = document.createElement("code");
			code.textContent = line;
			const copy = document.createElement("button");
			copy.className = "text-action";
			copy.type = "button";
			copy.textContent = "Copy";
			copy.setAttribute("aria-label", `Copy command for ${title}`);
			copy.addEventListener("click", async () => {
				try {
					await navigator.clipboard.writeText(line);
					if (copy.isConnected) notice.textContent = `Copied “${title}”.`;
				} catch {
					if (copy.isConnected)
						notice.textContent = "Select and copy the command manually.";
				}
			});
			row.append(code, copy);
			item.append(row);
			steps.append(item);
		}
	};
	const choose = () => {
		const kind = choice();
		const flow = flows[kind];
		control("value-label").textContent = flow.label;
		field.value = flow.value;
		control("hint").textContent = flow.hint;
		control("destination").textContent = flow.title;
		control("summary").textContent = flow.summary;
		control("starter").hidden = kind !== "site";
		commands();
	};
	source.addEventListener("change", choose);
	field.addEventListener("input", commands);
	workspace.addEventListener("change", commands);
	for (const box of [plan, result])
		box.addEventListener("input", () => {
			outcome.textContent = "";
		});
	control("check").addEventListener("click", () => {
		const report = readLaunch(plan.value, result.value, field.value);
		outcome.textContent = report
			? `The fingerprints match. HoBo reported HTTP 200 for ${report.files} ${report.files === 1 ? "file" : "files"} on ${report.reused ? "the existing" : "a new"} local site. Open ${report.url} on that computer.`
			: "Couldn’t match a successful local start to this preview. Check the folder, both JSON responses and the HTTP result.";
	});
	control("clear").addEventListener("click", () => {
		clear();
		plan.focus();
	});
	window.addEventListener("pagehide", clear);
	choose();
}
