import { createHash } from 'crypto';
import { Dex, toID } from '../../sim/dex';
import { TeamValidator } from '../../sim/team-validator';
import { Teams, type PokemonSet } from '../../sim/teams';
import { PDL_FORMAT_ID } from '../format';
import type { FoulPlayBeliefCandidate, FoulPlayBeliefData } from '../sampling/foul-play-export';
import { validatePdlTeam } from '../validate-team';
import type { PdlLeagueTeam } from '../types';
import type {
	AdaptationEvent,
	CoachTeamVariant,
	ObservedSpeciesEvidence,
} from './types';

export interface PublicUsageData {
	readonly species: Readonly<Record<string, {
		readonly species: string;
		readonly cost: number;
		readonly abilities: readonly { readonly name: string; readonly weight: number }[];
		readonly items: readonly { readonly name: string; readonly weight: number }[];
		readonly spreads: readonly {
			readonly name: string;
			readonly weight: number;
			readonly nature: string;
			readonly evs: Readonly<Record<'hp' | 'atk' | 'def' | 'spa' | 'spd' | 'spe', number>>;
		}[];
		readonly moves: readonly { readonly name: string; readonly weight: number }[];
	}>>;
}

export function hashTeam(exported: string): string {
	return createHash('sha256').update(exported.trim()).digest('hex').slice(0, 16);
}

export function beliefToLeagueTeams(belief: FoulPlayBeliefData): { teams: PdlLeagueTeam[]; captainsByCoach: Map<string, Set<string>> } {
	const captainsByCoach = new Map<string, Set<string>>();
	const teams: PdlLeagueTeam[] = Object.entries(belief.teams).map(([id, team]) => {
		const slug = toID(id);
		const draftedTeraTypes = team.draftedTeraTypes.map(t => {
			const norm = toID(t);
			if (norm === 'fight') return 'Fighting';
			if (norm === 'psych') return 'Psychic';
			return norm[0].toUpperCase() + norm.slice(1);
		});
		const captains = new Set((team.teraCaptains || []).map(toID));
		captainsByCoach.set(slug, captains);
		return {
			id: slug,
			name: slug[0].toUpperCase() + slug.slice(1),
			draftedTeraTypes,
			roster: team.roster.map(r => ({ species: r.species, cost: r.cost })),
		};
	});
	return { teams, captainsByCoach };
}

/** Ensures a 6-mon team strictly satisfies Showdown rules, PDL roster/cap, and exact Tera Captains. */
export function sanitizeAndValidateTeam(
	exported: string,
	coachId: string,
	belief: FoulPlayBeliefData,
	capLimit = 55,
): { exported: string; sets: PokemonSet[] } {
	const slug = toID(coachId);
	const { teams, captainsByCoach } = beliefToLeagueTeams(belief);
	const leagueTeam = teams.find(t => t.id === slug);
	if (!leagueTeam) throw new Error(`Unknown coach in belief: ${coachId}`);
	const captains = captainsByCoach.get(slug) || new Set<string>();
	const rosterMap = new Map(leagueTeam.roster.map(r => [toID(r.species), r]));

	const imported = Teams.import(exported);
	if (!imported || imported.length !== 6) {
		throw new Error(`${coachId} team must parse into exactly 6 Pokémon.`);
	}

	const sanitized: PokemonSet[] = imported.map(raw => {
		const spId = toID(raw.species);
		const set: PokemonSet = {
			...raw,
			evs: { ...raw.evs },
			ivs: raw.ivs ? { ...raw.ivs } : undefined,
			moves: [...raw.moves],
		};
		if (captains.has(spId)) {
			const speciesTypes = Dex.species.get(set.species).types.map(toID);
			const permitted = new Set([...speciesTypes, ...leagueTeam.draftedTeraTypes.map(toID)]);
			if (!set.teraType || !permitted.has(toID(set.teraType))) {
				set.teraType = leagueTeam.draftedTeraTypes[0];
			}
		} else {
			set.teraType = '';
		}
		return set;
	});

	let totalCost = 0;
	for (const set of sanitized) {
		const entry = rosterMap.get(toID(set.species));
		if (!entry) throw new Error(`${set.species} is not on ${coachId}'s roster.`);
		totalCost += entry.cost;
	}
	if (totalCost > capLimit) {
		throw new Error(`${coachId} lineup cost ${totalCost} exceeds ${capLimit} pt cap.`);
	}

	const pdlErrors = validatePdlTeam({ league: { teams }, teamId: slug, team: sanitized });
	// Clone before TeamValidator so Showdown doesn't backfill teraType onto non-captains in-place
	const cloneForValidator = sanitized.map(s => ({ ...s, evs: { ...s.evs }, moves: [...s.moves] }));
	const psErrors = TeamValidator.get(PDL_FORMAT_ID).validateTeam(cloneForValidator) || [];
	const allErrors = [...pdlErrors, ...psErrors];
	if (allErrors.length) {
		throw new Error(allErrors.join('; '));
	}
	return { exported: `${Teams.export(sanitized).trim()}\n`, sets: sanitized };
}

