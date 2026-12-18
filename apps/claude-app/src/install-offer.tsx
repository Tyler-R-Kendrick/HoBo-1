import { useEffect, useState } from "react";
import type { AppInstaller, InstallAnswer, InstallState } from "./desktop.js";

const INSTALLING = "HoBo is installing as an app. Open it from your apps.";
const FAILED = "The app could not be installed.";

function noteFor(answer: InstallAnswer): string {
	if (answer === "installed") return INSTALLING;
	return answer === "failed" ? FAILED : "";
}

export function InstallOffer({
	installer,
}: Readonly<{ installer: AppInstaller }>) {
	const [state, setState] = useState<InstallState>("unavailable");
	const [note, setNote] = useState("");
	useEffect(() => {
		let live = true;
		installer
			.state()
			.then((next) => {
				if (live) setState(next);
			})
			.catch(() => {});
		return () => {
			live = false;
		};
	}, [installer]);
	const open = state === "installed" ? installer.open : undefined;
	if (state !== "available" && !open && !note) return null;
	const press = () => {
		(open ? open() : installer.request())
			.then((answer) => {
				setNote(noteFor(answer));
				if (answer === "installed") setState("installed");
			})
			.catch(() => setNote(FAILED));
	};
	return (
		<span data-slot="install-offer">
			{state === "available" || open ? (
				<button
					type="button"
					title="Deploy health in your menu bar, and an alert when a deploy fails."
					onClick={press}
				>
					{open ? "Open app" : "Install app"}
				</button>
			) : null}
			{note ? <span role="status">{note}</span> : null}
		</span>
	);
}
