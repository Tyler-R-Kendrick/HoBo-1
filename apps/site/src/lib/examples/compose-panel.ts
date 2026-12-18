import {
	COMPOSE_REVIEW_MAX_BYTES,
	type ComposeService,
	reviewComposeJson,
} from "./compose-review.js";

const photoLibrary = JSON.stringify({
	services: {
		gallery: {
			image: "nginx:alpine",
			ports: ["8080:80"],
			depends_on: ["albums"],
			volumes: ["photos:/srv/photos"],
		},
		worker: { image: "node:22", depends_on: ["albums"] },
		albums: {
			image: "postgres:16",
			expose: ["5432"],
			volumes: ["records:/var/lib/postgresql/data"],
		},
	},
	volumes: { photos: {}, records: {} },
});

const hostFolder = JSON.stringify({
	services: {
		photos: { image: "nginx:alpine", volumes: ["./photos:/srv/photos"] },
	},
});

const roles = {
	web: "Web app",
	worker: "Background worker",
	database: "Database",
	unknown: "Check this role",
};

function element<Tag extends keyof HTMLElementTagNameMap>(
	tag: Tag,
	text: string,
) {
	const node = document.createElement(tag);
	node.textContent = text;
	return node;
}

function warning(text: string) {
	return element("li", text);
}

function count(value: number, noun: string) {
	return `${value} ${noun}${value === 1 ? "" : "s"}`;
}

function serviceRow(service: ComposeService) {
	const row = document.createElement("li");
	const name = element("h3", service.name);
	name.append(element("small", roles[service.role]));
	const details = document.createElement("div");
	const { dependsOn, publishedPorts, privatePorts, persistentMounts } = service;
	if (dependsOn.length)
		details.append(element("p", `Depends on ${dependsOn.join(", ")}.`));
	if (publishedPorts.length)
		details.append(
			element(
				"p",
				`The host maps to container port${publishedPorts.length > 1 ? "s" : ""} ${publishedPorts.join(", ")}.`,
			),
		);
	if (privatePorts.length)
		details.append(
			element(
				"p",
				`Exposes port${privatePorts.length > 1 ? "s" : ""} ${privatePorts.join(", ")} without a host mapping.`,
			),
		);
	if (persistentMounts || !service.blockers.length)
		details.append(
			element(
				"p",
				persistentMounts
					? `${count(persistentMounts, "volume mount")} detected.`
					: "No volume mounts detected.",
			),
		);
	if (service.role === "database")
		details.append(
			element(
				"strong",
				persistentMounts
					? "Export this database and back up any other files."
					: "Export this database before moving.",
			),
		);
	else if (persistentMounts)
		details.append(element("strong", "Back up the files in each volume."));
	if (service.blockers.length) {
		const warnings = document.createElement("ul");
		warnings.append(...service.blockers.map(warning));
		details.append(warnings);
	}
	row.append(name, details);
	return row;
}

function required(id: string) {
	const node = document.getElementById(id);
	if (!node) throw new Error("Missing Compose review control");
	return node;
}

export function connectComposeReview() {
	const library = required("library");
	const choose = required("choose");
	const fileInput = required("compose");
	if (!(fileInput instanceof HTMLInputElement)) return;
	const reset = required("reset");
	const heading = required("heading");
	const intro = required("intro");
	const status = required("status");
	const error = required("error");
	const results = required("results");
	const warnings = required("warnings");
	const services = required("services");
	const initial = heading.textContent;
	let revision = 0;

	const clear = () => {
		revision++;
		fileInput.value = "";
		heading.textContent = initial;
		reset.hidden = true;
		intro.hidden = false;
		status.textContent = "";
		status.removeAttribute("data-blocked");
		error.textContent = "";
		results.hidden = true;
		warnings.replaceChildren();
		services.replaceChildren();
	};

	const fail = (message: string) => {
		heading.textContent = "Check your file";
		intro.hidden = true;
		reset.hidden = false;
		status.textContent = "";
		error.textContent = message;
		heading.focus();
	};

	const show = (source: string, title: string) => {
		const review = reviewComposeJson(source);
		if (!review.ok) return fail(review.error);
		const blocked =
			review.blockers.length > 0 ||
			review.services.some((service) => service.blockers.length > 0);
		heading.textContent = title;
		intro.hidden = true;
		reset.hidden = false;
		status.toggleAttribute("data-blocked", blocked);
		const total = count(review.services.length, "service");
		const mounts = review.services.reduce(
			(sum, service) => sum + service.persistentMounts,
			0,
		);
		status.textContent = blocked
			? `${total}. Resolve the warnings before moving.`
			: `${total} and ${count(mounts, "volume mount")} detected.`;
		warnings.replaceChildren(...review.blockers.map(warning));
		services.replaceChildren(...review.services.map(serviceRow));
		results.hidden = false;
		heading.focus();
	};

	library.addEventListener("click", () => {
		clear();
		show(photoLibrary, "Photo library");
	});
	required("blocked").addEventListener("click", () => {
		clear();
		show(hostFolder, "Host folder");
	});
	choose.addEventListener("click", () => fileInput.click());
	fileInput.addEventListener("change", async () => {
		const file = fileInput.files?.[0];
		if (!file) return;
		clear();
		if (file.size > COMPOSE_REVIEW_MAX_BYTES)
			return fail(
				`Choose a Compose JSON file up to ${COMPOSE_REVIEW_MAX_BYTES / 1024} KiB.`,
			);
		const current = revision;
		reset.hidden = false;
		intro.hidden = true;
		status.textContent = "Reading this file locally…";
		try {
			const source = await file.text();
			if (current === revision) show(source, "Your Compose app");
		} catch {
			if (current === revision)
				fail("Couldn’t read this file. Choose another copy.");
		}
	});
	reset.addEventListener("click", () => {
		clear();
		status.textContent = "Review cleared.";
		library.focus();
	});
	window.addEventListener("pagehide", clear);
}