export function loadInitialCoachPool(
	coachId: string,
	catalog: Record<string, readonly { index: number; name: string; export: string }[]>,
	belief: FoulPlayBeliefData,
): CoachTeamVariant[] {
	const slug = toID(coachId);
	const rawList = catalog[slug];
	if (!rawList?.length) throw new Error(`No preset teams found for ${coachId}`);

	const seenHashes = new Set<string>();
	const pool: CoachTeamVariant[] = [];
	for (const entry of rawList) {
		try {
			const { exported } = sanitizeAndValidateTeam(entry.export, slug, belief);
			const h = hashTeam(exported);
			if (seenHashes.has(h)) continue;
			seenHashes.add(h);
			pool.push({
				id: `${slug}-v${entry.index}`,
				coachId: slug,
				label: `#${entry.index}: ${entry.name}`,
				exported,
				teamHash: h,
				origin: 'preset',
				generation: 0,
				weight: 1,
				games: 0,
				wins: 0,
				losses: 0,
				ties: 0,
				kosFor: 0,
				kosAgainst: 0,
			});
		} catch {
			// Skip invalid preset variations safely
		}
	}
	if (!pool.length) throw new Error(`No valid sanitized preset teams found for ${coachId}.`);
	return pool;
}

export interface ParsedGameTelemetry {
	readonly turns: number;
	readonly leadP1: string | null;
	readonly leadP2: string | null;
	readonly kosP1: number;
	readonly kosP2: number;
	readonly kosBySpeciesP1: Record<string, number>;
	readonly kosBySpeciesP2: Record<string, number>;
	readonly movesUsedByP1: Record<string, Record<string, number>>;
	readonly movesUsedByP2: Record<string, Record<string, number>>;
	readonly observedP1: Record<string, ObservedSpeciesEvidence>;
	readonly observedP2: Record<string, ObservedSpeciesEvidence>;
}

function emptyObs(): ObservedSpeciesEvidence {
	return { appearances: 0, leads: 0, moves: {}, items: {}, abilities: {}, teraTypes: {} };
}

function bump(map: Record<string, number>, key: string): void {
	if (!key) return;
	map[key] = (map[key] || 0) + 1;
}

