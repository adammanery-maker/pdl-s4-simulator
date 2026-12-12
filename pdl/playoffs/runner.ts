import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { createServer } from 'net';
import { join, resolve } from 'path';
import { toID } from '../../sim/dex';
import { Teams } from '../../sim/teams';
import { buildTrialEvidence } from '../batch/evidence';
import { createTrialArtifact } from '../batch/artifacts';
import { CANONICAL_RUNTIME } from '../batch/runtime';
import { runFoulPlayTrial } from '../batch/run-trial';
import type { PdlSunPolicy } from '../batch/types';
import type { FoulPlayBeliefData } from '../sampling/foul-play-export';
import {
	buildSeriesBelief,
	evolveCoachPool,
	hashTeam,
	loadInitialCoachPool,
	mergeObservedEvidence,
	parseBattleTelemetry,
	pickVariantDeterministic,
	type PublicUsageData,
} from './adaptation';
import {
	applySeason4SeedsToPool,
	cloneSeasonEvidence,
	pickHabitualLead,
	loadSeason4SeedBundle,
	type Season4SeedBundle,
} from './s4-seeder';
import type {
	AdaptationEvent,
	CoachTeamVariant,
	ObservedSpeciesEvidence,
	RoundSummary,
	SeriesGameRecord,
	SeriesResult,
	SeriesStage,
} from './types';

export interface PlayoffRunnerOptions {
	readonly simulatorRoot: string;
	readonly foulRoot: string;
	readonly beliefPath: string;
	readonly catalogPath: string;
	readonly usagePath: string;
	readonly replaysPath?: string;
	readonly outputDirectory: string;
	readonly rounds: number;
	readonly gamesPerRound: number;
	readonly concurrency: number;
	readonly fixedIterations: number;
	readonly worlds: number;
	readonly nearBestRatio: number;
	readonly searchTimeMs: number;
	readonly timeoutMs: number;
	readonly resume: boolean;
}

interface SeriesSpec {
	readonly seriesId: string;
	readonly stage: SeriesStage;
	readonly title: string;
	readonly sideA: string;
	readonly sideB: string;
	readonly seedPoolA?: CoachTeamVariant[];
	readonly seedPoolB?: CoachTeamVariant[];
}

export function teamHasSunCore(exported: string): boolean {
	return /sunny\s*day|drought/i.test(exported)
		&& /ability:\s*(?:chlorophyll|solar\s*power)/i.test(exported);
}

function sha256Hex(material: string): string {
	return createHash('sha256').update(material).digest('hex');
}

function writeJson(path: string, value: unknown): void {
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/** Slices the 8-team belief to only the two participating coaches to cut per-bot startup I/O by 4x. */
export function sliceBeliefForMatchup(belief: FoulPlayBeliefData, sideA: string, sideB: string): FoulPlayBeliefData {
	const a = toID(sideA);
	const b = toID(sideB);
	const teamA = belief.teams[a];
	const teamB = belief.teams[b];
	if (!teamA || !teamB) throw new Error(`Missing team data in belief for ${sideA} vs ${sideB}`);
	const allowed = new Set([...teamA.roster, ...teamB.roster].map(r => toID(r.species)));
	const slicedSets: Record<string, typeof belief.sets[string]> = {};
	for (const sp of allowed) {
		if (!belief.sets[sp]?.length) throw new Error(`Missing candidate sets for ${sp}`);
		slicedSets[sp] = belief.sets[sp];
	}
	return {
		schemaVersion: 1,
		snapshot: belief.snapshot,
		teams: { [a]: teamA, [b]: teamB },
		sets: slicedSets,
	};
}

let portAllocQueue: Promise<unknown> = Promise.resolve();
const activeReservedPorts = new Set<number>();

async function acquireFreePort(): Promise<number> {
	const task = portAllocQueue.then(async () => {
		for (let attempt = 0; attempt < 25; attempt++) {
			const port = await new Promise<number>((resolvePort, rejectPort) => {
				const srv = createServer();
				srv.once('error', rejectPort);
				srv.listen(0, '127.0.0.1', () => {
					const addr = srv.address();
					if (!addr || typeof addr === 'string') {
						srv.close();
						rejectPort(new Error('Failed to bind ephemeral port'));
						return;
					}
					srv.close(err => (err ? rejectPort(err) : resolvePort(addr.port)));
				});
			});
			if (!activeReservedPorts.has(port)) {
				activeReservedPorts.add(port);
				return port;
			}
		}
		throw new Error('Could not reserve distinct free TCP port.');
	});
	portAllocQueue = task.catch(() => undefined);
	return task;
}

function releasePort(port: number): void {
	activeReservedPorts.delete(port);
}

async function runWithConcurrency<T>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T, idx: number) => Promise<void>,
): Promise<void> {
	let cursor = 0;
	const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
		while (true) {
			const idx = cursor++;
			if (idx >= items.length) return;
			await worker(items[idx], idx);
		}
	});
	await Promise.all(runners);
}

