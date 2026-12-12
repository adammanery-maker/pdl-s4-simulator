export const CANONICAL_RUNTIME_ID = 'pdl-s4-foul-play-showdown-local-v6';
export const CANONICAL_EVALUATOR_SHA256 = '5784f3fc7cb62b01606412e66f397732b5a65b32d18e01b232e7b6a0433d48a3';
export const CANONICAL_ENGINE_SOURCE_SHA256 = 'b92b1c0b637364a865e577840046093c7ce339bc073957f22c9436c084b94ad7';
export const CANONICAL_EVALUATOR_ID = 'genx-static-v0.0.48-weather-v1-mech-v1';

/** Revision identity attached to mechanics artifacts, kept outside the bot runtime contract. */
export const MECHANICS_CONFORMANCE_RUNTIME = Object.freeze({
	baselineTag: 'pdl-hardened-baseline-v1',
	authoritativeEngine: 'pokemon-showdown-local',
	searchEngine: 'poke-engine-mcts',
	// Exact candidate commits are captured by the conformance harness at execution time.
	simulatorRevision: 'captured-at-runtime',
	foulPlayRevision: 'captured-at-runtime',
	pokeEngineRevision: 'captured-at-runtime',
	beliefModelVersion: 'baseline-v1',
	worldAllocationVersion: 'baseline-v1',
	searchConfiguration: 'mcts-argmax',
	evaluator: {id: CANONICAL_EVALUATOR_ID, sourceSha256: CANONICAL_EVALUATOR_SHA256, engineSourceSha256: CANONICAL_ENGINE_SOURCE_SHA256},
});

export const CANONICAL_RUNTIME = Object.freeze({
	id: CANONICAL_RUNTIME_ID,
	authoritativeEngine: 'pokemon-showdown-local',
	agent: 'foul-play',
	searchEngine: 'poke-engine-mcts',
	actionPolicy: 'argmax',
	informationBoundary: 'pdl.observed-battle.v1',
	networkPolicy: 'showdown-loopback-only',
	modelInference: 'forbidden',
	resolvedConfiguration: Object.freeze({ offlineRuntime: true, searchEngine: 'mcts', actionPolicy: 'argmax' }),
	evaluator: Object.freeze({ engine: 'poke-engine', version: '0.0.48', id: CANONICAL_EVALUATOR_ID, sourceSha256: CANONICAL_EVALUATOR_SHA256, engineSourceSha256: CANONICAL_ENGINE_SOURCE_SHA256, feature: 'terastallization' }),
});
