// where the stats snapshot is served from (see the ddquery project)
export const DDQUERY_URL = 'https://ddquery.teeworlds.cn';

// The year the recap opens on. It used to be a hand-maintained constant, which
// meant the site happily defaulted to the previous year's recap until someone
// remembered to bump it, so derive it from the calendar instead.
export const CURRENT_YEAR = new Date().getFullYear();