function teamMetaForManifest(coachId: string, variant: CoachTeamVariant, belief: FoulPlayBeliefData) {
	const slug = toID(coachId);
	const captains = new Set((belief.teams[slug]?.teraCaptains || []).map(toID));
	const parsed = Teams.import(variant.exported)!;
	const resolvedTeraTypes: Record<string, string> = {};
	const broughtCaptains: string[] = [];
	for (const s of parsed) {
		const spId = toID(s.species);
		if (captains.has(spId)) {
			broughtCaptains.push(spId);
			resolvedTeraTypes[spId] = s.teraType || '';
		}
	}
	return {
		id: variant.id,
		teamId: slug,
		teamHash: variant.teamHash,
		exported: variant.exported,
		packed: Teams.pack(parsed),
		teraCaptains: broughtCaptains,
		resolvedTeraTypes,
	};
}

function capCoachPoolForFinals(pool: readonly CoachTeamVariant[]): CoachTeamVariant[] {
	const sorted = [...pool].sort((a, b) => b.weight - a.weight || b.wins - a.wins);
	// Carry forward evolved weights but reset series-local win counters cleanly for the new matchup
	return sorted.slice(0, 8).map((v, idx) => ({
		...v,
		weight: Number((idx === 0 ? 1.8 : Math.max(0.6, 1.4 - idx * 0.12)).toFixed(3)),
		games: 0,
		wins: 0,
		losses: 0,
		ties: 0,
		kosFor: 0,
		kosAgainst: 0,
	}));
}

