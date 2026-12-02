import type { Chart, ChartConfiguration } from 'chart.js';
import { mapType } from './ddnet/helpers';
import {
	date,
	datetime,
	duration,
	durationFull,
	durationMinutes,
	escapeHTML,
	getPlayerSkinBatch,
	dayMonth,
	month,
	time
} from './helpers';
import type { m as messages } from './paraglide/messages';
import type { YearlyData } from './query/engine';
import { createRng, stringHash } from './pose';
import { getSkinData } from './stores/skins';
import normalSkins from '$lib/normal-skins.json';
import type { DDStatsProfile } from '../routes/ddstats/[name]/+server';

export interface CardTextItem {
	type: 't';
	text: string;
	rotation?: number;
	max?: number;
	x?: number;
	t?: number;
	b?: number;
}

export interface CardBannerItem {
	type: 'b';
	bg: string;
	color?: string;
	text: string;
	rotation?: number;
	px?: number;
	py?: number;
	x?: number;
	t?: number;
	b?: number;
	// min-width
	minW?: number;
	// no wrap
	nr?: boolean;
}

export type CardItem = CardTextItem | CardBannerItem;
type Skin = { n?: string; b?: number; f?: number };

export interface CardData {
	/** DDNet's colour for this map's difficulty: tints the room behind the deck */
	tint?: string;
	border?: string;
	titles?: { bg: string; color: string; text: string }[];
	content?: CardItem[];
	w?: number;
	h?: number;
	l?: number;
	t?: number;
	r?: number;
	b?: number;
	background?: string;
	mapper?: string;
	format?: string;
	leftTeeTop?: number;
	leftTeeSkin?: Skin | 'player' | null;
	rightTeeTop?: number;
	rightTeeSkin?: Skin | 'player' | null;
	swarm?: {
		t?: number;
		r?: number;
		l?: number;
		b?: number;
		vx: number;
		vy: number;
		delay: number;
		skin: Skin;
		emote: number;
		angle: number;
		var: number;
	}[];
	noBackdrop?: boolean;
	/** one entry per day of the year: drawn as a ring of ticks */
	ring?: number[];
	/** [solo, team] finishes: drawn as a donut */
	share?: [number, number];
	/** one [start, end] per row, 0..1 along a timeline the card draws */
	bars?: [number, number][];
	/** labels under that timeline */
	ticks?: { x: number; label: string }[];
	/** cumulative personal bests per week: drawn as a rising line */
	spark?: number[];
	chart?: ChartConfiguration;
}

export const generateCards = async (
	maps: {
		name: string;
		thumbnail: string;
		type: string;
		points: number;
		difficulty: number;
		mapper: string;
		release: string;
		width: number;
		height: number;
		tiles: string[];
	}[],
	data: {
		name: string;
		tz: string;
		year: number;
	},
	profile: Promise<DDStatsProfile> | undefined,
	d: Partial<YearlyData>,
	m: typeof messages,
	locale: string,
	progress: (percent: number) => void
) => {
	const skinTasks: { name: string; resolve: (skin: Skin) => void }[] = [];

	const getPlayerSkin = (name: string) => {
		return new Promise<Skin>((resolve) => {
			skinTasks.push({ name, resolve });
		});
	};

	const runTasks = async () => {
		const batchSize = 64;

		for (let i = 0; i < skinTasks.length; i += batchSize) {
			const batch = skinTasks.slice(i, i + batchSize);
			const skins = await getPlayerSkinBatch(batch.map((task) => task.name));
			for (let j = 0; j < batch.length; j++) {
				batch[j].resolve(skins[j]);
			}
			progress((i + batchSize) / skinTasks.length);
		}

		skinTasks.length = 0;
		progress(1);
	};

	const cards = await generateCardsInternal(
		getPlayerSkin,
		maps,
		data,
		profile ? await profile : {},
		d,
		m,
		locale
	);
	await runTasks();
	return cards;
};

/** how many bars the sitting chart will draw before it starts bucketing */
const BAR_LIMIT = 160;

