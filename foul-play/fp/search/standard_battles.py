import logging
import random
from copy import deepcopy, copy

from fp import constants
from fp.data import pokedex
from fp.search.helpers import populate_pkmn_from_set
from fp.battle.helpers import normalize_name
from fp.battle.state import Pokemon, Battle
from fp.generations import current_generation_mechanics
from fp.data.sets import (
    PokemonMoveset,
    PokemonSet,
    PredictedPokemonSet,
    RAW_COUNT,
    TEAMMATES,
)

logger = logging.getLogger(__name__)


def adjust_probabilities_for_sampling(move_rates, num_moves=4):
    adjusted_rates = []

    for move, rate in move_rates:
        rate = min(1.0, max(0.0, rate))
        # Compute the adjusted rate for sampling
        adjusted_rate = 1 - (1 - rate) ** (1 / num_moves)
        adjusted_rates.append((move, adjusted_rate))

    return adjusted_rates


def get_filtered_smogon_sets(
    pkmn: Pokemon, remaining_sets: list[PokemonSet]
) -> list[PokemonSet]:
    filtered_sets = []
    for pkmn_set in remaining_sets:
        if PredictedPokemonSet(
            pkmn_set=pkmn_set,
            pkmn_moveset=PokemonMoveset(moves=tuple(m.name for m in pkmn.moves)),
        ).set_makes_logical_sense():
            filtered_sets.append(pkmn_set)

    # emptying smogon sets at this point would lead to no set being guessed
    # If no sets make logical sense warn because something is probably wrong, and return everything
    if not filtered_sets:
        from fp.config import FoulPlayConfig
        if FoulPlayConfig.belief_zero_policy == "fail":
            print(f"PDL_BELIEF_CONTRADICTION {{\"species\": \"{pkmn.name}\"}}", flush=True)
            import sys
            sys.exit(2)
        logger.info(
            f"Would filter out all sets for {pkmn.name}, returning all sets instead"
        )
        for s in remaining_sets:
            logger.debug(f"{s=}")
        filtered_sets = copy(remaining_sets)

    return filtered_sets


def sample_pokemon_moveset_with_known_pkmn_set(
    pkmn: Pokemon, pkmn_set: PokemonSet, mode, rng=None
):
    rng = random if rng is None else rng
    pkmn_known_moves = [m.name for m in pkmn.moves]
    num_known_moves = len(pkmn_known_moves)
    if num_known_moves >= 4:
        return pkmn_known_moves

    # 1: Use TeamDatasets' movesets to sample a moveset, if possible
    remaining_team_movesets = []
    for pkmn_moveset in mode.team_datasets.get_all_possible_move_combinations(
        pkmn, pkmn_set
    ):
        if not PredictedPokemonSet(
            pkmn_set=pkmn_set,
            pkmn_moveset=pkmn_moveset,
        ).set_makes_logical_sense():
            continue
        num_pkmn_moves = len(pkmn_moveset)

        # movesets with more moves known are more likely to be sampled
        if num_pkmn_moves == 2:
            count = pkmn_moveset.count
        elif num_pkmn_moves == 3:
            count = pkmn_moveset.count * 2
        else:
            count = pkmn_moveset.count * 3
        remaining_team_movesets.append((pkmn_moveset, count))

    if remaining_team_movesets:
        sampled_moveset, count = rng.choices(
            remaining_team_movesets, weights=[m[1] for m in remaining_team_movesets]
        )[0]
        for mv in sampled_moveset:
            if mv not in pkmn_known_moves:
                pkmn_known_moves.append(mv)

    # If a full moveset was acquired from #1, we don't need to sample smogon moves
    if len(pkmn_known_moves) >= 4:
        return pkmn_known_moves

    # 2: Use SmogonSets to sample a moveset
    smogon_moves = [
        m
        for m in mode.smogon_sets.move_usage_rates(pkmn)
        if m[0] not in pkmn_known_moves
    ]
    moves_adjusted_probabilities = adjust_probabilities_for_sampling(
        smogon_moves, 4 - num_known_moves
    )
    index = 0
    while True:
        if len(pkmn_known_moves) >= 4 or not moves_adjusted_probabilities:
            break
        index = index % len(moves_adjusted_probabilities)
        mv, chance = moves_adjusted_probabilities[index]
        if rng.random() < chance:
            pkmn_known_moves.append(mv)
            if not PredictedPokemonSet(
                pkmn_set=pkmn_set,
                pkmn_moveset=PokemonMoveset(moves=pkmn_known_moves),
            ).set_makes_logical_sense():
                pkmn_known_moves.pop()

            moves_adjusted_probabilities.pop(index)
        else:
            index += 1  # index is only incremented if the move is not added

    return pkmn_known_moves


