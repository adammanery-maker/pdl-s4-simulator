use super::abilities::Abilities;
use super::items::Items;
use super::state::{PokemonVolatileStatus, Weather};
use crate::choices::{Choices, MoveCategory};
use crate::state::{Pokemon, PokemonStatus, Side, State};
use std::sync::atomic::{AtomicBool, Ordering};

static WEATHER_EVAL_ENABLED: AtomicBool = AtomicBool::new(true);
static TRICK_ROOM_EVAL_ENABLED: AtomicBool = AtomicBool::new(false);

pub fn set_weather_eval_enabled(enabled: bool) {
    WEATHER_EVAL_ENABLED.store(enabled, Ordering::Relaxed);
}

pub fn is_weather_eval_enabled() -> bool {
    WEATHER_EVAL_ENABLED.load(Ordering::Relaxed)
}

pub fn set_trick_room_eval_enabled(enabled: bool) {
    TRICK_ROOM_EVAL_ENABLED.store(enabled, Ordering::Relaxed);
}

pub fn is_trick_room_eval_enabled() -> bool {
    TRICK_ROOM_EVAL_ENABLED.load(Ordering::Relaxed)
}

const POKEMON_ALIVE: f32 = 30.0;
const POKEMON_HP: f32 = 100.0;
const USED_TERA: f32 = -75.0;

const POKEMON_ATTACK_BOOST: f32 = 30.0;
const POKEMON_DEFENSE_BOOST: f32 = 15.0;
const POKEMON_SPECIAL_ATTACK_BOOST: f32 = 30.0;
const POKEMON_SPECIAL_DEFENSE_BOOST: f32 = 15.0;
const POKEMON_SPEED_BOOST: f32 = 30.0;

const POKEMON_BOOST_MULTIPLIER_6: f32 = 3.3;
const POKEMON_BOOST_MULTIPLIER_5: f32 = 3.15;
const POKEMON_BOOST_MULTIPLIER_4: f32 = 3.0;
const POKEMON_BOOST_MULTIPLIER_3: f32 = 2.5;
const POKEMON_BOOST_MULTIPLIER_2: f32 = 2.0;
const POKEMON_BOOST_MULTIPLIER_1: f32 = 1.0;
const POKEMON_BOOST_MULTIPLIER_0: f32 = 0.0;
const POKEMON_BOOST_MULTIPLIER_NEG_1: f32 = -1.0;
const POKEMON_BOOST_MULTIPLIER_NEG_2: f32 = -2.0;
const POKEMON_BOOST_MULTIPLIER_NEG_3: f32 = -2.5;
const POKEMON_BOOST_MULTIPLIER_NEG_4: f32 = -3.0;
const POKEMON_BOOST_MULTIPLIER_NEG_5: f32 = -3.15;
const POKEMON_BOOST_MULTIPLIER_NEG_6: f32 = -3.3;

const POKEMON_FROZEN: f32 = -40.0;
const POKEMON_ASLEEP: f32 = -25.0;
const POKEMON_PARALYZED: f32 = -25.0;
const POKEMON_TOXIC: f32 = -30.0;
const POKEMON_POISONED: f32 = -10.0;
const POKEMON_BURNED: f32 = -25.0;

const LEECH_SEED: f32 = -30.0;
const SUBSTITUTE: f32 = 40.0;
const CONFUSION: f32 = -20.0;

const REFLECT: f32 = 20.0;
const LIGHT_SCREEN: f32 = 20.0;
const AURORA_VEIL: f32 = 40.0;
const SAFE_GUARD: f32 = 5.0;
const TAILWIND: f32 = 7.0;
const HEALING_WISH: f32 = 30.0;

const STEALTH_ROCK: f32 = -10.0;
const SPIKES: f32 = -7.0;
const TOXIC_SPIKES: f32 = -7.0;
const STICKY_WEB: f32 = -25.0;

fn evaluate_poison(pokemon: &Pokemon, base_score: f32) -> f32 {
    match pokemon.ability {
        Abilities::POISONHEAL => 15.0,
        Abilities::GUTS
        | Abilities::MARVELSCALE
        | Abilities::QUICKFEET
        | Abilities::TOXICBOOST
        | Abilities::MAGICGUARD => 10.0,
        _ => base_score,
    }
}