export function parseBattleTelemetry(protocol: string): ParsedGameTelemetry {
	let turns = 0;
	let leadP1: string | null = null;
	let leadP2: string | null = null;
	const activeBySide: Record<'p1' | 'p2', string> = { p1: '', p2: '' };
	const lastAttackerBySide: Record<'p1' | 'p2', string> = { p1: '', p2: '' };
	const kosBySpeciesP1: Record<string, number> = {};
	const kosBySpeciesP2: Record<string, number> = {};
	const movesUsedByP1: Record<string, Record<string, number>> = {};
	const movesUsedByP2: Record<string, Record<string, number>> = {};
	const observedP1: Record<string, ObservedSpeciesEvidence> = {};
	const observedP2: Record<string, ObservedSpeciesEvidence> = {};
	const seenP1 = new Set<string>();
	const seenP2 = new Set<string>();
	const trickedItems = new Set<string>();

	const ensureObs = (side: 'p1' | 'p2', species: string) => {
		const store = side === 'p1' ? observedP1 : observedP2;
		if (!store[species]) store[species] = emptyObs();
		return store[species];
	};

	for (const line of protocol.split(/\r?\n/)) {
		const fields = line.split('|');
		const tag = fields[1];
		if (!tag) continue;

		if (tag === 'turn') {
			turns = Math.max(turns, Number(fields[2]) || 0);
			continue;
		}

		const sideMatch = /^(p[12])(?:a)?:\s*(.+)$/.exec(fields[2] || '');
		const side = sideMatch?.[1] as 'p1' | 'p2' | undefined;
		const actor = toID(sideMatch?.[2] || '');
		// Resolve species from details field (field 3 on switch/drag, e.g. "Shiftry, F")
		const detailSpecies = (tag === 'switch' || tag === 'drag' || tag === 'replace')
			? toID((fields[3] || '').split(',')[0])
			: '';

		if ((tag === 'switch' || tag === 'drag') && side) {
			const species = detailSpecies || actor;
			activeBySide[side] = species;
			const obs = ensureObs(side, species);
			const seen = side === 'p1' ? seenP1 : seenP2;
			if (!seen.has(species)) {
				seen.add(species);
				(obs as { appearances: number }).appearances += 1;
				if (turns === 0) {
					(obs as { leads: number }).leads += 1;
					if (side === 'p1' && !leadP1) leadP1 = species;
					if (side === 'p2' && !leadP2) leadP2 = species;
				}
			}
			continue;
		}

		if (tag === 'move' && side) {
			const species = activeBySide[side] || actor;
			const moveId = toID(fields[3] || '');
			lastAttackerBySide[side] = species;
			const moveStore = side === 'p1' ? movesUsedByP1 : movesUsedByP2;
			if (!moveStore[species]) moveStore[species] = {};
			bump(moveStore[species], moveId);
			bump(ensureObs(side, species).moves, moveId);
			continue;
		}

		if ((tag === '-item' || tag === '-enditem') && side) {
			const rest = fields.slice(4).join('|');
			const species = activeBySide[side] || actor;
			const itemId = toID(fields[3] || '');
			// Don't attribute Tricked/Switcheroo'd/stolen items to the recipient's starting set
			if (tag === '-item' && /\[from\]\s*move:\s*(?:Trick|Switcheroo|Bestow|Thief|Covet)\b/i.test(rest)) {
				trickedItems.add(`${side}:${species}:${itemId}`);
				continue;
			}
			if (!trickedItems.has(`${side}:${species}:${itemId}`)) {
				bump(ensureObs(side, species).items, itemId);
			}
			continue;
		}

		if (tag === '-ability' && side) {
			const rest = fields.slice(4).join('|');
			if (/\[from\]\s*move:\s*(?:Skill Swap|Role Play|Entrainment|Worry Seed|Simple Beam|Gastro Acid)\b/i.test(rest)) {
				continue;
			}
			const species = activeBySide[side] || actor;
			const abilId = toID(fields[3] || '');
			bump(ensureObs(side, species).abilities, abilId);
			continue;
		}

		// Capture passive item/ability reveals like `[from] item: Leftovers` or `[from] ability: Solar Power`
		const fromField = fields.find(f => f.startsWith('[from] '));
		if (fromField) {
			const ofField = fields.find(f => f.startsWith('[of] '));
			const ofMatch = ofField ? /^\[of\]\s*(p[12])(?:a)?:\s*(.+)$/.exec(ofField) : null;
			const ownerSide = (ofMatch?.[1] as 'p1' | 'p2' | undefined) || side;
			if (ownerSide) {
				const ownerSpecies = activeBySide[ownerSide] || toID(ofMatch?.[2] || '') || actor;
				if (ownerSpecies) {
					const itemMatch = /^\[from\]\s*item:\s*(.+)$/.exec(fromField);
					if (itemMatch) {
						const itemId = toID(itemMatch[1]);
						if (!trickedItems.has(`${ownerSide}:${ownerSpecies}:${itemId}`)) {
							bump(ensureObs(ownerSide, ownerSpecies).items, itemId);
						}
					}
					const abilMatch = /^\[from\]\s*ability:\s*(.+)$/.exec(fromField);
					if (abilMatch) bump(ensureObs(ownerSide, ownerSpecies).abilities, toID(abilMatch[1]));
				}
			}
		}

		if (tag === '-terastallize' && side) {
			const species = activeBySide[side] || actor;
			const teraId = toID(fields[3] || '');
			bump(ensureObs(side, species).teraTypes, teraId);
			continue;
		}

		if (tag === 'faint' && side) {
			const opp = side === 'p1' ? 'p2' : 'p1';
			const killer = lastAttackerBySide[opp] || activeBySide[opp];
			if (killer) {
				if (opp === 'p1') bump(kosBySpeciesP1, killer);
				else bump(kosBySpeciesP2, killer);
			}
		}
	}

	const kosP1 = Object.values(kosBySpeciesP1).reduce((a, b) => a + b, 0);
	const kosP2 = Object.values(kosBySpeciesP2).reduce((a, b) => a + b, 0);
	return {
		turns,
		leadP1,
		leadP2,
		kosP1,
		kosP2,
		kosBySpeciesP1,
		kosBySpeciesP2,
		movesUsedByP1,
		movesUsedByP2,
		observedP1,
		observedP2,
	};
}

