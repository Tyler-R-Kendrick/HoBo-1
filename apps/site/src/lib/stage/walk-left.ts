import { clamp } from "./trail-logic";
export const leftWalk = (() => {
	const TAU = Math.PI * 2,
		ink = "#000",
		paper = "#fff";
	const smooth = (value: number) => {
		const t = clamp(value, 0, 1);
		return t * t * (3 - 2 * t);
	};
	const mix = (a: number, b: number, t: number) => a + (b - a) * t;
	const coat = new Path2D(`
    M 113 55
    Q 97 34 78 45 Q 95 44 104 57 Q 96 52 88 54 L 98 60
    Q 83 55 70 64 Q 85 61 93 66 Q 75 68 62 82 L 80 74
    Q 72 79 64 92 L 78 85 Q 72 94 59 101 L 68 100
    Q 57 108 56 115 L 69 107 Q 55 120 49 137 L 63 127
    Q 58 138 48 149 L 60 142 Q 51 152 51 169 Q 56 160 62 155
    L 59 171 L 66 166 Q 65 175 58 184 Q 66 181 72 173
    Q 72 185 67 195 L 77 186 L 79 195 L 86 183
    Q 84 194 87 201 L 94 192 L 93 201 L 100 196 L 101 202 L 112 194
    L 109 207 L 120 198 L 117 204 L 126 198 L 121 211 Q 131 207 139 196
    L 137 206 L 147 198 L 151 201 L 149 192 L 155 199
    Q 160 196 161 182 L 164 197 L 170 183 L 176 191 L 174 169
    Q 178 172 180 180 L 181 166 L 190 174 Q 188 155 181 145 L 192 161
    L 190 148 L 202 155 Q 191 144 185 124 L 200 136 Q 194 122 183 109
    L 197 121 L 187 106 Q 196 110 205 110 Q 193 105 181 92
    L 186 95 Q 184 88 175 84 Q 185 85 193 93 Q 186 83 175 79
    L 190 75 Q 171 76 159 68 L 176 69 Q 166 60 150 62 Q 161 51 180 57
    Q 159 48 142 60 L 152 49 Q 143 53 135 59 L 124 54 Z`);
	const sole = new Path2D(
		"M1 -1.8 Q3 1 1.1 2 L-13 2 Q-17.5 1.8 -16 -1 Q-14.5 -4.5 -9.5 -3.8 L-1 -2.6 Z",
	);
	const cloth = new Path2D(
		"M-4 1 C-6 11 -22 25 -19 39 C-15 58 20 59 20 36 C20 23 9 12 4 1 Z",
	);
	const bow = new Path2D(
		"M-2 -3 Q-15 -11 -12 -23 Q-8 -27 0 -11 Q6 -25 11 -23 Q15 -12 3 -3 Z",
	);
	const tie = new Path2D(
		"M-6 -3 Q-5 -6 0 -4 Q5 -6 6 -3 Q8 1 4 3 L-4 4 Q-8 3 -6 -3 Z",
	);
	const pivotX = 125,
		floor = 225.5,
		stride = 152;
	function pose(
		c: CanvasRenderingContext2D,
		phase: number,
		turn: number,
		gait: number,
	) {
		const a = phase * TAU,
			w = smooth(turn),
			walk = smooth(gait);
		const bob = walk * (3.25 * Math.cos(2 * a - 0.7) - 2.75);
		const roll = walk * (0.011 * Math.sin(a - 0.55) - 0.012);
		const follow = walk * Math.sin(2 * a - 1.25),
			swing = Math.cos(a) * walk;
		const tilt = walk * 2.05 * Math.sin(2 * a - 1.75);
		const crest = new Path2D(`M114 59 Q95 30 ${82 + tilt} 24 Q100 26 116 54
     Q112 42 ${109 + tilt} 34 Q121 41 125 51 Q128 34 ${117 + tilt} 15
     Q129 30 128 54 Q137 30 ${151 + tilt} 18 Q134 39 131 57
     Q147 32 ${169 + tilt} 39 Q150 39 135 66 L117 73 Z`);
		const stroke = (p: Path2D, col: string, width: number) => {
			c.strokeStyle = col;
			c.lineWidth = width;
			c.stroke(p);
		};
		const fill = (p: Path2D, col: string) => {
			c.fillStyle = col;
			c.fill(p);
		};
		function disk(x: number, y: number, rx: number, ry: number, col: string) {
			c.beginPath();
			c.ellipse(x, y, rx, ry, 0, 0, TAU);
			c.fillStyle = col;
			c.fill();
		}
		function line(x: number, y: number, x1: number, y1: number) {
			const p = new Path2D();
			p.moveTo(x, y);
			p.lineTo(x1, y1);
			return p;
		}
		function place(x: number, y: number, r: number, body: () => void) {
			c.save();
			c.translate(x, y);
			c.rotate(r);
			body();
			c.restore();
		}

		function leg(near: boolean, rim: boolean) {
			const u = (phase + (near ? 0 : 0.5)) % 1,
				t = Math.max(0, 2 * u - 1);
			const side = near ? 1 : -1;
			const reach = u <= 0.5 ? u - 0.25 : 0.25 + 0.5 * t - smooth(t);
			const x = mix(
				pivotX + side * (25 - 6 * w),
				pivotX + side * 3 + stride * reach,
				walk,
			);
			const rise = Math.sin(t * Math.PI) ** 2;
			const lift = (17 + 5 * Math.cos(t * Math.PI)) * rise * walk;
			const toe =
				walk *
				(u <= 0.5
					? 0.31 * (1 - smooth(u / 0.095)) - 0.47 * smooth((u - 0.385) / 0.115)
					: -0.47 -
						0.36 * Math.sin(Math.PI * t) ** 2 +
						0.78 * smooth((t - 0.25) / 0.66));
			const y = floor - lift - 16 * Math.max(0, -Math.sin(toe));
			const hip = mix(pivotX + side * 21, pivotX + side * 8, walk);
			const shin = new Path2D();
			shin.moveTo(hip, 181 + bob);
			shin.quadraticCurveTo(
				(hip + x) / 2 + side * 3 - 16 * rise * walk,
				203 + bob - lift * 0.52,
				x,
				y,
			);
			stroke(shin, rim ? paper : ink, rim ? 9.2 : 3.6);
			place(x, y, toe, () => {
				if (near && w < 1) {
					disk(0, -0.5, rim ? 6 : 3.1, rim ? 5.4 : 2.5, rim ? paper : ink);
					const toeDirection = 2 * smooth((w - 0.04) / 0.68) - 1;
					if (Math.abs(toeDirection) < 0.15) return;
					c.scale(toeDirection, 1);
				}
				if (rim) stroke(sole, paper, 5.8);
				fill(sole, rim ? paper : ink);
			});
		}

		const edge = smooth(turn / 0.31),
			behind = smooth((turn - 0.31) / 0.69);
		const back = turn >= 0.31;
		const knotX = mix(26, 19, edge) + 208 * behind + follow * 1.7;
		const knotY = 85 - 5 * w - 3 * Math.sin(w * Math.PI) + follow * 2.1;
		const endX = mix(111, 43, edge) + 102 * behind;
		const endY = 168 - 6 * w - tilt;
		const handX = mix(endX, knotX, 0.26),
			handY = mix(endY, knotY, 0.26);
		function stick(rim: boolean) {
			const p = line(endX, endY, knotX, knotY);
			const end = line(knotX, knotY, knotX + mix(-17, 17, w), knotY - 5);
			const arm = new Path2D();
			arm.moveTo(mix(72, 57, edge) + 86 * behind, 154);
			arm.quadraticCurveTo(handX - 9, handY + 18, handX, handY);
			stroke(arm, paper, rim ? 8.4 : 3);
			for (const stick of [p, end]) {
				stroke(stick, rim ? paper : ink, rim ? 11 : 5.9);
				if (!rim) stroke(stick, paper, 3.05);
			}
			disk(handX, handY, 5.2, 5.5, paper);
			if (!rim) disk(handX, handY + 0.8, 4.1, 4.8, ink);
			place(
				knotX,
				knotY,
				walk * (0.089 * Math.sin(2 * a - 1.9) + 0.035 * swing - 0.07),
				() => {
					for (const path of [cloth, bow, tie]) {
						if (rim) stroke(path, paper, 8);
						fill(path, paper);
						if (!rim) stroke(path, ink, 2.15);
					}
					if (!rim) {
						stroke(new Path2D("M-2 4Q1 9 1 14M0 -4L0 -11"), ink, 1.55);
					}
				},
			);
		}
		function face() {
			const shift = 12.8 * w + 1.4 * swing;
			for (const side of [-1, 1]) {
				const x = 120.5 + side * (21 - 1.5 * w) - shift;
				const y = 111.6 - 0.65 * side * w;
				const pupilX = x - mix(1.5 * side, 4.05 + 0.35 * side, w);
				disk(x, y, 14.35 + side * 0.95 * w, 16.28, paper);
				disk(pupilX, y + 0.3, 8.8, 9.65, ink);
				disk(pupilX + 3.3, y - 3.3, 2.4, 2.65, paper);
			}
		}
		function frontArm(rim: boolean) {
			const shoulder = mix(179, 148, w),
				x = mix(189, 146, w) + swing * 19;
			const y = mix(177, 181, w) - 5.3 * swing * swing;
			const arm = new Path2D();
			arm.moveTo(shoulder, 149);
			arm.quadraticCurveTo(shoulder + mix(10, 6, w) + swing * 4, 167, x, y);
			stroke(arm, paper, rim ? 8.4 : 3.1);
			disk(x, y, rim ? 6.6 : 4.2, rim ? 7 : 4.2, paper);
			if (!rim && w < 0.2)
				disk(x, y, 3.7 * (1 - w * 5), 4.1 * (1 - w * 5), ink);
		}
		c.resetTransform();
		c.clearRect(0, 0, c.canvas.width, c.canvas.height);
		c.setTransform(
			c.canvas.width / 319,
			0,
			0,
			c.canvas.height / 266,
			(c.canvas.width * 56) / 319,
			(c.canvas.height * 18) / 266,
		);
		c.lineJoin = "round";
		c.lineCap = "round";

		for (const rim of [true, false]) {
			leg(false, rim);
			leg(true, rim);
			place(125, 196 + bob, roll, () => {
				c.translate(-125, -196);
				if (back) stick(rim);
				if (rim) {
					stroke(coat, paper, 5.7);
					stroke(crest, paper, 5.7);
				}
				fill(coat, rim ? paper : ink);
				fill(crest, rim ? paper : ink);
				if (!rim) face();
				if (!back) stick(rim);
				frontArm(rim);
			});
		}
	}
	let phase = 0.5,
		turn = 0,
		effort = 0,
		canvas: HTMLCanvasElement,
		ctx: CanvasRenderingContext2D | null;
	function paint(
		sprite: HTMLElement,
		delta: number,
		distance: number,
		toward: boolean,
	) {
		if (!canvas || canvas.parentNode !== sprite) {
			canvas = document.createElement("canvas");
			canvas.className = "left-pose";
			canvas.setAttribute("aria-hidden", "true");
			canvas.width = 638;
			canvas.height = 532;
			ctx = canvas.getContext("2d");
			sprite.appendChild(canvas);
		}

		delta = clamp(delta, 0, 46);
		turn = clamp(turn + ((toward ? 1 : -1) * delta) / 218, 0, 1);
		const units = (distance * 223) / sprite.clientWidth;
		const rate = units / Math.max(delta, 1);
		const load = toward ? smooth((rate - 0.009) / 0.035) : 0;
		const change = delta / (load > effort ? 138 : 182);
		effort += clamp(load - effort, -change, change);

		phase = (phase + Math.min(units / stride, delta * 0.00194)) % 1;
		if (!ctx) return;
		pose(ctx, phase, turn, Math.min(effort, turn * 1.25));
		sprite.className = "bo walk west";
	}
	function reset() {
		turn = effort = 0;
		phase = 0.5;
	}
	return {
		paint,
		reset,
		get active() {
			return turn > 0;
		},
	};
})();
