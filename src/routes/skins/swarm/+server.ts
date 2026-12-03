import { skins } from '$lib/server/fetches/skins';

/** The crowd behind the "teamed up with" card: the skins that ship with DDNet
 * (`type: normal`), minus the flag pack, which would otherwise fill it with
 * national flags. Taken from the skin database at runtime, so it cannot drift
 * the way a checked-in name list does. */
export const GET = async () => {
	const skinData = await skins.fetch();

	if (!skinData) {
		throw new Error('Internal Cache Error');
	}

	const names = [
		...new Set(
			skinData.skins
				.filter((skin) => skin.type === 'normal' && skin.skinpack !== 'Flags')
				.map((skin) => skin.name)
		)
	];

	return new Response(JSON.stringify(names), {
		headers: {
			'Content-Type': 'application/json',
			'cache-control': 'public, max-age=1209600'
		}
	});
};
