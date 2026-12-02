import { FetchCache } from '$lib/server/fetch-cache';

export type MapList = {
	name: string;
	/** stripped by the api, kept optional so the type matches the wire format */
	website?: string;
	thumbnail: string;
	web_preview?: string;
	type: string;
	points: number;
	difficulty: number;
	mapper?: string;
	/** unix seconds; absent when the release date could not be parsed */
	release?: number;
	width: number;
	height: number;
	/** upstream ships `null` for maps whose tiles were never exported */
	tiles?: string[] | null;
}[];

export const maps = new FetchCache<MapList>('https://teeworlds.cn/api/maps', async (response) => {
	return await response.json();
});
