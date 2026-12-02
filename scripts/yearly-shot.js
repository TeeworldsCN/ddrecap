// Card backgrounds come from the twgpu previewer that teeworlds.cn runs (twengine),
// not from /ranks/maps/*.png — those are 360x225, and a card is 512x512.
//
// Evaluate this file in a page on the teeworlds.cn origin (agent-browser eval is
// enough), then frame the shot you want:
//
//   await __hd.spawn('Abyss')                 -> spawn tile coordinates
//   await __hd.shot('Abyss', 60, 95, 75)      -> 75 tiles across, 1024x1024 canvas
//   agent-browser screenshot /tmp/x.png
//   python3 -c "from PIL import Image; Image.open('/tmp/x.png').crop((0,0,1024,1024)) \
//     .resize((512,512), Image.LANCZOS).save('static/assets/yearly/abyss.png')"
//
// The canvas sits at (0,0) at 1024x1024 CSS px, so the crop is the top-left square.
// Map previews carry the map title in the middle, so frame around it: pick a
// region of the map, not the whole map.
//
// Render one DDNet map region with the twgpu previewer used by teeworlds.cn,
// at an exact camera position and zoom, onto a fixed-size canvas.
// Evaluate this file's contents in a page on the teeworlds.cn origin, then:
//   await __hd.spawn('Chill Wood')                 -> [x, y, width, height]
//   await __hd.shot('Chill Wood', cx, cy, tiles)   -> renders, screenshot the top-left 1024x1024
// `tiles` is how many map tiles the square view should cover.

(async () => {
	const { acquireRenderer, loadMap, fetchMapByName } = await import('/ddnet/engine/engine.js');

	let SIZE = 1024;
	/** tiles visible at zoom 1 for a square camera */
	const BASE = Math.sqrt(1150 * 1000) / 32;

	const r = await acquireRenderer('hd', { host: document.body, backend: 'webgl' });
	const fit = () => {
		r.canvas.style.cssText = `position:fixed;left:0;top:0;width:${SIZE}px;height:${SIZE}px;z-index:2147483000;background:#000`;
		r.surface.resize(SIZE, SIZE);
	};
	fit();

	const camera = new r.module.TwCamera(1);

	const cache = new Map();
	const get = async (map) => {
		if (!cache.has(map)) {
			const bytes = await fetchMapByName(map);
			cache.set(map, await loadMap(r.module, r.gpu, bytes, `hd:${map}`));
		}
		return cache.get(map);
	};

	window.__hd = {
		async spawn(map) {
			const entry = await get(map);
			const s = entry.map.spawn_location();
			return [s[0] ?? 0, s[1] ?? 0];
		},
		size(px) {
			SIZE = px;
			fit();
			return SIZE;
		},
		async shot(map, cx, cy, tiles) {
			const entry = await get(map);
			camera.zoom = tiles / BASE;
			camera.x = cx;
			camera.y = cy;
			entry.map.set_time(0);
			for (let i = 0; i < 3; i++) r.gpu.render_map(r.surface, camera, entry.map);
			return `${map} centre ${cx},${cy} covering ${tiles} tiles (${(SIZE / tiles).toFixed(2)} px/tile)`;
		}
	};

	return 'ready';
})();
