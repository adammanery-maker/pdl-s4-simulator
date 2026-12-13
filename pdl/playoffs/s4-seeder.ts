import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { Dex, toID } from '../../sim/dex';
import { Teams, type PokemonSet } from '../../sim/teams';
import type { FoulPlayBeliefCandidate, FoulPlayBeliefData } from '../sampling/foul-play-export';
import {
	hashTeam,
	mergeObservedEvidence,
	parseBattleTelemetry,
	sanitizeAndValidateTeam,
	type PublicUsageData,
} from './adaptation';
import type { CoachTeamVariant, ObservedSpeciesEvidence } from './types';

interface StoredReplayTeam {
	readonly side: 'p1' | 'p2';
	readonly teamSlug: string;
	readonly won: boolean;
}

interface StoredReplayRecord {
	readonly id: string;
	readonly scheduledMatchId?: string;
	readonly replayLog?: string;
	readonly teams: readonly StoredReplayTeam[];
}

interface StoredReplayFile {
	readonly season: string;
	readonly replayCount: number;
	readonly replays: readonly StoredReplayRecord[];
}

export interface Season4SquadObservation {
	readonly matchId: string;
	readonly replayId: string;
	readonly week: number;
	readonly won: boolean;
	readonly lead: string | null;
	readonly species: readonly string[];
	readonly evidence: Readonly<Record<string, ObservedSpeciesEvidence>>;
}

export interface Season4CoachSeed {
	readonly coachId: string;
	readonly gamesAnalyzed: number;
	readonly speciesEvidence: Record<string, ObservedSpeciesEvidence>;
	readonly recencyUsage: Record<string, number>;
	readonly squads: readonly Season4SquadObservation[];
}

export interface Season4SeedBundle {
	readonly replayCount: number;
	readonly byCoach: Map<string, Season4CoachSeed>;
}

const CHOICE_ITEMS = new Set(['choiceband', 'choicescarf', 'choicespecs']);
const CHOICE_OK_STATUS = new Set(['trick', 'switcheroo', 'healingwish', 'lunardance', 'memento']);

function parseWeekNumber(scheduledMatchId?: string): number {
	if (!scheduledMatchId) return 4;
	if (/po-opening|playoff/i.test(scheduledMatchId)) return 8;
	const m = /-w(\d+)-/i.exec(scheduledMatchId);
	return m ? Math.max(1, Math.min(8, Number(m[1]))) : 4;
}

function weekRecencyWeight(week: number): number {
	// W1=1.00 .. W7=3.10, Playoff Opening (W8)=3.45
	return 1.0 + 0.35 * Math.max(0, week - 1);
}

/** Extracts the 6 team-preview species per side from `|poke|p1|Species, ...|` lines. */
function parseTeamPreviewSpecies(protocol: string): { p1: string[]; p2: string[] } {
	const p1: string[] = [];
	const p2: string[] = [];
	for (const line of protocol.split(/\r?\n/)) {
		if (!line.startsWith('|poke|')) continue;
		const parts = line.split('|');
		const side = parts[2];
		const rawSpecies = (parts[3] || '').split(',')[0].trim();
		const spId = toID(rawSpecies);
		if (!spId) continue;
		if (side === 'p1' && !p1.includes(spId)) p1.push(spId);
		if (side === 'p2' && !p2.includes(spId)) p2.push(spId);
	}
	return { p1, p2 };
}

function topKeys(counts: Record<string, number> | undefined): string[] {
	if (!counts) return [];
	return Object.entries(counts)
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.map(([k]) => k);
}

