import { useRef, useState } from "react";
import type { GithubView } from "../scripts/github-journey.mts";
import {
	accountPattern,
	appPath,
	repositoryPattern,
} from "../scripts/github-names.mts";
import { Collection } from "./collection";
import { post } from "./transport";

export function TargetEditor({
	value,
	app,
	offline,
	changed,
	cancel,
	saved,
}: {
	value: GithubView;
	app: string;
	offline: boolean;
	changed: () => Promise<void>;
	cancel: () => void;
	saved: () => void;
}) {
	const [account, repository] = value.repo.split("/");
	const sameApp = app.toLowerCase() === (value.slug ?? "").toLowerCase();
	const prior =
		value.previous?.slug.toLowerCase() === app.toLowerCase()
			? value.previous
			: undefined;
	const [busy, setBusy] = useState(false);
	const [message, notify] = useState("");
	const lock = useRef(false);
	async function choose(values: Record<string, string>) {
		if (lock.current) return;
		lock.current = true;
		setBusy(true);
		notify("");
		try {
			await post("/github/target", {
				selection: value.selection,
				target: {
					repo: values.account + "/" + values.repository,
					ownerType: values.kind === "auto" ? undefined : values.kind,
					slug: values.app?.match(appPath)?.[1],
					appOwner:
						values.owner ||
						(values.runners === "organization" ? values.account : undefined),
					organizationRunners:
						values.runners === "organization" ? true : undefined,
				},
			});
			saved();
		} catch (error) {
			notify(
				error instanceof Error && error.message === "409"
					? "Setup changed or a check is running. Wait for the current step to finish and try again."
					: "Couldn’t confirm the saved selection. Check the current repository before retrying.",
			);
		} finally {
			await changed();
			lock.current = false;
			setBusy(false);
		}
	}
	return (
		<>
			<p className="hobo-muted">
				Choose a repository. Store settings and the release checkout
				{value.checkout && " (" + value.checkout + ")"} stay the same.
			</p>
			<Collection
				initial={{
					account,
					repository,
					kind: value.ownerType ?? "auto",
					app,
					owner: (sameApp ? value.appOwner : undefined) ?? prior?.owner ?? "",
					runners: (
						sameApp && (value.slug || value.appOwner)
							? value.organizationRunners
							: prior?.organizationRunners
					)
						? "organization"
						: "standard",
				}}
				items={[
					{
						name: "account",
						title: "GitHub account",
						hint: "Organization or personal username.",
						rule: [
							accountPattern,
							"Enter a GitHub username or organization name without @.",
						],
					},
					{
						name: "repository",
						title: "Repository",
						hint: "Use the repository name by itself.",
						rule: [
							repositoryPattern,
							"Enter only the repository name without a path or .git suffix.",
						],
					},
					{
						name: "kind",
						title: "Account type",
						hint: "Auto checks the account type on GitHub.",
						choices: [
							["auto", "Auto"],
							["Organization", "Organization"],
							["User", "Personal"],
						],
					},
					{
						name: "app",
						title: "Existing GitHub App",
						hint: "Use the App link or short name. Required for organization runners.",
						optional: true,
						requiredWhen: (fields) =>
							fields.runners === "organization"
								? "Enter the App name or link to verify organization runners."
								: undefined,
						rule: [
							appPath,
							"Enter an App slug or a link like https://github.com/apps/example.",
						],
					},
					{
						name: "owner",
						title: "App owner (optional)",
						hint: "Leave blank to use the account above.",
						optional: true,
						rule: [
							accountPattern,
							"Enter a GitHub username or organization without @.",
						],
					},
					{
						name: "runners",
						title: "Existing App permissions",
						hint: "Standard excludes organization runners. This check grants no permissions.",
						choices: [
							["standard", "Standard"],
							["organization", "Includes organization runners"],
						],
					},
				]}
				label="Save and check"
				busy={busy || offline}
				cancelBusy={busy}
				send={(values) => void choose(values)}
				cancel={cancel}
			/>
			{message && <p role="alert">{message}</p>}
		</>
	);
}
