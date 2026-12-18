import { createHash } from "node:crypto";
import { parseAppDirectory } from "../../_generated/cue/data_models/parse.js";
import type {
	AppListing,
	BrowserCheck,
} from "../../_generated/cue/data_models/types.js";
import { matchingCheck } from "./app-directory.js";
import { recipesForExample } from "./app-recipe-terms.js";
import { type ExampleCatalogEntry, loadExamplesCatalog } from "./catalog.js";
import {
	IN_PAGE_STATION_TARGETS,
	resolveStationDeployPlan,
} from "./controller.js";
import { mergeBudgetPolicy, resolveDeployPlan } from "./policy-planner.js";
import { buildBrowserStationGuestSource } from "./runtime/guest-source.js";

const version = "0447bd09b8157dbd0838b16c1f0ef82f9e8e6beb";
const checked = {
	revision: "0447bd09b8157dbd0838b16c1f0ef82f9e8e6beb",
	target: "browser-wasm",
	checked: "2026-12-14",
	started: true,
	firstUse: true,
	cleared: true,
} as const;
const browser = {
	mode: "browser",
	repository: "Hobo-Labs/HoBo",
	revision: version,
	prerequisite:
		"A browser with JavaScript and WebAssembly. No account or hosting fee.",
	persistent: false,
} as const;

const trial = {
	...browser,
	revision: "3bf31f2e871c50e974499bd2351035111b5267e7",
} as const;
const trialCheck = {
	...checked,
	revision: "3bf31f2e871c50e974499bd2351035111b5267e7",
	checked: "2026-12-16",
} as const;

type Listing = Omit<AppListing, "recipes" | "firstRun"> &
	Required<Pick<AppListing, "firstRun">>;

const listings: readonly Listing[] = [
	{
		id: "nod",
		title: "Nod",
		job: "Draft a message",
		mode: "self-host",
		outcome:
			"Ask your personal assistant to draft a text, then change one detail without repeating yourself.",
		repository: "n8n-io/nod",
		revision: "3ff582d06657b438ef8c2ad2f496290e8f0e4fc5",
		prerequisite:
			"You’ll need a private Linux computer and an AI model. A local model uses your computer’s resources. A model provider may charge for replies.",
		custody:
			"Your computer stores your chats. A model you connect can receive your messages and files. Anyone who manages the computer may also have access.",
		persistent: true,
		steps: [
			"Check the computer and model requirements in the upstream documentation.",
			"Review the app’s permissions before you run it. Keep your sign-in token private.",
			"Once you have Nod running, skip email and calendar connections for your first conversation.",
		],
		firstRun: {
			firstTask:
				"Ask “Draft a text saying I’m ten minutes late to the library. Ask my friend to wait inside. Don’t send it.” Then say “Make that fifteen minutes.” Check that the library and the request to wait are still there.",
			details: [
				{
					title: "Sign-in and generated settings",
					text: "For HoBo’s local edition, choose a host and connect your owner store. The setup creates the sign-in token, database password and encryption key in that store. Enter the access token in Nod itself, then finish model setup there.",
				},
				{
					title: "Sharing and permissions",
					text: "Review Settings → Privacy & data in Nod before sharing anything personal. Optional app connections can pass requests and results through n8n and Composio. Disconnect unused apps and revoke access with the provider.",
				},
				{
					title: "Model costs and privacy",
					text: "Local replies can take several minutes. Before using an external model, check its price, quota, region and data policy. The model and any separate action checker may read your conversation.",
				},
				{
					title: "Storage and access",
					text: "Nod saves chats, files and browser sessions. Closing the tab leaves the app running. It pauses when the host computer sleeps. Save what you need before removing storage. Deleting a file cannot recall copies sent elsewhere.",
				},
			],
		},
	},
	{
		...browser,
		id: "todo-api",
		title: "To-do list",
		job: "Organize tasks",
		outcome: "Make a list and check off a task.",
		custody: "Tasks stay in this tab. Reset or reload to clear them.",
		steps: ["Type a task and press Enter.", "Check the box next to the task."],
		firstRun: {
			firstTask: "Open an empty list, add “Pack a picnic” and check it off.",
		},
		check: {
			...checked,
			app: "todo-api",
			digest:
				"sha256:47f02abdde0b423b85c45d6b6f6875a2eb64617efbe784f45b168c1279643d48",
		},
	},
	{
		...browser,
		id: "hello-world",
		title: "Personal greeting",
		job: "Try a first app",
		outcome: "See a welcome message with your name.",
		custody: "Your name stays in this tab. Reset or reload to clear it.",
		steps: ["Enter a name and press Enter to see the greeting."],
		firstRun: {
			firstTask: "Type “Bo” and check that the greeting includes your name.",
		},
		check: {
			...checked,
			app: "hello-world",
			digest:
				"sha256:c7bffce62954c9dcb66c87c291d664eaaddb62092587b6e236e9f192cbc244ab",
		},
	},
	{
		...trial,
		id: "quick-notes",
		title: "Quick notes",
		job: "Collect ideas",
		outcome:
			"Jot down ideas, search your notes and remove the ones you’re done with.",
		custody:
			"Notes stay in this tab. Copy any you want to keep before you reset or reload.",
		steps: [
			"Type a short note and press Enter. Repeat to add another.",
			"Search for a word to narrow the list. Use Remove next to a note to delete it.",
		],
		firstRun: {
			firstTask:
				"Add “Blue paint” and “Green tiles”. Search for “tiles”, remove that note and clear the search. You should still see “Blue paint”.",
		},
		check: {
			...trialCheck,
			app: "quick-notes",
			digest:
				"sha256:7347b099cf0623e0baf43e739d01ffd72eac6a7999d3cc5961a76e8d6ce72309",
		},
	},
	{
		...trial,
		id: "tally",
		title: "Tally counter",
		job: "Count items",
		outcome: "Keep a running total, correct a miscount and start over.",
		custody: "The total stays in this tab. Reset or reload to clear it.",
		steps: [
			"Choose Add one for each item. Use Subtract one to undo an extra count.",
			"Choose Clear total to start a new count.",
		],
		firstRun: {
			firstTask:
				"Count three boxes. Subtract one and check that the total is two.",
		},
		check: {
			...trialCheck,
			app: "tally",
			digest:
				"sha256:3d829875effdf87fde9a024e88d8118df1acd8a60d03e75e91f555a82aa7d1f5",
		},
	},
	{
		...trial,
		id: "waitlist",
		title: "Waitlist",
		job: "Manage a line",
		outcome: "Queue people in arrival order and see whose turn it is.",
		custody:
			"Names stay in this tab. Reset or reload to clear the line. The app doesn’t contact anyone.",
		steps: [
			"Type a nickname and press Enter for each person who joins.",
			"Choose Call next to move the first person out of the line and show their name.",
		],
		firstRun: {
			firstTask:
				"Add “Ira” and then “Jo”. Call next. Ira should be up now and Jo should be the only person waiting.",
		},
		check: {
			...trialCheck,
			app: "waitlist",
			digest:
				"sha256:a7925f7db715eb85ea59655d336005160128fef7741b81391bf79f02bea3b151",
		},
	},
];

