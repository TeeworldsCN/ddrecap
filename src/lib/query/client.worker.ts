import sql from 'sql.js';
import { query } from './engine';

onmessage = async (e) => {
	const SQL = await sql({
		locateFile: (file) => `/assets/sql-wasm.wasm?v=2`
	});

	const { maps, name, year, tz, ddquery } = e.data;
	const result = await query(
		SQL.Database,
		maps,
		name,
		year,
		tz,
		(progress) => {
			postMessage({ type: 'progress', progress });
		},
		ddquery
	);
	postMessage({ type: 'result', result });
};
