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
});