def set_most_likely_hidden_power(pkmn: Pokemon, mode):
    # hidden power type isn't revealed so if the pokemon used hiddenpower it should
    # be replaced by the most likely hiddenpower that is still possible
    if pkmn.get_move(constants.HIDDEN_POWER) is not None:
        hidden_power_possibilities = [
            f"{constants.HIDDEN_POWER}{p}{current_generation_mechanics().hidden_power_base_damage_string}"
            for p in pkmn.hidden_power_possibilities
        ]
        for mv, _count in mode.smogon_sets.move_usage_rates(pkmn):
            if mv in hidden_power_possibilities:
                pkmn.remove_move("hiddenpower")
                pkmn.add_move(mv)
                break


def pokemon_guaranteed_move(pkmn: Pokemon):
    if pkmn.name in pokedex and pokedex[pkmn.name].get("requiredMove"):
        required_move = normalize_name(pokedex[pkmn.name]["requiredMove"])
        if len(pkmn.moves) < 4 and pkmn.get_move(required_move) is None:
            logger.info(
                f"Adding guaranteed move {required_move} to {pkmn.name}'s moveset"
            )
            pkmn.add_move(required_move)


def sample_pokemon(pkmn: Pokemon, mode, rng=None):
    rng = random if rng is None else rng
    if not pkmn.mega_name:
        _sample_pokemon(pkmn, mode, rng)
        return

    # the ability of a mega pokemon that has not yet mega-evolved
    # needs to be sampled from its non-mega version
    # just choose randomly because this mostly doesn't matter
    pokedex_info = pokedex[pkmn.name]
    ability = rng.choice(list(pokedex_info[constants.ABILITIES].values()))
    if pkmn.ability is None:
        pkmn.ability = normalize_name(ability)
    _sample_pokemon(pkmn, mode, rng)