function computeRecencyUsage(squads: readonly Season4SquadObservation[]): Record<string, number> {
	if (!squads.length) return {};
	const totalWeight = squads.reduce((sum, s) => sum + weekRecencyWeight(s.week), 0) || 1;
	const speciesWeeks = new Map<string, number[]>();
	for (const sq of squads) {
		for (const sp of sq.species) {
			const arr = speciesWeeks.get(sp) || [];
			arr.push(sq.week);
			speciesWeeks.set(sp, arr);
		}
	}
	const out: Record<string, number> = {};
	for (const [sp, weeks] of speciesWeeks.entries()) {
		const broughtW = weeks.reduce((sum, w) => sum + weekRecencyWeight(w), 0);
		const overallRate = broughtW / totalWeight;
		const firstWeek = Math.min(...weeks);
		// Factor in late-season acquisitions: measure bring rate since the species first appeared
		if (firstWeek >= 4) {
			const eligibleW = squads
				.filter(s => s.week >= firstWeek)
				.reduce((sum, s) => sum + weekRecencyWeight(s.week), 0) || 1;
			const sinceJoinRate = broughtW / eligibleW;
			out[sp] = Number(Math.min(1, Math.max(overallRate, 0.75 * sinceJoinRate)).toFixed(4));
		} else {
			out[sp] = Number(Math.min(1, overallRate).toFixed(4));
		}
	}
	return out;
}

/** Parses all committed Season 4 Showdown replay logs into per-coach evidence, recency usage, and squad history. */
export function loadSeason4SeedBundle(replaysPath: string): Season4SeedBundle {
	if (!existsSync(replaysPath)) {
		return { replayCount: 0, byCoach: new Map() };
	}
	const raw = JSON.parse(readFileSync(replaysPath, 'utf8')) as StoredReplayFile;
	const evidenceByCoach = new Map<string, Record<string, ObservedSpeciesEvidence>>();
	const squadsByCoach = new Map<string, Season4SquadObservation[]>();
	const gamesByCoach = new Map<string, number>();

	let parsedReplays = 0;
	for (const rec of raw.replays || []) {
		if (!rec.replayLog) continue;
		const p1 = rec.teams.find(t => t.side === 'p1');
		const p2 = rec.teams.find(t => t.side === 'p2');
		if (!p1 || !p2) continue;

		const p1Slug = toID(p1.teamSlug);
		const p2Slug = toID(p2.teamSlug);
		const week = parseWeekNumber(rec.scheduledMatchId);
		const telemetry = parseBattleTelemetry(rec.replayLog);
		const preview = parseTeamPreviewSpecies(rec.replayLog);
		parsedReplays += 1;

		const sides: Array<{
			slug: string;
			won: boolean;
			lead: string | null;
			previewSpecies: string[];
			ev: Record<string, ObservedSpeciesEvidence>;
		}> = [
			{ slug: p1Slug, won: p1.won, lead: telemetry.leadP1, previewSpecies: preview.p1, ev: telemetry.observedP1 },
			{ slug: p2Slug, won: p2.won, lead: telemetry.leadP2, previewSpecies: preview.p2, ev: telemetry.observedP2 },
		];

		for (const side of sides) {
			const withPreview: Record<string, ObservedSpeciesEvidence> = {};
			for (const [sp, obs] of Object.entries(side.ev)) {
				withPreview[sp] = obs;
			}
			for (const sp of side.previewSpecies) {
				if (!withPreview[sp]) {
					withPreview[sp] = { appearances: 1, leads: 0, moves: {}, items: {}, abilities: {}, teraTypes: {} };
				}
			}

			const acc = evidenceByCoach.get(side.slug) || {};
			mergeObservedEvidence(acc, withPreview);
			evidenceByCoach.set(side.slug, acc);
			gamesByCoach.set(side.slug, (gamesByCoach.get(side.slug) || 0) + 1);

			const species = side.previewSpecies.length === 6 ? side.previewSpecies : Object.keys(withPreview);
			if (species.length === 6) {
				const list = squadsByCoach.get(side.slug) || [];
				list.push({
					matchId: rec.scheduledMatchId || rec.id,
					replayId: rec.id,
					week,
					won: side.won,
					lead: side.lead,
					species,
					evidence: withPreview,
				});
				squadsByCoach.set(side.slug, list);
			}
		}
	}

	const byCoach = new Map<string, Season4CoachSeed>();
	for (const [coachId, speciesEvidence] of evidenceByCoach.entries()) {
		const squads = (squadsByCoach.get(coachId) || []).sort((a, b) => a.week - b.week || a.matchId.localeCompare(b.matchId));
		byCoach.set(coachId, {
			coachId,
			gamesAnalyzed: gamesByCoach.get(coachId) || 0,
			speciesEvidence,
			recencyUsage: computeRecencyUsage(squads),
			squads,
		});
	}
	return { replayCount: parsedReplays, byCoach };
}

