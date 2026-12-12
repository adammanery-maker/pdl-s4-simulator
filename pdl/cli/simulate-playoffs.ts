import { existsSync } from 'fs';
import { join, resolve } from 'path';
import { runPlayoffTournament } from '../playoffs/runner';

function parseArgs(argv: readonly string[]) {
	const map = new Map<string, string>();
	const flags = new Set<string>();
	for (let i = 0; i < argv.length; i++) {
		const token = argv[i];
		if (!token.startsWith('--')) throw new Error(`Unexpected positional argument: ${token}`);
		const name = token.slice(2);
		if (name === 'resume') {
			flags.add(name);
			continue;
		}
		const val = argv[++i];
		if (val === undefined || val.startsWith('--')) throw new Error(`Missing value for --${name}`);
		map.set(name, val);
	}

	const simulatorRoot = resolve(__dirname, '..', '..', '..');
	const foulRoot = resolve(map.get('foul-root') || resolve(simulatorRoot, '..', 'pdl-s4-foul-play'));
	const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
	const outputDirectory = resolve(map.get('output') || join(simulatorRoot, 'calculations', `playoffs-${stamp}`));

	const rounds = Number(map.get('rounds') || 5);
	const gamesPerRound = Number(map.get('games-per-round') || 20);
	const concurrency = Number(map.get('concurrency') || 4);
	const fixedIterations = Number(map.get('iterations') || 640_000);
	const worlds = Number(map.get('worlds') || 8);
	const nearBestRatio = Number(map.get('near-best') || 0.7);
	const searchTimeMs = Number(map.get('search-ms') || 1_000);
	const timeoutMs = Number(map.get('timeout-ms') || 600_000);

	if (!Number.isInteger(rounds) || rounds < 1) throw new Error('--rounds must be a positive integer');
	if (!Number.isInteger(gamesPerRound) || gamesPerRound < 2) throw new Error('--games-per-round must be >= 2');
	if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error('--concurrency must be 1..8');
	if (!Number.isInteger(fixedIterations) || fixedIterations < 1000) throw new Error('--iterations must be >= 1000');

	const beliefPath = resolve(map.get('belief') || (
		existsSync(join(foulRoot, 'pdl-belief-all-teams.json'))
			? join(foulRoot, 'pdl-belief-all-teams.json')
			: join(simulatorRoot, 'pdl-belief-all-teams.json')
	));

	return {
		simulatorRoot,
		foulRoot,
		beliefPath,
		catalogPath: resolve(simulatorRoot, 'pdl', 'samples', 'pdl-all-coaches-10teams.json'),
		usagePath: resolve(simulatorRoot, 'pdl', 'team-search', 'data', 'public-usage-v1.json'),
		replaysPath: resolve(map.get('replays') || join(simulatorRoot, 'pdl', 'data', 's4-replays.json')),
		outputDirectory,
		rounds,
		gamesPerRound,
		concurrency,
		fixedIterations,
		worlds,
		nearBestRatio,
		searchTimeMs,
		timeoutMs,
		resume: flags.has('resume'),
	};
}

if (require.main === module) {
	const options = parseArgs(process.argv.slice(2));
	runPlayoffTournament(options)
		.then(({ reportPath, summaryPath }) => {
			console.log(`\n=== PLAYOFF SIMULATION COMPLETE ===`);
			console.log(`Report:  ${reportPath}`);
			console.log(`Summary: ${summaryPath}`);
		})
		.catch(err => {
			console.error(err instanceof Error ? err.stack || err.message : String(err));
			process.exitCode = 1;
		});
}
