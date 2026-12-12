'use strict';

const assert = require('assert');
const { readFileSync } = require('fs');
const { join } = require('path');
const {
	buildSeriesBelief,
	evolveCoachPool,
	loadInitialCoachPool,
	parseBattleTelemetry,
} = require('../../../dist/pdl/playoffs/adaptation');
const { sliceBeliefForMatchup } = require('../../../dist/pdl/playoffs/runner');
const { applySeason4SeedsToPool, loadSeason4SeedBundle } = require('../../../dist/pdl/playoffs/s4-seeder');

describe('PDL S4 playoff adaptation engine', () => {
	const root = join(__dirname, '..', '..', '..');
	const belief = JSON.parse(readFileSync(join(root, 'pdl-belief-all-teams.json'), 'utf8'));
	const catalog = JSON.parse(readFileSync(join(root, 'pdl/samples/pdl-all-coaches-10teams.json'), 'utf8'));
	const usage = JSON.parse(readFileSync(join(root, 'pdl/team-search/data/public-usage-v1.json'), 'utf8'));

	it('sanitizes all 8 coaches preset teams and enforces Tera Captains', () => {
		for (const slug of ['adam', 'zander', 'jordan', 'steve', 'nick', 'greg', 'connor', 'jon']) {
			const pool = loadInitialCoachPool(slug, catalog, belief);
			assert(pool.length >= 8, `Expected >= 8 valid presets for ${slug}, got ${pool.length}`);
			const captains = new Set(belief.teams[slug].teraCaptains);
			for (const variant of pool) {
				const teraLines = variant.exported.split('\n').filter(l => l.startsWith('Tera Type:'));
				assert(teraLines.length <= 2, `${slug} variant ${variant.id} should have <= 2 Tera lines`);
			}
			assert.strictEqual(captains.size, 2, `${slug} should have exactly 2 Tera Captains`);
		}
	});

	it('extracts protocol telemetry, updates series belief, and produces valid Tier-2 mutations', () => {
		const sampleProtocol = [
			'|switch|p1a: Magneton|Magneton|100/100',
			'|switch|p2a: Shiftry|Shiftry, F|100/100',
			'|turn|1',
			'|move|p1a: Magneton|Flash Cannon|p2a: Shiftry',
			'|-enditem|p2a: Shiftry|Focus Sash',
			'|move|p2a: Shiftry|Knock Off|p1a: Magneton',
			'|faint|p1a: Magneton',
			'|turn|2',
			'|-terastallize|p2a: Shiftry|Poison',
			'|move|p2a: Shiftry|Leaf Blade|p1a: Uxie',
		].join('\n');

		const parsed = parseBattleTelemetry(sampleProtocol);
		assert.strictEqual(parsed.leadP1, 'magneton');
		assert.strictEqual(parsed.leadP2, 'shiftry');
		assert.strictEqual(parsed.kosP2, 1);
		assert.strictEqual(parsed.kosBySpeciesP2.shiftry, 1);
		assert.strictEqual(parsed.observedP2.shiftry.items.focussash, 1);
		assert.strictEqual(parsed.observedP2.shiftry.teraTypes.poison, 1);

		const sliced = sliceBeliefForMatchup(belief, 'adam', 'jordan');
		assert.deepStrictEqual(Object.keys(sliced.teams).sort(), ['adam', 'jordan']);
		assert.strictEqual(Object.keys(sliced.sets).length, 20);

		const updatedBelief = buildSeriesBelief(sliced, 'jordan', parsed.observedP2);
		const shiftrySash = updatedBelief.sets.shiftry.filter(s => s.item === 'Focus Sash');
		const shiftryOther = updatedBelief.sets.shiftry.filter(s => s.item !== 'Focus Sash');
		assert(shiftrySash[0].weight > shiftryOther[0].weight, 'Series belief should boost observed Focus Sash set');

		let pool = loadInitialCoachPool('adam', catalog, belief);
		pool[0].games = 2; pool[0].wins = 2; pool[0].kosFor = 10; pool[0].kosAgainst = 4;
		const { nextPool, events } = evolveCoachPool({
			round: 1,
			coachId: 'adam',
			pool,
			belief,
			usage,
			moveClicksBySpecies: parsed.movesUsedByP1,
			kosBySpecies: parsed.kosBySpeciesP1,
			roundCounterSeed: 'test-seed',
		});
		assert(events.some(e => e.kind === 'move-tech' || e.kind === 'item-spread-tech'), 'Should emit Tier-2 adaptation event');
		assert(nextPool.some(v => v.generation === 1), 'Should append newly mutated R1 challenger variant');
	});

	it('seeds all 8 coaches from the 30 real Season 4 replays with legal squads and real habits', () => {
		const bundle = loadSeason4SeedBundle(join(root, 'pdl/data/s4-replays.json'));
		assert.strictEqual(bundle.replayCount, 30);
		assert.strictEqual(bundle.byCoach.size, 8);

		const jordan = bundle.byCoach.get('jordan');
		assert(jordan.speciesEvidence.shiftry.moves.quickattack >= 1, 'Jordan Shiftry should record Quick Attack from S4');
		assert(jordan.speciesEvidence.shiftry.teraTypes.poison >= 1, 'Jordan Shiftry should record Tera Poison from S4');

		const adam = bundle.byCoach.get('adam');
		assert(adam.speciesEvidence.scovillain.moves.spicyextract >= 1, 'Adam Scovillain should record Spicy Extract from S4');

		for (const slug of ['adam', 'zander', 'jordan', 'steve', 'nick', 'greg', 'connor', 'jon']) {
			const basePool = loadInitialCoachPool(slug, catalog, belief);
			const seededPool = applySeason4SeedsToPool(slug, basePool, bundle.byCoach.get(slug), belief, usage);
			assert(seededPool.length >= basePool.length, `${slug} seeded pool should keep all presets`);
			const s4Variants = seededPool.filter(v => v.id.includes('-s4-'));
			assert(s4Variants.length >= 1, `${slug} should seed at least 1 real validated S4 squad`);
		}
	});

	it('detects Sun cores for any coach (Adam, Greg, Jon) and rejects non-Sun teams', () => {
		const { teamHasSunCore } = require('../../../dist/pdl/playoffs/runner');
		assert.strictEqual(teamHasSunCore(catalog.adam[0].export), true, 'Adam Sun preset should trigger sun-sequence-v2');
		assert.strictEqual(teamHasSunCore(catalog.greg[2].export), true, 'Greg Sun preset should trigger sun-sequence-v2');
		assert.strictEqual(teamHasSunCore(catalog.jon[2].export), true, 'Jon Sun preset should trigger sun-sequence-v2');
		assert.strictEqual(teamHasSunCore(catalog.greg[0].export), false, 'Greg non-Sun preset should not trigger sun-sequence-v2');
		assert.strictEqual(teamHasSunCore(catalog.zander[0].export), false, 'Zander non-Sun preset should not trigger sun-sequence-v2');
	});
});
