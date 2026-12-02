import { decodeAsciiURIComponent } from '$lib/link';
import { decodeBase64Url } from '$lib/base64url';
import { CURRENT_YEAR, DDQUERY_URL } from '$lib/consts';

export const load = async ({ url, parent }) => {
	let year = parseInt(url.searchParams.get('y') || CURRENT_YEAR.toString());
	let name = decodeAsciiURIComponent(url.searchParams.get('n') || '');
	let tz = url.searchParams.get('t') || 'utc+0';
	let databaseTime = 0;

	let code = url.searchParams.get('code');

	if (code) {
		const decoded = decodeBase64Url(code);
		const [y, t, ...rest] = decoded.split('\u0003');
		name = rest.join('\u0003') || name;
		year = parseInt(y) || year;
		tz = t || tz;
	}

	if (!name) {
		return { databaseTime, year, ...(await parent()) };
	}

	let player;

	try {
		// ddquery owns the data now: one tiny ladder lookup for the player's
		// all-time points, which doubles as the "does this player exist" check
		const r = await fetch(`${DDQUERY_URL}/points?name=${encodeURIComponent(name)}`);
		if (r.status === 404) {
			const error = `404 - ${name} NO RECORDS`;
			return { databaseTime, year, error, tz, ...(await parent()) };
		}
		if (!r.ok) throw new Error(`ddquery: HTTP ${r.status}`);
		const info = (await r.json()) as { name: string; points: number; snapshot: number };
		databaseTime = info.snapshot;
		player = {
			name: info.name,
			points: info.points
		};
	} catch (e) {
		console.error(e);
		const error = `500 - UNKNOWN ERROR`;
		return { databaseTime, year, error, tz, ...(await parent()) };
	}

	return { databaseTime, year, name, player, tz, ...(await parent()) };
};
