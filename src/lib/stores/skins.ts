import { browser } from '$app/environment';

let skins: { [key: string]: string } | null = null;
let swarm: string[] | null = null;

export const getSkinData = async () => {
	if (!browser) {
		return null;
	}
	if (!skins) {
		try {
			const raw = (await (await fetch('/skins')).json()) as { [key: string]: string };
			// The skins API lower-cases its keys, so a name like "Acid" or a
			// player called "Zag bagis" missed every time and fell back to the
			// default tee. Normalise once, here, instead of at each lookup.
			skins = Object.fromEntries(
				Object.entries(raw).map(([name, url]) => [name.toLowerCase(), url])
			);
		} catch (e) {
			console.error(e);
			skins = {};
		}
	}
	if (!skins) return null;
	return skins;
};

export const getSkinUrl = async (name: string | undefined): Promise<string | null> => {
	if (!name) return null;
	const skins = await getSkinData();
	if (!skins) return null;
	const url = skins[name.toLowerCase()];
	return url ? new URL(url, 'https://teeworlds.cn').href : null;
};

/** Skin names for the crowd on the "teamed up with" card: DDNet's own skins
 * without the flag pack, as the skin database currently has them. */
export const getSwarmSkins = async (): Promise<string[]> => {
	if (!browser) return [];
	if (!swarm) {
		try {
			swarm = (await (await fetch('/skins/swarm')).json()) as string[];
		} catch (e) {
			console.error(e);
			swarm = [];
		}
	}
	return swarm ?? [];
};