function hash(input: string) {
	return `sha256:${createHash("sha256").update(input).digest("hex")}`;
}

function supportedCheck(
	app: Omit<AppListing, "recipes">,
	example: ExampleCatalogEntry,
): BrowserCheck | undefined {
	if (example.deployKind !== "browser-wit") return;
	const pool = resolveStationDeployPlan(
		example.topology.yards,
		new Set(IN_PAGE_STATION_TARGETS),
		"local-only",
	);
	const plan = resolveDeployPlan(
		pool.provision.map(({ target }) => target),
		mergeBudgetPolicy(example.appPolicy, example.deploymentPolicy),
		example.topology.allowedYardIds ?? example.topology.junction.yardIds,
	);
	if (
		plan.provision.length !== 1 ||
		plan.provision[0]?.target.id !== "browser-wasm"
	)
		return;
	return matchingCheck(app, hash(JSON.stringify(example)), app.check);
}

export function directoryFor(examples: readonly ExampleCatalogEntry[]) {
	const apps: AppListing[] = [];
	const byId = new Map(examples.map((example) => [example.id, example]));
	if (byId.size !== examples.length)
		throw new TypeError("examples.id must be unique");
	for (const { check, ...app } of listings) {
		const example = byId.get(app.id);
		if (app.mode === "browser" && !example) continue;
		if (apps.some((entry) => entry.id === app.id))
			throw new TypeError(`apps.${app.id} is already listed`);
		const observed = example && supportedCheck({ ...app, check }, example);
		const listing: AppListing = {
			...app,
			recipes: example
				? recipesForExample(example).map((term) => term.recipeId)
				: [],
		};
		if (observed) listing.check = observed;
		apps.push(listing);
	}
	return parseAppDirectory({ schemaVersion: "hobo.app-directory/v1", apps });
}

export async function appDirectory() {
	const examples = await loadExamplesCatalog(undefined, "directory");
	return {
		directory: directoryFor(examples),
		examples,
		sourceDigest: hash(buildBrowserStationGuestSource(examples)),
	};
}