fn evaluate_burned(pokemon: &Pokemon) -> f32 {
    // burn is not as punishing in certain situations

    // guts, marvel scale, quick feet will result in a positive evaluation
    match pokemon.ability {
        Abilities::GUTS | Abilities::MARVELSCALE | Abilities::QUICKFEET => {
            return -2.0 * POKEMON_BURNED
        }
        _ => {}
    }

    let mut multiplier = 0.0;
    for mv in pokemon.moves.into_iter() {
        if mv.choice.category == MoveCategory::Physical {
            multiplier += 1.0;
        }
    }

    // don't make burn as punishing for special attackers
    if pokemon.special_attack > pokemon.attack {
        multiplier /= 2.0;
    }

    multiplier * POKEMON_BURNED
}

fn get_boost_multiplier(boost: i8) -> f32 {
    match boost {
        6 => POKEMON_BOOST_MULTIPLIER_6,
        5 => POKEMON_BOOST_MULTIPLIER_5,
        4 => POKEMON_BOOST_MULTIPLIER_4,
        3 => POKEMON_BOOST_MULTIPLIER_3,
        2 => POKEMON_BOOST_MULTIPLIER_2,
        1 => POKEMON_BOOST_MULTIPLIER_1,
        0 => POKEMON_BOOST_MULTIPLIER_0,
        -1 => POKEMON_BOOST_MULTIPLIER_NEG_1,
        -2 => POKEMON_BOOST_MULTIPLIER_NEG_2,
        -3 => POKEMON_BOOST_MULTIPLIER_NEG_3,
        -4 => POKEMON_BOOST_MULTIPLIER_NEG_4,
        -5 => POKEMON_BOOST_MULTIPLIER_NEG_5,
        -6 => POKEMON_BOOST_MULTIPLIER_NEG_6,
        _ => panic!("Invalid boost value: {}", boost),
    }
}

fn has_usable_offensive_move(pokemon: &Pokemon, category: MoveCategory) -> bool {
    pokemon.moves.into_iter().any(|mv| {
        mv.id != Choices::NONE && !mv.disabled && mv.pp > 0 && mv.choice.category == category
    })
}

fn evaluate_offensive_boost(
    pokemon: &Pokemon,
    boost: i8,
    category: MoveCategory,
    value: f32,
) -> f32 {
    // Positive boosts are only useful when the currently usable moveset can
    // consume that offensive stat. Keep drops unchanged in this small
    // experiment: their value affects Memento and deserves its own test.
    if boost > 0 && !has_usable_offensive_move(pokemon, category) {
        return 0.0;
    }
    get_boost_multiplier(boost) * value
}

fn evaluate_hazards(pokemon: &Pokemon, side: &Side) -> f32 {
    let mut score = 0.0;
    let pkmn_is_grounded = pokemon.is_grounded();
    if pokemon.item != Items::HEAVYDUTYBOOTS {
        if pokemon.ability != Abilities::MAGICGUARD {
            score += side.side_conditions.stealth_rock as f32 * STEALTH_ROCK;
            if pkmn_is_grounded {
                score += side.side_conditions.spikes as f32 * SPIKES;
                score += side.side_conditions.toxic_spikes as f32 * TOXIC_SPIKES;
            }
        }
        if pkmn_is_grounded {
            score += side.side_conditions.sticky_web as f32 * STICKY_WEB;
        }
    }

    score
}

fn evaluate_pokemon(pokemon: &Pokemon) -> f32 {
    let mut score = 0.0;
    score += POKEMON_HP * pokemon.hp as f32 / pokemon.maxhp as f32;

    match pokemon.status {
        PokemonStatus::BURN => score += evaluate_burned(pokemon),
        PokemonStatus::FREEZE => score += POKEMON_FROZEN,
        PokemonStatus::SLEEP => score += POKEMON_ASLEEP,
        PokemonStatus::PARALYZE => score += POKEMON_PARALYZED,
        PokemonStatus::TOXIC => score += evaluate_poison(pokemon, POKEMON_TOXIC),
        PokemonStatus::POISON => score += evaluate_poison(pokemon, POKEMON_POISONED),
        PokemonStatus::NONE => {}
    }

    if pokemon.item != Items::NONE {
        score += 10.0;
    }

    // without this a low hp pokemon could get a negative score and incentivize the other side
    // to keep it alive
    if score < 0.0 {
        score = 0.0;
    }

    score += POKEMON_ALIVE;

    score
}