export function mergeObservedEvidence(
	target: Record<string, ObservedSpeciesEvidence>,
	incoming: Record<string, ObservedSpeciesEvidence>,
): void {
	for (const [species, inc] of Object.entries(incoming)) {
		if (!target[species]) {
			target[species] = {
				appearances: inc.appearances,
				leads: inc.leads,
				moves: { ...inc.moves },
				items: { ...inc.items },
				abilities: { ...inc.abilities },
				teraTypes: { ...inc.teraTypes },
			};
			continue;
		}
		const cur = target[species];
		(cur as { appearances: number }).appearances += inc.appearances;
		(cur as { leads: number }).leads += inc.leads;
		for (const [k, v] of Object.entries(inc.moves)) cur.moves[k] = (cur.moves[k] || 0) + v;
		for (const [k, v] of Object.entries(inc.items)) cur.items[k] = (cur.items[k] || 0) + v;
		for (const [k, v] of Object.entries(inc.abilities)) cur.abilities[k] = (cur.abilities[k] || 0) + v;
		for (const [k, v] of Object.entries(inc.teraTypes)) cur.teraTypes[k] = (cur.teraTypes[k] || 0) + v;
	}
}

/**
 * Builds a series-scouted private belief snapshot for one side:
 * softly boosts opponent candidate sets consistent with earlier games in the series
 * while keeping a 35% baseline floor so unrevealed/adapted tech still gets sampled.
 */
