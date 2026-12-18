import "./offline";
import { jumpTo } from "./checkout";
import {
	isStill,
	onMotionChange,
	prefersStill,
	restoreMotion,
	setPaused,
} from "./motion";
import { $, all, modal, narrow } from "./scene";
import { chapters, clamp, interpolate } from "./trail-logic";
import { leftWalk } from "./walk-left";
import { weatherSystem } from "./weather";

restoreMotion();
for (const region of all("#trailhead pre")) region.tabIndex = 0;

let pace = 16,
	step = -1,
	target = 0,
	p = 0,
	time = 0,
	frame = 0,
	foot = 0,
	prev = 0,
	travelling = false,
	stopTimer = 0,
	resizeTimer = 0,
	movement = 0;
const el = $("#scene"),
	sprite = $("#scene .bo");
const pose = $(".bo b");
const stops = all(".stages .stop"),
	slides = all("#words > div");
const sky = $(".sky"),
	hills = $(".hills"),
	meadow = $(".meadow"),
	weather = $(".weather");
const distance = $("#distance"),
	roadbook = $("#roadbook");
const trailLength = () =>
	Math.max(1, distance.offsetHeight - roadbook.offsetHeight);
function render(s: number) {
	if (step === s) return;
	step = s;
	const focus =
		document.activeElement instanceof HTMLElement
			? document.activeElement.dataset.act
			: undefined;
	slides.forEach((slide, i) => {
		slide.hidden = i !== s;
	});
	if (focus)
		slides[s]
			.querySelector<HTMLElement>(`[data-act="${focus}"]`)
			?.focus({ preventScroll: true });
	el.dataset.step = String(s);
	for (const b of all("#scene [data-go]")) {
		b.setAttribute(
			"aria-current",
			Number(b.dataset.go) === s ? "step" : "false",
		);
	}
	$<HTMLButtonElement>("[data-prev]").disabled = s === 0;
	$(".arrows [data-next]").setAttribute(
		"aria-label",
		s === 3 ? "Return to start" : "Next stop",
	);
	$(".scroll span").textContent =
		s === 3 ? "Return to start" : "Scroll to travel";
}
function setShift(node: HTMLElement, px: number) {
	node.style.transform = `translate3d(${px}px,0,0)`;
}
function travelScene(t: number, narrow: boolean, screen: number, v: number) {
	const walk =
		interpolate(
			narrow ? [0.24, 0.305, 0.345, 0.37] : [0.54, 0.55, 0.56, 0.582],
			p,
		) * screen;
	const shift = p * screen * (narrow ? 1.85 : 1.33);
	setShift(sky, -shift * (narrow ? 0.125 : 0.058));
	setShift(hills, -shift * 0.32);
	setShift(meadow, -shift);
	setShift(weather, -shift * (narrow ? 0.084 : 0.023));
	stops.forEach((item, i) => {
		const delta = i - t,
			amount = clamp(1.22 - Math.abs(delta) * 2, 0, 1);
		const scale = amount * (1 + 0.12 * Math.sin(amount * Math.PI));
		item.style.transform =
			"translate3d(" +
			delta * screen * 0.42 +
			"px,0,0) translateX(-50%) scale(" +
			scale +
			")";
		item.inert = amount < 0.12;
	});
	return [walk, v * 0.918, walk + shift];
}
let facing = 0,
	opposition = 0,
	settleFrame = 0,
	depart = 0;