def _sample_pokemon(pkmn: Pokemon, mode, rng=None):
    rng = random if rng is None else rng
    pokemon_guaranteed_move(pkmn)
    set_most_likely_hidden_power(pkmn, mode)

    def _pick_weighted(items, *, attr_path=False):
        if uses_weighted:
            weights = [
                max(0.0, float(c.pkmn_set.count if attr_path else c.count))
                for c in items
            ]
            if sum(weights) > 0:
                return deepcopy(rng.choices(items, weights=weights)[0])
        return deepcopy(rng.choice(items))

    # 1: TeamDatasets is not emptied and `get_all_remaining_sets` returned at least one set
    # Generic TeamDatasets counts are not indicative of an actual distribution.
    # PDL belief datasets explicitly opt into weighted candidate sampling.
    # Skip this step an amount of the time to get some variety
    # if at least 1 move is known
    remaining_team_sets = mode.team_datasets.get_all_remaining_sets(pkmn)
    uses_weighted = getattr(mode.team_datasets, "uses_weighted_set_counts", False)
    if remaining_team_sets and (uses_weighted or not pkmn.moves or rng.random() < 0.75):
        sampled_set = _pick_weighted(remaining_team_sets, attr_path=True)
        populate_pkmn_from_set(pkmn, sampled_set, source="teamdatasets-full")
        return

    # 2: TeamDatasets has at least 1 set in it that hasn't been invalidated,
    # but `get_all_remaining_sets` returned no sets because the accompanying movesets are invalid
    # In this case, we sample the set from TeamDatasets, where "set" means the ability/item/natures/evs
    # The moveset is then sampled separately
    remaining_team_sets = [
        s
        for s in mode.team_datasets.get_pkmn_sets_from_pkmn_name(pkmn)
        if s.pkmn_set.set_makes_sense(pkmn) and s.set_makes_logical_sense()
    ]
    if remaining_team_sets:
        sampled_set = _pick_weighted(remaining_team_sets, attr_path=True).pkmn_set
        moves = sample_pokemon_moveset_with_known_pkmn_set(pkmn, sampled_set, mode, rng)
        sampled_set = PredictedPokemonSet(
            pkmn_set=sampled_set,
            pkmn_moveset=PokemonMoveset(moves=moves),
        )
        populate_pkmn_from_set(pkmn, sampled_set, source="teamdatasets-partial")
        return

    # 3: Try to sample from SmogonSets including moves
    # Sample a SmogonSet and then repeat the same process as in 2 to get a moveset
    remaining_smogon_sets = mode.smogon_sets.get_all_remaining_trait_combinations(pkmn)
    remaining_smogon_sets = get_filtered_smogon_sets(pkmn, remaining_smogon_sets)
    if remaining_smogon_sets:
        sampled_smogon_set = deepcopy(
            rng.choices(
                remaining_smogon_sets,
                weights=[s.count for s in remaining_smogon_sets],
            )[0]
        )
        moves = sample_pokemon_moveset_with_known_pkmn_set(
            pkmn, sampled_smogon_set, mode, rng
        )
        sampled_set = PredictedPokemonSet(
            pkmn_set=sampled_smogon_set,
            pkmn_moveset=PokemonMoveset(moves=moves),
        )
        populate_pkmn_from_set(pkmn, sampled_set, source="smogonsets")
        return

    # 4: Staged relaxation fallback before ever leaving an opponent mon with 0 moves
    all_team_sets = mode.team_datasets.get_pkmn_sets_from_pkmn_name(pkmn)
    if all_team_sets:
        for kw, src in (
            ({"speed_check": False, "tera_check": False}, "teamdatasets-relaxed-speed"),
            (
                {"match_ability": False, "match_item": False, "speed_check": False, "tera_check": False},
                "teamdatasets-relaxed-traits",
            ),
        ):
            relaxed_full = [s for s in all_team_sets if s.full_set_pkmn_can_have_set(pkmn, **kw)]
            if relaxed_full:
                sampled_set = _pick_weighted(relaxed_full, attr_path=True)
                populate_pkmn_from_set(pkmn, sampled_set, source=src)
                return

        relaxed_partial = [
            s for s in all_team_sets
            if s.pkmn_set.set_makes_sense(pkmn, speed_check=False, match_tera=False)
        ] or list(all_team_sets)
        base_cand = _pick_weighted(relaxed_partial, attr_path=True)
        obs_moves = [m.name for m in pkmn.moves]
        merged_moves = tuple((obs_moves + [m for m in base_cand.pkmn_moveset.moves if m not in obs_moves])[:4])
        populate_pkmn_from_set(
            pkmn,
            PredictedPokemonSet(pkmn_set=base_cand.pkmn_set, pkmn_moveset=PokemonMoveset(moves=merged_moves)),
            source="teamdatasets-relaxed-merged",
        )
        return

    all_smogon = mode.smogon_sets.get_pkmn_sets_from_pkmn_name(pkmn)
    if all_smogon:
        sampled_smogon = _pick_weighted(all_smogon)
        moves = sample_pokemon_moveset_with_known_pkmn_set(pkmn, sampled_smogon, mode, rng)
        obs_moves = [m.name for m in pkmn.moves]
        merged_moves = tuple((obs_moves + [m for m in moves if m not in obs_moves])[:4])
        populate_pkmn_from_set(
            pkmn,
            PredictedPokemonSet(pkmn_set=sampled_smogon, pkmn_moveset=PokemonMoveset(moves=merged_moves)),
            source="smogonsets-relaxed",
        )
        return

    logger.warning(f"Could not sample {pkmn.name}")


def predict_team_likelihood(revealed_pokemon, all_pkmn_counts):
    revealed_set = set(revealed_pokemon)
    likelihoods = {}

    for pkmn in all_pkmn_counts.keys():
        if pkmn in revealed_set:
            continue

        joint_probs = []
        for revealed in revealed_set:
            try:
                co_count = all_pkmn_counts[revealed][TEAMMATES][pkmn]
            except KeyError:
                co_count = 0

            prob = co_count / all_pkmn_counts[revealed][RAW_COUNT]
            joint_probs.append(prob)

        likelihoods[pkmn] = sum(joint_probs) / len(joint_probs)

    sorted_likelihoods = dict(
        sorted(likelihoods.items(), key=lambda x: x[1], reverse=True)
    )

    return sorted_likelihoods


