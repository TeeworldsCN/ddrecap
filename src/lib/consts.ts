// where the stats snapshot is served from (see the ddquery project)
const DDQUERY_URL = 'https://ddquery.teeworlds.cn';

// The two sites sit behind different CDNs, so a page served from one of them
// reads the ddquery edge on that same CDN rather than hopping across to the
// other one's. Anything else (localhost, previews) gets the canonical host.
const DDQUERY_BY_SITE: [site: string, url: string][] = [
	['tsfreddie.com', 'https://ddquery.tsfreddie.com']
];

/** Which ddquery to talk to, given the host the page itself is served from. */
export const ddqueryUrl = (host: string) =>
	DDQUERY_BY_SITE.find(([site]) => host === site || host.endsWith(`.${site}`))?.[1] ?? DDQUERY_URL;

// The year the recap opens on. It used to be a hand-maintained constant, which
// meant the site happily defaulted to the previous year's recap until someone
// remembered to bump it, so derive it from the calendar instead.
export const CURRENT_YEAR = new Date().getFullYear();
