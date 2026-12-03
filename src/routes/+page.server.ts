import { decodeAsciiURIComponent } from '$lib/link';
import { decodeBase64Url } from '$lib/base64url';
import { CURRENT_YEAR, ddqueryUrl } from '$lib/consts';

export const load = async ({ url, parent }) => {
	let year = parseInt(url.searchParams.get('y') || CURRENT_YEAR.toString());
	let name = decodeAsciiURIComponent(url.searchParams.get('n') || '');
	let tz = url.searchParams.get('t') || 'utc+0';

	let code = url.searchParams.get('code');

	if (code) {
		const decoded = decodeBase64Url(code);
		const [y, t, ...rest] = decoded.split('\u0003');
		name = rest.join('\u0003') || name;
		year = parseInt(y) || year;
		tz = t || tz;
	}

	if (!name) {
		return { year, ...(await parent()) };
	}

	let player;

	try {
		// ddquery owns the data now: one tiny ladder lookup for the player's
		// all-time points, which doubles as the "does this player exist" check.
		// Ask the ddquery on this page's own CDN, so the lookup and the player
		// dump that follows share one cache.
		const r = await fetch(`${ddqueryUrl(url.hostname)}/points?name=${encodeURIComponent(name)}`);
		if (r.status === 404) {
			const error = `404 - ${name} NO RECORDS`;
			return { year, error, tz, ...(await parent()) };
		}
		if (!r.ok) throw new Error(`ddquery: HTTP ${r.status}`);
		const info = (await r.json()) as { name: string; points: number };
		player = {
			name: info.name,
			points: info.points
		};
	} catch (e) {
		console.error(e);
		const error = `500 - UNKNOWN ERROR`;
		return { year, error, tz, ...(await parent()) };
	}

	return { year, name, player, tz, ...(await parent()) };
};