def sample_standardbattle_pokemon(existing_pokemon: list[Pokemon], mode, rng=None) -> Pokemon:
    rng = random if rng is None else rng
    existing_pokemon_names = {pkmn.name for pkmn in existing_pokemon}
    selected_pkmn_name = ""
    ok = False
    while not ok:
        ok = True
        sample_weights = predict_team_likelihood(
            existing_pokemon_names,
            mode.smogon_sets.all_pkmn_counts,
        )
        keys = list(sample_weights.keys())[:50]
        values = list(sample_weights.values())[:50]
        selected_pkmn_name = rng.choices(keys, weights=values)[0]
        if selected_pkmn_name in existing_pokemon_names:
            ok = False

    pkmn = Pokemon(selected_pkmn_name, 100)
    sample_pokemon(pkmn, mode, rng)
    return pkmn


# take a Battle and fill in the unrevealed pkmn for the opponent
def populate_standardbattle_unrevealed_pkmn(battle: Battle, rng=None):
    rng = random if rng is None else rng
    num_revealed_pkmn = 0
    existing_pkmn = []
    for pkmn in battle.opponent.reserve:
        existing_pkmn.append(pkmn)
        num_revealed_pkmn += 1
    if battle.opponent.active is not None:
        existing_pkmn.append(battle.opponent.active)
        num_revealed_pkmn += 1

    if num_revealed_pkmn == 6:
        return

    logger.info("Sampling {} unrevealed pokemon".format(6 - num_revealed_pkmn))
    while num_revealed_pkmn < 6:
        pkmn = sample_standardbattle_pokemon(existing_pkmn, battle.mode)
        existing_pkmn.append(pkmn)
        battle.opponent.reserve.append(pkmn)
        num_revealed_pkmn += 1


def prepare_battles(battle: Battle, num_battles: int, rng=None) -> list[(Battle, float)]:
    rng = random if rng is None else rng
    sampled_battles = []
    seen_combinations = set()

    max_attempts = num_battles * 10
    attempts = 0

    while len(sampled_battles) < num_battles and attempts < max_attempts:
        attempts += 1
        battle_copy = deepcopy(battle)
        if battle_copy.mega_evolve_possible() and not battle_copy.format_spec.pdl_s4:
            battle.mode.sample_mega_evolution(
                battle_copy,
                len(sampled_battles),
                battle.mode.smogon_sets,
            )

        sample_pokemon(battle_copy.opponent.active, battle.mode, rng)
        for pkmn in filter(lambda x: x.is_alive(), battle_copy.opponent.reserve):
            sample_pokemon(pkmn, battle.mode, rng)

        if not battle.gen.has_team_preview:
            populate_standardbattle_unrevealed_pkmn(battle_copy, rng)
        battle_copy.opponent.lock_moves()

        # Build a hashable representation of the opponent's sets
        pkmn_list = [battle_copy.opponent.active] + battle_copy.opponent.reserve
        pkmn_list = [p for p in pkmn_list if p is not None]
        combo_sig = []
        for p in pkmn_list:
            sig = f"{p.name}|{p.ability}|{p.item}|{p.nature}|{','.join(str(x) for x in p.evs)}|{','.join(m.name for m in p.moves)}|{p.tera_type}"
            combo_sig.append(sig)
        combo_sig = tuple(sorted(combo_sig))

        if combo_sig not in seen_combinations or attempts == max_attempts:
            seen_combinations.add(combo_sig)
            sampled_battles.append((battle_copy, 1 / num_battles))

    # A small candidate universe can contain fewer distinct complete hypotheses than
    # requested worlds. Preserve the requested search allocation by deterministically
    # reusing legal sampled worlds rather than silently searching fewer worlds.
    if sampled_battles and len(sampled_battles) < num_battles:
        cursor = 0
        while len(sampled_battles) < num_battles:
            sampled_battles.append((deepcopy(sampled_battles[cursor % len(sampled_battles)][0]), 1 / num_battles))
            cursor += 1
    return sampled_battles