export function buildSeriesBelief(
	baseBelief: FoulPlayBeliefData,
	opponentCoachId: string,
	observedOpponent: Record<string, ObservedSpeciesEvidence>,
): FoulPlayBeliefData {
	const oppSlug = toID(opponentCoachId);
	const oppTeam = baseBelief.teams[oppSlug];
	if (!oppTeam || !Object.keys(observedOpponent).length) return baseBelief;

	const oppSpecies = new Set(oppTeam.roster.map(r => toID(r.species)));
	const nextSets: Record<string, readonly FoulPlayBeliefCandidate[]> = { ...baseBelief.sets };

	for (const sp of oppSpecies) {
		const candidates = baseBelief.sets[sp];
		const obs = observedOpponent[sp];
		if (!candidates?.length || !obs || obs.appearances === 0) continue;

		const topMoves = new Set(
			Object.entries(obs.moves)
				.sort((a, b) => b[1] - a[1])
				.slice(0, 4)
				.map(([m]) => m)
		);
		const topItem = Object.entries(obs.items).sort((a, b) => b[1] - a[1])[0]?.[0];
		const topAbility = Object.entries(obs.abilities).sort((a, b) => b[1] - a[1])[0]?.[0];
		const topTera = Object.entries(obs.teraTypes).sort((a, b) => b[1] - a[1])[0]?.[0];

		const baseTotal = candidates.reduce((acc, c) => acc + c.weight, 0) || 1;
		const adjusted = candidates.map(c => {
			let score = 0;
			let checks = 0;
			if (topMoves.size > 0) {
				const cMoves = new Set(c.moves.map(toID));
				let matched = 0;
				for (const m of topMoves) if (cMoves.has(m)) matched++;
				score += (matched / topMoves.size) * 2.0;
				checks += 2.0;
			}
			if (topItem) {
				score += toID(c.item) === topItem ? 1.5 : 0;
				checks += 1.5;
			}
			if (topAbility) {
				score += toID(c.ability) === topAbility ? 1.0 : 0;
				checks += 1.0;
			}
			if (topTera && c.teraType) {
				score += toID(c.teraType) === topTera ? 1.0 : 0;
				checks += 1.0;
			}
			const matchRatio = checks > 0 ? score / checks : 0.5;
			// Blend 35% baseline + 65% series-observed boost (max 4x multiplier)
			const baseShare = c.weight / baseTotal;
			const multiplier = 0.35 + 3.65 * matchRatio;
			return { ...c, weight: Number((baseShare * multiplier * 1000).toFixed(6)) };
		});
		nextSets[sp] = adjusted;
	}

	return {
		...baseBelief,
		sets: nextSets,
	};
}

export function pickVariantDeterministic(pool: readonly CoachTeamVariant[], seed: string): CoachTeamVariant {
	const total = pool.reduce((sum, v) => sum + Math.max(v.weight, 0.01), 0);
	const h = createHash('sha256').update(seed).digest().readUInt32BE(0) / 0xffffffff;
	let acc = 0;
	const target = h * total;
	for (const v of pool) {
		acc += Math.max(v.weight, 0.01);
		if (acc >= target) return v;
	}
	return pool[pool.length - 1];
}

function variantScore(v: CoachTeamVariant): number {
	const wr = (v.wins + 0.5 * v.ties + 1.5) / (v.games + 3);
	const koDiffPerGame = v.games > 0 ? (v.kosFor - v.kosAgainst) / v.games : 0;
	return wr * (1 + 0.12 * Math.tanh(koDiffPerGame / 2));
}

function isMoveCompatibleWithSet(moveName: string, set: PokemonSet): boolean {
	const move = Dex.moves.get(moveName);
	if (!move.exists) return false;
	if (move.category === 'Status') return true;
	const evs = set.evs || { atk: 0, spa: 0 };
	const atkBias = (evs.atk || 0) - (evs.spa || 0);
	if (atkBias >= 100 && move.category === 'Special' && !['voltswitch', 'clearsmog', 'scald', 'icywind'].includes(move.id)) {
		return false;
	}
	if (atkBias <= -100 && move.category === 'Physical' && !['uturn', 'flipturn', 'rapidspin', 'knockoff', 'suckerpunch', 'fakeout'].includes(move.id)) {
		return false;
	}
	return true;
}

export interface EvolveCoachInput {
	readonly round: number;
	readonly coachId: string;
	readonly pool: CoachTeamVariant[];
	readonly belief: FoulPlayBeliefData;
	readonly usage: PublicUsageData;
	readonly moveClicksBySpecies: Record<string, Record<string, number>>;
	readonly kosBySpecies: Record<string, number>;
	readonly roundCounterSeed: string;
}