const generateCardsInternal = async (
	getPlayerSkin: (name: string) => Promise<Skin>,
	maps: {
		name: string;
		thumbnail: string;
		type: string;
		points: number;
		difficulty: number;
		mapper: string;
		release: string;
		width: number;
		height: number;
		tiles: string[];
	}[],
	data: {
		name: string;
		tz: string;
		year: number;
	},
	profile: DDStatsProfile,
	d: Partial<YearlyData>,
	m: typeof messages,
	locale: string
) => {
	const getMapper = (name: string) => maps?.find((map) => map.name == name)?.mapper || '[REDACTED]';
	const mapHasBonus = (name: string) =>
		maps?.find((map) => map.name == name)?.tiles?.includes('BONUS');
	const bgMap = (name: string) =>
		maps?.find((map) => map.name == name)?.thumbnail || '/assets/yearly/bif.png';

	const mapFormat = (map: string) => {
		return `${escapeHTML(map)} <span class="text-[0.8em] text-gray-300">by <span class="font-semibold text-white">${escapeHTML(getMapper(map))}</span></span>`;
	};

	const seed = stringHash(data.name);
	const rng = createRng(seed);

	const sample = (names: string[], num: number) => {
		names = [...names];
		for (let i = names.length - 1; i > 0; i--) {
			const j = Math.floor(rng() * (i + 1));
			[names[i], names[j]] = [names[j], names[i]];
		}
		return names.slice(0, num);
	};

	/**
	 * One bar per finish stops scaling: a sitting can hold thousands of them, and
	 * that many animated rects locks the tab up for a minute. Two rules decide
	 * what merges:
	 *
	 * - visual distance: a bar is drawn at least MIN_BAR_PX wide, so a gap
	 *   narrower than that is already touching it on screen. Nothing is lost by
	 *   merging it, and everything is gained by not drawing it: thousands of
	 *   finishes a few minutes apart are one solid stretch, and should look like
	 *   one.
	 * - the count limit: past that, the smallest gaps go first, so the strip
	 *   keeps its shape instead of dissolving into a smear.
	 */
	const mergeBars = (runs: [number, number][], limit: number): [number, number][] => {
		if (runs.length <= limit) return runs;
		// the axis is 420 units wide on a 512 card and bars are never under 4px
		let threshold = 4.5 / 420;
		for (;;) {
			const merged: [number, number][] = [];
			for (const run of runs) {
				const last = merged[merged.length - 1];
				if (last && run[0] - last[1] < threshold) last[1] = Math.max(last[1], run[1]);
				else merged.push([run[0], run[1]]);
			}
			if (merged.length <= limit || threshold >= 1) return merged;
			threshold *= 1.7;
		}
	};

	const generateSwarm = (names: string[], mode: 'player' | 'skin') => {
		// Generate swarm entries for each team member
		const swarmEntries: NonNullable<CardData['swarm']> = [];
		const cardW = 512;
		const cardH = 512;
		const centerX = cardW / 2;
		const centerY = cardH / 2;

		const deg2rad = Math.PI / 180;
		const delta = 1 / names.length;

		let indexes = Array.from({ length: names.length }, (_, i) => i);
		for (let i = names.length - 1; i > 0; i--) {
			const j = Math.floor(rng() * (i + 1));
			[indexes[i], indexes[j]] = [indexes[j], indexes[i]];
		}

		const delayDelta = 1.5 / (names.length - 1);

		for (let i = 0; i < names.length; i++) {
			// Random angle for this member (distribute evenly with some variance)
			// a full ring: the gap in it used to hold the badge, which now sits
			// under the card instead
			const baseDeg = i * delta * 360 + 140;
			const baseAngle = (baseDeg + rng() * Math.max(delta * 360 - 8, 0)) * deg2rad;
			const angle = baseAngle;

			// Direction vector
			const dirX = Math.cos(angle);
			const dirY = Math.sin(angle);

			// Calculate corner proximity - corners are at 45°, 135°, 225°, 315°
			const normalizedAngle = ((((angle * 180) / Math.PI) % 360) + 360) % 360;
			const cornerAngles = [45, 135, 225, 315];
			const minCornerDist = Math.min(
				...cornerAngles.map((c) =>
					Math.min(Math.abs(normalizedAngle - c), 360 - Math.abs(normalizedAngle - c))
				)
			);
			const linearProximity = 1 - minCornerDist / 45;
			const cornerProximity = Math.pow(linearProximity, 8); // More concentrated near corners
			const cornerOffset = -cornerProximity;
			const edgeOffset = 1 + (rng() * 4.2 - 3.0);

			// Find intersection with card boundary using robust line-rect intersection
			const intersections: Array<{ t: number; edge: string; x: number; y: number }> = [];

			// Left edge (x = 0)
			if (Math.abs(dirX) > 0.0001) {
				const tLeft = (0 - centerX) / dirX;
				if (tLeft > 0) {
					const yLeft = centerY + tLeft * dirY;
					if (yLeft >= 0 && yLeft <= cardH) {
						intersections.push({ t: tLeft, edge: 'left', x: 0, y: yLeft });
					}
				}
			}

			// Right edge (x = cardW)
			if (Math.abs(dirX) > 0.0001) {
				const tRight = (cardW - centerX) / dirX;
				if (tRight > 0) {
					const yRight = centerY + tRight * dirY;
					if (yRight >= 0 && yRight <= cardH) {
						intersections.push({ t: tRight, edge: 'right', x: cardW, y: yRight });
					}
				}
			}

			// Top edge (y = 0)
			if (Math.abs(dirY) > 0.0001) {
				const tTop = (0 - centerY) / dirY;
				if (tTop > 0) {
					const xTop = centerX + tTop * dirX;
					if (xTop >= 0 && xTop <= cardW) {
						intersections.push({ t: tTop, edge: 'top', x: xTop, y: 0 });
					}
				}
			}

			// Bottom edge (y = cardH)
			if (Math.abs(dirY) > 0.0001) {
				const tBottom = (cardH - centerY) / dirY;
				if (tBottom > 0) {
					const xBottom = centerX + tBottom * dirX;
					if (xBottom >= 0 && xBottom <= cardW) {
						intersections.push({ t: tBottom, edge: 'bottom', x: xBottom, y: cardH });
					}
				}
			}

			// Find the closest intersection
			if (intersections.length === 0) {
				// Fallback: just don't push it
				continue;
			}

			// Sort by distance and take the closest
			intersections.sort((a, b) => a.t - b.t);
			const closest = intersections[0];

			// Position at the edge (as percentage)
			const edgeX = (closest.x / cardW) * 100;
			const edgeY = (closest.y / cardH) * 100;

			// Determine which edge and set position
			const entry: NonNullable<CardData['swarm']>[0] = {
				vx: -dirX,
				vy: -dirY,
				delay: indexes[i] * delayDelta + 0.5,
				skin: { n: 'default' },
				emote: Math.floor(rng() * 4),
				angle: (-angle * 180 + 10 * rng()) / Math.PI + 165,
				var: rng() * 10 - 5
			};

			const member = names[i];
			if (mode === 'player') {
				getPlayerSkin(member).then((skin) => {
					entry.skin = skin;
				});
			} else {
				entry.skin = { n: member };
			}

			// Set position based on which edge was hit
			// For left/right edges: use t for vertical positioning
			// For top/bottom edges: use l for horizontal positioning
			if (closest.edge === 'left') {
				entry.l = -edgeOffset - cornerOffset * 1.5;
				entry.t = edgeY;
			} else if (closest.edge === 'right') {
				entry.r = -edgeOffset - cornerOffset * 1.5;
				entry.t = edgeY;
			} else if (closest.edge === 'top') {
				entry.t = -edgeOffset - cornerOffset * 3.5 - 1.0;
				entry.l = edgeX;
			} else if (closest.edge === 'bottom') {
				entry.b = -edgeOffset - cornerOffset * 3.5;
				entry.l = edgeX;
			}

			swarmEntries.push(entry);
		}

		return swarmEntries;
	};

	const tz = data.tz;

	const cards: CardData[] = [];
	const allTitles: { bg: string; color: string; text: string; exclude?: boolean }[] = [];

	if (d.tp && d.lp != null && d.tp - d.lp > 0) {
		let firstWord;
		let enderLevel = 1;
		const titles: { bg: string; color: string; text: string }[] = [];
		if (d.lp == 0) {
			titles.push({ bg: '#ffba08', color: '#000', text: m.title_new_beginning() });
		}

		if (d.tp >= 10000) {
			firstWord = m.card_points_word_10000();
			titles.push({ bg: '#ffba08', color: '#000', text: m.title_points_30000() });
			enderLevel = 3;
		} else if (d.tp >= 3000) {
			firstWord = m.card_points_word_3000();
			enderLevel = 2;
		} else {
			firstWord = m.card_points_word();
			enderLevel = 1;
		}

		const delta = d.tp - d.lp;
		let verse_a;
		if (delta >= 5000) {
			verse_a = m.card_points_verse_a_5000();
			enderLevel = Math.max(enderLevel, 3);
			titles.push({ bg: '#dc2f02', color: '#fff', text: m.title_full_throttle() });
		} else if (delta >= 1000) {
			verse_a = m.card_points_verse_a_1000();
			enderLevel = Math.max(enderLevel, 2);
		} else {
			verse_a = m.card_points_verse_a();
			enderLevel = Math.max(enderLevel, 1);
		}

		let verse_b = '';
		if (enderLevel == 3) {
			verse_b = m.card_points_verse_b_3();
		} else if (enderLevel == 2) {
			verse_b = m.card_points_verse_b_2();
		} else {
			verse_b = m.card_points_verse_b();
		}

		// 今年分数
		allTitles.push(...titles);
		if (d.lp == 0) {
			cards.push({
				titles,
				content: [
					{
						type: 't',
						text: m.card_points_verse_new({ year: data.year, word: firstWord })
					},
					{ type: 'b', bg: '#fdd300', color: '#000', text: `${d.tp - d.lp} pts`, rotation: 4 },
					{
						type: 't',
						text: `${verse_b}`
					}
				],
				background: '/assets/yearly/sb.png',
				leftTeeTop: 5,
				leftTeeSkin: 'player',
				mapper: mapFormat('SKYBOW')
			});
		} else {
			cards.push({
				titles,
				content: [
					{
						type: 't',
						text: m.card_points_verse({ year: data.year, word: firstWord, points: d.tp })
					},
					{
						type: 't',
						text: `${verse_a}`
					},
					{ type: 'b', bg: '#fdd300', color: '#000', text: `${d.tp - d.lp} pts`, rotation: 4 },
					{
						type: 't',
						text: `${verse_b}`
					}
				],
				background: '/assets/yearly/ssu.png',
				leftTeeTop: 5,
				leftTeeSkin: 'player',
				mapper: mapFormat('Sunny Side Up')
			});
		}

		// 今年分数增长图
		if (d.graph_p && d.graph_p.length > 0) {
			let min = d.graph_p[0];
			let max = d.graph_p[d.graph_p.length - 1];

			min = Math.floor(min / 500) * 500;
			max = Math.ceil(max / 500) * 500;

			if (max - min < 1000) {
				max = min + 1000;
			}

			const steps = (max - min) / 500;
			let stepSize = 500;
			const ticksLimit = 4;
			if (steps > ticksLimit) {
				let i = ticksLimit;
				while (i >= 1) {
					if ((max - min) % i === 0) {
						stepSize = (max - min) / i;
						break;
					}
					i--;
				}
				if (i == 0) {
					stepSize = (max - min) / ticksLimit;
				}
			}

			cards.push({
				b: 80,
				content: [
					{
						type: 'b',
						bg: '#fdd300',
						color: '#000',
						rotation: -1,
						text: `<div class="text-[0.8em]">${m.card_chart_points({ year: data.year })}</div>`
					}
				],
				chart: {
					type: 'line',
					data: {
						labels: d.graph_p.map((_, i) => i + 1),
						datasets: [
							{
								data: d.graph_p,
								borderColor: '#fdd300',
								backgroundColor: 'rgba(253,211,0,0.14)',
								fill: true,
								pointRadius: 0,
								tension: 0.2,
								borderWidth: 5,
								borderCapStyle: 'round'
							}
						]
					},
					options: {
						layout: {
							padding: {
								top: 512 * 0.2,
								bottom: 0,
								left: 0,
								right: 20
							}
						},
						plugins: {
							legend: { display: false }
						},
						scales: {
							x: {
								display: true,
								grid: { color: 'rgba(255,255,255,0.16)', drawTicks: false, tickColor: 'rgba(255,255,255,0.16)' },
								ticks: {
									color: '#0000',
									align: 'inner',
									padding: 10,
									maxRotation: 0,
									crossAlign: 'near',

									callback: function (_, index) {
										if (index === 0) return data.year - 1;
										if (index === d.graph_p!.length - 1) return data.year;
										return '';
									}
								}
							},
							y: {
								display: true,
								grid: { color: 'rgba(255,255,255,0.16)', drawTicks: false, tickColor: 'rgba(255,255,255,0.16)' },
								ticks: {
									padding: 20,
									stepSize,
									precision: 0,
									color: '#0000',
									align: 'inner'
								},
								min,
								max
							}
						}
					}
				},
				background: '/assets/yearly/ssu2.png',
				mapper: mapFormat('Slippy Slide Up')
			});
		}
	} else if (d.tp === 0) {
		const titles = [{ bg: '#ffba08', color: '#000', text: m.title_new_beginning() }];
		allTitles.push(...titles);
		cards.push({
			titles,
			content: [
				{
					type: 't',
					text: m.card_no_points_verse_1({ year: data.year })
				},
				{
					type: 't',
					text: m.card_no_points_verse_2()
				}
			],
			background: '/assets/yearly/lf.png',
			mapper: mapFormat('Lavender Forest')
		});
	} else if (d.tp != null) {
		const titles = [{ bg: '#b7b7a4', color: '#000', text: m.title_returning_voyage() }];
		allTitles.push(...titles);
		cards.push({
			titles,
			content: [
				{
					type: 't',
					text: m.card_returning_voyage_verse_1({ year: data.year, points: d.tp })
				},
				{
					type: 't',
					text: m.card_returning_voyage_verse_2()
				},
				{
					type: 't',
					text: m.card_returning_voyage_verse_3()
				},
				{
					type: 't',
					text: m.card_returning_voyage_verse_4()
				},
				{
					type: 'b',
					bg: '#fdd300',
					color: '#000',
					text: m.card_returning_voyage_verse_5(),
					rotation: -4
				},
				{
					type: 't',
					text: m.card_returning_voyage_verse_6()
				}
			],
			background: '/assets/yearly/castle-echos.png',
			mapper: mapFormat('Castle Echos')
		});
	}

	if (d.ff && d.ff[0] && d.ff[1]) {
		// 首次记录
		const titles = [];

		const veteranYears = Math.floor(d.ff[2] / 31557600 / 5) * 5;
		if (veteranYears >= 5) {
			titles.push({
				bg: '#6b21a8',
				color: '#fff',
				text: m.title_veteran({ years: veteranYears }),
				exclude: true
			});
		}

		allTitles.push(...titles);

		let years = (d.ff[2] / 31557600).toFixed(1);
		if (years.endsWith('.0')) {
			years = years.slice(0, -2);
		}

		cards.push({
			titles,
			content: [
				{
					type: 't',
					text: m.card_first_finish_verse_1()
				},
				{
					type: 'b',
					text: datetime(new Date(d.ff[1] * 1000), tz, locale),
					bg: '#fdd300',
					color: '#000',
					rotation: -4
				},
				{
					type: 't',
					text: m.card_first_finish_verse_2({ map: escapeHTML(d.ff[0]) })
				},
				{
					type: 't',
					text: m.card_first_finish_verse_3()
				},
				{
					type: 'b',
					text: m.unit_years({ count: years }),
					bg: '#fdd300',
					color: '#000',
					rotation: 4
				},
				{
					type: 't',
					text: m.card_first_finish_verse_4()
				}
			],
			background: '/assets/yearly/r.png',
			mapper: mapFormat('Romantic')
		});
	}

	if (d.mpg) {
		// 分数成就
		const titles = [];
		if (d.mpg[1] >= 34) {
			titles.push({ bg: '#a8dadc', color: '#000', text: m.title_peak_performer() });
			allTitles.push(...titles);
			cards.push({
				titles,
				content: [
					{
						type: 't',
						text: m.card_peak_performer_verse_1()
					},
					{
						type: 'b',
						bg: '#fdd300',
						color: '#000',
						text: `${escapeHTML(d.mpg[0])}`,
						rotation: -6,
						x: -2
					},
					{
						type: 't',
						text: m.card_peak_performer_verse_2(),
						t: -3,
						b: -3,
						rotation: -6
					},
					{
						type: 'b',
						bg: '#fdd300',
						color: '#000',
						text: `${d.mpg[1]} pts`,
						rotation: -6,
						x: 2
					},
					{
						type: 't',
						text: m.card_peak_performer_verse_3()
					},
					{
						type: 't',
						text: m.card_peak_performer_verse_4()
					}
				],
				background: bgMap(d.mpg[0]),
				mapper: mapFormat(d.mpg[0])
			});
		} else {
			if (d.mpg[1] >= 18)
				titles.push({ bg: '#f1faee', color: '#000', text: m.title_steady_progress() });
			allTitles.push(...titles);
			cards.push({
				titles,
				content: [
					{
						type: 't',
						text: m.card_steady_progress_verse_1()
					},
					{
						type: 'b',
						bg: '#fdd300',
						color: '#000',
						text: `${escapeHTML(d.mpg[0])}`,
						rotation: -6,
						x: -2
					},
					{
						type: 't',
						text: m.card_steady_progress_verse_2(),
						t: -3,
						b: -3,
						rotation: -6
					},
					{
						type: 'b',
						bg: '#fdd300',
						color: '#000',
						text: `${d.mpg[1]} pts`,
						rotation: -6,
						x: 2
					},
					{
						type: 't',
						text: m.card_steady_progress_verse_3()
					},
					{
						type: 't',
						text: m.card_steady_progress_verse_4()
					}
				],
				background: bgMap(d.mpg[0]),
				mapper: mapFormat(d.mpg[0])
			});
		}
	}

	if (d.tr && d.mhr && d.mhr[1] > 0) {
		// 常玩时间
		const titles = [];
		if (d.mhr[0] == 'morning') {
			titles.push({ bg: '#2a9d8f', color: '#000', text: m.title_early_bird() });
		}

		if ((d.tr || 0) >= 10 && d.mhr[1] / d.tr >= 0.5) {
			titles.push({ bg: '#e5989b', color: '#000', text: m.title_clockwork() });
		}

		let bg;
		switch (d.mhr[0]) {
			case 'dawn':
			case 'morning':
				bg = {
					background: '/assets/yearly/springlobe-4.png',
					mapper: mapFormat('Springlobe 4')
				};
				break;
			case 'afternoon':
			case 'evening':
				bg = {
					background: '/assets/yearly/w.png',
					mapper: mapFormat('willow')
				};
				break;
			default:
				bg = {
					background: '/assets/yearly/sp.png',
					mapper: mapFormat('Starlit Peaks')
				};
		}

		allTitles.push(...titles);
		cards.push({
			titles,
			content: [
				{
					type: 't',
					text: m.card_finishes_verse_1()
				},
				{
					type: 'b',
					text: m.unit_times({ count: d.tr }),
					bg: '#fdd300',
					color: '#000',
					rotation: -4,
					x: -5
				},
				{
					type: 't',
					text: m.card_finishes_verse_2({ count: d.mhr[1] })
				},
				{
					type: 'b',
					text: m.card_finishes_verse_2_period({ period: d.mhr[0] as any }),
					bg: '#fdd300',
					color: '#000',
					rotation: 4,
					x: 5
				},
				{
					type: 't',
					text: m.card_finishes_verse_3()
				}
			],
			...bg
		});
	}

	// 一年的环形日历：每天一根刻度，先让缺口自己说话
	if (d.day && d.day.length > 0 && d.tr) {
		const day = d.day;
		const played = day.filter((c) => c > 0).length;

		let streak = 0;
		let run = 0;
		for (const c of day) {
			run = c > 0 ? run + 1 : 0;
			if (run > streak) streak = run;
		}

		const titles: { bg: string; color: string; text: string }[] = [];
		if (played / day.length >= 0.4) {
			titles.push({ bg: '#2a9d8f', color: '#000', text: m.title_year_round() });
		}

		allTitles.push(...titles);
		cards.push({
			titles,
			ring: day,
			l: 19,
			r: 19,
			content: [
				{ type: 't', text: m.card_ring_verse_1() },
				{ type: 't', text: m.card_ring_verse_2({ days: played, total: day.length }) },
				{ type: 't', text: m.card_ring_verse_3({ streak }) }
			],
			background: '/assets/yearly/2024.png',
			mapper: mapFormat('2024')
		});
	}

	// 今年最长的一次离开，以及回来的那一步——一周不玩很正常，45 天起步才值得说
	if (d.gap && d.tr && d.gap[0] >= 45 * 86400) {
		const days = Math.round(d.gap[0] / 86400);

		cards.push({
			content: [
				{ type: 't', text: m.card_comeback_verse_1() },
				{ type: 'b', text: m.unit_days({ count: days }), bg: '#fdd300', color: '#000', rotation: -3 },
				{ type: 't', text: m.card_comeback_verse_2({ date: date(new Date(d.gap[2] * 1000), tz, locale) }) },
				{ type: 't', text: m.card_comeback_verse_3({ map: escapeHTML(d.gap[3]) }) }
			],
			background: bgMap(d.gap[3]),
			mapper: mapFormat(d.gap[3])
		});
	}

	// 一年里最长的一次连坐：按"坐下到起身"算，不按日历天
	if (d.bs && d.bsb && d.bsb.length > 0) {
		const [maps, , start, end] = d.bs;
		const span = end - start;
		// a stretch can run for days, so the ticks switch to dates once the axis
		// is longer than one sitting on a clock
		const at = (ts: number) =>
			span > 86400
				? dayMonth(new Date(Math.round(ts) * 1000), tz, locale)
				: time(new Date(Math.round(ts) * 1000), tz, locale);

		// a long evening earns a badge; a whole day in the chair earns a worse one
		const titles: { bg: string; color: string; text: string }[] = [];
		if (span >= 24 * 3600) {
			titles.push({ bg: '#2b2d42', color: '#fff', text: m.title_insomnia() });
		} else if (span >= 12 * 3600) {
			titles.push({ bg: '#9d0208', color: '#fff', text: m.title_unhealthy() });
		} else if (span >= 6 * 3600) {
			titles.push({ bg: '#b45309', color: '#fff', text: m.title_long_haul() });
		}

		allTitles.push(...titles);
		cards.push({
			titles,
			bars: mergeBars(d.bsb, BAR_LIMIT),
			ticks: [0, 1 / 3, 2 / 3, 1].map((x) => ({
				x,
				label: at(start + span * x)
			})),
			b: 52,
			content: [
				{ type: 't', text: m.card_session_verse_1() },
				{
					type: 'b',
					text: span >= 86400 ? durationMinutes(span, locale, m) : durationFull(span, locale, m),
					bg: '#fdd300',
					color: '#000',
					rotation: 3
				},
				{ type: 't', text: m.card_session_verse_2({ date: date(new Date(start * 1000), tz, locale) }) },
				{ type: 't', text: m.card_session_verse_3({ maps }) }
			],
			background: '/assets/yearly/abyss.png',
			mapper: mapFormat('Abyss')
		});
	}

	// 一个人过图，还是一群人过图
	if (d.st && d.st[1] > 0 && (d.st[0] || 0) + d.st[1] >= 20) {
		const [solo, team] = d.st;
		const percent = Math.round((team / (solo + team)) * 100);

		cards.push({
			share: [solo, team],
			// the chips have to clear the inner edge of the donut
			l: 24,
			r: 24,
			content: [
				{ type: 't', text: m.card_share_verse_1({ percent }), t: -2 },
				{ type: 't', text: m.card_share_verse_2({ solo }), b: -2 }
			],
			background: '/assets/yearly/mh.png',
			mapper: mapFormat('Moonshine')
		});
	}

	if (d.mpt && d.mpt[0]) {
		// 最常玩队友
		const titles = [];
		if (d.mpt[0][1] >= 100) {
			titles.push({ bg: '#2ec4b6', color: '#000', text: m.title_unstoppable_duo() });
		} else if (d.mpt[0][1] >= 50) {
			titles.push({ bg: '#00509d', color: '#fff', text: m.title_inseparable_team() });
		} else if (d.mpt[0][1] >= 20) {
			titles.push({ bg: '#00296b', color: '#fff', text: m.title_brotherly_bond() });
		}
		allTitles.push(...titles);
		if (d.mpt[1]) {
			const card: CardData = {
				titles,
				content: [
					{
						type: 't',
						text: m.card_team_verse_1()
					},
					{
						type: 'b',
						bg: '#fdd300',
						color: '#000',
						text: `${escapeHTML(d.mpt[0][0])}`,
						rotation: -4
					},
					{
						type: 't',
						text: m.card_team_verse_2({ count: d.mpt[0][1] })
					},
					{
						type: 't',
						text: m.card_team_verse_3()
					},
					{
						type: 'b',
						bg: '#fdd300',
						color: '#000',
						text: `${escapeHTML(d.mpt[1][0])}`,
						rotation: 4
					},
					{
						type: 't',
						text: m.card_team_verse_4({ count: d.mpt[1][1] })
					}
				],
				leftTeeTop: 8,
				rightTeeTop: 55,
				background: '/assets/yearly/wx.png',
				mapper: mapFormat('weixun')
			};

			const leftTeePlayer = d.mpt[0][0];
			const rightTeePlayer = d.mpt[1][0];
			getPlayerSkin(leftTeePlayer).then((skin) => {
				card.leftTeeSkin = skin;
			});
			getPlayerSkin(rightTeePlayer).then((skin) => {
				card.rightTeeSkin = skin;
			});
			cards.push(card);
		} else {
			const card: CardData = {
				titles,
				content: [
					{
						type: 't',
						text: m.card_team_verse_1()
					},
					{
						type: 'b',
						bg: '#fdd300',
						color: '#000',
						text: `${escapeHTML(d.mpt[0][0])}`,
						rotation: -4
					},
					{
						type: 't',
						text: m.card_team_verse_2({ count: d.mpt[0][1] })
					}
				],
				background: '/assets/yearly/wx.png',
				mapper: mapFormat('weixun'),
				rightTeeTop: 20
			};

			const rightTeePlayer = d.mpt[0][0];
			getPlayerSkin(rightTeePlayer).then((skin) => {
				card.rightTeeSkin = skin;
			});
			cards.push();
		}
	}

	const skins = await getSkinData();

	if (d.dt && d.dt.length >= 5) {
		// 不同队友数量
		const titles = [];
		const count = d.dt.length;
		if (count >= 50) {
			titles.push({ bg: '#ff6b6b', color: '#fff', text: m.title_social_butterfly() });
		} else if (count >= 20) {
			titles.push({ bg: '#4ecdc4', color: '#000', text: m.title_team_player() });
		} else if (count >= 10) {
			titles.push({ bg: '#ffe66d', color: '#000', text: m.title_social_tee() });
		}
		allTitles.push(...titles);
		cards.push({
			titles,
			l: 6.5,
			r: 6.5,
			content: [
				{
					type: 't',
					text: m.card_distinct_teammates_verse_1()
				},
				{
					type: 'b',
					bg: '#fdd300',
					color: '#000',
					text: m.card_distinct_teammates_verse_2({ count }),
					rotation: -4
				},
				{
					type: 't',
					text: m.card_distinct_teammates_verse_3()
				}
			],
			swarm: skins
				? generateSwarm(sample(normalSkins, Math.min(d.dt.length, 64)), 'skin')
				: undefined,
			background: '/assets/yearly/m.png',
			mapper: mapFormat('Mint')
		});
	}

	if (d.bt && d.bt[0] > 4) {
		// 最大团队
		const titles = [];
		if (d.bt[0] >= 8) {
			titles.push({ bg: '#bee9e8', color: '#000', text: m.title_tee_army() });
		}
		allTitles.push(...titles);

		cards.push({
			titles,
			l: 6.5,
			r: 6.5,
			content: [
				{
					type: 't',
					text: m.card_stack_verse_1({ count: d.bt[0] - 1 })
				},
				{
					type: 'b',
					bg: '#fdd300',
					color: '#000',
					text: m.card_stack_verse_2({ count: d.bt[0] }),
					rotation: -4
				},
				{
					type: 't',
					text: m.card_stack_verse_3({
						map: `<span class="font-semibold text-orange-400">${escapeHTML(d.bt[1])}</span>`,
						date: date(new Date(d.bt[3] * 1000), tz, locale)
					})
				},
				{
					type: 't',
					text: m.card_stack_verse_4({ members: escapeHTML(d.bt[2].join(', ')) }),
					max: 30
				}
			],
			swarm: generateSwarm(d.bt[2], 'player'),
			background: bgMap(d.bt[1]),
			mapper: mapFormat(d.bt[1])
		});
	}

	if (d.map && d.map.length > 0) {
		// 地图作者
		const titles = [{ bg: '#333533', color: '#fff', text: m.title_level_designer() }];
		allTitles.push(...titles);
		cards.push({
			titles,
			content: [
				{
					type: 't',
					text: m.card_level_designer_verse_1()
				},
				{
					type: 'b',
					bg: '#fdd300',
					color: '#000',
					text: m.unit_maps({ count: d.map.length }),
					rotation: -4
				},
				{
					type: 't',
					text: m.card_level_designer_verse_2({ maps: escapeHTML(d.map.join(', ')) })
				},
				{
					type: 't',
					text: m.card_level_designer_verse_3()
				}
			],
			background: bgMap(d.map[0]),
			mapper: mapFormat(d.map[0])
		});
	}

	// 新年快乐
	cards.push({
		content: [
			{
				type: 'b',
				bg: '#A00F2A',
				color: '#fff',
				text: m.page_happy_new_year(),
				rotation: 8
			}
		],
		l: 45,
		b: 80,
		noBackdrop: true,
		background:
			data.name === 'nameless tee' ? '/assets/yearly/year-b.png' : '/assets/yearly/year.png'
	});

	// 分享
	cards.push({
		format: 'share',
		background: '/assets/yearly/end.png'
	});

	if (allTitles.filter((t) => !t.exclude).length == 0) {
		allTitles.push({ bg: '#8338ec', color: '#fff', text: m.title_unnamed_hero() });
	}

	// Each slide takes its map's difficulty and therefore DDNet's own colour for
	// it, so the room behind the deck changes hue as the recap moves from a
	// Novice map to a Brutal one. Read off the mapper caption, which every
	// map-backed card already carries.
	const typeTint: Record<string, string> = {
		Novice: 'rgb(59 165 93 / 0.26)',
		Moderate: 'rgb(59 130 246 / 0.26)',
		Brutal: 'rgb(249 115 22 / 0.24)',
		Insane: 'rgb(168 85 247 / 0.24)',
		Solo: 'rgb(20 184 166 / 0.22)',
		Dummy: 'rgb(148 163 184 / 0.21)',
		Oldschool: 'rgb(253 211 0 / 0.21)',
		DDmaX: 'rgb(100 116 139 / 0.22)',
		Race: 'rgb(56 189 248 / 0.22)',
		Fun: 'rgb(244 114 182 / 0.22)',
		Event: 'rgb(239 68 68 / 0.22)'
	};

	const typeByName = new Map((maps ?? []).map((entry) => [entry.name, entry.type]));
	for (const card of cards) {
		const plain = (card.mapper ?? '').replace(/<[^>]*>/g, '');
		const name = plain.split(' by ')[0].trim();
		const type = typeByName.get(name)?.split('.')[0];
		if (type && typeTint[type]) card.tint = typeTint[type];
	}

	return {
		cards,
		titles: allTitles
	};
};