export async function runAdaptiveSeries(
	spec: SeriesSpec,
	options: PlayoffRunnerOptions,
	fullBelief: FoulPlayBeliefData,
	catalog: Record<string, readonly { index: number; name: string; export: string }[]>,
	usage: PublicUsageData,
	seasonSeeds: Season4SeedBundle,
): Promise<SeriesResult> {
	const seriesDir = join(options.outputDirectory, spec.seriesId);
	const statePath = join(seriesDir, 'series-result.json');
	if (options.resume && existsSync(statePath)) {
		const cached = JSON.parse(readFileSync(statePath, 'utf8')) as SeriesResult;
		if (cached.totalGames >= options.rounds * options.gamesPerRound) {
			console.log(`[Resume] Loaded completed series ${spec.seriesId}: ${cached.winner.toUpperCase()} won (${cached.winsA}-${cached.winsB})`);
			return cached;
		}
	}
	mkdirSync(seriesDir, { recursive: true });

	const baseBelief = sliceBeliefForMatchup(fullBelief, spec.sideA, spec.sideB);
	const seedA = seasonSeeds.byCoach.get(toID(spec.sideA));
	const seedB = seasonSeeds.byCoach.get(toID(spec.sideB));
	let poolA: CoachTeamVariant[] = spec.seedPoolA?.length
		? spec.seedPoolA.map(v => ({ ...v }))
		: applySeason4SeedsToPool(spec.sideA, loadInitialCoachPool(spec.sideA, catalog, baseBelief), seedA, baseBelief, usage);
	let poolB: CoachTeamVariant[] = spec.seedPoolB?.length
		? spec.seedPoolB.map(v => ({ ...v }))
		: applySeason4SeedsToPool(spec.sideB, loadInitialCoachPool(spec.sideB, catalog, baseBelief), seedB, baseBelief, usage);

	const observedA: Record<string, ObservedSpeciesEvidence> = cloneSeasonEvidence(seedA);
	const observedB: Record<string, ObservedSpeciesEvidence> = cloneSeasonEvidence(seedB);
	const mvpCountsA: Record<string, number> = {};
	const mvpCountsB: Record<string, number> = {};
	const rounds: RoundSummary[] = [];
	const allGames: SeriesGameRecord[] = [];

	const EVALUATION_RUNTIME = {
		...CANONICAL_RUNTIME,
		id: 'pdl-s4-foul-play-eval-fixediter-v1',
		resolvedConfiguration: {
			...CANONICAL_RUNTIME.resolvedConfiguration,
			fixedIterations: options.fixedIterations,
			searchThreads: 1,
			seedScheme: 'sha256-v1',
		},
	};

	const checkpointPath = join(seriesDir, 'checkpoint.json');
	let completedRound = 0;
	if (options.resume && existsSync(checkpointPath)) {
		const ck = JSON.parse(readFileSync(checkpointPath, 'utf8')) as {
			completedRound: number;
			poolA: CoachTeamVariant[];
			poolB: CoachTeamVariant[];
			observedA: Record<string, ObservedSpeciesEvidence>;
			observedB: Record<string, ObservedSpeciesEvidence>;
			mvpCountsA: Record<string, number>;
			mvpCountsB: Record<string, number>;
			rounds: RoundSummary[];
			allGames: SeriesGameRecord[];
		};
		completedRound = ck.completedRound;
		poolA = ck.poolA;
		poolB = ck.poolB;
		Object.assign(observedA, ck.observedA);
		Object.assign(observedB, ck.observedB);
		Object.assign(mvpCountsA, ck.mvpCountsA);
		Object.assign(mvpCountsB, ck.mvpCountsB);
		rounds.push(...ck.rounds);
		allGames.push(...ck.allGames);
		console.log(`[Resume] ${spec.seriesId} resuming after Round ${completedRound}`);
	}

	for (let round = completedRound + 1; round <= options.rounds; round++) {
		const roundStart = Date.now();
		// Each side receives baseline priors blended with observed opponent tech from earlier rounds
		const beliefForA = buildSeriesBelief(baseBelief, spec.sideB, observedB);
		const beliefForB = buildSeriesBelief(baseBelief, spec.sideA, observedA);

		const pairCount = Math.ceil(options.gamesPerRound / 2);
		interface PlannedGame {
			readonly gameIndex: number;
			readonly orientation: 'forward' | 'reverse';
			readonly variantA: CoachTeamVariant;
			readonly variantB: CoachTeamVariant;
		}
		const planned: PlannedGame[] = [];
		for (let p = 0; p < pairCount; p++) {
			const idxFwd = (round - 1) * options.gamesPerRound + p * 2 + 1;
			const seedBase = `${spec.seriesId}|r${round}|p${p}`;
			const varA = pickVariantDeterministic(poolA, `${seedBase}|A`);
			const varB = pickVariantDeterministic(poolB, `${seedBase}|B`);
			if (idxFwd <= round * options.gamesPerRound) {
				planned.push({ gameIndex: idxFwd, orientation: 'forward', variantA: varA, variantB: varB });
			}
			const idxRev = idxFwd + 1;
			if (idxRev <= round * options.gamesPerRound) {
				planned.push({ gameIndex: idxRev, orientation: 'reverse', variantA: varA, variantB: varB });
			}
		}

		const roundRecords: (SeriesGameRecord & { movesA: Record<string, Record<string, number>>; movesB: Record<string, Record<string, number>>; obsA: Record<string, ObservedSpeciesEvidence>; obsB: Record<string, ObservedSpeciesEvidence> })[] = [];

		await runWithConcurrency(planned, options.concurrency, async (game) => {
			const forward = game.orientation === 'forward';
			const p1Coach = forward ? spec.sideA : spec.sideB;
			const p2Coach = forward ? spec.sideB : spec.sideA;
			const p1Var = forward ? game.variantA : game.variantB;
			const p2Var = forward ? game.variantB : game.variantA;
			const trialId = `${spec.seriesId}-g${String(game.gameIndex).padStart(3, '0')}-${sha256Hex(`${spec.seriesId}|${game.gameIndex}|${p1Var.teamHash}|${p2Var.teamHash}`).slice(0, 6)}`;

			const battleSeedHex = sha256Hex(`${trialId}|battle`).slice(0, 16);
			const mctsSeed = sha256Hex(`${trialId}|mcts`);
			const beliefSeed = sha256Hex(`${trialId}|belief`);
			const worldSeed = sha256Hex(`${trialId}|world`);

			const p1Meta = teamMetaForManifest(p1Coach, p1Var, baseBelief);
			const p2Meta = teamMetaForManifest(p2Coach, p2Var, baseBelief);

			const artifact = createTrialArtifact({
				outputDirectory: seriesDir,
				trialId,
				manifest: {
					pairId: `${spec.seriesId}-r${round}`,
					side: forward ? 'forward' : 'reverse',
					p1: p1Meta,
					p2: p2Meta,
					metadata: {
						runtime: EVALUATION_RUNTIME,
						planner: `native-fixed-${options.fixedIterations}`,
						battleSeed: `gen5,${battleSeedHex}`,
						searchSeed: mctsSeed,
						beliefSeed,
						worldAllocationSeed: worldSeed,
					},
				},
				belief: baseBelief,
				p1Belief: forward ? beliefForA : beliefForB,
				p2Belief: forward ? beliefForB : beliefForA,
			});

			const port = await acquireFreePort();
			let trialResult;
			const sunPolicies: Partial<Record<'p1' | 'p2', PdlSunPolicy>> = {};
			if (teamHasSunCore(p1Var.exported)) sunPolicies.p1 = 'sun-sequence-v2';
			if (teamHasSunCore(p2Var.exported)) sunPolicies.p2 = 'sun-sequence-v2';
			try {
				trialResult = await runFoulPlayTrial({
					simulatorRoot: options.simulatorRoot,
					foulPlayRoot: options.foulRoot,
					artifact,
					sunPolicies: Object.keys(sunPolicies).length ? sunPolicies : undefined,
					forcedLeads: {
						p1: pickHabitualLead(p1Var.exported, forward ? seedA : seedB, `${trialId}|lead1`),
						p2: pickHabitualLead(p2Var.exported, forward ? seedB : seedA, `${trialId}|lead2`),
					},
					searchTimeMs: options.searchTimeMs,
					beliefSamples: 1,
					beliefEngine: 'posterior',
					timeoutMs: options.timeoutMs,
					battleSeed: `gen5,${battleSeedHex}`,
					port,
					evaluation: {
						fixedIterations: options.fixedIterations,
						worlds: options.worlds,
						nearBestRatio: options.nearBestRatio,
						mctsSeed,
						beliefSeed,
						worldSeed,
						worldWorkers: 1,
					},
				});
			} finally {
				releasePort(port);
			}

			buildTrialEvidence(artifact, trialResult);
			const protocol = existsSync(artifact.publicProtocolPath) ? readFileSync(artifact.publicProtocolPath, 'utf8') : '';
			const parsed = parseBattleTelemetry(protocol);

			const kosA = forward ? parsed.kosP1 : parsed.kosP2;
			const kosB = forward ? parsed.kosP2 : parsed.kosP1;
			const kosBySpeciesA = forward ? parsed.kosBySpeciesP1 : parsed.kosBySpeciesP2;
			const kosBySpeciesB = forward ? parsed.kosBySpeciesP2 : parsed.kosBySpeciesP1;

			roundRecords.push({
				gameIndex: game.gameIndex,
				round,
				trialId,
				sideAId: spec.sideA,
				sideBId: spec.sideB,
				variantAId: game.variantA.id,
				variantBId: game.variantB.id,
				orientation: game.orientation,
				status: trialResult.status,
				winnerTeamId: trialResult.winnerTeamId,
				turns: parsed.turns,
				kosA,
				kosB,
				kosBySpeciesA,
				kosBySpeciesB,
				leadA: forward ? parsed.leadP1 : parsed.leadP2,
				leadB: forward ? parsed.leadP2 : parsed.leadP1,
				movesA: forward ? parsed.movesUsedByP1 : parsed.movesUsedByP2,
				movesB: forward ? parsed.movesUsedByP2 : parsed.movesUsedByP1,
				obsA: forward ? parsed.observedP1 : parsed.observedP2,
				obsB: forward ? parsed.observedP2 : parsed.observedP1,
			});
		});

		roundRecords.sort((a, b) => a.gameIndex - b.gameIndex);

		let roundWinsA = 0;
		let roundWinsB = 0;
		let roundTies = 0;
		const roundClicksA: Record<string, Record<string, number>> = {};
		const roundClicksB: Record<string, Record<string, number>> = {};
		const roundKosA: Record<string, number> = {};
		const roundKosB: Record<string, number> = {};

		const mapA = new Map(poolA.map(v => [v.id, v]));
		const mapB = new Map(poolB.map(v => [v.id, v]));

		for (const rec of roundRecords) {
			const vA = mapA.get(rec.variantAId);
			const vB = mapB.get(rec.variantBId);
			if (rec.winnerTeamId === spec.sideA) {
				roundWinsA++;
				if (vA) { vA.games++; vA.wins++; vA.kosFor += rec.kosA; vA.kosAgainst += rec.kosB; }
				if (vB) { vB.games++; vB.losses++; vB.kosFor += rec.kosB; vB.kosAgainst += rec.kosA; }
			} else if (rec.winnerTeamId === spec.sideB) {
				roundWinsB++;
				if (vA) { vA.games++; vA.losses++; vA.kosFor += rec.kosA; vA.kosAgainst += rec.kosB; }
				if (vB) { vB.games++; vB.wins++; vB.kosFor += rec.kosB; vB.kosAgainst += rec.kosA; }
			} else if (rec.status === 'tied') {
				roundTies++;
				if (vA) { vA.games++; vA.ties++; vA.kosFor += rec.kosA; vA.kosAgainst += rec.kosB; }
				if (vB) { vB.games++; vB.ties++; vB.kosFor += rec.kosB; vB.kosAgainst += rec.kosA; }
			}

			for (const [sp, count] of Object.entries(rec.kosBySpeciesA)) {
				mvpCountsA[sp] = (mvpCountsA[sp] || 0) + count;
				roundKosA[sp] = (roundKosA[sp] || 0) + count;
			}
			for (const [sp, count] of Object.entries(rec.kosBySpeciesB)) {
				mvpCountsB[sp] = (mvpCountsB[sp] || 0) + count;
				roundKosB[sp] = (roundKosB[sp] || 0) + count;
			}
			for (const [sp, moves] of Object.entries(rec.movesA)) {
				if (!roundClicksA[sp]) roundClicksA[sp] = {};
				for (const [m, c] of Object.entries(moves)) roundClicksA[sp][m] = (roundClicksA[sp][m] || 0) + c;
			}
			for (const [sp, moves] of Object.entries(rec.movesB)) {
				if (!roundClicksB[sp]) roundClicksB[sp] = {};
				for (const [m, c] of Object.entries(moves)) roundClicksB[sp][m] = (roundClicksB[sp][m] || 0) + c;
			}
			mergeObservedEvidence(observedA, rec.obsA);
			mergeObservedEvidence(observedB, rec.obsB);

			const { movesA: _ma, movesB: _mb, obsA: _oa, obsB: _ob, ...cleanRec } = rec;
			allGames.push(cleanRec);
		}

		const roundEvents: AdaptationEvent[] = [];
		if (round < options.rounds) {
			const evA = evolveCoachPool({
				round,
				coachId: spec.sideA,
				pool: poolA,
				belief: baseBelief,
				usage,
				moveClicksBySpecies: roundClicksA,
				kosBySpecies: roundKosA,
				roundCounterSeed: `${spec.seriesId}|r${round}|A`,
			});
			const evB = evolveCoachPool({
				round,
				coachId: spec.sideB,
				pool: poolB,
				belief: baseBelief,
				usage,
				moveClicksBySpecies: roundClicksB,
				kosBySpecies: roundKosB,
				roundCounterSeed: `${spec.seriesId}|r${round}|B`,
			});
			poolA = evA.nextPool;
			poolB = evB.nextPool;
			roundEvents.push(...evA.events, ...evB.events);
			roundEvents.push({
				round,
				coachId: `${spec.sideA}&${spec.sideB}`,
				kind: 'scouting',
				summary: `Updated series beliefs from ${roundRecords.length} battle protocols (${Object.keys(observedA).length}/${Object.keys(observedB).length} species tracked).`,
			});
		}

		rounds.push({
			round,
			gamesPlayed: roundRecords.length,
			winsA: roundWinsA,
			winsB: roundWinsB,
			ties: roundTies,
			adaptations: roundEvents,
		});

		const elapsedSec = ((Date.now() - roundStart) / 1000).toFixed(1);
		console.log(`[${spec.seriesId}] Round ${round}/${options.rounds} done in ${elapsedSec}s: ${spec.sideA.toUpperCase()} ${roundWinsA}-${roundWinsB} ${spec.sideB.toUpperCase()} (${roundTies} ties)`);
		for (const ev of roundEvents) {
			if (ev.kind !== 'scouting') console.log(`   -> [${ev.coachId}] (${ev.kind}) ${ev.summary}`);
		}

		writeJson(checkpointPath, {
			completedRound: round,
			poolA,
			poolB,
			observedA,
			observedB,
			mvpCountsA,
			mvpCountsB,
			rounds,
			allGames,
		});
	}

	const totalWinsA = rounds.reduce((s, r) => s + r.winsA, 0);
	const totalWinsB = rounds.reduce((s, r) => s + r.winsB, 0);
	const totalTies = rounds.reduce((s, r) => s + r.ties, 0);
	const totalKosA = allGames.reduce((s, g) => s + g.kosA, 0);
	const totalKosB = allGames.reduce((s, g) => s + g.kosB, 0);
	const cleanGames = allGames.filter(g => g.status === 'completed' || g.status === 'tied').length;

	const aWins = totalWinsA > totalWinsB || (totalWinsA === totalWinsB && totalKosA >= totalKosB);
	const winner = aWins ? spec.sideA : spec.sideB;
	const loser = aWins ? spec.sideB : spec.sideA;

	const topMvps = (counts: Record<string, number>) =>
		Object.entries(counts)
			.sort((a, b) => b[1] - a[1])
			.slice(0, 5)
			.map(([species, kos]) => ({ species, kos }));

	const seriesResult: SeriesResult = {
		seriesId: spec.seriesId,
		stage: spec.stage,
		title: spec.title,
		sideA: spec.sideA,
		sideB: spec.sideB,
		totalGames: allGames.length,
		cleanGames,
		winsA: totalWinsA,
		winsB: totalWinsB,
		ties: totalTies,
		kosA: totalKosA,
		kosB: totalKosB,
		winner,
		loser,
		rounds,
		finalPoolA: [...poolA].sort((a, b) => b.wins - a.wins || b.weight - a.weight),
		finalPoolB: [...poolB].sort((a, b) => b.wins - a.wins || b.weight - a.weight),
		mvpByCoach: {
			[spec.sideA]: topMvps(mvpCountsA),
			[spec.sideB]: topMvps(mvpCountsB),
		},
		games: allGames,
	};
	writeJson(statePath, seriesResult);
	return seriesResult;
}

