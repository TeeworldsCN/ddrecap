import { FetchCache } from '$lib/server/fetch-cache';

export type MapList = {
	name: string;
	website: string;
	thumbnail: string;
	web_preview: string;
	type: string;
	points: number;
	difficulty: number;
	mapper: string;
	release: number;
	width: number;
	height: number;
	tiles: string[];
}[];

export const maps = new FetchCache<MapList>('https://teeworlds.cn/api/maps', async (response) => {
	return await response.json();
});