function walkEast(n: number) {
	if (!sprite.classList.contains("east")) sprite.className = "bo walk east";
	pose.style.backgroundPosition = `${(n % 6) * 20}% ${Math.floor(n / 6) * 20}%`;
}
function restSprite() {
	leftWalk.reset();
	facing = opposition = depart = 0;
	sprite.className = "bo";
	pose.style.backgroundPosition = "";
}
function settle() {
	let last = performance.now();
	function finish(now: number) {
		if (travelling) return;
		if (!leftWalk.active || isStill()) {
			restSprite();
			return;
		}
		leftWalk.paint(sprite, now - last, 0, false);
		last = now;
		settleFrame = requestAnimationFrame(finish);
	}
	settleFrame = requestAnimationFrame(finish);
}
function draw() {
	const t = interpolate([0, 1, 2, 3], p),
		s = clamp(Math.round(t), 0, 3);
	render(s);

	const [x, y, position] = travelScene(
		t,
		narrow.matches,
		el.clientWidth,
		el.clientHeight,
	);
	const dx = `${x}px`,
		dy = `${y}px`;
	const dir = Math.sign(p - prev);
	sprite.style.transform = `translate3d(${dx},${dy},0) translate(-50%,-96%)`;
	if (travelling && !isStill() && p !== prev) {
		const travel = Math.abs(position - movement);
		if (!facing) {
			depart += travel;
			if (depart < 1.2) {
				prev = p;
				movement = position;
				return;
			}
			facing = dir;
		}
		if (dir && dir !== facing) {
			opposition += travel;
			if (opposition >= 1.35) {
				facing = dir;
				opposition = 0;
			}
		} else opposition = 0;
		if (facing < 0 || leftWalk.active) {
			leftWalk.paint(sprite, pace, travel, facing < 0);
		} else {
			foot += Math.min(
				travel / Math.max(0.5, (sprite.clientWidth * 11) / 554),
				Math.max(0.25, pace / 29),
			);
			const n = Math.floor(foot) % 36;
			walkEast(n);
		}
	} else if (isStill() || !travelling) {
		restSprite();
	}
	prev = p;
	movement = position;
}
function tick(now: number) {
	const delta = Math.min(50, now - (time || now - 16));
	time = now;
	frame = 0;
	pace = delta;
	const gap = target - p;
	if (isStill() || Math.abs(gap) < 0.00015) p = target;
	else p += gap * (1 - Math.exp(-delta / 92));
	if (p !== prev) {
		clearTimeout(stopTimer);
		cancelAnimationFrame(settleFrame);
		travelling = true;
	}
	draw();
	if (p !== target) frame = requestAnimationFrame(tick);
	else {
		time = 0;
		clearTimeout(stopTimer);
		if (travelling)
			stopTimer = window.setTimeout(
				() => {
					travelling = false;

					if (leftWalk.active && !isStill()) settle();
					else restSprite();
				},
				leftWalk.active ? 45 : 115,
			);
	}
}
function readScroll() {
	const next = clamp(scrollY / trailLength(), 0, 1);
	if (next === target && p === target) return;
	target = next;
	if (!frame) frame = requestAnimationFrame(tick);
}
let journey = 0;
function interrupt() {
	cancelAnimationFrame(journey);
	journey = 0;
}
window.addEventListener("wheel", interrupt, { passive: true });
window.addEventListener("touchstart", interrupt, { passive: true });
window.addEventListener("keydown", (e) => {
	if (
		[
			"ArrowUp",
			"ArrowDown",
			" ",
			"PageDown",
			"PageUp",
			"Home",
			"End",
			"Tab",
		].includes(e.key)
	)
		interrupt();
});
function go(n: number) {
	const next = clamp(n, 0, chapters.length - 1);
	if (location.hash)
		history.replaceState(null, "", location.pathname + location.search);
	if (scrollY > trailLength()) $("#brand").focus({ preventScroll: true });
	interrupt();
	const end = Math.round(trailLength() * chapters[next]),
		from = scrollY;
	if (isStill()) {
		scrollTo(0, end);
		return;
	}
	const duration = clamp(600 + Math.abs(chapters[next] - p) * 1340, 600, 1800);
	const at = performance.now();
	function move(now: number) {
		const u = clamp((now - at) / duration, 0, 1);
		scrollTo(0, from + (end - from) * (0.5 - 0.5 * Math.cos(u * Math.PI)));
		journey = u < 1 ? requestAnimationFrame(move) : 0;
	}
	journey = requestAnimationFrame(move);
}
window.addEventListener("hashchange", interrupt);
window.addEventListener("scroll", readScroll, { passive: true });
window.addEventListener("resize", () => {
	clearTimeout(resizeTimer);
	resizeTimer = window.setTimeout(() => {
		travelling = false;
		draw();
		readScroll();
	}, 80);
});
function walkIn() {
	if (isStill() || scrollY !== 0) return;

	const before = performance.now();
	let start = 0;
	const nudge = (now: number) => {
		const t = clamp((now - before - 150) / 1350, 0, 1);
		if (scrollY || travelling || modal.open || isStill()) {
			cancel();
			return;
		}
		if (t < 1) {
			const n = Math.floor(t * 29) % 36;
			walkEast(n);
			sprite.style.translate = `${-55 * (1 - t)}% 0`;
			start = requestAnimationFrame(nudge);
		} else {
			sprite.style.translate = "";
			sprite.className = "bo";
			pose.style.backgroundPosition = "";
		}
	};
	start = requestAnimationFrame(nudge);
	function cancel() {
		cancelAnimationFrame(start);
		sprite.style.translate = "";
		if (!travelling) restSprite();
	}
	window.addEventListener("scroll", cancel, { once: true, passive: true });
	document.addEventListener(
		"click",
		(e) => {
			if (e.target instanceof Element && !e.target.closest(".weather"))
				cancel();
		},
		{ once: true },
	);
}

