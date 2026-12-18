import type { composeDashboard } from "@hobo/ui-widgets";
import { useEffect, useRef, useState } from "react";
import {
	type ComposeOutcome,
	MAX_REQUEST_RUNES,
	requestDashboard,
	type Sampler,
} from "./compose-request.js";

type WidgetLibrary = Parameters<typeof composeDashboard>[0];

const FAILURE_NOTES = {
	rate_limited:
		"Claude is busy for you right now. Try again in a little while.",
	refused: "Claude declined this request. Ask for a different layout.",
	prompt_too_large: "That request is too long. Ask for less at a time.",
	session_expired: "Sign in to Claude again, then try once more.",
	empty_completion: "Claude returned nothing. Ask for a simpler layout.",
} as const;

function failureNote(code: string): string {
	return (
		Object.entries(FAILURE_NOTES).find(([known]) => known === code)?.[1] ??
		"Claude could not answer. Try again."
	);
}

export function Composer({
	sample,
	library,
	servedTools,
	onComposed,
}: Readonly<{
	sample: Sampler;
	library: WidgetLibrary;
	servedTools: readonly string[];
	onComposed: (request: string, program: string) => void;
}>) {
	const [request, setRequest] = useState("");
	const [busy, setBusy] = useState(false);
	const [hidden, setHidden] = useState(false);
	const [note, setNote] = useState("");
	const [problems, setProblems] = useState<readonly string[]>([]);
	const control = useRef<AbortController | null>(null);
	useEffect(() => () => control.current?.abort(), []);
	if (hidden) return null;
	const settle = (outcome: ComposeOutcome, asked: string) => {
		setBusy(false);
		setProblems([]);
		if (outcome.kind === "unavailable") setHidden(true);
		else if (outcome.kind === "cancelled") setNote("");
		else if (outcome.kind === "failed") setNote(failureNote(outcome.code));
		else if (outcome.composition.ok) {
			setNote("");
			onComposed(asked, outcome.program);
		} else {
			setNote("Claude's layout did not fit HoBo's widgets:");
			setProblems(outcome.composition.problems);
		}
	};
	const compose = () => {
		const asked = request.trim();
		if (asked === "" || busy) return;
		const ctl = new AbortController();
		control.current = ctl;
		setBusy(true);
		setNote("Thinking...");
		void requestDashboard(sample, library, asked, servedTools, {
			signal: ctl.signal,
			onText: () => setNote("Laying out widgets..."),
		}).then((outcome) => settle(outcome, asked));
	};
	return (
		<form
			id="composer"
			data-slot="composer"
			onSubmit={(event) => {
				event.preventDefault();
				compose();
			}}
		>
			<label htmlFor="compose-request">Ask for a dashboard</label>
			<textarea
				id="compose-request"
				value={request}
				maxLength={MAX_REQUEST_RUNES}
				rows={2}
				placeholder="Deploys and incidents for the last day, logs underneath"
				onChange={(event) => setRequest(event.target.value)}
			/>
			<div data-slot="composer-actions">
				<button type="submit" disabled={busy || request.trim() === ""}>
					Compose
				</button>
				{busy ? (
					<button type="button" onClick={() => control.current?.abort()}>
						Stop
					</button>
				) : null}
			</div>
			{note ? <p data-slot="composer-note">{note}</p> : null}
			{problems.length > 0 ? (
				<ul data-slot="composer-problems">
					{problems.map((problem) => (
						<li key={problem}>{problem}</li>
					))}
				</ul>
			) : null}
		</form>
	);
}