function bestMatchingCandidate(
	candidates: readonly FoulPlayBeliefCandidate[],
	obs: ObservedSpeciesEvidence | undefined,
): FoulPlayBeliefCandidate | null {
	if (!candidates.length) return null;
	if (!obs) return candidates[0];

	let best = candidates[0];
	let bestScore = -1;
	for (const cand of candidates) {
		let score = cand.weight;
		if (obs.items[toID(cand.item)]) score += 2.0;
		if (obs.abilities[toID(cand.ability)]) score += 1.5;
		const candMoves = new Set(cand.moves.map(toID));
		for (const m of Object.keys(obs.moves)) {
			if (candMoves.has(toID(m))) score += 1.0;
		}
		if (cand.teraType && obs.teraTypes[toID(cand.teraType)]) {
			score += 1.0;
		}
		if (score > bestScore) {
			bestScore = score;
			best = cand;
		}
	}
	return best;
}

function resolveDisplayName(kind: 'move' | 'item' | 'ability' | 'species', id: string): string {
	const norm = toID(id);
	if (kind === 'move') return Dex.moves.get(norm).name || id;
	if (kind === 'item') return Dex.items.get(norm).name || id;
	if (kind === 'ability') return Dex.abilities.get(norm).name || id;
	return Dex.species.get(norm).name || id;
}

function isMoveChoiceCompatible(moveId: string, isChoiceItem: boolean): boolean {
	if (!isChoiceItem) return true;
	const moveObj = Dex.moves.get(moveId);
	if (moveObj.category !== 'Status') return true;
	return CHOICE_OK_STATUS.has(moveId);
}

function buildSetFromObservation(
	speciesId: string,
	obs: ObservedSpeciesEvidence | undefined,
	belief: FoulPlayBeliefData,
	usage: PublicUsageData,
): PokemonSet | null {
	const candidates = belief.sets[speciesId] || [];
	const base = bestMatchingCandidate(candidates, obs);
	if (!base) return null;

	const speciesName = resolveDisplayName('species', speciesId);
	const topItem = topKeys(obs?.items)[0];
	const revealedItem = topItem ? resolveDisplayName('item', topItem) : '';
	let item = revealedItem && Dex.items.get(revealedItem).exists ? revealedItem : base.item;

	// Prevent incoherent Choice item if observed moves include >=2 non-Trick status moves
	const obsStatusCount = topKeys(obs?.moves).filter(m => {
		const mo = Dex.moves.get(m);
		return mo.exists && mo.category === 'Status' && !CHOICE_OK_STATUS.has(m);
	}).length;
	if (CHOICE_ITEMS.has(toID(item)) && obsStatusCount >= 2) {
		const nonChoice = candidates.find(c => !CHOICE_ITEMS.has(toID(c.item)));
		if (nonChoice) item = nonChoice.item;
	}
	const isChoice = CHOICE_ITEMS.has(toID(item));

	const topAbility = topKeys(obs?.abilities)[0];
	const revealedAbility = topAbility ? resolveDisplayName('ability', topAbility) : '';
	const ability = revealedAbility && Dex.abilities.get(revealedAbility).exists ? revealedAbility : base.ability;

	const moves: string[] = [];
	const seen = new Set<string>();
	const addMove = (m: string, enforceChoice = true) => {
		const id = toID(m);
		if (!id || seen.has(id) || moves.length >= 4) return;
		const moveObj = Dex.moves.get(id);
		if (!moveObj.exists) return;
		if (enforceChoice && !isMoveChoiceCompatible(id, isChoice)) return;
		seen.add(id);
		moves.push(moveObj.name);
	};

	for (const m of topKeys(obs?.moves)) addMove(m, true);
	for (const m of base.moves) addMove(m, true);
	for (const m of usage.species[speciesId]?.moves || []) addMove(m.name, true);
	// Fallback if fewer than 4 moves passed the Choice filter
	if (moves.length < 4) {
		for (const m of base.moves) addMove(m, false);
		for (const m of usage.species[speciesId]?.moves || []) addMove(m.name, false);
	}

	const teraRaw = topKeys(obs?.teraTypes)[0] || base.teraType || '';
	const teraType = teraRaw ? teraRaw[0].toUpperCase() + teraRaw.slice(1).toLowerCase() : '';

	return {
		name: speciesName,
		species: speciesName,
		item,
		ability,
		moves,
		nature: base.nature,
		evs: {
			hp: base.evs[0] ?? 0,
			atk: base.evs[1] ?? 0,
			def: base.evs[2] ?? 0,
			spa: base.evs[3] ?? 0,
			spd: base.evs[4] ?? 0,
			spe: base.evs[5] ?? 0,
		},
		ivs: { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 },
		gender: '',
		level: 100,
		teraType,
	};
}