pub fn evaluate(state: &State) -> f32 {
    let mut score = 0.0;

    let mut iter = state.side_one.pokemon.into_iter();
    let mut s1_used_tera = false;
    while let Some(pkmn) = iter.next() {
        if pkmn.hp > 0 {
            score += evaluate_pokemon(pkmn);
            score += evaluate_hazards(pkmn, &state.side_one);
            if iter.pokemon_index == state.side_one.active_index {
                if state
                    .side_one
                    .volatile_statuses
                    .contains(&PokemonVolatileStatus::LEECHSEED)
                {
                    score += LEECH_SEED;
                }
                if state
                    .side_one
                    .volatile_statuses
                    .contains(&PokemonVolatileStatus::SUBSTITUTE)
                {
                    score += SUBSTITUTE;
                }
                if state
                    .side_one
                    .volatile_statuses
                    .contains(&PokemonVolatileStatus::CONFUSION)
                {
                    score += CONFUSION;
                }

                score += evaluate_offensive_boost(
                    pkmn,
                    state.side_one.attack_boost,
                    MoveCategory::Physical,
                    POKEMON_ATTACK_BOOST,
                );
                score += get_boost_multiplier(state.side_one.defense_boost) * POKEMON_DEFENSE_BOOST;
                score += evaluate_offensive_boost(
                    pkmn,
                    state.side_one.special_attack_boost,
                    MoveCategory::Special,
                    POKEMON_SPECIAL_ATTACK_BOOST,
                );
                score += get_boost_multiplier(state.side_one.special_defense_boost)
                    * POKEMON_SPECIAL_DEFENSE_BOOST;
                score += get_boost_multiplier(state.side_one.speed_boost) * POKEMON_SPEED_BOOST;
            }
        }
        if pkmn.terastallized {
            s1_used_tera = true;
        }
    }
    if s1_used_tera {
        score += USED_TERA;
    }
    let mut iter = state.side_two.pokemon.into_iter();
    let mut s2_used_tera = false;
    while let Some(pkmn) = iter.next() {
        if pkmn.hp > 0 {
            score -= evaluate_pokemon(pkmn);
            score -= evaluate_hazards(pkmn, &state.side_two);

            if iter.pokemon_index == state.side_two.active_index {
                if state
                    .side_two
                    .volatile_statuses
                    .contains(&PokemonVolatileStatus::LEECHSEED)
                {
                    score -= LEECH_SEED;
                }
                if state
                    .side_two
                    .volatile_statuses
                    .contains(&PokemonVolatileStatus::SUBSTITUTE)
                {
                    score -= SUBSTITUTE;
                }
                if state
                    .side_two
                    .volatile_statuses
                    .contains(&PokemonVolatileStatus::CONFUSION)
                {
                    score -= CONFUSION;
                }

                score -= evaluate_offensive_boost(
                    pkmn,
                    state.side_two.attack_boost,
                    MoveCategory::Physical,
                    POKEMON_ATTACK_BOOST,
                );
                score -= get_boost_multiplier(state.side_two.defense_boost) * POKEMON_DEFENSE_BOOST;
                score -= evaluate_offensive_boost(
                    pkmn,
                    state.side_two.special_attack_boost,
                    MoveCategory::Special,
                    POKEMON_SPECIAL_ATTACK_BOOST,
                );
                score -= get_boost_multiplier(state.side_two.special_defense_boost)
                    * POKEMON_SPECIAL_DEFENSE_BOOST;
                score -= get_boost_multiplier(state.side_two.speed_boost) * POKEMON_SPEED_BOOST;
            }
        }
        if pkmn.terastallized {
            s2_used_tera = true;
        }
    }
    if s2_used_tera {
        score -= USED_TERA;
    }

    score += state.side_one.side_conditions.reflect as f32 * REFLECT;
    score += state.side_one.side_conditions.light_screen as f32 * LIGHT_SCREEN;
    score += state.side_one.side_conditions.aurora_veil as f32 * AURORA_VEIL;
    score += state.side_one.side_conditions.safeguard as f32 * SAFE_GUARD;
    score += state.side_one.side_conditions.tailwind as f32 * TAILWIND;
    score += state.side_one.side_conditions.healing_wish as f32 * HEALING_WISH;

    score -= state.side_two.side_conditions.reflect as f32 * REFLECT;
    score -= state.side_two.side_conditions.light_screen as f32 * LIGHT_SCREEN;
    score -= state.side_two.side_conditions.aurora_veil as f32 * AURORA_VEIL;
    score -= state.side_two.side_conditions.safeguard as f32 * SAFE_GUARD;
    score -= state.side_two.side_conditions.tailwind as f32 * TAILWIND;
    score -= state.side_two.side_conditions.healing_wish as f32 * HEALING_WISH;

    score += evaluate_weather(state);
    score += evaluate_trick_room(state);

    score
}

