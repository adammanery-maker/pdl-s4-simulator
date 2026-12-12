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
	readonly won: boolean;
	readonly lead: string | null;
	readonly species: readonly string[];
	readonly evidence: Readonly<Record<string, ObservedSpeciesEvidence>>;
}

export interface Season4CoachSeed {
	readonly coachId: string;
	readonly gamesAnalyzed: number;
	readonly speciesEvidence: Record<string, ObservedSpeciesEvidence>;
	readonly squads: readonly Season4SquadObservation[];
}

export interface Season4SeedBundle {
	readonly replayCount: number;
	readonly byCoach: Map<string, Season4CoachSeed>;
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

/** Parses all committed Season 4 Showdown replay logs into per-coach evidence and squad history. */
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
			// Ensure every brought team-preview mon gets at least 1 appearance even if it never switched in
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
		byCoach.set(coachId, {
			coachId,
			gamesAnalyzed: gamesByCoach.get(coachId) || 0,
			speciesEvidence,
			squads: squadsByCoach.get(coachId) || [],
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
	const item = revealedItem && Dex.items.get(revealedItem).exists ? revealedItem : base.item;

	const topAbility = topKeys(obs?.abilities)[0];
	const revealedAbility = topAbility ? resolveDisplayName('ability', topAbility) : '';
	const ability = revealedAbility && Dex.abilities.get(revealedAbility).exists ? revealedAbility : base.ability;

	const moves: string[] = [];
	const seen = new Set<string>();
	const addMove = (m: string) => {
		const id = toID(m);
		if (!id || seen.has(id) || moves.length >= 4) return;
		const moveObj = Dex.moves.get(id);
		if (!moveObj.exists) return;
		seen.add(id);
		moves.push(moveObj.name);
	};

	for (const m of topKeys(obs?.moves)) addMove(m);
	for (const m of base.moves) addMove(m);
	for (const m of usage.species[speciesId]?.moves || []) addMove(m.name);

	const teraRaw = topKeys(obs?.teraTypes)[0] || base.teraType || '';
	const teraType = teraRaw ? teraRaw[0].toUpperCase() + teraRaw.slice(1).toLowerCase() : '';

	return {
		name: speciesName,
		species: speciesName,
		item,
		ability,
		moves,
		nature: base.nature,
		evs: { hp: base.evs[0] ?? 0, atk: base.evs[1] ?? 0, def: base.evs[2] ?? 0, spa: base.evs[3] ?? 0, spd: base.evs[4] ?? 0, spe: base.evs[5] ?? 0 },
		ivs: { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 },
		gender: '',
		level: 100,
		teraType,
	};
}

/**
 * Augments a coach's initial preset pool with validated real Season 4 squads (most recent + winning first)
 * and biases preset starting weights by real Season 4 species bring-rates.
 */
export function applySeason4SeedsToPool(
	coachId: string,
	basePool: readonly CoachTeamVariant[],
	seed: Season4CoachSeed | undefined,
	belief: FoulPlayBeliefData,
	usage: PublicUsageData,
	maxSeededSquads = 4,
): CoachTeamVariant[] {
	const slug = toID(coachId);
	if (!seed || seed.gamesAnalyzed === 0) {
		return basePool.map(v => ({ ...v }));
	}

	const bringRateBySpecies = new Map<string, number>();
	for (const [sp, ev] of Object.entries(seed.speciesEvidence)) {
		bringRateBySpecies.set(sp, ev.appearances / Math.max(1, seed.gamesAnalyzed));
	}

	// Weight presets modestly by how well their 6-mon core reflects real S4 bring habits (0.75x .. 1.35x)
	const seededPool: CoachTeamVariant[] = basePool.map(variant => {
		const parsed = Teams.import(variant.exported) || [];
		const avgBring = parsed.length
			? parsed.reduce((sum, s) => sum + (bringRateBySpecies.get(toID(s.species)) || 0), 0) / parsed.length
			: 0;
		return {
			...variant,
			weight: Number((0.75 + avgBring * 0.6).toFixed(3)),
		};
	});

	const seenHashes = new Set(seededPool.map(v => v.teamHash));
	const rankedSquads = [...seed.squads].reverse().sort((a, b) => Number(b.won) - Number(a.won));
	let added = 0;

	for (const squad of rankedSquads) {
		if (added >= maxSeededSquads) break;
		const orderedSpecies = squad.lead && squad.species.includes(squad.lead)
			? [squad.lead, ...squad.species.filter(s => s !== squad.lead)]
			: [...squad.species];

		const sets: PokemonSet[] = [];
		for (const sp of orderedSpecies) {
			const set = buildSetFromObservation(sp, squad.evidence[sp] || seed.speciesEvidence[sp], belief, usage);
			if (!set) break;
			sets.push(set);
		}
		if (sets.length !== 6) continue;

		try {
			const rawExport = `${Teams.export(sets).trim()}\n`;
			const { exported } = sanitizeAndValidateTeam(rawExport, slug, belief);
			const h = hashTeam(exported);
			if (seenHashes.has(h)) continue;
			seenHashes.add(h);
			added += 1;
			const leadName = sets[0].species;
			seededPool.push({
				id: `${slug}-s4-${toID(squad.matchId)}`,
				coachId: slug,
				label: `S4 ${squad.matchId}${squad.won ? ' (W)' : ''}: ${leadName} core`,
				exported,
				teamHash: h,
				origin: 'preset',
				generation: 0,
				weight: squad.won ? 1.6 : 1.25,
				games: 0,
				wins: 0,
				losses: 0,
				ties: 0,
				kosFor: 0,
				kosAgainst: 0,
			});
		} catch (e) {
			// Squad contains a traded/dropped mon or non-legal combination for current playoff roster; skip cleanly.
			if (process.env.S4_SEED_DEBUG) console.error(`[seed] ${slug} ${squad.matchId}: ${(e as Error).message.slice(0, 220)}`);
		}
	}

	return seededPool;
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

/** Samples a lead from the coach's real Season 4 lead frequencies, limited to species on this lineup. */
export function pickHabitualLead(exported: string, seed: Season4CoachSeed | undefined, key: string): string | undefined {
	if (!seed) return undefined;
	const weighted = (Teams.import(exported) || [])
		.map(s => ({ name: s.species, w: seed.speciesEvidence[toID(s.species)]?.leads || 0 }))
		.filter(e => e.w > 0);
	const total = weighted.reduce((sum, e) => sum + e.w, 0);
	if (!total) return undefined;
	let roll = (parseInt(createHash('sha256').update(key).digest('hex').slice(0, 8), 16) / 0x100000000) * total;
	for (const e of weighted) {
		roll -= e.w;
		if (roll < 0) return e.name;
	}
	return weighted[weighted.length - 1].name;
}