function dialog(name: string) {
	interrupt();
	$("#local").hidden = name !== "local";
	$("#menu").hidden = name !== "menu";
	modal.setAttribute("aria-labelledby", `${name}Title`);
	if (!modal.open) modal.showModal();
	modal.scrollTop = 0;
	modal.querySelector("button")?.focus();
}
document.addEventListener("click", (e) => {
	if (e.target === modal) {
		const r = modal.getBoundingClientRect();
		if (
			e.clientX < r.left ||
			e.clientX > r.right ||
			e.clientY < r.top ||
			e.clientY > r.bottom
		)
			modal.close();
	}
	const b = e.target instanceof Element ? e.target.closest("button") : null;
	if (!b) return;
	const a = b.dataset;
	if (a.jump) {
		if (modal.open) modal.close();
		interrupt();
		jumpTo(a.jump, step);
	} else if (a.go !== undefined) {
		if (modal.open) modal.close();
		go(Number(a.go));
	} else if ("next" in a) go((step + 1) % 4);
	else if ("prev" in a) go(Math.max(0, step - 1));
	else if (a.open) dialog(a.open);
});
document.addEventListener("keydown", (e) => {
	if (
		e.altKey ||
		e.metaKey ||
		e.ctrlKey ||
		e.shiftKey ||
		modal.open ||
		scrollY > trailLength() + 1
	)
		return;
	if (
		e.target instanceof Element &&
		e.target.closest("details,input,textarea,select,pre")
	)
		return;
	if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
	e.preventDefault();
	go(step + (e.key === "ArrowRight" ? 1 : -1));
});
function syncMotion() {
	const off = isStill();
	document.documentElement.classList.toggle("still-frame", off);
	const button = $<HTMLButtonElement>("#motion");
	button.disabled = prefersStill();
	button.title = prefersStill()
		? "Reduced motion enabled"
		: off
			? "Resume motion"
			: "Pause motion";
	button.setAttribute("aria-label", button.title);
	if (off) {
		interrupt();
		cancelAnimationFrame(settleFrame);
		clearTimeout(stopTimer);
		sprite.style.translate = "";
		travelling = false;
		restSprite();
		readScroll();
	}
}
$("#motion").onclick = () => setPaused(!isStill());
onMotionChange(syncMotion);
syncMotion();
p = prev = target = clamp(scrollY / trailLength(), 0, 1);
draw();
weatherSystem(el);
walkIn();