fn evaluate_side_weather_benefit(side: &Side, weather: Weather) -> f32 {
    let mut raw_benefit = 0.0_f32;
    let mut iter = side.pokemon.into_iter();
    while let Some(pkmn) = iter.next() {
        if pkmn.hp <= 0 || pkmn.maxhp <= 0 {
            continue;
        }
        let hp_ratio = pkmn.hp as f32 / pkmn.maxhp as f32;
        let is_active = iter.pokemon_index == side.active_index;
        let delta = match weather {
            Weather::SUN | Weather::HARSHSUN => match pkmn.ability {
                Abilities::CHLOROPHYLL => {
                    28.0 * hp_ratio + if is_active { 14.0 * hp_ratio } else { 0.0 }
                }
                Abilities::SOLARPOWER => {
                    24.0 * hp_ratio + if is_active { 10.0 * hp_ratio } else { 0.0 }
                }
                Abilities::PROTOSYNTHESIS => {
                    16.0 * hp_ratio + if is_active { 6.0 * hp_ratio } else { 0.0 }
                }
                Abilities::FLOWERGIFT | Abilities::ORICHALCUMPULSE | Abilities::HARVEST => {
                    12.0 * hp_ratio
                }
                Abilities::DRYSKIN => -15.0 * hp_ratio,
                _ => 0.0,
            },
            Weather::RAIN | Weather::HEAVYRAIN => match pkmn.ability {
                Abilities::SWIFTSWIM => {
                    28.0 * hp_ratio + if is_active { 14.0 * hp_ratio } else { 0.0 }
                }
                Abilities::RAINDISH | Abilities::DRYSKIN | Abilities::HYDRATION => {
                    12.0 * hp_ratio
                }
                _ => 0.0,
            },
            Weather::SAND => match pkmn.ability {
                Abilities::SANDRUSH => {
                    28.0 * hp_ratio + if is_active { 14.0 * hp_ratio } else { 0.0 }
                }
                Abilities::SANDFORCE | Abilities::SANDVEIL => 12.0 * hp_ratio,
                _ => 0.0,
            },
            Weather::SNOW | Weather::HAIL => match pkmn.ability {
                Abilities::SLUSHRUSH => {
                    28.0 * hp_ratio + if is_active { 14.0 * hp_ratio } else { 0.0 }
                }
                Abilities::ICEBODY | Abilities::SNOWCLOAK => 12.0 * hp_ratio,
                _ => 0.0,
            },
            Weather::NONE => 0.0,
        };
        raw_benefit += delta;
    }
    raw_benefit.clamp(-25.0, 45.0)
}

/// Evaluates active weather symmetrically by net team beneficiary value and remaining turns.
fn evaluate_weather(state: &State) -> f32 {
    if !WEATHER_EVAL_ENABLED.load(Ordering::Relaxed) {
        return 0.0;
    }
    let weather = state.weather.weather_type;
    if weather == Weather::NONE || state.weather.turns_remaining == 0 {
        return 0.0;
    }
    let turn_scale: f32 = if state.weather.turns_remaining < 0 {
        1.0
    } else {
        (state.weather.turns_remaining.clamp(0, 8) as f32) / 5.0
    };
    let s1 = evaluate_side_weather_benefit(&state.side_one, weather);
    let s2 = evaluate_side_weather_benefit(&state.side_two, weather);
    (s1 - s2) * turn_scale
}

