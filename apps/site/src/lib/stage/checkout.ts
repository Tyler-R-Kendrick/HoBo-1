import { isStill } from "./motion";
import { $, all } from "./scene";
import { clamp, placement } from "./trail-logic";

const cost = $<HTMLInputElement>("#amount"),
	grant = $<HTMLInputElement>("#grant"),
	historyList = $("#history");
let count = 0,
	trip = 0;
const copyTimer = new Set<HTMLButtonElement>();
export function jumpTo(id: string, step: number) {
	const section = $(`#${id}`);
	if (id === "sim" && scrollY < $("#distance").offsetHeight - 1) {
		cost.value = step === 3 ? "2" : "5";
		grant.checked = step < 2;
		updateCap();
	}
	section.focus({ preventScroll: true });
	section.scrollIntoView({
		block: "start",
		behavior: isStill() ? "instant" : "smooth",
	});
}
function updateCap() {
	$("#usd").textContent = `$${cost.value}`;
	$("#lambda").textContent = grant.checked ? "$0 / mo" : "$8 / mo";
	$("#arrival").textContent = "Route pending";
	$("#reason").textContent = grant.checked
		? "The credit covers the full Lambda estimate."
		: "Lambda costs $8 this month. The Worker costs $3.";
	$("#diagram").removeAttribute("data-active");
	$("#parcel").setAttribute("transform", "translate(58 90)");
	cancelAnimationFrame(trip);
}
function sendMail() {
	const cap = Number(cost.value);
	const winner = placement(cap, grant.checked);
	const arrival = ["AWS Lambda", "Cloudflare Workers", "Budget exhausted"][
		winner
	];
	const status = winner === 2 ? 503 : 200;
	const info = [
		"The credit brings Lambda to $0. The Worker would cost $3.",
		cap >= 8
			? "Both providers fit. The $3 Worker is cheaper than the $8 Lambda."
			: "The $3 Worker fits. Lambda is over the cap.",
		"No eligible provider fits. The request stops at the gateway.",
	][winner];
	const record = document.createElement("li");
	const n = String(++count).padStart(3, "0");
	for (const val of [
		n,
		`$${cap} cap`,
		grant.checked ? "Credit" : "No credit",
		`${status} · ${["AWS", "Worker", "Stopped"][winner]}`,
	]) {
		const span = document.createElement("span");
		span.textContent = val;
		record.append(span);
	}
	historyList.prepend(record);
	while (historyList.childElementCount > 3)
		historyList.lastElementChild?.remove();
	$("#serialNo").textContent = n;
	$("#arrival").textContent = `${status} · ${arrival}`;
	$("#reason").textContent = info;
	$("#diagram").dataset.active = String(winner);
	const routePath = $<SVGPathElement>(`#fork${winner}`),
		len = routePath.getTotalLength();
	const begin = performance.now();
	cancelAnimationFrame(trip);
	function moveParcel(now: number) {
		const f = isStill() ? 1 : clamp((now - begin) / 850, 0, 1);
		const pt = routePath.getPointAtLength(
			len * (0.5 - 0.5 * Math.cos(f * Math.PI)),
		);
		$("#parcel").setAttribute("transform", `translate(${pt.x} ${pt.y})`);
		if (f < 1) trip = requestAnimationFrame(moveParcel);
	}
	trip = requestAnimationFrame(moveParcel);
	if (!isStill()) {
		$(".verdict").animate(
			[
				{ transform: "translateY(-6px)", opacity: 0.25 },
				{ transform: "none", opacity: 1 },
			],
			{ duration: 275 },
		);
	}
}
cost.addEventListener("input", updateCap);
grant.addEventListener("change", updateCap);
$("#send").onclick = sendMail;
$("#restore").onclick = () => {
	cost.value = "5";
	grant.checked = true;
	historyList.replaceChildren();
	count = 0;
	updateCap();
	sendMail();
};
const sources =
	$<HTMLTemplateElement>("#sources").content.querySelectorAll("code");
const source = [
	[
		"checkout/application.ts",
		"This excerpt names a web service and passes it the checkout handler. The Bindle leaves the choice of provider open.",
	],
	[
		"checkout/aws-yard.ts",
		"The AWS Yard estimates $8 a month before credit. The Cloudflare Yard estimates $3.",
	],
	[
		"checkout.station.ts",
		"The Station lists both Yards. HoBo can choose between them as the available credit changes.",
	],
];
function showFile(index: number) {
	all("[data-file]").forEach((b, j) => {
		b.setAttribute("aria-pressed", String(index === j));
	});
	const [file, note] = source[index];
	$("#filename").textContent = file;
	$("#snippet").textContent = sources[index].textContent;
	$("#snippet").parentElement?.scrollTo(0, 0);
	$("#detail").textContent = note;
}
all("[data-file]").forEach((b, j) => {
	b.onclick = () => showFile(j);
});
async function copyAction(button: HTMLButtonElement, src: HTMLElement) {
	const text = src.textContent ?? "";
	const label = Array.from(button.childNodes);
	if (copyTimer.has(button)) return;
	copyTimer.add(button);
	let ok = false;
	try {
		await navigator.clipboard.writeText(text);
		ok = true;
	} catch {}
	if (!ok) {
		const details = src.closest("details");
		if (details) details.open = true;
		getSelection()?.selectAllChildren(src);
	}
	button.textContent = ok ? "Copied ✓" : "Select and copy";
	window.setTimeout(() => {
		button.replaceChildren(...label);
		copyTimer.delete(button);
	}, 1700);
}
$("#agentCopy").onclick = (e) =>
	copyAction(e.currentTarget as HTMLButtonElement, $("#agentText"));
$("#copyfile").onclick = (e) =>
	copyAction(e.currentTarget as HTMLButtonElement, $("#snippet"));
$("#clip").onclick = (e) =>
	copyAction(e.currentTarget as HTMLButtonElement, $("#local code"));
showFile(0);
updateCap();
sendMail();
