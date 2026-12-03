<script lang="ts">
	import { browser } from '$app/environment';
	import { afterNavigate, goto, replaceState } from '$app/navigation';
	import { encodeAsciiURIComponent } from '$lib/link';
	import { fade, slide } from 'svelte/transition';
	import { uaIsMobile } from '$lib/helpers';
	import * as qrcode from 'qrcode';
	import { encodeBase64Url } from '$lib/base64url';
	import { page } from '$app/state';
	import { onMount, type Snippet } from 'svelte';
	import TeeRender from '$lib/components/TeeRender.svelte';
	import * as m from '$lib/paraglide/messages';
	import type { YearlyData } from '$lib/query/engine';
	import QueryWorker from '$lib/query/client.worker?worker';
	import { DateTime } from 'luxon';
	import { generateCards, type CardData } from '$lib/cards';
	import { getLocale, setLocale, type Locale } from '$lib/paraglide/runtime.js';
	import { CURRENT_YEAR, ddqueryUrl } from '$lib/consts';
	import {
		beginCard,
		press as sfxPress,
		click as sfxClick,
		generate as sfxGenerate,
		enterDeck as sfxEnterDeck,
		unlock as unlockSound,
		loadSoundPreference,
		setSoundEnabled,
		killBatch
	} from '$lib/sound';
	import { chart } from '$lib/chart.svelte.js';
	import { genPose } from '$lib/pose.js';
	import { SnowWebGL } from '$lib/snow.js';
	import type { Action } from 'svelte/action';
	import type { DDStatsProfile } from './ddstats/[name]/+server.js';
	import { getSkinData } from '$lib/stores/skins.js';

	let pageKey = $state(0);

	const locales: { code: Locale; name: string; sub?: string }[] = [
		{ code: 'en', name: 'English' },
		{ code: 'cs', name: 'Čeština' },
		{ code: 'de', name: 'Deutsch' },
		{ code: 'ja', name: '日本語' },
		{ code: 'ko', name: '한국어' },
		{ code: 'pl', name: 'Polski' },
		{ code: 'pt-BR', name: 'Português', sub: 'Brasil' },
		{ code: 'ru', name: 'Русский' },
		{ code: 'sk', name: 'Slovenčina' },
		{ code: 'sv', name: 'Svenska' },
		{ code: 'tr', name: 'Türkçe' },
		{ code: 'uk', name: 'Українська' },
		{ code: 'zh-CN', name: '简体中文' },
		{ code: 'zh-TW', name: '繁體中文' }
	];
	let dropdownOpen = $state(false);

	type CardFormat = Snippet<[number, CardData]>;

	const { data } = $props();

	const timeout = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

	let totalCards = $state(null) as {
		cards: CardData[];
		titles: { bg: string; color: string; text: string }[];
	} | null;
	let cardReady = $state(false);
	let currentCard = $state(-1);
	let soundOn = $state(true);
	let scrollRoot = $state(null) as HTMLDivElement | null;
	let showContent = $state(true);
	/** true once the intro glide has finished: the copy only assembles after that */
	let deckRevealed = $state(false);

	/* The room takes the colour of the map on screen: cards carry their
	   difficulty tint, and two layers crossfade so a change never cuts. */
	let tintA = $state<string | null>(null);
	let tintB = $state<string | null>(null);
	let tintOnA = $state(true);
	let lastTint = '';

	$effect(() => {
		if (!browser || currentCard < 0) return;
		const tint = totalCards?.cards[currentCard]?.tint ?? '';
		if (tint === lastTint) return;
		lastTint = tint;
		if (tintOnA) {
			tintB = tint || null;
			tintOnA = false;
		} else {
			tintA = tint || null;
			tintOnA = true;
		}
	});
	let isShareCard = $derived(totalCards && currentCard === totalCards.cards.length - 1);

	let referenceScrollTop = 0;
	// The deck used to be moved by writing `top` every frame, which re-lays out
	// the whole column (twenty cards) sixty times a second. A translate does the
	// same thing on the compositor, and layout stays where it was — every
	// offsetTop call in here keeps working.
	let deckY = 0;
	const setDeckY = (y: number) => {
		deckY = y;
		if (scrollRoot) scrollRoot.style.transform = `translate3d(0, ${y}px, 0)`;
	};
	let scrollVersion = 0;

	let error = $state(false);
	let shareableUrl = $state('');
	let shareableQRCode = $state('');
	let sqliteDb = $state<Uint8Array | null>(null);

	const leftTeePose = {
		bodyRotation: 15,
		eyesRotation: -8,
		frontFootRotation: 25,
		backFootRotation: 50,
		eyesPosition: '-4%, 0%',
		frontFootPosition: '-17%, 8%',
		backFootPosition: '-7%, -4%'
	};
	const rightTeePose = {
		bodyRotation: -17,
		eyesRotation: 3,
		frontFootRotation: -35,
		backFootRotation: -74,
		eyesPosition: '-56%, -2%',
		frontFootPosition: '-5%, -11%',
		backFootPosition: '9%, 12%'
	};

	// how many cards either side of the current one keep the animated
	// "past"/"future" pose. Everything further away sits still: restyling and
	// animating twenty-eight cards on every flip was most of the jank.
	const NEAR = 1;

	const easeInOut = (t: number) => {
		return t < 0.5 ? 4 * t * t * t : (t - 1) * (2 * t - 2) * (2 * t - 2) + 1;
	};

	const easeOut = (t: number) => {
		const t1 = t - 1;
		return t1 * t1 * t1 + 1;
	};

	// the deck settles, it does not stop: a long tail reads as weight
	const settle = (t: number) => (t >= 1 ? 1 : 1 - Math.pow(2, -9 * t));

	const scorllToPos = (top: number, totalTime: number, easing = easeOut) => {
		// scroll card into the center of the screen
		if (overscrollAnimationTimer) {
			clearTimeout(overscrollAnimationTimer);
			overscrollAnimationTimer = null;
		}

		if (scrollRoot) {
			const targetTop = -top; // Negative because we're moving the container up

			let start = Date.now();
			let end = start + totalTime;

			const startTop = deckY;

			scrollVersion++;
			const version = scrollVersion;
			const update = () => {
				if (version != scrollVersion) return;
				let time = Date.now();
				if (time < end) {
					const progress = easing((time - start) / (end - start));
					const currentTop = startTop + (targetTop - startTop) * progress;
					setDeckY(currentTop);
					referenceScrollTop = -currentTop; // Invert to maintain positive reference
					requestAnimationFrame(update);
				} else {
					setDeckY(targetTop);
					referenceScrollTop = -targetTop; // Invert to maintain positive reference
				}
			};
			update();
		}
	};

	// Card geometry does not change while the deck moves, so measure it once and
	// remember it. Reading `offsetTop` inside the key handler forced a sync
	// style+layout of all twenty-eight cards (16ms) before the flip even started.
	let deckGeometry: { tops: number[]; height: number } | null = null;
	const forgetDeckGeometry = () => {
		deckGeometry = null;
	};
	const measureDeck = () => {
		const cards = Array.from(document.querySelectorAll<HTMLElement>('.deck .card'));
		if (!cards.length) return;
		deckGeometry = { tops: cards.map((card) => card.offsetTop), height: cards[0].clientHeight };
	};

	const scrollToCard = (id: number, totalTime: number = 760, easing = settle) => {
		if (!scrollRoot) return;
		if (!deckGeometry) measureDeck();
		const top = deckGeometry?.tops[id];
		if (top == null) return;
		scorllToPos(top - (window.innerHeight - deckGeometry!.height) / 2, totalTime);
	};

	// Every cue a card owns is scheduled the moment it becomes current, with the
	// same offsets the CSS transitions use, so a badge that lands at 820ms also
	// *sounds* at 820ms even if the main thread is decoding map art.
	// achievements climb: each one is pitched by how many came before it, so a
	// recap of seven badges is a seven-step run instead of seven identical dings
	const badgeOffset = (index: number) => {
		const cards = totalCards?.cards ?? [];
		let n = 0;
		for (let i = 0; i < index; i++) n += cards[i]?.titles?.length ?? 0;
		return n;
	};

	/** tag/medal arrival delays: the CSS uses these for --d, and the cue sheet uses
	 *  them for the sound, so a badge cannot sound later than it appears */
	const TAG_STAGGER = { base: 820, step: 240 };
	const MEDAL_STAGGER = { base: 380, step: 110 };

	/* Badge sounds are scheduled with timers that re-check the deck when they
	   fire: a badge only sounds if its own animation actually started. Rapid
	   swiping used to leave a trail of glints for badges that never appeared. */
	const scheduleBadge = (delayMs: number, step: number, total: number, gain = 1) => {
		// scheduled on the audio clock (sample accurate) instead of a timer; the
		// card's sound bus is faded when the deck moves, so a swipe still cancels it
		sfxPress(delayMs / 1000, step, total, gain);
	};

	const cueCard = (index: number) => {
		const cards = totalCards?.cards;
		if (!cards?.[index] || !soundOn) return;

		if (introOnDeck) introOnDeck = false;
		else beginCard();
		const card = cards[index];
		const offset = badgeOffset(index);

		const total = totalCards?.titles.length ?? 0;

		if (card.format === 'share') {
			// the summary *is* the achievements, voiced with the same cue: the ladder
			// from the root, sampled down to 16 notes so a 40-badge recap still
			// plays a rising run in about a second
			const all = totalCards?.titles ?? [];
			// Same cue, same pitches as each badge's own popup — but spread out and
			// quieter per note: seven glints 75ms apart at full level sum into a
			// chord, which is why it did not sound like the badges it summarises.
			const shown = Math.min(all.length, 16);
			for (let k = 0; k < shown; k++) {
				const step = shown === 1 ? 0 : Math.round((k * (all.length - 1)) / (shown - 1));
				scheduleBadge(MEDAL_STAGGER.base + k * MEDAL_STAGGER.step, step, all.length, 0.62);
			}
			return;
		}

		(card.titles ?? []).forEach((_, i) =>
			scheduleBadge(TAG_STAGGER.base + i * TAG_STAGGER.step, offset + i, total)
		);
	};

	// the entry whoosh already covers the intro card's movement
	let introOnDeck = false;

	let lastCuedCard = -1;
	$effect(() => {
		// held back with the copy: a badge that sounds before its card has landed
		// is a sound with nothing on screen to belong to
		if (!cardReady || currentCard < 0 || !deckRevealed) return;
		if (currentCard === lastCuedCard) return;
		lastCuedCard = currentCard;
		cueCard(currentCard);
	});

	// dev hook: `?sfx` renders every cue offline, so the kit can be measured
	// and looked at (spectrum, loudness) instead of guessed at
	if (browser && new URLSearchParams(location.search).has('sfx')) {
		import('$lib/sound').then(async (kit) => {
			(window as unknown as Record<string, unknown>).__sfxKit = await kit.renderKit();
		});
	}

	// the sound switch, restored from the last visit
	let soundPreferenceRead = false;
	$effect(() => {
		if (!browser || soundPreferenceRead) return;
		soundPreferenceRead = true;
		soundOn = loadSoundPreference();
	});

	const toggleSound = () => {
		unlockSound();
		soundOn = !soundOn;
		setSoundEnabled(soundOn);
		if (soundOn) sfxClick();
	};

	// the first card gets a longer glide, so the deck arrives instead of jumping
	let introGlide = true;

	$effect(() => {
		if (!browser) return;
		if (currentCard >= 0 && scrollRoot) {
			scrollToCard(currentCard, introGlide ? 1700 : 760, introGlide ? easeInOut : settle);
			introGlide = false;
		}
	});

	let timer: NodeJS.Timeout | null = null;

	const rootFontSize = parseFloat(
		browser ? window.getComputedStyle(document.documentElement).fontSize : '0'
	);
	const maxWidth = rootFontSize * 40;
	const refFontSize = 46;
	let fontSize = $state(refFontSize);
	let profile: DDStatsProfile = $state({});
	let profilePromise: Promise<DDStatsProfile> | undefined;
	let skinLoaded = $state(false);

	const updateProfile = async () => {
		profile = {};
		profilePromise = (async () => {
			skinLoaded = false;
			if (data.player) {
				try {
					return await (
						await fetch(`/ddstats/${data.player.name}`, { signal: AbortSignal.timeout(10000) })
					).json();
				} catch (e) {
					console.log(e);
				}
			}
			return {};
		})();
		profile = await profilePromise;
		skinLoaded = true;
	};

	onMount(() => {
		(window as any).DownloadSqlite = () => {
			if (!sqliteDb) {
				console.error('No SQLite data available');
				return;
			}
			const blob = new Blob([sqliteDb as Uint8Array<ArrayBuffer>], {
				type: 'application/vnd.sqlite3'
			});
			const url = URL.createObjectURL(blob);
			const a = document.createElement('a');
			a.href = url;
			a.download = `ddnet_recap_${data.year}_${data.name}.sqlite`;
			document.body.appendChild(a);
			a.click();
			document.body.removeChild(a);
			URL.revokeObjectURL(url);
		};

		if (window.innerWidth < maxWidth) {
			fontSize = refFontSize * (window.innerWidth / maxWidth);
		} else {
			fontSize = refFontSize;
		}

		// trigger skin cache early
		getSkinData();
		updateProfile();
	});

	afterNavigate(async () => {
		updateProfile();
	});

	let observing = false;

	const onResize = () => {
		if (timer != null) {
			clearTimeout(timer);
			timer = null;
		}

		if (!observing) {
			const card = document.getElementById('card-0');
			if (card) {
				const width = card.clientWidth;
				if (width < maxWidth) {
					fontSize = refFontSize * (width / maxWidth);
				} else {
					fontSize = refFontSize;
				}
			}
		}

		// Re-calculate and apply the current card position after resize
		if (currentCard >= 0) {
			scrollToCard(currentCard, 0); // No animation on resize
		}
		timer = null;
	};

	// The year as a ring, on a canvas. It used to be 365 <line> elements, each
	// with its own opacity transition — one animated layer per day, which is
	// what made this card the heaviest to move. Same geometry, same colours,
	// same 1.8s sweep, drawn in one place.
	const ringPainter: Action<HTMLCanvasElement, { day: number[]; show: boolean }> = (
		canvas,
		params
	) => {
		let current = params;
		let frame = 0;
		let started = 0;

		/** expo out, the curve the CSS ring used */
		const ease = (t: number) => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * t));

		const paint = (now: number) => {
			const ctx = canvas.getContext('2d');
			if (!ctx) return;
			const size = canvas.clientWidth || 512;
			const dpr = Math.min(2, window.devicePixelRatio || 1);
			const want = Math.round(size * dpr);
			if (canvas.width !== want) {
				canvas.width = want;
				canvas.height = want;
			}
			ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
			ctx.clearRect(0, 0, size, size);

			const scale = size / 512;
			const centre = 256 * scale;
			const elapsed = current.show ? now - started : 0;

			// the dark plate under the ticks, in over 520ms
			const disc = current.show ? ease(Math.min(1, elapsed / 520)) : 0;
			if (disc > 0) {
				ctx.globalAlpha = disc;
				ctx.fillStyle = 'rgba(6,9,14,0.62)';
				ctx.beginPath();
				ctx.arc(centre, centre, 240 * scale, 0, Math.PI * 2);
				ctx.fill();
			}

			const day = current.day;
			const n = day.length || 1;
			ctx.lineCap = 'round';
			ctx.lineWidth = 3 * scale;

			// group by colour and alpha bucket: 365 individual strokes with a
			// state change each would defeat the point of moving this off the DOM
			const buckets = new Map<string, number[]>();
			for (let i = 0; i < day.length; i++) {
				const count = day[i];
				// one day fades in over 300ms, starting along the sweep
				const delay = (i * 1800) / n;
				const fade = current.show ? Math.min(1, Math.max(0, (elapsed - delay) / 300)) : 0;
				if (fade <= 0) continue;
				const target = count > 0 ? 1 : 0.09;
				const alpha = Math.round(fade * target * 16) / 16;
				if (alpha <= 0) continue;
				const colour =
					count === 0 ? '#ffffff' : count < 3 ? '#b99a00' : count < 6 ? '#fdd300' : '#fff6c0';
				const key = `${colour}|${alpha}`;
				const list = buckets.get(key);
				if (list) list.push(i);
				else buckets.set(key, [i]);
			}

			for (const [key, indexes] of buckets) {
				const [colour, alpha] = key.split('|');
				ctx.globalAlpha = Number(alpha);
				ctx.strokeStyle = colour;
				ctx.beginPath();
				for (const i of indexes) {
					const angle = (i * 2 * Math.PI) / n - Math.PI / 2;
					const cos = Math.cos(angle);
					const sin = Math.sin(angle);
					ctx.moveTo(centre + cos * 206 * scale, centre + sin * 206 * scale);
					ctx.lineTo(centre + cos * 234 * scale, centre + sin * 234 * scale);
				}
				ctx.stroke();
			}

			const total = current.show ? 1800 + 300 : 520;
			if (elapsed < total) frame = requestAnimationFrame(paint);
			else frame = 0;
		};

		const restart = () => {
			cancelAnimationFrame(frame);
			frame = 0;
			// with reduced motion the ring simply is there, fully drawn
			const skip = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 1e6 : 0;
			started = performance.now() - skip;
			paint(started);
		};

		restart();
		return {
			update: (next: { day: number[]; show: boolean }) => {
				if (next.day !== current.day) current = next;
				else if (next.show === current.show) return;
				else current = next;
				restart();
			},
			destroy: () => cancelAnimationFrame(frame)
		};
	};

	const resizeListener: Action<Element, { active: boolean }> = (element, params) => {
		let observer: ResizeObserver | null = null;
		const activate = () => {
			if (typeof ResizeObserver !== 'undefined') {
				observer = new ResizeObserver(() => {
					forgetDeckGeometry();
					const width = element.clientWidth;
					if (width < maxWidth) {
						fontSize = refFontSize * (width / maxWidth);
					} else {
						fontSize = refFontSize;
					}
				});

				observer.observe(element);
				observing = true;
			}
		};

		const deactivate = () => {
			observer?.unobserve(element);
			observer?.disconnect();
		};

		if (params.active) {
			activate();
		} else {
			deactivate();
		}

		return {
			update(newParams) {
				if (newParams.active) {
					activate();
				} else {
					deactivate();
				}
			},
			destroy() {
				deactivate();
			}
		};
	};

	let startAnimation = $state(true);
	let loadingProgress = $state(-1);

	let maps:
		| {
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
		  }[]
		| null = null;

	const startProcess = async () => {
		unlockSound();
		sfxGenerate();
		const name = data.name;
		if (!name)
			return goto(``, {
				replaceState: true
			});

		let d: Partial<YearlyData> = {};

		loadingProgress = 0;
		try {
			// download maps
			if (!maps) {
				maps = await (await fetch('/maps')).json();
			}
			loadingProgress = 0.05;

			// process player data
			const result = await new Promise<{
				db: Uint8Array;
				data: Partial<YearlyData>;
			}>((resolve) => {
				let queryWorker = new QueryWorker();
				// a worker that throws used to hang the loading screen forever
				queryWorker.onerror = (ev) => {
					// an uncaught worker error used to leave the loading screen
					// spinning forever; show the failure instead
					console.error('recap worker failed', ev);
					loadingProgress = -1;
					error = true;
				};
				queryWorker.postMessage({
					maps,
					name,
					year: data.year,
					tz: data.tz,
					// the dump should come off the same CDN this page was served from
					ddquery: ddqueryUrl(location.hostname)
				});
				queryWorker.onmessage = (e) => {
					if (e.data.type == 'progress') {
						loadingProgress = 0.05 + (e.data.progress / 100) * 0.85;
					} else if (e.data.type == 'result') {
						resolve(e.data.result);
						loadingProgress = 0.9;
						queryWorker.terminate();
					}
				};
			});

			d = result.data;
			sqliteDb = result.db;
			// Colorful log for hackers
			console.log('%c🎉 Data generated!', 'color: #0ea5e9; font-size: 1.5em; font-weight: bold;');
			console.log(
				`%c📦 ${name}'s player data is available to download as a sqlite database via \`window.DownloadSqlite()\``,
				'color: #10b981; font-size: 1em;'
			);
			totalCards = await generateCards(
				maps!,
				data,
				profilePromise,
				d,
				m,
				getLocale(),
				(percent) => {
					loadingProgress = 0.9 + percent * 0.1;
				}
			);
			loadingProgress = 1;
		} catch (e) {
			error = true;
			console.error(e);
		}

		const code = encodeBase64Url(`${data.year}\u0003${data.tz}\u0003${data.name}`);

		const url = new URL(window.location.href);
		url.search = `?code=${code}`;
		replaceState(url.toString(), page.state);

		shareableUrl = url.toString();
		shareableQRCode = await qrcode.toDataURL(url.toString(), { errorCorrectionLevel: 'L' });

		await timeout(700);
		cardReady = true;

		// Initialize scrollRoot position at the bottom
		if (scrollRoot && scrollRoot.scrollHeight > 0) {
			setDeckY(-scrollRoot.scrollHeight);
			referenceScrollTop = scrollRoot.scrollHeight;
		}

		await timeout(420);
		// Let the deck glide in with the card already lit, but hold the copy back:
		// the stagger used to start while the column was still travelling, which
		// read as a card assembling mid-air. Input stays locked until it lands.
		showContent = true;
		deckRevealed = false;
		introOnDeck = true;
		currentCard = 0;
		sfxEnterDeck();
		await timeout(1780);
		deckRevealed = true;
		startAnimation = false;
	};

	afterNavigate(() => {
		// make sure we clear the data after navigation, so we prompt the user to generate the page again

		totalCards = null;
		sqliteDb = null;
		error = false;
		cardReady = false;
		startAnimation = true;
		loadingProgress = -1;
		currentCard = -1;
		referenceScrollTop = 0;

		// Reset scrollRoot position
		if (scrollRoot) {
			setDeckY(0);
		}
	});

	let dragStart = 0;
	let draggingPointer = null as number | null;

	// anything pressable that sits over the deck — change name, sound, the
	// timezone menu, the coffee link — owns its own tap. Without this the press
	// also counted as a tap on the card and flipped the copy shut underneath.
	const onControl = (target: EventTarget | null) =>
		!!(target as Element | null)?.closest?.(
			'a, button, input, textarea, select, label, summary, [role="button"], [data-own-tap]'
		);

	const onPointerDown = (ev: PointerEvent) => {
		if (startAnimation) return;
		if (draggingPointer) return;

		// only accept left click
		if (ev.pointerType == 'mouse' && ev.button != 0) return;
		if (onControl(ev.target)) return;

		const card = document.querySelector(`#card-${currentCard}`) as HTMLDivElement;
		if (card) {
			card.style.scale = '0.98';
		}

		dragStart = ev.clientY;
		draggingPointer = ev.pointerId;
	};

	const onPointerMove = (ev: PointerEvent) => {
		if (ev.pointerId != draggingPointer) return;

		const delta = dragStart - ev.clientY;
		if (scrollRoot)
			setDeckY(-referenceScrollTop - Math.sign(delta) * Math.pow(Math.abs(delta), 0.5) * 3);
	};

	const updateCardDelta = (delta: number) => {
		showContent = true;
		if (delta < 0) {
			if (currentCard >= (totalCards?.cards?.length || 0) - 1) {
				return;
			}
			currentCard++;
		} else if (delta > 0) {
			if (currentCard <= 0) {
				return;
			}
			currentCard--;
		}
	};

	let shareError = $state('');
	let shareInfo = $state('');

	const onPointerUp = (ev: PointerEvent) => {
		if (ev.pointerId != draggingPointer) return;

		const card = document.querySelector(`#card-${currentCard}`) as HTMLDivElement;
		if (card) {
			card.style.scale = '1';
		}

		const delta = ev.clientY - dragStart;
		if (Math.abs(delta) > 5) {
			const current = currentCard;
			updateCardDelta(delta);
			if (currentCard == current) {
				scrollToCard(currentCard);
			}
		} else if (totalCards && currentCard == totalCards.cards.length - 1) {
			// the summary is the share card: a tap copies the link. It does not flip
			// the card open, and there is nothing on it to hide.
			unlockSound();
			sfxClick();
			const text = m.page_share({
				name: data.name!,
				year: data.year,
				link: shareableUrl!
			});

			try {
				if (navigator.canShare && navigator.canShare()) {
					navigator.share({
						title: m.page_ddnet_recap_for({ player: data.name!, year: data.year }),
						text: text,
						url: shareableUrl
					});
				}
			} catch {}

			try {
				navigator.clipboard.writeText(text);
				shareInfo = m.page_share_copied();
				setTimeout(() => {
					shareInfo = '';
				}, 2000);
			} catch {
				shareError = m.page_share_failed();
				setTimeout(() => {
					shareError = '';
				}, 2000);
			}
		} else {
			showContent = !showContent;
			if (!showContent) killBatch();
		}
		draggingPointer = null;
	};

	const onPointerCancel = (ev: PointerEvent) => {
		if (ev.pointerId != draggingPointer) return;

		draggingPointer = null;
	};

	let wheelDebounceTimer: Timer | null = null;
	let overscrollAnimationTimer: Timer | null = null;

	const onWheel = (ev: WheelEvent) => {
		if (startAnimation) return;
		if (wheelDebounceTimer) return;

		const delta = -ev.deltaY;
		const current = currentCard;
		updateCardDelta(delta);
		if (currentCard == current) {
			// make a overscroll animation
			if (scrollRoot) {
				scrollRoot.style.transition = 'transform 0.1s ease-out';
				setDeckY(-(referenceScrollTop - delta));
				overscrollAnimationTimer = setTimeout(() => {
					overscrollAnimationTimer = null;
					if (scrollRoot) {
						setDeckY(-referenceScrollTop);
						setTimeout(() => {
							if (scrollRoot) {
								scrollRoot.style.transition = '';
							}
						}, 100);
					}
				}, 100);
			}
		}

		wheelDebounceTimer = setTimeout(() => {
			wheelDebounceTimer = null;
		}, 200);
	};

	const onKeyDown = (ev: KeyboardEvent) => {
		if (startAnimation) return;
		if (!cardReady) return;

		const { key } = ev;
		if (key === 'ArrowUp') {
			ev.preventDefault();
			updateCardDelta(1); // positive delta moves to previous card
		} else if (key === 'ArrowDown') {
			ev.preventDefault();
			updateCardDelta(-1); // negative delta moves to next card
		} else if (key === ' ' || key === 'Spacebar') {
			// make spacebar move to next card
			ev.preventDefault();
			updateCardDelta(-1); // negative delta moves to next card
		} else if (key === 'Tab') {
			// make tab move to next card
			ev.preventDefault();
			updateCardDelta(-1); // negative delta moves to next card
		}
	};

	let observer: IntersectionObserver | null = null;

	$effect(() => {
		totalCards;
		// after review data is loaded and rendered. scroll to the bottom
		if (scrollRoot && scrollRoot.scrollHeight > 0) {
			// Initialize position if not already set
			if (deckY === 0) {
				// scroll to bottom
				setDeckY(-scrollRoot.scrollHeight);
				referenceScrollTop = scrollRoot.scrollHeight;
			}
		}

		if (!observer) {
			observer = new IntersectionObserver((entries) => {
				for (const entry of entries) {
					if (entry.isIntersecting) {
						(entry.target as HTMLDivElement).style.visibility = 'visible';
					} else {
						(entry.target as HTMLDivElement).style.visibility = 'hidden';
					}
				}
			});
		}

		const cards = document.querySelectorAll('.card');
		for (const card of cards) {
			observer.observe(card);
		}
	});

	let gotoName = $state('');

	/** this is needed to grab user's system timezone and navigate to the timezone specific recap page */
	const goForName = (name: string) => {
		unlockSound();
		sfxClick();
		try {
			const timezone = DateTime.local().zoneName;
			goto(`?y=${data.year}&t=${encodeURIComponent(timezone)}&n=${encodeAsciiURIComponent(name)}`, {
				replaceState: true
			});
		} catch (e) {
			console.error('Failed to check user timezone');
			console.error(e);
			goto(
				`?year=${data.year}&t=${encodeURIComponent('utc+0')}&n=${encodeAsciiURIComponent(name)}`
			);
		}
	};

	/** polyline through per-bucket values, in svg user units */
	const sparkPath = (values: number[], x0: number, y0: number, w: number, h: number) => {
		if (!values || values.length < 2) return '';
		const max = Math.max(1, ...values);
		return values
			.map((v, i) => {
				const x = x0 + (i / (values.length - 1)) * w;
				const y = y0 + h - (v / max) * h;
				return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
			})
			.join(' ');
	};

	const getFormat = (format: string | undefined) => {
		switch (format) {
			case 'share':
				return shareFormat;
			default:
				return regularFormat;
		}
	};

	// The recap title with the year split out, whatever order the locale puts it
	// in. Only CJK titles get the two-block treatment: they have no word
	// boundaries, so the suffix has to be kept whole. Everywhere else the plain
	// string wraps on spaces the way the language expects, and forcing nowrap
	// there just overflows the box ("Recapitulação DDNet 2026" on a phone).
	const CJK = /[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
	const recapTitleParts = $derived(m.page_ddnet_recap({ year: data.year }).split(String(data.year)));
	const recapTitleNeedsCjkWrap = $derived(
		recapTitleParts.length > 1 && CJK.test(m.page_ddnet_recap({ year: data.year }))
	);

	// Mobile firefox have layout issues when absolute is layouted before an element is layouted.
	// This is a hack to force layouting the element and then add the class to make it absolute.
	let hackTimeout: NodeJS.Timeout | null = null;
	const triggerTimeout = () => {
		if (hackTimeout) {
			clearTimeout(hackTimeout);
		}
		hackTimeout = setTimeout(() => {
			const hack = document.querySelector('.pl-hack-pre');
			if (hack) {
				hack.classList.add('pl-hack');
			}
		}, 1000);
	};

	const hackText = (text: string) => {
		if (getLocale().startsWith('pl')) {
			const polishHack = /[^ <>]+\/[^ <>]+/g;
			return text.replace(polishHack, (match) => {
				const [a, b] = match.split('/');
				triggerTimeout();
				return `<span class="pl-hack-pre"><span>${b}</span><span>${a}</span></span>`;
			});
		}

		return text;
	};

	// Snow animation
	let snowAnimation: SnowWebGL | null = null;
	let snowCanvas: HTMLCanvasElement | null = $state(null);

	// the snow falls on the closing card, which is now the last one (the
	// greeting card it used to belong to is gone)
	let isLastCard = $derived(totalCards && currentCard === totalCards.cards.length - 1);

	// Handle snow animation based on card position
	$effect(() => {
		if (!snowCanvas) return;

		// Initialize snow animation once when canvas is available
		if (!snowAnimation) {
			snowAnimation = new SnowWebGL();
			snowAnimation.init(snowCanvas);
		}

		// Control start/stop based on card position
		if (isLastCard) {
			snowAnimation.start();
		} else {
			snowAnimation.stop();
		}
	});

	// Cleanup on unmount
	$effect(() => {
		return () => {
			if (snowAnimation) {
				snowAnimation.destroy();
				snowAnimation = null;
			}
		};
	});
</script>

<svelte:window onresize={onResize} onkeydown={onKeyDown} />

<svelte:head>
	{#if data.name}
		<title>{data.name} - {m.page_ddnet_recap({ year: data.year })}</title>
		<meta property="og:title" content={m.page_ddnet_recap({ year: data.year })} />
		<meta property="og:type" content="website" />
		<meta
			property="og:description"
			content={m.page_ddnet_recap_for({ year: data.year, player: data.name })}
		/> <meta property="og:image" content="https://teeworlds.cn/shareicon.png" />
		<meta name="title" content={m.page_ddnet_recap({ year: data.year })} />
		<meta
			name="description"
			content={m.page_ddnet_recap_for({ year: data.year, player: data.name })}
		/>
	{:else}
		<title>{m.page_ddnet_recap({ year: data.year })}</title>
		<meta property="og:title" content={m.page_ddnet_recap({ year: data.year })} />
		<meta property="og:type" content="website" />
		<meta property="og:description" content={m.page_ddnet_recap_desc({ year: data.year })} />
		<meta property="og:image" content="https://teeworlds.cn/shareicon.png" />
		<meta name="title" content={m.page_ddnet_recap({ year: data.year })} />
		<meta name="description" content={m.page_ddnet_recap_desc({ year: data.year })} />
	{/if}
</svelte:head>

{#snippet cardSnippet(id: number, card: CardData, format: CardFormat)}
	{@const isArt = card.noBackdrop === true || card.format === 'share'}
	<!-- every card leans by its own angle, so the deck never alternates -->
	{@const tilt = (((id * 37) % 13) - 6) * 1.05}
	<div
		id="card-{id}"
		use:resizeListener={{ active: id == 0 }}
		class="card relative mx-auto my-6 aspect-square w-[min(88vw,74svh)] shrink-0 select-none sm:w-[min(26rem,72svh)] lg:w-[min(32rem,76svh)]"
		style:font-size="{fontSize}px"
		style:--tilt="{tilt}deg"
		class:is-current={id == currentCard}
		class:is-revealed={deckRevealed && showContent && id == currentCard}
		class:is-past={id < currentCard && currentCard - id <= NEAR}
		class:is-future={id > currentCard && id - currentCard <= NEAR}
		class:is-far={Math.abs(id - currentCard) > NEAR}
		class:near={Math.abs(id - currentCard) <= 1}
		class:z-10={id == currentCard}
	>
		{#if card.mapper}
			<div
				class="stagger eyebrow absolute -top-[6%] left-[4%] right-[4%] flex items-center gap-[0.4em] text-[0.34em] text-white/45"
				style:--d="0ms"
			>
				<span class="h-[0.45em] w-[0.45em] shrink-0 rounded-full bg-gold shadow-[0_0_0.5em_#fdd30099]"></span>
				<span class="truncate">{@html card.mapper}</span>
			</div>
		{/if}
		<div
			class="card-format absolute inset-0 overflow-hidden rounded-[1.15em] bg-ink-2"
			class:card-active={showContent && id == currentCard}
		>
			<!-- the map is the hero: keep it vivid, then lay a shelf of shadow
			     under the copy so the words sit on something -->
			<div
				class="card-bg absolute inset-0 bg-cover bg-center"
				style="background-image: url({card.background});"
			></div>
			{#if !isArt}
				<div
					class="absolute inset-0 bg-[radial-gradient(120%_80%_at_50%_8%,transparent_30%,rgba(4,7,12,0.5)_100%)]"
				></div>
				<div
					class="absolute inset-0 bg-linear-to-t from-[#04070c]/88 from-5% via-[#04070c]/30 via-45% to-transparent"
				></div>
			{/if}
			{@render format(id, card)}
			<div class="card-sheen pointer-events-none absolute inset-0"></div>
		</div>
		{#if card.titles}
			<div
				class="absolute -bottom-[6%] left-[2%] right-[2%] z-10 flex flex-row flex-wrap justify-center gap-[1%] text-[0.5em]"
			>
				{#each card.titles as title, i}
					<div
						class="badge-in flex items-center gap-[0.42em] rounded-[0.34em] bg-[#0b0f16]/88 px-[0.75em] py-[0.3em] text-center text-[1em] font-semibold tracking-wide whitespace-nowrap text-white"
						style:--d="{TAG_STAGGER.base + i * TAG_STAGGER.step}ms"
						style="box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.12), 0 0 0 1px color-mix(in oklab, {title.bg} 55%, transparent), 0 0.35em 0.9em -0.35em rgba(0, 0, 0, 0.9);"
					>
						<span
							class="grid h-[1.15em] w-[1.15em] shrink-0 place-items-center rounded-full text-[0.66em] text-[#0b0f16]"
							style="background: linear-gradient(180deg, color-mix(in oklab, {title.bg} 88%, white) 0%, {title.bg} 55%, color-mix(in oklab, {title.bg} 78%, black) 100%); box-shadow: 0 0 0.55em color-mix(in oklab, {title.bg} 55%, transparent);"
						>
							<svg
								xmlns="http://www.w3.org/2000/svg"
								viewBox="0 0 24 24"
								fill="currentColor"
								class="h-[0.7em] w-[0.7em]"
								><path
									d="M12 2l2.4 6.2 6.6.5-5 4.3 1.5 6.5L12 16l-5.5 3.5L8 13 3 8.7l6.6-.5z"
								/></svg
							>
						</span>
						{title.text}
					</div>
				{/each}
			</div>
		{/if}
	</div>
{/snippet}

{#snippet caseName(text: string, name: string)}
	<!-- player names are case-sensitive, so a label that is otherwise set in
	     caps hands the name back its own capitalisation -->
	{#if name && text.includes(name)}
		{#each text.split(name) as part, i}{#if i > 0}<span class="normal-case">{name}</span
				>{/if}{part}{/each}
	{:else}
		{text}
	{/if}
{/snippet}

{#snippet regularFormat(id: number, card: CardData)}
	{@const isArt = card.noBackdrop === true || card.format === 'share'}
	<div class="flex h-full w-full items-center justify-center text-[0.8em]">
		<div class="absolute inset-0 transition-opacity" class:opacity-0={!showContent}>
			{#if card.ring}
				<!-- the year as a ring: one tick per day, brighter where more was
				     finished, so the gaps read before the text explains them -->
				<canvas
					class="pointer-events-none absolute inset-0 h-full w-full"
					use:ringPainter={{ day: card.ring, show: showContent && id == currentCard && deckRevealed }}
					aria-hidden="true"
				></canvas>
			{/if}
			{#if card.share}
				{@const total = Math.max(1, card.share[0] + card.share[1])}
				{@const circ = 2 * Math.PI * 168}
				{@const soloLen = (card.share[0] / total) * circ}
				{@const teamLen = circ - soloLen}
				<!-- solo vs team: two arcs that sweep in from the top -->
				<svg class="absolute inset-0 h-full w-full" viewBox="0 0 512 512" aria-hidden="true">
					<circle cx="256" cy="256" r="168" fill="none" stroke="rgba(8,11,17,0.55)" stroke-width="46" />
					<circle
						class="arc"
						cx="256"
						cy="256"
						r="168"
						fill="none"
						stroke="#f7f7f4" stroke-opacity="0.5"
						stroke-width="26"
						transform="rotate(-90 256 256)"
						stroke-dasharray="{soloLen} {circ}"
						style="--len:{soloLen}; --d:80ms"
					/>
					<circle
						class="arc"
						cx="256"
						cy="256"
						r="168"
						fill="none"
						stroke="#fdd300"
						stroke-width="26"
						transform="rotate({-90 + (soloLen / circ) * 360} 256 256)"
						stroke-dasharray="{teamLen} {circ}"
						style="--len:{teamLen}; --d:{80 + 700 * (soloLen / circ)}ms"
					/>
				</svg>
			{/if}
			{#if card.bars}
				<!-- one line with every run drawn on it: a sitting is a stretch of
				     time, so the plot is one axis, not a row per map -->
				<svg class="absolute inset-0 h-full w-full" viewBox="0 0 512 512" aria-hidden="true">
					<rect
						x="34"
						y="250"
						width="444"
						height="96"
						rx="14"
						fill="rgba(8,10,16,0.46)"
					/>
					<line x1="46" y1="302" x2="466" y2="302" stroke="rgba(255,255,255,0.16)" stroke-width="2" />
					{#each card.bars as run}
						<rect
							x={46 + run[0] * 420}
							y="290"
							width={Math.max(4, (run[1] - run[0]) * 420)}
							height="24"
							rx="12"
							fill="#fdd300"
							class="run"
						/>
					{/each}
					{#each card.ticks ?? [] as tick}
						<text
							x={46 + tick.x * 420}
							y="374"
							text-anchor={tick.x === 0 ? 'start' : tick.x === 1 ? 'end' : 'middle'}
							font-size="13"
							fill="rgba(255,255,255,0.5)">{tick.label}</text
						>
					{/each}
				</svg>
			{/if}
			{#if card.spark}
				{@const line = sparkPath(card.spark, 46, 352, 420, 100)}
				<!-- every personal best of the year, accumulating -->
				<svg class="absolute inset-0 h-full w-full" viewBox="0 0 512 512" aria-hidden="true">
					<defs>
						<linearGradient id="pbFade{id}" x1="0" y1="0" x2="0" y2="1">
							<stop offset="0%" stop-color="#fdd300" stop-opacity="0.34" />
							<stop offset="100%" stop-color="#fdd300" stop-opacity="0" />
						</linearGradient>
					</defs>
					<path class="spark-fill" d="{line} L466,452 L46,452 Z" fill="url(#pbFade{id})" />
					<path class="spark-line" d={line} fill="none" stroke="#fdd300" stroke-width="4" stroke-linejoin="round" />
				</svg>
			{/if}
			{#if card.chart}
				<div class="stagger absolute inset-[5%]" style:--d="140ms">
					<canvas
						class="w-full! h-full!"
						width="512"
						height="512"
						use:chart={{
							config: card.chart,
							locale: getLocale(),
							show: id == currentCard && showContent
						}}
					></canvas>
				</div>
			{/if}
			<div
				class="absolute flex flex-col items-center justify-center gap-[2%]"
				style="left: {card.l ?? 2.5}%; top: {card.t ?? 2.5}%; right: {card.r ??
					2.5}%; bottom: {card.b ?? 2.5}%;"
			>
				{#if card.content}
					{#each card.content.filter((t) => t.text) as item, itemIndex}
						{#if item.type == 't'}
							<div
								class="stagger w-fit max-w-full self-center rounded-[0.45em] bg-[#0b0f16]/74 px-[0.55em] py-[0.28em] text-center text-[0.6em] font-medium leading-[1.32] tracking-[-0.005em] text-balance text-[#eef1f6] shadow-[inset_0_1px_0_0_rgba(255,255,255,0.14),0_0.25em_0.8em_-0.2em_rgba(0,0,0,0.8)]"
								style:--d="{180 + itemIndex * 110}ms"
								style="transform: rotate({item.rotation ?? 0}deg) translate({item.x ??
									0}%);margin-top: {item.t ?? 0}%;margin-bottom: {item.b ?? 0}%;{item.max
									? `
									max-height: ${item.max}%;`
									: ''}"
							>
								{@html hackText(item.text)}
							</div>
						{:else if item.type == 'b'}
							<div
								class="stagger num w-fit max-w-full self-center rounded-[0.3em] px-[0.55em] py-[0.12em] text-center text-[0.78em] font-extrabold leading-[1.3]"
								style:--d="{180 + itemIndex * 110}ms"
								class:text-nowrap={item.nr}
								style="transform: rotate({item.rotation ?? 0}deg) translate({item.x ??
									0}%);margin-top: {item.t ?? 0}%;margin-bottom: {item.b ?? 0}%;background: {item.bg ??
									'#fdd300'};color: {item.color ??
									'#231a02'};box-shadow: 0 0.14em 0 color-mix(in srgb, {item.bg ??
									'#fdd300'} 67%, black), 0 0.35em 0.7em rgba(0,0,0,0.5);"
							>
								{@html item.text}
							</div>
						{/if}
					{/each}
				{/if}
			</div>
			{#if card.swarm || card.leftTeeSkin || card.rightTeeSkin}
				<div class="absolute inset-[2.5%]">
					{#if card.swarm}
						{#each card.swarm as swarm}
							<div
								class="absolute h-[20%] w-[20%]"
								class:tee-swarm={showContent && id == currentCard}
								style="{swarm.t != null ? `top: ${swarm.t - 10}%;` : ''}{swarm.l != null
									? `left: ${swarm.l - 10}%;`
									: ''}{swarm.r != null ? `right: ${swarm.r - 10}%;` : ''}{swarm.b != null
									? `bottom: ${swarm.b - 10}%;`
									: ''}--delay: {swarm.delay}s;--vx: {-swarm.vx * 100}px;--vy: {-swarm.vy * 100}px;"
							>
								<TeeRender
									skin={swarm.skin}
									emote={swarm.emote}
									hide={id != currentCard}
									className="h-full w-full"
									pose={genPose(swarm.angle, swarm.var)}
								/>
							</div>
						{/each}
					{/if}
					{#if card.leftTeeSkin}
						<div
							class="tee-in tee-in-left absolute left-[-10.5%] h-[20%] w-[20%]"
							style="top: {card.leftTeeTop ?? 0}%"
							style:--d="260ms"
						>
							<TeeRender
								skin={card.leftTeeSkin == 'player' ? profile.skin : card.leftTeeSkin}
								hide={id != currentCard}
								className="h-full w-full"
								pose={leftTeePose}
							/>
						</div>
					{/if}
					{#if card.rightTeeSkin}
						<div
							class="tee-in tee-in-right absolute right-[-9.5%] h-[20%] w-[20%]"
							style="top: {card.rightTeeTop ?? 0}%"
							style:--d="320ms"
						>
							<TeeRender
								skin={card.rightTeeSkin == 'player' ? profile.skin : card.rightTeeSkin}
								hide={id != currentCard}
								className="h-full w-full"
								pose={rightTeePose}
							/>
						</div>
					{/if}
				</div>
			{/if}
		</div>
	</div>
{/snippet}

{#snippet shareFormat(id: number, card: CardData)}
	{@const titleCount = totalCards?.titles.length || 0}
	<div class="flex h-full w-full items-center justify-center text-[0.6em]">
		<div
			class="absolute top-[2%] right-[2%] bottom-[2%] left-[2%] flex flex-col items-center justify-center gap-[2%]"
		>
			<div
				class="absolute inset-x-0 top-0 bottom-[35%] flex flex-col items-center overflow-hidden rounded-[0.9em] bg-ink/60 ring-1 ring-inset ring-white/12"
			>
				<div class="w-full border-b border-white/10 px-[2%] py-[1.2%] text-center">
					<span class="eyebrow text-white/70" style="font-size: 0.9em">
						{@render caseName(m.page_badges_for({ year: data.year, name: data.name! }), data.name!)}
					</span>
				</div>

				<div
					class="flex w-full grow flex-row flex-wrap place-content-evenly content-evenly justify-evenly gap-[1%] p-[2%]"
					class:text-[0.9em]={titleCount < 10}
					class:text-[0.8em]={titleCount >= 10 && titleCount < 15}
					class:text-[0.7em]={titleCount >= 15 && titleCount < 20}
					class:text-[0.6em]={titleCount >= 20 && titleCount < 30}
					class:text-[0.5em]={titleCount >= 30}
				>
					{#if totalCards?.titles}
						{#each totalCards.titles as title, i}
							{@const hue = title.bg || '#fdd300'}
							<span
								class="badge-in flex items-center gap-[0.45em] rounded-[0.32em] bg-[#0b0f16]/88 px-[0.65em] py-[0.24em] font-semibold whitespace-nowrap text-white"
								style:--d="{MEDAL_STAGGER.base + i * MEDAL_STAGGER.step}ms"
								style="box-shadow: inset 0 1px 0 rgba(255,255,255,0.12), 0 0 0 1px color-mix(in oklab, {hue} 45%, transparent), 0 0.3em 0.8em -0.3em rgba(0,0,0,0.8);"
							>
								<span
									class="grid h-[1.15em] w-[1.15em] shrink-0 place-items-center rounded-full text-[0.62em] text-[#0b0f16]"
									style="background: linear-gradient(180deg, color-mix(in oklab, {hue} 88%, white) 0%, {hue} 55%, color-mix(in oklab, {hue} 78%, black) 100%); box-shadow: 0 0 0.5em color-mix(in oklab, {hue} 60%, transparent);"
								>
									<svg
										xmlns="http://www.w3.org/2000/svg"
										viewBox="0 0 24 24"
										fill="currentColor"
										class="h-[0.72em] w-[0.72em]"
										><path
											d="M12 2l2.4 6.2 6.6.5-5 4.3 1.5 6.5L12 16l-5.5 3.5L8 13 3 8.7l6.6-.5z"
										/></svg
									>
								</span>
								{title.text}
							</span>
						{/each}
					{/if}
				</div>
			</div>
			<div class="tee-in tee-in-left absolute left-[-9%] top-[70%] h-[20%] w-[20%]" style:--d="260ms">
				<TeeRender skin={profile.skin} className="h-full w-full" pose={leftTeePose} />
			</div>
			<div class="stagger absolute bottom-[2.5%] right-[2.5%] flex h-[30%] w-[30%]" style:--d="700ms">
				<div
					class="absolute top-0 left-0 h-full w-full overflow-hidden rounded-[0.8em] bg-paper p-[6%] ring-1 ring-inset ring-black/10"
				>
					<div
						style="background-image: url({shareableQRCode});"
						class="h-full w-full bg-contain bg-center bg-no-repeat"
					></div>
				</div>
				<div class="absolute bottom-0 w-full flex items-center justify-center">
					<div
						class="glass flex translate-y-[50%] flex-row items-center justify-center gap-1 rounded-full px-[3%] py-[1%] text-center text-[0.6em] whitespace-nowrap transition-colors"
						class:text-red-300={shareError}
						class:text-mint={shareInfo}
						class:text-paper={!shareError && !shareInfo}
					>
						<svg
							xmlns="http://www.w3.org/2000/svg"
							width="1.1em"
							height="1.1em"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							stroke-width="2"
							stroke-linecap="round"
							stroke-linejoin="round"
							class="lucide lucide-clipboard-copy-icon lucide-clipboard-copy"
							><rect width="8" height="4" x="8" y="2" rx="1" ry="1" /><path
								d="M8 4H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"
							/><path d="M16 4h2a2 2 0 0 1 2 2v4" /><path d="M21 14H11" /><path
								d="m15 10-4 4 4 4"
							/></svg
						>
						{#if shareError}
							{shareError}
						{:else if shareInfo}
							{shareInfo}
						{:else}
							{uaIsMobile() ? m.page_to_share_mobile() : m.page_to_share()}
						{/if}
					</div>
				</div>
			</div>
		</div>
	</div>
{/snippet}

<!-- svelte-ignore a11y_no_static_element_interactions -->
{#key pageKey}
	<div class="fixed top-0 right-0 bottom-0 left-0">
		<div class="ambient" aria-hidden="true">
			<div class="ambient-glow ambient-glow-a"></div>
			<div class="ambient-glow ambient-glow-b"></div>
			<div class="ambient-grid"></div>
			<div class="ambient-tint" style:--tint={tintA} style:opacity={tintOnA ? 1 : 0}></div>
			<div class="ambient-tint" style:--tint={tintB} style:opacity={tintOnA ? 0 : 1}></div>
			<div class="ambient-grain"></div>
		</div>
		<!-- Snow canvas layer -->
		<canvas bind:this={snowCanvas} class="fixed top-0 left-0 w-full h-full pointer-events-none z-15"
		></canvas>
		<div
			class="absolute h-full w-full overflow-hidden touch-none"
			onpointerdown={onPointerDown}
			onpointermove={onPointerMove}
			onpointerup={onPointerUp}
			onpointercancel={onPointerCancel}
			onwheel={onWheel}
		>
			<div
				bind:this={scrollRoot}
				class="deck scrollbar-hide pointer-events-none h-full w-full flex-col gap-1 fixed"
				style="top: 0px; left: 0; right: 0;"
			>
				{#if totalCards}
					{#each totalCards.cards as card, i}
						{@const format = getFormat(card.format)}
						{@render cardSnippet(i, card, format)}
					{/each}
				{/if}
			</div>

			{#if data.player && cardReady}
				<div
					in:slide={{ axis: 'y', duration: 700, delay: 700 }}
					class="absolute top-0 left-0 z-20 max-w-[calc(100%-96px)] px-5 py-4 transition-transform duration-700 ease-in-out"
					class:-translate-y-100={isShareCard}
				>
					<div class="eyebrow text-white/45" style="font-size: 0.68rem">
						{@render caseName(
							m.page_ddnet_recap_for({ year: data.year, player: data.player.name }),
							data.player.name
						)}
					</div>
				</div>

				<div class="absolute right-0 bottom-0 left-0 z-20 flex flex-row">
					<a
						data-sveltekit-replacestate
						href="/"
						class="glass m-3 flex items-center justify-center gap-1.5 rounded-full py-2 pl-3 pr-4 text-xs font-medium text-white/80 transition-colors duration-200 hover:text-paper"
					>
						<svg
							xmlns="http://www.w3.org/2000/svg"
							width="16"
							height="16"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							stroke-width="2"
							stroke-linecap="round"
							stroke-linejoin="round"
							class="lucide lucide-arrow-left-icon lucide-arrow-left"
							><path d="m12 19-7-7 7-7" /><path d="M19 12H5" /></svg
						>
						{m.page_change_name()}
					</a>
				</div>
			{/if}

			{#if currentCard == 0 && !startAnimation}
				<div
					class="pointer-events-none absolute right-0 bottom-[7%] left-0 z-20 flex items-center justify-center"
					out:fade
					in:fade
				>
					<div class="motion-preset-oscillate eyebrow text-white/35" style="font-size: 0.7rem">
						{uaIsMobile() ? m.page_continue_mobile() : m.page_continue()}
					</div>
				</div>
			{/if}
		</div>
		{#if !totalCards || !cardReady || error}
	<div
		class="absolute inset-0 z-50 flex flex-col bg-ink/92 pt-6 pb-8 text-paper"
		out:fade
		in:fade
	>
		<div
			class="pointer-events-none absolute inset-0 bg-[radial-gradient(120%_70%_at_50%_-10%,#12233d_0%,transparent_55%)]"
		></div>
		<div class="flex items-baseline justify-between px-6 pr-28">
			<span class="eyebrow" style="font-size: 0.68rem" class:text-gold={!error}
				>{m.page_happy_new_year()}</span
			>
		</div>

		<!-- anchored, not centred: the heading must sit at the same height whether
		     the panel below it holds an input, a player card or a progress bar -->
		<!-- the padding lives on the scroller, not on the panel: a scroll
		     container clips at its padding box, so putting it outside made the
		     panel's edge the clipping edge and cut the avatar's outer ring -->
		<div class="flex min-h-0 flex-1 flex-col overflow-y-auto px-6">
			<div class="mx-auto w-full max-w-sm pt-[clamp(2.5rem,22vh,10rem)]">
				<h1
					class="text-[clamp(2.5rem,11vw,4.25rem)] font-semibold leading-[0.9] tracking-[-0.045em]"
				>
					{#if recapTitleParts.length === 1}
						<!-- a locale that names the year in another way, or not at all -->
						{recapTitleParts[0]}
					{:else if recapTitleNeedsCjkWrap}
						<!-- "DDNet 2026" and "年度总结" are separate blocks: Chinese and
						     Japanese have no word boundaries, so a free wrap splits the
						     suffix mid-word ("年度总" / "结"). Each half stays whole and
						     the line breaks between them. -->
						<span class="inline-block whitespace-nowrap"
							>{recapTitleParts[0]}<span
								class="num font-extrabold text-gold [text-shadow:0_0.06em_0_#a98a00,0_0_0.5em_#fdd30044]"
								>{data.year}</span
							></span
						>
						<span class="inline-block whitespace-nowrap"
							>{recapTitleParts.slice(1).join(String(data.year))}</span
						>
					{:else}
						{recapTitleParts[0]}<span
							class="num font-extrabold text-gold [text-shadow:0_0.06em_0_#a98a00,0_0_0.5em_#fdd30044]"
							>{data.year}</span
						>{recapTitleParts.slice(1).join(String(data.year))}
					{/if}
				</h1>
				<div class="mt-5 mb-1 h-px w-full bg-white/12"></div>

				{#if error}
					<div class="mt-8">
						<p class="num text-sm text-hotpink">{data.error ?? 'UNKNOWN_ERROR'}</p>
						<button
							class="mt-5 w-full cursor-pointer rounded-full bg-paper px-5 py-3 font-semibold text-ink transition-transform duration-200 ease-out hover:scale-[1.01] active:scale-[0.99]"
							onclick={() => goto(``)}
						>
							{m.page_go_back()}
						</button>
					</div>
				{:else if data.player}
					<div class="mt-7 flex items-center gap-4">
						<div
							class="relative grid h-16 w-16 shrink-0 place-items-center rounded-[0.55em] bg-[#0b0f16]/85 p-2 ring-1 ring-gold/30 shadow-[inset_0_1px_0_0_rgba(255,255,255,0.12),0_0.4em_1em_-0.4em_rgba(0,0,0,0.9)]"
						>
							<TeeRender className="h-full w-full" skin={profile.skin} />
						</div>
						<div class="min-w-0">
							<div class="truncate text-2xl font-semibold tracking-[-0.03em]">
								{data.player.name}
							</div>
							<div class="mt-0.5 text-sm font-semibold text-gold">
								{m.page_points_info({ points: `${data.player.points} pts` })}
							</div>
						</div>
					</div>

					{#if loadingProgress >= 0}
						<div class="mt-9">
							<div class="flex items-baseline justify-between">
								<span class="eyebrow text-white/40" style="font-size: 0.62rem"
									>{m.page_loading()}</span
								>
								<span class="num text-2xl leading-none"
									>{Math.round(loadingProgress * 100)}<span class="text-base text-white/35"
										>%</span
									></span
								>
							</div>
							<div class="mt-2.5 h-[3px] w-full overflow-hidden rounded-full bg-white/12">
								<div
									class="h-full rounded-full bg-gold transition-[width] duration-300 ease-out"
									style="width: {loadingProgress * 100}%"
								></div>
							</div>
						</div>
					{:else}
						<button
							class="mt-9 w-full cursor-pointer rounded-[0.5em] bg-gold px-5 py-3.5 text-base font-bold text-[#231a02] shadow-[0_0.28em_0_#a98a00,0_0.9em_1.6em_-0.6em_rgba(253,211,0,0.55)] transition-all duration-150 ease-out hover:brightness-105 active:translate-y-[0.2em] active:shadow-[0_0.08em_0_#a98a00]"
							onclick={startProcess}
						>
							{m.page_start_recap()}
						</button>
						<a
							data-sveltekit-replacestate
							href="/"
							class="mt-4 block w-full text-center text-sm text-white/40 transition-colors duration-200 hover:text-paper"
						>
							{m.page_change_name()}
						</a>
					{/if}
				{:else}
					<div class="mt-7 flex flex-col gap-3">
						<p class="text-sm text-white/45">
							{m.page_enter_player_name()}
							{#if data.error}
								<span class="text-hotpink">{data.error}</span>
							{/if}
						</p>
						<input
							type="text"
							class="hairline w-full rounded-full bg-white/5 px-5 py-3 text-base text-paper outline-none transition-colors duration-200 placeholder:text-white/25 focus:bg-white/10"
							bind:value={gotoName}
							placeholder={m.page_enter_player_name()}
							autocomplete="off"
							autocorrect="off"
							autocapitalize="off"
							spellcheck="false"
							onkeydown={(ev) => {
								if (ev.key == 'Enter') {
									if (gotoName) goForName(gotoName);
								}
							}}
						/>
						<button
							class="w-full cursor-pointer rounded-[0.5em] bg-gold px-5 py-3 font-bold text-[#231a02] shadow-[0_0.28em_0_#a98a00] transition-all duration-150 ease-out hover:brightness-105 active:translate-y-[0.2em] active:shadow-[0_0.08em_0_#a98a00]"
							onclick={() => {
								if (gotoName) goForName(gotoName);
							}}
						>
							{m.page_go()}
						</button>
					</div>
				{/if}
			</div>
		</div>

		<div class="px-6 pb-16">
			<div class="mx-auto w-full max-w-sm">
				<p class="text-xs text-white/25">
					{m.page_powered_by()}
					<a class="text-white/50 transition-colors hover:text-lime" href="https://teeworlds.cn"
						>teeworlds.cn</a
					>
				</p>
			</div>
		</div>
	</div>
{/if}

{#if totalCards && cardReady && !error && !startAnimation}
			<div
				class="fixed right-2 top-1/2 z-30 flex w-1 -translate-y-1/2 flex-col items-center gap-1.5"
			>
				{#each totalCards.cards as _, i}
					<div
						aria-label="card {i + 1}"
						style="--n: {i * 20}ms"
						class="w-[3px] rounded-full motion-opacity-in-0 motion-scale-in-0 motion-delay-(--n) transition-all duration-300 {i ===
						currentCard
							? 'h-5 bg-gold'
							: 'h-2.5 bg-white/15'}"
					></div>
				{/each}
			</div>
		{/if}

		<a
			href={getLocale() == 'zh-CN'
				? `https://ifdian.net/order/create?user_id=86452e60dba811ed862c5254001e7c00&remark=${encodeURIComponent(`为 TWCN ${CURRENT_YEAR} 年度总结打赏`)}&affiliate_code=ddnet`
				: 'https://ko-fi.com/tsfreddie'}
			class="glass group absolute right-0 top-0 z-100 flex items-center gap-2 rounded-bl-2xl px-3 py-2 text-sm text-paper/80 transition-all duration-700 ease-in-out hover:text-paper"
			class:translate-x-[calc(100%-42px)]={cardReady && !isShareCard}
			title="Buy me a coffee"
			target="_blank"
		>
			<svg
				xmlns="http://www.w3.org/2000/svg"
				width="20"
				height="20"
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				stroke-width="2"
				stroke-linecap="round"
				stroke-linejoin="round"
				class="lucide lucide-coffee-icon lucide-coffee"
				><path d="M10 2v2" /><path d="M14 2v2" /><path
					d="M16 8a1 1 0 0 1 1 1v8a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1h14a4 4 0 1 1 0 8h-1"
				/><path d="M6 2v2" /></svg
			>
			<span
				class="transition-opacity duration-300 whitespace-nowrap"
				class:opacity-0={cardReady && !isShareCard}
				class:delay-300={isShareCard}
			>
				{m.page_donate()}
			</span>
		</a>

		<div class="glass absolute bottom-0 right-0 z-100 flex items-center gap-3 rounded-tl-2xl py-1.5 pl-2 pr-2">
			<button
				class="grid h-8 w-8 shrink-0 cursor-pointer place-items-center rounded-full text-white/55 transition-colors duration-200 hover:bg-white/10 hover:text-paper"
				class:text-gold={soundOn}
				onclick={toggleSound}
				aria-pressed={soundOn}
				aria-label="sound"
				title="sound"
			>
				{#if soundOn}
					<svg
						xmlns="http://www.w3.org/2000/svg"
						width="17"
						height="17"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="2"
						stroke-linecap="round"
						stroke-linejoin="round"
						><path d="M11 5 6 9H3v6h3l5 4z" /><path d="M15.5 8.5a5 5 0 0 1 0 7"
						/><path d="M18.5 5.5a9 9 0 0 1 0 13" /></svg
					>
				{:else}
					<svg
						xmlns="http://www.w3.org/2000/svg"
						width="17"
						height="17"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="2"
						stroke-linecap="round"
						stroke-linejoin="round"
						><path d="M11 5 6 9H3v6h3l5 4z" /><path d="m16 9 5 6" /><path d="m21 9-5 6"
						/></svg
					>
				{/if}
			</button>
			<div class="flex flex-col items-start justify-center">
				<div class="eyebrow text-white/35" style="font-size: 0.5rem">{m.page_timezone()}</div>
				<div class="num text-[10px] leading-tight text-white/70">
					{data.tz ?? DateTime.local().zoneName}
				</div>
			</div>
			<div class="relative">
				<button
					class="text-white cursor-pointer font-semibold flex items-center gap-1 text-sm"
					onclick={() => (dropdownOpen = !dropdownOpen)}
					onblur={() => setTimeout(() => (dropdownOpen = false), 100)}
				>
					{locales.find((l) => l.code === getLocale())?.name ?? getLocale()}
					<svg
						xmlns="http://www.w3.org/2000/svg"
						width="20"
						height="20"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="2"
						stroke-linecap="round"
						stroke-linejoin="round"
						class="lucide lucide-chevron-up-icon lucide-chevron-up"><path d="m18 15-6-6-6 6" /></svg
					>
				</button>
				{#if dropdownOpen}
					<div
						in:slide={{ duration: 300, easing: easeOut }}
						class="glass absolute bottom-full right-0 mb-2 z-10 grid min-w-72 grid-cols-2 overflow-hidden rounded-2xl text-sm shadow-2xl shadow-black/60"
					>
						{#each locales as locale}
							<button
								class="w-full cursor-pointer whitespace-nowrap border-b border-white/5 px-3 py-2 text-left text-white/80 transition-colors hover:bg-white/10 hover:text-paper {locale.code ===
								getLocale()
									? 'text-lime'
									: ''}"
								onclick={async () => {
									scrollVersion = -100;
									setLocale(locale.code, { reload: false });
									let regen = cardReady;
									await goto(page.url, { replaceState: true, invalidateAll: true });
									scrollVersion = 0;
									pageKey++;
									dropdownOpen = false;
									if (regen) startProcess();
								}}
							>
								{locale.name}
								{#if locale.sub}
									<span class="text-xs text-slate-400 tracking-tighter">({locale.sub})</span>
								{/if}
							</button>
						{/each}
					</div>
				{/if}
			</div>
		</div>
	</div>
{/key}

<style>
	* {
		-webkit-user-select: none;
		-moz-user-select: none;
		-ms-user-select: none;
		user-select: none;
	}

	input {
		-webkit-user-select: text;
		-moz-user-select: text;
		-ms-user-select: text;
		user-select: text;
	}

	@keyframes teeIn {
		0% {
			transform: translateX(var(--vx)) translateY(var(--vy));
		}
		100% {
			transform: translateX(0) translateY(0);
		}
	}

	.tee-swarm {
		animation: teeIn 0.5s ease-out forwards;
		animation-delay: var(--delay);
		transform: translateX(var(--vx)) translateY(var(--vy));
	}

	/* ------------------------------------------------------------------
	   The deck. Every card carries its own tilt (set from its index), so
	   the stack reads as a handful of cards put down by hand rather than a
	   rota of left-right-left. The column itself is what moves; the cards
	   only lean, shrink and dim as they leave the centre.
	   ------------------------------------------------------------------ */
	.card {
		--tilt: 0deg;
		transform-origin: 50% 60%;
		transition:
			transform 900ms cubic-bezier(0.2, 1, 0.28, 1),
			opacity 600ms var(--ease-expo);
	}

	.card.near {
		will-change: transform, opacity;
	}

	/* arriving cards settle with a little overshoot, like a card dropped
	   onto a table */
	.card.is-current {
		transform: translate3d(0, 0, 0) rotate(0deg) scale(1);
		opacity: 1;
		transition-timing-function: cubic-bezier(0.16, 1.25, 0.3, 1);
	}

	/* above the fold: thrown up and away, tipped over, smaller */
	.card.is-past {
		transform: translate3d(-2%, -18%, 0) rotate(calc(var(--tilt) * -1.4)) scale(0.82);
		opacity: 0.14;
	}

	/* out of the window: no transition at all, so nothing off-screen is
	   re-styled or re-rasterised while the deck moves */
	.card.is-far {
		transform: translate3d(0, 34%, 0) scale(0.78);
		opacity: 0.06;
		transition: none;
	}

	/* style containment so a card's own class flip cannot invalidate its
	   twenty-seven siblings */
	.card {
		contain: layout style;
	}

	/* Firefox re-rasterises every layer whose raster scale moved once a
	   transform transition settles — on Android that lands as a single frame
	   with 120-odd TextureCacheAlloc calls, and the card plus its backdrop are
	   big enough to be tiled, so it is a visible stall. There the depth (scale
	   and tilt) is applied at once and only the travel and the fade are
	   animated: no layer ever changes its raster scale mid flight, so nothing
	   has to be re-rasterised when the card lands. */
	@supports (-moz-appearance: none) {
		.card {
			transform: none;
			transition:
				translate 900ms cubic-bezier(0.2, 1, 0.28, 1),
				opacity 600ms var(--ease-expo);
		}

		.card.is-current {
			translate: none;
			scale: 1;
			rotate: 0deg;
			opacity: 1;
			transition-timing-function: cubic-bezier(0.16, 1.25, 0.3, 1);
		}

		.card.is-past {
			translate: -2% -18%;
			rotate: calc(var(--tilt) * -1.4);
			scale: 0.82;
			opacity: 0.14;
		}

		.card.is-future {
			translate: 2% 18%;
			rotate: calc(var(--tilt) * 1.4);
			scale: 0.86;
			opacity: 0.14;
		}

		.card.is-far {
			translate: 0 34%;
			rotate: 0deg;
			scale: 0.78;
			opacity: 0.06;
			transition: none;
		}

		/* the art sits at one fixed size: the parallax drift is what used to
		   move its scale about, and a layer that never rescales is never
		   re-rasterised. Departing cards are at 14% by then, so the missing
		   drift is invisible. */
		.card-bg {
			transform: scale(1.02);
			transition: none;
		}
	}

	/* below the fold: the next one waits, small and tipped the other way */
	.card.is-future {
		transform: translate3d(2%, 18%, 0) rotate(calc(var(--tilt) * 1.4)) scale(0.86);
		opacity: 0.14;
	}

	.card.is-revealed .card-format::after {
		content: '';
		position: absolute;
		inset: 0;
		border-radius: inherit;
		border: 2px solid var(--color-gold);
		opacity: 0;
		pointer-events: none;
		animation: card-flash 900ms var(--ease-expo) 80ms 1 both;
	}

	@keyframes card-flash {
		0% {
			opacity: 0;
			transform: scale(0.99);
		}
		18% {
			opacity: 0.85;
		}
		100% {
			opacity: 0;
			transform: scale(1.02);
		}
	}

	/* one sweep of light as the card lands */
	.card-sheen {
		background: linear-gradient(
			100deg,
			transparent 20%,
			rgb(255 255 255 / 0.36) 48%,
			rgb(255 245 200 / 0.5) 52%,
			transparent 78%
		);
		opacity: 0;
		transform: translateX(-130%) skewX(-12deg);
	}

	.card.is-revealed .card-sheen {
		animation: card-sheen 1100ms var(--ease-expo) 120ms 1 both;
	}

	@keyframes card-sheen {
		0% {
			opacity: 0;
			transform: translateX(-130%) skewX(-12deg);
		}
		22% {
			opacity: 0.9;
		}
		100% {
			opacity: 0;
			transform: translateX(130%) skewX(-12deg);
		}
	}

	/* the art drifts against the card, so the panel and its map are not one
	   flat plane sliding around */
	.card-bg {
		transition: transform 1400ms var(--ease-expo);
	}

	.card.is-past .card-bg {
		transform: translate3d(0, -10%, 0) scale(1.16);
	}

	.card.is-future .card-bg {
		transform: translate3d(0, 10%, 0) scale(1.16);
	}

	.card.is-current .card-bg {
		transform: translate3d(0, 0, 0) scale(1.02);
	}

	/* the copy assembles itself, one line at a time */
	.stagger {
		opacity: 0;
		transform: translate3d(0, 0.8em, 0) scale(0.96);
		transition:
			opacity 420ms var(--ease-expo),
			transform 760ms var(--ease-expo);
		transition-delay: var(--d, 0ms);
	}

	.card.is-revealed .stagger {
		opacity: 1;
		transform: none;
	}

	/* charts drawn inside the card. Delays are only carried on the way in, so
	   tapping to hide clears the whole thing at once instead of unwinding it. */
	.arc {
		stroke-dashoffset: var(--len, 0);
		transition: stroke-dashoffset 820ms var(--ease-expo);
	}

	.card.is-revealed .arc {
		stroke-dashoffset: 0;
		transition-delay: var(--d, 0ms);
	}

	/* every run grows at once and is done in a second and a half: a sitting can
	   hold a couple hundred runs, and a stagger per run would take forever */
	.run {
		transform-box: fill-box;
		transform-origin: left center;
		transform: scaleX(0);
		transition: transform 1500ms var(--ease-expo);
	}

	.card.is-revealed .run {
		transform: scaleX(1);
	}

	.spark-line {
		stroke-dasharray: 1400;
		stroke-dashoffset: 1400;
		transition: stroke-dashoffset 1300ms var(--ease-expo);
	}

	.card.is-revealed .spark-line {
		stroke-dashoffset: 0;
		transition-delay: 140ms;
	}

	.spark-fill {
		opacity: 0;
		transition: opacity 700ms var(--ease-expo);
	}

	.card.is-revealed .spark-fill {
		opacity: 1;
		transition-delay: 860ms;
	}

	/* leaving: drop the delay so the exit is one gesture */
	.card.is-past .stagger,
	.card.is-future .stagger {
		transition-delay: 0ms;
		transition-duration: 260ms;
	}

	/* tapping to hide clears the frame at once: the stagger delays belong to the
	   entrance, and waiting 820ms + 240ms per badge to hide them reads as lag */
	.card.is-current:not(.is-revealed) .stagger,
	.card.is-current:not(.is-revealed) .badge-in,
	.card.is-current:not(.is-revealed) .tee-in {
		transition-delay: 0ms;
		transition-duration: 180ms;
	}

	/* achievements are stamped on after the copy has landed — they come in
	   late, one at a time, with a little overshoot, the way a badge is pressed
	   onto a card rather than faded in with the rest */
	.badge-in {
		position: relative;
		opacity: 0;
		transform: translate3d(0, 0.45em, 0) scale(0.8) rotate(-7deg);
		transition:
			opacity 380ms var(--ease-expo),
			transform 620ms cubic-bezier(0.34, 1.56, 0.64, 1);
		transition-delay: var(--d, 0ms);
	}

	.badge-in::after {
		content: '';
		position: absolute;
		inset: -0.25em;
		border-radius: inherit;
		border: 1px solid var(--color-gold);
		opacity: 0;
	}

	.card.is-revealed .badge-in::after {
		animation: badge-ring 900ms ease-out var(--d, 0ms) 1 both;
	}

	@keyframes badge-ring {
		0% {
			opacity: 0.85;
			transform: scale(0.82);
		}
		100% {
			opacity: 0;
			transform: scale(1.4);
		}
	}

	.card.is-revealed .badge-in {
		opacity: 1;
		transform: none;
	}

	.card.is-past .badge-in,
	.card.is-future .badge-in {
		transition-delay: 0ms;
		transition-duration: 180ms;
	}

	/* characters walk in from the side of the card they stand on */
	.tee-in {
		opacity: 0;
		transition:
			opacity 500ms var(--ease-expo),
			transform 820ms var(--ease-expo);
		transition-delay: var(--d, 0ms);
	}

	.tee-in-left {
		transform: translate3d(-45%, 6%, 0) rotate(-14deg);
	}

	.tee-in-right {
		transform: translate3d(45%, 6%, 0) rotate(14deg);
	}

	.card.is-revealed .tee-in {
		opacity: 1;
		transform: translate3d(0, 0, 0) rotate(0deg);
	}

	.card.is-past .tee-in,
	.card.is-future .tee-in {
		transition-delay: 0ms;
		transition-duration: 240ms;
	}

	@media (prefers-reduced-motion: reduce) {
		.card,
		.card-bg,
		.stagger,
		.tee-in,
		.card-format {
			transition-duration: 1ms;
			transition-delay: 0ms;
		}

		.card.is-current .card-sheen,
		.card.is-current .badge-in::after,
		.card.is-revealed .card-format::after {
			animation: none;
		}
	}

	.card-format {
		/* one static shadow: a transition here repaints a 500px blur every
		   frame, which is what made the deck feel heavy */
		box-shadow: 0 1.2rem 2.6rem -1.2rem rgb(0 0 0 / 0.9);
	}
</style>