export function renderPlayoffReport(bracket: {
	generatedAt: string;
	roundsPerSeries: number;
	gamesPerRound: number;
	fixedIterations: number;
	seasonReplaysSeeded?: number;
	series: SeriesResult[];
	standings: { place: string; coach: string; note: string }[];
}): string {
	const lines: string[] = [
		'# PDL Season 4 — Adaptive Playoff Simulation Report',
		'',
		`- **Generated**: ${bracket.generatedAt}`,
		`- **Simulation Format**: ${bracket.roundsPerSeries} adaptive rounds × ${bracket.gamesPerRound} games per round (**${bracket.roundsPerSeries * bracket.gamesPerRound} games per matchup**, 600 games total)`,
		`- **Engine**: Foul Play ` + '`candidate-v2` (`v6` / `genx-static-v0.0.48-weather-v1-mech-v1`)' + ` MCTS (${bracket.fixedIterations.toLocaleString()} iterations/turn) + Weather Evaluator ON + ` + '`sun-sequence-v2`' + ` on Sun squads + Bayesian Posterior Belief + Tier-2 Inter-Round Prep Adaptation`,
		`- **Season 4 Replay Seeding**: ${bracket.seasonReplaysSeeded || 0} real Season 4 replays ingested (starting scouting beliefs + real S4 squad pool & bring-rate priors)`,
		`- **P1/P2 Fairness**: Paired forward & reverse orientations in every round`,
		'',
		'## Final Projected Standings',
		'',
		'| Placement | Coach | Result Summary |',
		'| :--- | :--- | :--- |',
		...bracket.standings.map(row => `| **${row.place}** | **${row.coach.toUpperCase()}** | ${row.note} |`),
		'',
		'## Bracket & Placement Series Results',
		'',
		'| Matchup | Stage | Score (Games) | Win % | KO Differential | Projected Winner |',
		'| :--- | :--- | :---: | :---: | :---: | :---: |',
	];

	for (const s of bracket.series) {
		const decided = s.winsA + s.winsB || 1;
		const pctA = ((s.winsA / decided) * 100).toFixed(1);
		const pctB = ((s.winsB / decided) * 100).toFixed(1);
		lines.push(
			`| **${s.sideA.toUpperCase()} vs ${s.sideB.toUpperCase()}** | ${s.title} | ${s.winsA}–${s.winsB}${s.ties ? ` (${s.ties}T)` : ''} | ${pctA}% – ${pctB}% | ${s.kosA}–${s.kosB} | **${s.winner.toUpperCase()}** |`
		);
	}

	lines.push('', '---', '', '## Series-by-Series Breakdown & Tier-2 Adjustments', '');

	for (const s of bracket.series) {
		lines.push(`### ${s.title}: ${s.sideA.toUpperCase()} vs ${s.sideB.toUpperCase()} (${s.winsA}–${s.winsB})`);
		lines.push('');
		lines.push('| Round | Score | Key Tier-2 Adaptations After Round |');
		lines.push('| :---: | :---: | :--- |');
		for (const r of s.rounds) {
			const notes = r.adaptations
				.filter(a => a.kind !== 'scouting')
				.map(a => `**${a.coachId.toUpperCase()}**: ${a.summary}`)
				.join('<br>');
			lines.push(`| R${r.round} | ${r.winsA}–${r.winsB}${r.ties ? ` (${r.ties}T)` : ''} | ${notes || '*(Final round)*'} |`);
		}
		lines.push('');
		const topA = s.finalPoolA[0];
		const topB = s.finalPoolB[0];
		const mvpA = (s.mvpByCoach[s.sideA] || []).slice(0, 3).map(m => `${m.species} (${m.kos} KOs)`).join(', ');
		const mvpB = (s.mvpByCoach[s.sideB] || []).slice(0, 3).map(m => `${m.species} (${m.kos} KOs)`).join(', ');
		if (topA) lines.push(`- **${s.sideA.toUpperCase()} Top Performing Lineup**: \`${topA.label}\` (${topA.wins}-${topA.losses}, KO ${topA.kosFor}-${topA.kosAgainst}) | **KO Leaders**: ${mvpA || 'N/A'}`);
		if (topB) lines.push(`- **${s.sideB.toUpperCase()} Top Performing Lineup**: \`${topB.label}\` (${topB.wins}-${topB.losses}, KO ${topB.kosFor}-${topB.kosAgainst}) | **KO Leaders**: ${mvpB || 'N/A'}`);
		lines.push('');
	}

	return `${lines.join('\n')}\n`;
}