function deterministicScore(seed: string): number {
	return parseInt(createHash('sha256').update(seed).digest('hex').slice(0, 8), 16) / 0x100000000;
}

function pickCapLegalCore(
	mustInclude: readonly string[],
	rankedRoster: readonly { id: string; cost: number; usage: number }[],
	capLimit: number,
	salt: string,
): string[] | null {
	const chosen = new Set(mustInclude);
	let totalCost = 0;
	for (const sp of chosen) {
		const entry = rankedRoster.find(r => r.id === sp);
		if (!entry) return null;
		totalCost += entry.cost;
	}
	if (totalCost > capLimit || chosen.size > 6) return null;

	const candidates = rankedRoster
		.filter(r => !chosen.has(r.id))
		.map(r => ({
			...r,
			// Deterministic recency-weighted priority with light jitter for variety
			score: r.usage + 0.12 * deterministicScore(`${salt}|${r.id}`),
		}))
		.sort((a, b) => b.score - a.score);

	// Backtracking fill so we always satisfy the 55-pt cap cleanly
	const fill = (idx: number, cur: string[], cost: number): string[] | null => {
		if (cur.length === 6) return cost <= capLimit ? cur : null;
		const needed = 6 - cur.length;
		if (idx + needed > candidates.length) return null;
		for (let i = idx; i <= candidates.length - needed; i++) {
			const c = candidates[i];
			if (cost + c.cost > capLimit) continue;
			const res = fill(i + 1, [...cur, c.id], cost + c.cost);
			if (res) return res;
		}
		return null;
	};
	return fill(0, [...chosen], totalCost);
}

/**
 * Builds a realistic, recency-weighted 8-team starting pool for a coach directly from:
 * 1. Their real, currently-legal Season 4 squads (favoring late weeks & Playoff Opening Round)
 * 2. Coverage squads ensuring all 10 roster Pokémon appear in at least 1 team (weighted by real usage)
 * 3. Recency-usage-weighted core variations to reach `targetSize` (default 8)
 */
