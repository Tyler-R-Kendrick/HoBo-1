import type { ParsedAction } from "@hobo/ui-widgets";
import { useEffect, useRef, useState } from "react";
import type { ParsedActionOutcome } from "./_generated/cue/claude_app/parse.js";
import { type ActionCaller, runAction } from "./actions.js";

const STATE_HEADINGS = {
	done: "Done",
	failed: "The call failed",
	declined: "You declined the call in the Claude app",
	unavailable: "HoBo Monitor is not running",
} as const;

export function ActionConfirm({
	action,
	caller,
	server,
	onClose,
}: Readonly<{
	action: ParsedAction;
	caller: ActionCaller;
	server?: string;
	onClose: () => void;
}>) {
	const [running, setRunning] = useState(false);
	const [outcome, setOutcome] = useState<ParsedActionOutcome | null>(null);
	const started = useRef(false);
	const dialog = useRef<HTMLDivElement>(null);
	useEffect(() => {
		dialog.current?.focus();
	}, []);
	const confirm = () => {
		if (started.current) return;
		started.current = true;
		setRunning(true);
		runAction(caller, action, server)
			.then(setOutcome)
			.finally(() => setRunning(false));
	};
	const inputs = Object.entries(action.input ?? {});
	return (
		<div
			data-slot="action-confirm"
			role="dialog"
			aria-labelledby="action-confirm-title"
			tabIndex={-1}
			ref={dialog}
		>
			<h2 id="action-confirm-title">{action.title}</h2>
			<p>{action.summary}</p>
			<dl data-slot="action-call">
				<dt>Tool</dt>
				<dd>
					<code>{action.tool}</code>
				</dd>
				{inputs.map(([name, value]) => (
					<div key={name}>
						<dt>{name}</dt>
						<dd>
							<code>{String(value)}</code>
						</dd>
					</div>
				))}
			</dl>
			{outcome ? (
				<section data-slot="action-outcome" data-state={outcome.state}>
					<h3>{STATE_HEADINGS[outcome.state]}</h3>
					<pre>{outcome.text}</pre>
					<button type="button" onClick={onClose}>
						Close
					</button>
				</section>
			) : (
				<div data-slot="action-buttons">
					<button
						type="button"
						data-slot="action-run"
						disabled={running}
						onClick={confirm}
					>
						{running ? "Running…" : `Run ${action.title}`}
					</button>
					<button type="button" disabled={running} onClick={onClose}>
						Cancel
					</button>
				</div>
			)}
		</div>
	);
}