/**
 * Tier-2 Inter-Match Adaptation:
 * 1. Reweights active lineups via smoothed win rate + KO diff.
 * 2. Prunes bottom underperformers while preserving diversity.
 * 3. Creates up to 2 validated Tier-2 challenger variants (move/item/spread/tera/roster swaps)
 *    seeded from the coach's top-performing compositions.
 */
export function evolveCoachPool(input: EvolveCoachInput): { nextPool: CoachTeamVariant[]; events: AdaptationEvent[] } {
	const slug = toID(input.coachId);
	const events: AdaptationEvent[] = [];
	const { teams, captainsByCoach } = beliefToLeagueTeams(input.belief);
	const leagueTeam = teams.find(t => t.id === slug)!;
	const captains = captainsByCoach.get(slug) || new Set<string>();

	// 1. Update weights (preserve starting S4 recency weight until a lineup has >= 4 games)
	const scored = input.pool.map(v => {
		const perfWeight = variantScore(v) ** 1.8 * 10;
		const priorWeight = Math.max(0.4, Math.min(2.0, v.weight || 1));
		const blend = Math.min(1, v.games / 4);
		const nextWeight = blend * perfWeight + (1 - blend) * (priorWeight * 3.0);
		return { ...v, weight: Number(nextWeight.toFixed(4)) };
	});
	scored.sort((a, b) => variantScore(b) - variantScore(a) || b.wins - a.wins);

	// Record top promoted lineup
	if (scored[0] && scored[0].games > 0) {
		events.push({
			round: input.round,
			coachId: slug,
			kind: 'promoted',
			summary: `Top lineup ${scored[0].label} (${scored[0].wins}-${scored[0].losses}, KO ${scored[0].kosFor}-${scored[0].kosAgainst})`,
		});
	}

	// 2. Prune worst bottom lineups only after >= 4 games (never delete after a 2-game R1 sample)
	let active = [...scored];
	while (active.length > 7) {
		const bottom = active[active.length - 1];
		if (bottom.games >= 4 && variantScore(bottom) < variantScore(active[0]) * 0.85) {
			active.pop();
			events.push({
				round: input.round,
				coachId: slug,
				kind: 'pruned',
				summary: `Pruned ${bottom.label} (${bottom.wins}-${bottom.losses})`,
			});
		} else {
			break;
		}
	}

	const existingHashes = new Set(active.map(v => v.teamHash));
	// Cap active children per parent at 2 so one lucky R1 lineup cannot clone itself 6 times
	const childCounts = new Map<string, number>();
	for (const v of active) {
		if (v.parentId) childCounts.set(v.parentId, (childCounts.get(v.parentId) || 0) + 1);
	}
	const parent = active.find(v => (childCounts.get(v.id) || 0) < 2) || active[0];
	const parentSets = Teams.import(parent.exported)!;
	const newVariants: CoachTeamVariant[] = [];

	const tryAddMutation = (
		setsMutator: () => { sets: PokemonSet[]; origin: CoachTeamVariant['origin']; note: string } | null,
		suffix: string,
	): boolean => {
		const attempt = setsMutator();
		if (!attempt) return false;
		try {
			const rawExport = Teams.export(attempt.sets);
			const validated = sanitizeAndValidateTeam(rawExport, slug, input.belief);
			const h = hashTeam(validated.exported);
			if (existingHashes.has(h)) return false;
			existingHashes.add(h);
			const variant: CoachTeamVariant = {
				id: `${slug}-r${input.round}-${suffix}`,
				coachId: slug,
				label: `R${input.round} ${attempt.note}`,
				exported: validated.exported,
				teamHash: h,
				origin: attempt.origin,
				generation: input.round,
				parentId: parent.id,
				mutationNote: attempt.note,
				weight: Number((scored[0].weight * 0.9).toFixed(4)),
				games: 0,
				wins: 0,
				losses: 0,
				ties: 0,
				kosFor: 0,
				kosAgainst: 0,
			};
			newVariants.push(variant);
			events.push({
				round: input.round,
				coachId: slug,
				kind: attempt.origin === 'preset' ? 'promoted' : attempt.origin,
				summary: `${parent.label} → ${attempt.note}`,
			});
			return true;
		} catch {
			return false;
		}
	};

	// Strategy rotation across rounds: Round 1->Move/Item, Round 2->Tera/Roster, Round 3->Move/Item, Round 4->Tera/Move
	const strategies = input.round % 2 === 1
		? ['move', 'item', 'tera', 'roster']
		: ['tera', 'roster', 'move', 'item'];

	let added = 0;
	for (const strat of strategies) {
		if (added >= 2) break;
		if (strat === 'move') {
			const ok = tryAddMutation(() => {
				// Find a mon & move slot with low clicks and a high-weight unused move in public usage
				const candidates: { idx: number; slot: number; monName: string; fromMove: string; toMove: string; score: number }[] = [];
				parentSets.forEach((s, idx) => {
					const spId = toID(s.species);
					const u = input.usage.species[spId];
					if (!u) return;
					const clicks = input.moveClicksBySpecies[spId] || {};
					const currentIds = new Set(s.moves.map(toID));
					const totalClicks = Object.values(clicks).reduce((a, b) => a + b, 0);
					// Identify least-clicked slot (excluding slot 0 STAB unless dead)
					let worstSlot = s.moves.length - 1;
					let worstClicks = Infinity;
					for (let sl = 0; sl < s.moves.length; sl++) {
						const c = clicks[toID(s.moves[sl])] || 0;
						if (c <= worstClicks) {
							worstClicks = c;
							worstSlot = sl;
						}
					}
					for (const m of u.moves) {
						const mId = toID(m.name);
						if (currentIds.has(mId)) continue;
						if (!isMoveCompatibleWithSet(m.name, s)) continue;
						candidates.push({
							idx,
							slot: worstSlot,
							monName: s.species,
							fromMove: s.moves[worstSlot],
							toMove: m.name,
							score: m.weight + (totalClicks > 0 && worstClicks === 0 ? 50 : 0),
						});
					}
				});
				if (!candidates.length) return null;
				candidates.sort((a, b) => b.score - a.score);
				const pickIdx = (input.round - 1) % Math.min(candidates.length, 3);
				const pick = candidates[pickIdx];
				const cloned = parentSets.map(x => ({ ...x, evs: { ...x.evs }, moves: [...x.moves] }));
				cloned[pick.idx].moves[pick.slot] = pick.toMove;
				return {
					sets: cloned,
					origin: 'move-tech',
					note: `${pick.monName} move: ${pick.fromMove} → ${pick.toMove}`,
				};
			}, 'movetech');
			if (ok) added++;
		} else if (strat === 'item') {
			const ok = tryAddMutation(() => {
				for (let offset = 0; offset < parentSets.length; offset++) {
					const idx = (input.round + offset) % parentSets.length;
					const s = parentSets[idx];
					const u = input.usage.species[toID(s.species)];
					if (!u || !u.items.length) continue;
					const curItem = toID(s.item || '');
					const statusCount = s.moves.filter(m => Dex.moves.get(m).category === 'Status' && !['trick', 'switcheroo'].includes(toID(m))).length;
					const altItem = u.items.find(it => {
						const id = toID(it.name);
						if (id === curItem) return false;
						if (statusCount >= 2 && ['choiceband', 'choicescarf', 'choicespecs'].includes(id)) return false;
						return true;
					});
					if (!altItem) continue;
					const cloned = parentSets.map(x => ({ ...x, evs: { ...x.evs }, moves: [...x.moves] }));
					const oldItem = cloned[idx].item || 'None';
					cloned[idx].item = altItem.name;
					// If switching into/out of Choice Scarf, adjust spread to best correlated spread
					if ((toID(altItem.name) === 'choicescarf' || curItem === 'choicescarf') && u.spreads.length > 1) {
						const altSpread = u.spreads.find(sp => sp.nature !== cloned[idx].nature) || u.spreads[0];
						if (altSpread) {
							cloned[idx].nature = altSpread.nature;
							cloned[idx].evs = { ...altSpread.evs };
						}
					}
					return {
						sets: cloned,
						origin: 'item-spread-tech',
						note: `${s.species} item: ${oldItem} → ${altItem.name}`,
					};
				}
				return null;
			}, 'itemtech');
			if (ok) added++;
		} else if (strat === 'tera') {
			const ok = tryAddMutation(() => {
				for (let idx = 0; idx < parentSets.length; idx++) {
					const s = parentSets[idx];
					const spId = toID(s.species);
					if (!captains.has(spId)) continue;
					const nativeTypes = Dex.species.get(s.species).types;
					const legalTeras = [...new Set([...leagueTeam.draftedTeraTypes, ...nativeTypes])];
					const curTera = toID(s.teraType || '');
					const altTera = legalTeras.find(t => toID(t) !== curTera);
					if (!altTera) continue;
					const cloned = parentSets.map(x => ({ ...x, evs: { ...x.evs }, moves: [...x.moves] }));
					cloned[idx].teraType = altTera;
					return {
						sets: cloned,
						origin: 'tera-tech',
						note: `${s.species} Tera: ${s.teraType || 'Default'} → ${altTera}`,
					};
				}
				return null;
			}, 'teratech');
			if (ok) added++;
		} else if (strat === 'roster') {
			const ok = tryAddMutation(() => {
				const activeIds = new Set(parentSets.map(s => toID(s.species)));
				const bench = leagueTeam.roster.filter(r => !activeIds.has(toID(r.species)));
				if (!bench.length) return null;
				// Replace lowest-KO non-captain slot
				const rankedOut = parentSets
					.map((s, idx) => ({
						idx,
						spId: toID(s.species),
						species: s.species,
						kos: input.kosBySpecies[toID(s.species)] || 0,
						isCap: captains.has(toID(s.species)),
					}))
					.sort((a, b) => Number(a.isCap) - Number(b.isCap) || a.kos - b.kos);
				const outTarget = rankedOut[0];
				const outCost = leagueTeam.roster.find(r => toID(r.species) === outTarget.spId)?.cost || 0;
				const currentCost = parentSets.reduce((sum, s) => sum + (leagueTeam.roster.find(r => toID(r.species) === toID(s.species))?.cost || 0), 0);
				for (const sub of bench) {
					if (currentCost - outCost + sub.cost > 55) continue;
					const u = input.usage.species[toID(sub.species)];
					if (!u || !u.abilities.length || !u.items.length || !u.spreads.length || u.moves.length < 4) continue;
					const cloned = parentSets.map(x => ({ ...x, evs: { ...x.evs }, moves: [...x.moves] }));
					const subTera = captains.has(toID(sub.species)) ? leagueTeam.draftedTeraTypes[0] : '';
					cloned[outTarget.idx] = {
						name: '',
						species: u.species,
						item: u.items[0].name,
						ability: u.abilities[0].name,
						moves: u.moves.slice(0, 4).map(m => m.name),
						nature: u.spreads[0].nature,
						gender: '',
						evs: { ...u.spreads[0].evs },
						ivs: { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 },
						level: 100,
						teraType: subTera,
					};
					return {
						sets: cloned,
						origin: 'roster-tech',
						note: `Roster swap: ${outTarget.species} → ${u.species}`,
					};
				}
				return null;
			}, 'rostertech');
			if (ok) added++;
		}
	}

	// Reserve room at top 10 so newly synthesized Tier-2 challenger variants always enter play
	const maxExisting = Math.max(4, 10 - newVariants.length);
	active = [...active.slice(0, maxExisting), ...newVariants];
	return { nextPool: active, events };
}
