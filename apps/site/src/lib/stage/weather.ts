import { isStill, onMotionChange } from "./motion";
import { $, all, modal, narrow } from "./scene";
export function weatherSystem(el: HTMLElement) {
	const layer = $(".airspace"),
		puffs = all<HTMLButtonElement>(".puff");

	const range = (min: number, max: number) => min + (max - min) * Math.random();
	let firstPass = true,
		clock = 0,
		flight: Animation | null = null,
		pops = 0,
		windowEnd = 0,
		last = "",
		visible = true;
	const available = () =>
		visible && !document.hidden && !isStill() && !modal.open;
	function clear() {
		clearTimeout(clock);
		if (flight) {
			flight.onfinish = null;
			flight.cancel();
			flight = null;
		}
		layer.replaceChildren();
	}
	function schedule(ms: number) {
		clearTimeout(clock);
		if (!available()) return;
		clock = window.setTimeout(() => {
			const roll = Math.random();
			const kind =
				last === "birds" && firstPass
					? "plane"
					: roll < 0.045 && last !== "ufo"
						? "ufo"
						: (roll < 0.55 && last !== "plane") || last === "birds"
							? "plane"
							: "birds";
			firstPass = false;
			launch(kind);
		}, ms);
	}
	function launch(kind: "birds" | "plane" | "ufo", opening = false) {
		clear();
		if (!available()) return;
		last = kind;
		const body = document.createElement("div");
		body.className = `flight ${kind}`;
		body.append($<HTMLTemplateElement>(`#${kind}`).content.cloneNode(true));
		layer.append(body);
		const reverse = opening ? false : Math.random() < 0.46;
		if (reverse !== (kind === "birds"))
			$<SVGSVGElement>("svg", body).style.scale = "-1 1";

		const dur =
			kind === "birds"
				? range(8200, 10800)
				: kind === "plane"
					? range(6650, 8650)
					: 5900;
		const drift = opening ? 0 : range(-0.85, 1.05);
		const track =
			kind === "ufo"
				? [
						[0, -27, 0, 5],
						[0.19, 37, -2, 0],
						[0.33, 44, 1, 7],
						[0.48, 43, -1.5, -4],
						[0.64, 48, 0.2, 1],
						[0.8, 47, 1, -7],
						[1, 129, -6, 9],
					]
				: kind === "plane"
					? [
							[0, -24, 1, -6],
							[0.3, 22, -1.65, -2],
							[0.64, 74, 1.6, 6],
							[1, 126, -3.1, -6],
						]
					: [
							[0, -21, 1, 0],
							[0.25, 15, -1.45, -4],
							[0.5, 50, 0, 3],
							[0.76, 87, 1.05, -3],
							[1, 121, -2, -4],
						];
		const keyframes = track.map(([offset, x, y, roll]) => {
			const horizontal = reverse ? 100 - x : x;
			const vertical = (y + drift) * (narrow.matches ? 0.33 : 0.66);
			return {
				offset,
				transform: `translate3d(calc(${horizontal}cqw - 50%),calc(${vertical}svh - 50%),0) rotate(${reverse ? -roll : roll}deg)`,
				easing: kind === "ufo" ? "cubic-bezier(.36,.05,.31,1)" : "linear",
			};
		});
		flight = body.animate(keyframes, { duration: dur, fill: "both" });
		if (opening) flight.currentTime = dur * 0.34;
		flight.onfinish = () => {
			flight = null;
			body.remove();
			schedule(opening ? range(2300, 3950) : range(5200, 13100));
		};
	}
	const observe = new IntersectionObserver(
		(entries) =>
			entries.forEach((e) => {
				if (e.target instanceof HTMLElement)
					e.target.tabIndex = e.intersectionRatio > 0.76 && !isStill() ? 0 : -1;
			}),
		{ threshold: [0, 0.76, 1] },
	);
	puffs.forEach((b) => {
		observe.observe(b);
		b.addEventListener("pointerdown", () => b.classList.add("held"));
		for (const type of ["pointerup", "pointercancel", "pointerleave", "blur"])
			b.addEventListener(type, () => b.classList.remove("held"));
		b.onclick = () => {
			if (!available()) return;
			const img = $<HTMLImageElement>("img", b);
			img.getAnimations().forEach((a) => {
				a.cancel();
			});
			img.animate(
				[
					{ transform: "none" },
					{ offset: 0.21, transform: "scale(1.18,.69)" },
					{ offset: 0.46, transform: "translateY(-13%) scale(.91,1.14)" },
					{ offset: 0.69, transform: "scale(1.045,.94)" },
					{ offset: 0.85, transform: "translateY(-3%) scale(.98,1.025)" },
					{ transform: "none" },
				],
				{ duration: 680, easing: "ease-in-out" },
			);
			const now = performance.now();
			if (now > windowEnd) pops = 0;
			windowEnd = now + 2300;
			if (++pops >= 3) {
				pops = 0;
				if (!layer.querySelector(".ufo")) launch("ufo");
			}
		};
	});
	function refresh() {
		const running = available();
		el.classList.toggle("quiet", !running);
		puffs.forEach((b) => {
			b.disabled = isStill();
		});
		if (!running) clear();
		else if (!flight) schedule(range(1000, 3500));
	}
	const viewport = new IntersectionObserver(
		([s]) => {
			visible = s.isIntersecting;
			refresh();
		},
		{ threshold: 0.1 },
	);
	viewport.observe(el);
	document.addEventListener("visibilitychange", refresh);
	onMotionChange(() => {
		puffs.forEach((b) => {
			observe.unobserve(b);
			observe.observe(b);
			$<HTMLImageElement>("img", b)
				.getAnimations()
				.forEach((a) => {
					a.cancel();
				});
		});
		refresh();
	});
	new MutationObserver(refresh).observe(modal, {
		attributes: true,
		attributeFilter: ["open"],
	});
	refresh();
	if (available()) launch("birds", true);
}