fn evaluate_side_trick_room_benefit(side: &Side) -> f32 {
    let mut score = 0.0_f32;
    let mut iter = side.pokemon.into_iter();
    while let Some(pkmn) = iter.next() {
        if pkmn.hp <= 0 || pkmn.maxhp <= 0 {
            continue;
        }
        let hp_ratio = pkmn.hp as f32 / pkmn.maxhp as f32;
        let slowness = 100.0 - (pkmn.speed.min(180) as f32);
        score += hp_ratio * slowness * 0.25;
    }
    score
}

fn evaluate_trick_room(state: &State) -> f32 {
    if !TRICK_ROOM_EVAL_ENABLED.load(Ordering::Relaxed)
        || !state.trick_room.active
        || state.trick_room.turns_remaining <= 0
    {
        return 0.0;
    }
    let diff = (evaluate_side_trick_room_benefit(&state.side_one)
        - evaluate_side_trick_room_benefit(&state.side_two))
    .clamp(-35.0, 35.0);
    let turn_scale = (state.trick_room.turns_remaining.clamp(0, 5) as f32) / 4.0;
    diff * turn_scale
}

#[derive(Clone, Copy, Debug, Default)]
pub struct EvaluationBreakdown {
    pub pokemon: f32,
    pub hazards: f32,
    pub active_effects: f32,
    pub boosts: f32,
    pub tera: f32,
    pub side_conditions: f32,
    pub weather: f32,
    pub total: f32,
}

/// Exposes the terms of the exact static evaluator used by MCTS.
///
/// `total` is obtained by calling `evaluate` itself so instrumentation cannot
/// silently replace the search evaluator with a look-alike implementation.
pub fn evaluate_breakdown(state: &State) -> EvaluationBreakdown {
    let mut result = EvaluationBreakdown::default();
    for (sign, side) in [(1.0_f32, &state.side_one), (-1.0_f32, &state.side_two)] {
        let mut used_tera = false;
        let mut iter = side.pokemon.into_iter();
        while let Some(pokemon) = iter.next() {
            if pokemon.hp > 0 {
                result.pokemon += sign * evaluate_pokemon(pokemon);
                result.hazards += sign * evaluate_hazards(pokemon, side);
                if iter.pokemon_index == side.active_index {
                    if side.volatile_statuses.contains(&PokemonVolatileStatus::LEECHSEED) {
                        result.active_effects += sign * LEECH_SEED;
                    }
                    if side.volatile_statuses.contains(&PokemonVolatileStatus::SUBSTITUTE) {
                        result.active_effects += sign * SUBSTITUTE;
                    }
                    if side.volatile_statuses.contains(&PokemonVolatileStatus::CONFUSION) {
                        result.active_effects += sign * CONFUSION;
                    }
                    result.boosts += sign
                        * evaluate_offensive_boost(
                            pokemon,
                            side.attack_boost,
                            MoveCategory::Physical,
                            POKEMON_ATTACK_BOOST,
                        );
                    result.boosts += sign * get_boost_multiplier(side.defense_boost) * POKEMON_DEFENSE_BOOST;
                    result.boosts += sign
                        * evaluate_offensive_boost(
                            pokemon,
                            side.special_attack_boost,
                            MoveCategory::Special,
                            POKEMON_SPECIAL_ATTACK_BOOST,
                        );
                    result.boosts += sign * get_boost_multiplier(side.special_defense_boost) * POKEMON_SPECIAL_DEFENSE_BOOST;
                    result.boosts += sign * get_boost_multiplier(side.speed_boost) * POKEMON_SPEED_BOOST;
                }
            }
            used_tera |= pokemon.terastallized;
        }
        if used_tera {
            result.tera += sign * USED_TERA;
        }
        result.side_conditions += sign * side.side_conditions.reflect as f32 * REFLECT;
        result.side_conditions += sign * side.side_conditions.light_screen as f32 * LIGHT_SCREEN;
        result.side_conditions += sign * side.side_conditions.aurora_veil as f32 * AURORA_VEIL;
        result.side_conditions += sign * side.side_conditions.safeguard as f32 * SAFE_GUARD;
        result.side_conditions += sign * side.side_conditions.tailwind as f32 * TAILWIND;
        result.side_conditions += sign * side.side_conditions.healing_wish as f32 * HEALING_WISH;
    }
    result.weather = evaluate_weather(state);
    result.side_conditions += evaluate_trick_room(state);
    result.total = evaluate(state);
    result
}

