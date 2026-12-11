export type SeriesStage = 'semifinal-a' | 'semifinal-b' | 'fifth-place' | 'toilet-bowl' | 'finals' | 'bronze';

export interface CoachTeamVariant {
	readonly id: string;
	readonly coachId: string;
	readonly label: string;
	readonly exported: string;
	readonly teamHash: string;
	readonly origin: 'preset' | 'move-tech' | 'item-spread-tech' | 'tera-tech' | 'roster-tech';
	readonly generation: number;
	readonly parentId?: string;
	readonly mutationNote?: string;
	weight: number;
	games: number;
	wins: number;
	losses: number;
	ties: number;
	kosFor: number;
	kosAgainst: number;
}

export interface AdaptationEvent {
	readonly round: number;
	readonly coachId: string;
	readonly kind: 'pruned' | 'promoted' | 'move-tech' | 'item-spread-tech' | 'tera-tech' | 'roster-tech' | 'scouting';
	readonly summary: string;
}

export interface ObservedSpeciesEvidence {
	readonly appearances: number;
	readonly leads: number;
	readonly moves: Record<string, number>;
	readonly items: Record<string, number>;
	readonly abilities: Record<string, number>;
	readonly teraTypes: Record<string, number>;
}

export interface SeriesGameRecord {
	readonly gameIndex: number;
	readonly round: number;
	readonly trialId: string;
	readonly sideAId: string;
	readonly sideBId: string;
	readonly variantAId: string;
	readonly variantBId: string;
	readonly orientation: 'forward' | 'reverse';
	readonly status: string;
	readonly winnerTeamId: string | null;
	readonly turns: number;
	readonly kosA: number;
	readonly kosB: number;
	readonly kosBySpeciesA: Record<string, number>;
	readonly kosBySpeciesB: Record<string, number>;
	readonly leadA: string | null;
	readonly leadB: string | null;
}

export interface RoundSummary {
	readonly round: number;
	readonly gamesPlayed: number;
	readonly winsA: number;
	readonly winsB: number;
	readonly ties: number;
	readonly adaptations: AdaptationEvent[];
}

export interface SeriesResult {
	readonly seriesId: string;
	readonly stage: SeriesStage;
	readonly title: string;
	readonly sideA: string;
	readonly sideB: string;
	readonly totalGames: number;
	readonly cleanGames: number;
	readonly winsA: number;
	readonly winsB: number;
	readonly ties: number;
	readonly kosA: number;
	readonly kosB: number;
	readonly winner: string;
	readonly loser: string;
	readonly rounds: RoundSummary[];
	readonly finalPoolA: CoachTeamVariant[];
	readonly finalPoolB: CoachTeamVariant[];
	readonly mvpByCoach: Record<string, { species: string; kos: number }[]>;
	readonly games: SeriesGameRecord[];
}