export async function runPlayoffTournament(options: PlayoffRunnerOptions): Promise<{
	summaryPath: string;
	reportPath: string;
	series: SeriesResult[];
}> {
	mkdirSync(options.outputDirectory, { recursive: true });
	const fullBelief = JSON.parse(readFileSync(options.beliefPath, 'utf8')) as FoulPlayBeliefData;
	const catalog = JSON.parse(readFileSync(options.catalogPath, 'utf8')) as Record<string, readonly { index: number; name: string; export: string }[]>;
	const usage = JSON.parse(readFileSync(options.usagePath, 'utf8')) as PublicUsageData;
	const defaultReplaysPath = resolve(options.simulatorRoot, 'pdl', 'data', 's4-replays.json');
	const seasonSeeds = loadSeason4SeedBundle(options.replaysPath || defaultReplaysPath);

	console.log(`=== STARTING PDL S4 PLAYOFF SIMULATOR (candidate-v2 + Weather Eval + sun-sequence-v2) ===`);
	console.log(`Output: ${options.outputDirectory}`);
	console.log(`Season 4 Replays Seeded: ${seasonSeeds.replayCount} (${seasonSeeds.byCoach.size} coaches)`);
	console.log(`Format: ${options.rounds} rounds x ${options.gamesPerRound} games (${options.rounds * options.gamesPerRound} games/series) | Concurrency: ${options.concurrency} | MCTS Iterations: ${options.fixedIterations}`);

	// Round 1 of Bracket (4 matchups)
	const sf1 = await runAdaptiveSeries(
		{ seriesId: '01-sf1-adam-vs-zander', stage: 'semifinal-a', title: 'Semifinal A', sideA: 'adam', sideB: 'zander' },
		options, fullBelief, catalog, usage, seasonSeeds,
	);
	const sf2 = await runAdaptiveSeries(
		{ seriesId: '02-sf2-jordan-vs-steve', stage: 'semifinal-b', title: 'Semifinal B', sideA: 'jordan', sideB: 'steve' },
		options, fullBelief, catalog, usage, seasonSeeds,
	);
	const fifth = await runAdaptiveSeries(
		{ seriesId: '03-5th-nick-vs-greg', stage: 'fifth-place', title: '5th-Place Match', sideA: 'nick', sideB: 'greg' },
		options, fullBelief, catalog, usage, seasonSeeds,
	);
	const toilet = await runAdaptiveSeries(
		{ seriesId: '04-toilet-connor-vs-jon', stage: 'toilet-bowl', title: 'Toilet Bowl', sideA: 'connor', sideB: 'jon' },
		options, fullBelief, catalog, usage, seasonSeeds,
	);

	// Carry finalists' & bronze contenders' top evolved lineups from Semifinals into Finals/Bronze!
	const sf1WinnerPool = sf1.winner === sf1.sideA ? sf1.finalPoolA : sf1.finalPoolB;
	const sf1LoserPool = sf1.loser === sf1.sideA ? sf1.finalPoolA : sf1.finalPoolB;
	const sf2WinnerPool = sf2.winner === sf2.sideA ? sf2.finalPoolA : sf2.finalPoolB;
	const sf2LoserPool = sf2.loser === sf2.sideA ? sf2.finalPoolA : sf2.finalPoolB;

	const finals = await runAdaptiveSeries(
		{
			seriesId: `05-finals-${sf1.winner}-vs-${sf2.winner}`,
			stage: 'finals',
			title: 'PDL S4 Finals',
			sideA: sf1.winner,
			sideB: sf2.winner,
			seedPoolA: capCoachPoolForFinals(sf1WinnerPool),
			seedPoolB: capCoachPoolForFinals(sf2WinnerPool),
		},
		options, fullBelief, catalog, usage, seasonSeeds,
	);
	const bronze = await runAdaptiveSeries(
		{
			seriesId: `06-bronze-${sf1.loser}-vs-${sf2.loser}`,
			stage: 'bronze',
			title: 'Bronze Match (3rd Place)',
			sideA: sf1.loser,
			sideB: sf2.loser,
			seedPoolA: capCoachPoolForFinals(sf1LoserPool),
			seedPoolB: capCoachPoolForFinals(sf2LoserPool),
		},
		options, fullBelief, catalog, usage, seasonSeeds,
	);

	const allSeries = [sf1, sf2, fifth, toilet, finals, bronze];
	const standings = [
		{ place: '1st (Champion)', coach: finals.winner, note: `Defeated ${finals.loser.toUpperCase()} ${Math.max(finals.winsA, finals.winsB)}–${Math.min(finals.winsA, finals.winsB)} in Finals` },
		{ place: '2nd (Finalist)', coach: finals.loser, note: `Semifinal winner; fell to ${finals.winner.toUpperCase()} in Finals` },
		{ place: '3rd (Bronze)', coach: bronze.winner, note: `Defeated ${bronze.loser.toUpperCase()} ${Math.max(bronze.winsA, bronze.winsB)}–${Math.min(bronze.winsA, bronze.winsB)} in Bronze Match` },
		{ place: '4th', coach: bronze.loser, note: `Semifinalist; fell to ${bronze.winner.toUpperCase()} in Bronze Match` },
		{ place: '5th', coach: fifth.winner, note: `Defeated ${fifth.loser.toUpperCase()} ${Math.max(fifth.winsA, fifth.winsB)}–${Math.min(fifth.winsA, fifth.winsB)}` },
		{ place: '6th', coach: fifth.loser, note: `Fell to ${fifth.winner.toUpperCase()} in 5th-Place Match` },
		{ place: '7th', coach: toilet.winner, note: `Escaped Toilet Bowl vs ${toilet.loser.toUpperCase()} ${Math.max(toilet.winsA, toilet.winsB)}–${Math.min(toilet.winsA, toilet.winsB)}` },
		{ place: '8th (Toilet Bowl)', coach: toilet.loser, note: `Fell to ${toilet.winner.toUpperCase()} in Toilet Bowl` },
	];

	const summaryPayload = {
		generatedAt: new Date().toISOString(),
		roundsPerSeries: options.rounds,
		gamesPerRound: options.gamesPerRound,
		fixedIterations: options.fixedIterations,
		standings,
		series: allSeries.map(s => ({ ...s, games: undefined })),
	};
	const summaryPath = resolve(options.outputDirectory, 'bracket-summary.json');
	const reportPath = resolve(options.outputDirectory, 'PLAYOFF_REPORT.md');
	writeJson(summaryPath, summaryPayload);
	writeFileSync(reportPath, renderPlayoffReport({
		generatedAt: summaryPayload.generatedAt,
		roundsPerSeries: options.rounds,
		gamesPerRound: options.gamesPerRound,
		fixedIterations: options.fixedIterations,
		seasonReplaysSeeded: seasonSeeds.replayCount,
		series: allSeries,
		standings,
	}), 'utf8');

	return { summaryPath, reportPath, series: allSeries };
}