#[cfg(test)]
mod tests {
    use super::evaluate;
    use super::super::abilities::Abilities;
    use super::super::items::Items;
    use super::super::state::Weather;
    use crate::choices::Choices;
    use crate::engine::generate_instructions::generate_instructions_from_move_pair;
    use crate::engine::state::MoveChoice;
    use crate::state::{PokemonIndex, PokemonMoveIndex, State};

    fn state_with_active_moves(moves: &[Choices]) -> State {
        let mut state = State::default();
        for (index, choice) in moves.iter().enumerate() {
            let move_index = match index {
                0 => PokemonMoveIndex::M0,
                1 => PokemonMoveIndex::M1,
                2 => PokemonMoveIndex::M2,
                3 => PokemonMoveIndex::M3,
                _ => unreachable!("Pokemon has at most four moves"),
            };
            state.side_one.pokemon[PokemonIndex::P0].replace_move(move_index, *choice);
        }
        state
    }

    fn boost_delta(mut state: State, attack: i8, special_attack: i8) -> f32 {
        let baseline = evaluate(&state);
        state.side_one.attack_boost = attack;
        state.side_one.special_attack_boost = special_attack;
        evaluate(&state) - baseline
    }

    #[test]
    fn physical_only_active_values_attack_but_not_special_attack_boost() {
        let state = state_with_active_moves(&[Choices::TACKLE]);

        assert!(boost_delta(state.clone(), 2, 0) > 0.0);
        assert_eq!(boost_delta(state, 0, 2), 0.0);
    }

    #[test]
    fn special_only_active_values_special_attack_but_not_attack_boost() {
        let state = state_with_active_moves(&[Choices::FLAMETHROWER]);

        assert_eq!(boost_delta(state.clone(), 2, 0), 0.0);
        assert!(boost_delta(state, 0, 2) > 0.0);
    }

    #[test]
    fn mixed_active_values_both_offensive_boosts() {
        let state = state_with_active_moves(&[Choices::TACKLE, Choices::FLAMETHROWER]);

        assert!(boost_delta(state.clone(), 2, 0) > 0.0);
        assert!(boost_delta(state, 0, 2) > 0.0);
    }

    #[test]
    fn status_only_active_values_neither_offensive_boost() {
        let state = state_with_active_moves(&[Choices::PROTECT]);

        assert_eq!(boost_delta(state.clone(), 2, 0), 0.0);
        assert_eq!(boost_delta(state, 0, 2), 0.0);
    }

    #[test]
    fn unboosted_state_evaluation_is_unchanged() {
        let state = state_with_active_moves(&[Choices::TACKLE]);

        assert_eq!(evaluate(&state), 0.0);
        assert_eq!(evaluate(&state), evaluate(&state));
    }

    #[test]
    fn weather_eval_zero_without_beneficiaries() {
        let mut state = State::default();
        state.weather.weather_type = Weather::SUN;
        state.weather.turns_remaining = 5;
        assert_eq!(evaluate(&state), 0.0);
    }

    #[test]
    fn weather_eval_rewards_sun_chlorophyll_and_scales_with_turns() {
        let mut state_bench_5 = State::default();
        state_bench_5.side_one.pokemon[PokemonIndex::P1].ability = Abilities::CHLOROPHYLL;
        state_bench_5.weather.weather_type = Weather::SUN;
        state_bench_5.weather.turns_remaining = 5;

        let mut state_bench_8 = state_bench_5.clone();
        state_bench_8.weather.turns_remaining = 8;

        let mut state_bench_1 = state_bench_5.clone();
        state_bench_1.weather.turns_remaining = 1;

        let mut state_active_5 = State::default();
        state_active_5.side_one.pokemon[PokemonIndex::P0].ability = Abilities::CHLOROPHYLL;
        state_active_5.weather.weather_type = Weather::SUN;
        state_active_5.weather.turns_remaining = 5;

        let score_1 = evaluate(&state_bench_1);
        let score_5 = evaluate(&state_bench_5);
        let score_8 = evaluate(&state_bench_8);
        let score_active = evaluate(&state_active_5);

        assert!(score_1 > 0.0);
        assert!(score_5 > score_1);
        assert!(score_8 > score_5);
        assert!(score_active > score_5);
    }