export function buildSeason4RealisticPool(
	coachId: string,
	seed: Season4CoachSeed | undefined,
	belief: FoulPlayBeliefData,
	usage: PublicUsageData,
	fallbackPresets: readonly CoachTeamVariant[],
	targetSize = 8,
	capLimit = 55,
): CoachTeamVariant[] {
	const slug = toID(coachId);
	const teamData = belief.teams[slug];
	if (!teamData || !seed || seed.gamesAnalyzed === 0) {
		return fallbackPresets.slice(0, targetSize).map(v => ({ ...v }));
	}

	const rosterEntries = teamData.roster.map(r => {
		const id = toID(r.species);
		return {
			id,
			species: r.species,
			cost: r.cost,
			usage: seed.recencyUsage[id] ?? 0.08,
		};
	}).sort((a, b) => b.usage - a.usage || a.id.localeCompare(b.id));

	const rosterSet = new Set(rosterEntries.map(r => r.id));
	const usageOf = (sp: string) => seed.recencyUsage[sp] ?? 0.08;
	const pool: CoachTeamVariant[] = [];
	const seenHashes = new Set<string>();
	const seenSpeciesSets = new Set<string>();
	const coveredSpecies = new Set<string>();

	const tryAddSquad = (
		id: string,
		label: string,
		speciesList: readonly string[],
		obsBySpecies: Readonly<Record<string, ObservedSpeciesEvidence>>,
		weight: number,
	): boolean => {
		if (speciesList.length !== 6 || !speciesList.every(s => rosterSet.has(s))) return false;
		const spKey = [...speciesList].sort().join(',');
		if (seenSpeciesSets.has(spKey)) return false;

		const sets: PokemonSet[] = [];
		for (const sp of speciesList) {
			const set = buildSetFromObservation(sp, obsBySpecies[sp] || seed.speciesEvidence[sp], belief, usage);
			if (!set) return false;
			sets.push(set);
		}
		try {
			const rawExport = `${Teams.export(sets).trim()}\n`;
			const { exported } = sanitizeAndValidateTeam(rawExport, slug, belief, capLimit);
			const h = hashTeam(exported);
			if (seenHashes.has(h)) return false;
			seenHashes.add(h);
			seenSpeciesSets.add(spKey);
			for (const sp of speciesList) coveredSpecies.add(sp);
			pool.push({
				id,
				coachId: slug,
				label,
				exported,
				teamHash: h,
				origin: 'preset',
				generation: 0,
				weight: Number(weight.toFixed(3)),
				games: 0,
				wins: 0,
				losses: 0,
				ties: 0,
				kosFor: 0,
				kosAgainst: 0,
			});
			return true;
		} catch {
			return false;
		}
	};

	// 1. Add real currently-legal Season 4 squads (Playoff Opening & late weeks first, then wins)
	const rankedRealSquads = [...seed.squads].sort((a, b) => {
		const scoreA = weekRecencyWeight(a.week) + (a.won ? 0.6 : 0);
		const scoreB = weekRecencyWeight(b.week) + (b.won ? 0.6 : 0);
		return scoreB - scoreA || b.week - a.week;
	});

	for (const sq of rankedRealSquads) {
		if (pool.length >= Math.max(4, targetSize - 2)) break;
		const avgUsage = sq.species.reduce((sum, sp) => sum + usageOf(sp), 0) / 6;
		const recencyFactor = weekRecencyWeight(sq.week) / weekRecencyWeight(8);
		const weight = 0.85 + avgUsage * 0.75 + recencyFactor * 0.35 + (sq.won ? 0.15 : 0);
		const leadOrder = sq.lead && sq.species.includes(sq.lead)
			? [sq.lead, ...sq.species.filter(s => s !== sq.lead)]
			: [...sq.species];
		const leadDisplay = resolveDisplayName('species', leadOrder[0]);
		tryAddSquad(
			`${slug}-s4-${toID(sq.matchId)}`,
			`S4 ${sq.matchId}${sq.won ? ' (W)' : ''}: ${leadDisplay} core`,
			leadOrder,
			sq.evidence,
			weight,
		);
	}

	// 2. Guarantee every single one of the 10 roster Pokémon appears in at least 1 squad
	const uncovered = rosterEntries.filter(r => !coveredSpecies.has(r.id));
	for (let i = 0; i < uncovered.length; i++) {
		const u = uncovered[i];
		if (coveredSpecies.has(u.id)) continue;
		// Pair low-usage uncovered mon with top recency-weighted core (or pair 2 uncovered bench mons if tight on slots)
		const must: string[] = [u.id];
		if (pool.length >= targetSize - 1 && i + 1 < uncovered.length && !coveredSpecies.has(uncovered[i + 1].id)) {
			must.push(uncovered[i + 1].id);
		}
		const line = pickCapLegalCore(must, rosterEntries, capLimit, `${slug}|cov|${u.id}`);
		if (!line) continue;
		const avgUsage = line.reduce((sum, sp) => sum + usageOf(sp), 0) / 6;
		// Keep bench/low-usage coverage squads meaningfully lower weight than core S4 squads
		const minIncludedUsage = Math.min(...must.map(usageOf));
		const weight = Math.max(0.35, 0.40 + avgUsage * 0.55 + minIncludedUsage * 0.35);
		const names = must.map(sp => resolveDisplayName('species', sp)).join(' + ');
		tryAddSquad(
			`${slug}-s4-cov-${toID(u.id)}`,
			`S4 Flex (${names})`,
			line,
			seed.speciesEvidence,
			weight,
		);
	}

	// 3. Fill remaining slots up to targetSize with recency-usage-weighted core variations
	for (let attempt = 0; attempt < 24 && pool.length < targetSize; attempt++) {
		// Anchor on top 2-3 core mons + varied flex slots from recent rotation
		const anchors = rosterEntries.slice(0, 2).map(r => r.id);
		const flexPool = rosterEntries.slice(2);
		const extraAnchor = flexPool[attempt % flexPool.length]?.id;
		const must = extraAnchor ? [...anchors, extraAnchor] : anchors;
		const line = pickCapLegalCore(must, rosterEntries, capLimit, `${slug}|core|${attempt}`);
		if (!line) continue;
		const avgUsage = line.reduce((sum, sp) => sum + usageOf(sp), 0) / 6;
		const weight = 0.75 + avgUsage * 0.70;
		const flexName = extraAnchor ? resolveDisplayName('species', extraAnchor) : 'Core';
		tryAddSquad(
			`${slug}-s4-core-${attempt + 1}`,
			`S4 Core + ${flexName}`,
			line,
			seed.speciesEvidence,
			weight,
		);
	}

	// Fallback if a coach somehow had < targetSize valid squads
	for (const preset of fallbackPresets) {
		if (pool.length >= targetSize) break;
		if (seenHashes.has(preset.teamHash)) continue;
		seenHashes.add(preset.teamHash);
		pool.push({ ...preset, weight: 0.6 });
	}

	return pool;
}

/**
 * Legacy helper kept for backward compatibility with existing tests; delegates to buildSeason4RealisticPool.
 */
export function applySeason4SeedsToPool(
	coachId: string,
	basePool: readonly CoachTeamVariant[],
	seed: Season4CoachSeed | undefined,
	belief: FoulPlayBeliefData,
	usage: PublicUsageData,
	targetSize = 8,
): CoachTeamVariant[] {
	return buildSeason4RealisticPool(coachId, seed, belief, usage, basePool, targetSize);
}

/** Deep-clones a coach's Season 4 observed evidence record so each playoff series starts with S4 scouting. */
export function cloneSeasonEvidence(seed: Season4CoachSeed | undefined): Record<string, ObservedSpeciesEvidence> {
	const out: Record<string, ObservedSpeciesEvidence> = {};
	if (!seed) return out;
	for (const [sp, ev] of Object.entries(seed.speciesEvidence)) {
		out[sp] = {
			appearances: ev.appearances,
			leads: ev.leads,
			moves: { ...ev.moves },
			items: { ...ev.items },
			abilities: { ...ev.abilities },
			teraTypes: { ...ev.teraTypes },
		};
	}
	return out;
}