    #[test]
    fn weather_eval_symmetric_penalizes_opponent_solar_power() {
        let mut state = State::default();
        state.side_two.pokemon[PokemonIndex::P1].ability = Abilities::SOLARPOWER;
        state.weather.weather_type = Weather::SUN;
        state.weather.turns_remaining = 5;
        assert!(evaluate(&state) < 0.0);
    }

    #[test]
    fn sunny_day_duration_respects_heat_rock() {
        let mut heat_rock_state = state_with_active_moves(&[Choices::SUNNYDAY]);
        heat_rock_state.side_one.pokemon[PokemonIndex::P0].item = Items::HEATROCK;
        let hr_res = generate_instructions_from_move_pair(
            &mut heat_rock_state,
            &MoveChoice::Move(PokemonMoveIndex::M0),
            &MoveChoice::None,
            false,
        );
        let mut hr_after = state_with_active_moves(&[Choices::SUNNYDAY]);
        hr_after.side_one.pokemon[PokemonIndex::P0].item = Items::HEATROCK;
        hr_after.apply_instructions(&hr_res[0].instruction_list);
        assert_eq!(hr_after.weather.weather_type, Weather::SUN);
        assert_eq!(hr_after.weather.turns_remaining, 7);

        let mut normal_state = state_with_active_moves(&[Choices::SUNNYDAY]);
        normal_state.side_one.pokemon[PokemonIndex::P0].item = Items::LEFTOVERS;
        let norm_res = generate_instructions_from_move_pair(
            &mut normal_state,
            &MoveChoice::Move(PokemonMoveIndex::M0),
            &MoveChoice::None,
            false,
        );
        let mut norm_after = state_with_active_moves(&[Choices::SUNNYDAY]);
        norm_after.side_one.pokemon[PokemonIndex::P0].item = Items::LEFTOVERS;
        norm_after.apply_instructions(&norm_res[0].instruction_list);
        assert_eq!(norm_after.weather.weather_type, Weather::SUN);
        assert_eq!(norm_after.weather.turns_remaining, 4);
    }

    #[test]
    fn weather_eval_can_be_toggled_atomically() {
        let mut state = state_with_active_moves(&[Choices::SPLASH]);
        state.side_one.pokemon[PokemonIndex::P0].ability = Abilities::CHLOROPHYLL;
        state.weather.weather_type = Weather::SUN;
        state.weather.turns_remaining = 5;

        super::set_weather_eval_enabled(true);
        let with_weather = super::evaluate_breakdown(&state);
        assert!(with_weather.weather > 0.0);

        super::set_weather_eval_enabled(false);
        let without_weather = super::evaluate_breakdown(&state);
        assert_eq!(without_weather.weather, 0.0);
        assert_eq!(without_weather.pokemon, with_weather.pokemon);
        assert_eq!(without_weather.total, with_weather.total - with_weather.weather);

        super::set_weather_eval_enabled(true);
    }

    #[test]
    fn trick_room_eval_rewards_slower_team_when_enabled() {
        let mut state = State::default();
        state.side_one.pokemon[PokemonIndex::P0].speed = 35;
        state.side_two.pokemon[PokemonIndex::P0].speed = 135;
        state.trick_room.active = true;
        state.trick_room.turns_remaining = 4;

        super::set_trick_room_eval_enabled(false);
        assert_eq!(evaluate(&state), 0.0);

        super::set_trick_room_eval_enabled(true);
        let enabled_score = evaluate(&state);
        assert!(enabled_score > 0.0);
        super::set_trick_room_eval_enabled(false);
    }
}
