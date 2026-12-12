"""Narrow, opt-in action constraints and safety checks for PDL Sun setups.

The context accepted here is deliberately derived only from an
``ObservedBattleState`` reconstruction and sampled belief worlds.  This module
never receives a Showdown request, an authoritative battle object, or an
unobserved opponent team definition.
"""

from __future__ import annotations

from collections import defaultdict
from copy import deepcopy
from typing import Any

from fp import constants
from fp.battle.helpers import normalize_name
from fp.battle.state import LastUsedMove, boost_multiplier_lookup
from fp.data import all_move_json
from fp.search.poke_engine_helpers import battle_to_poke_engine_state


POLICIES = ("none", "sun-lead-only-v1", "sun-sequence-v1", "sun-sequence-v2")
SUN_WEATHER = {constants.Weather.SUN, constants.Weather.DESOLATE_LAND}
PIVOT_MOVES = {"partingshot", "uturn", "voltswitch", "flipturn", "chillyreception", "teleport"}
PASSIVE_MOVES = {
    "recover",
    "roost",
    "wish",
    "protect",
    "stealthrock",
    "spikes",
    "toxicspikes",
    "stickyweb",
    "haze",
    "calmmind",
    "nastyplot",
    "swordsdance",
    "dragondance",
    "sunnyday",
    "willowisp",
    "spore",
    "sleeppowder",
    "encore",
    "lightscreen",
    "reflect",
    "synthesis",
    "morningsun",
    "moonlight",
    "defog",
}
CRIPPLING_STATUS_MOVES = {"thunderwave", "glare", "nuzzle", "yawn", "toxic"}
SUN_ABUSER_ABILITIES = {"solarpower", "chlorophyll"}


def _pokemon_snapshot(pokemon) -> dict[str, Any] | None:
    if pokemon is None or not getattr(pokemon, "name", ""):
        return None
    return {
        "species": normalize_name(pokemon.name),
        "alive": bool(pokemon.is_alive()),
    }


def _last_move_name(battler) -> str | None:
    last_used = getattr(battler, "last_used_move", None)
    if last_used is None or not getattr(last_used, "move", None):
        return None
    return normalize_name(last_used.move)


def capture_sun_policy_context(battle) -> dict[str, Any]:
    """Capture only public, decision-relevant primitives from ObservedBattleState."""

    own = [
        snapshot
        for snapshot in [
            _pokemon_snapshot(battle.user.active),
            *(_pokemon_snapshot(pokemon) for pokemon in battle.user.reserve),
        ]
        if snapshot is not None
    ]
    opponent = [
        snapshot
        for snapshot in [
            _pokemon_snapshot(battle.opponent.active),
            *(_pokemon_snapshot(pokemon) for pokemon in battle.opponent.reserve),
        ]
        if snapshot is not None
    ]
    last_used = getattr(battle.user, "last_used_move", None)
    opp_last_used = getattr(battle.opponent, "last_used_move", None)
    opp_pending_on_pivot = bool(
        battle.force_switch
        and last_used is not None
        and normalize_name(getattr(last_used, "move", "") or "") in constants.SWITCH_OUT_MOVES
        and (
            opp_last_used is None
            or getattr(opp_last_used, "turn", None) != getattr(last_used, "turn", None)
        )
    )
    successful_memento = getattr(battle, "pdl_successful_memento_self_faint", None)
    opp_active = getattr(battle.opponent, "active", None)
    opp_volatiles = getattr(opp_active, "volatile_statuses", None) or ()
    return {
        "teamPreview": bool(battle.team_preview),
        "forceSwitch": bool(battle.force_switch),
        "opponentPendingMoveOnPivot": opp_pending_on_pivot,
        "turn": int(battle.turn or 0),
        "weather": str(battle.weather) if battle.weather is not None else None,
        "weatherTurnsRemaining": int(getattr(battle, "weather_turns_remaining", 0) or 0),
        "ownStealthRock": bool(battle.user.side_conditions.get(constants.STEALTH_ROCK, 0)),
        "activeSpecies": (
            normalize_name(battle.user.active.name)
            if battle.user.active is not None and battle.user.active.name
            else None
        ),
        "opponentActive": _pokemon_snapshot(opp_active),
        "opponentEncored": bool(opp_active is not None and "encore" in opp_volatiles),
        "opponentLastMove": _last_move_name(battle.opponent),
        "ownPokemon": own,
        "opponentPokemon": opponent,
        "lastUsedMove": {
            "species": (
                normalize_name(last_used.pokemon_name)
                if getattr(last_used, "pokemon_name", None)
                else None
            ),
            "move": (
                normalize_name(last_used.move)
                if getattr(last_used, "move", None)
                else None
            ),
            "turn": int(getattr(last_used, "turn", 0) or 0),
        },
        "successfulMementoSelfFaint": (
            successful_memento is not None
            and normalize_name(successful_memento.pokemon_name) == "whimsicott"
            and normalize_name(successful_memento.move) == "memento"
            and int(successful_memento.turn or 0) == int(battle.turn or 0)
        ),
    }


def _alive(
    context: dict[str, Any], side: str, species: str | None = None
) -> int | bool:
    alive = [pokemon for pokemon in context[side] if pokemon["alive"]]
    if species is None:
        return len(alive)
    return any(pokemon["species"] == species for pokemon in alive)


def _is_memento(action: str) -> bool:
    return action == "memento" or action.startswith("memento-")


def _effective_speed(pkmn, *, weather_sun: bool = False) -> float:
    stats = getattr(pkmn, "stats", {}) or {}
    speed = float(stats.get(constants.SPEED, 0) or 0)
    if speed <= 0:
        return 1.0
    boosts = getattr(pkmn, "boosts", {}) or {}
    stage = max(-6, min(6, int(boosts.get(constants.SPEED, 0) or 0)))
    speed *= boost_multiplier_lookup.get(stage, 1.0)
    if getattr(pkmn, "status", None) == constants.Status.PARALYZED:
        speed *= 0.5
    item = normalize_name(getattr(pkmn, "item", "") or "")
    if item == "choicescarf":
        speed *= 1.5
    ability = normalize_name(getattr(pkmn, "ability", "") or "")
    if weather_sun and ability == "chlorophyll":
        speed *= 2.0
    volatiles = getattr(pkmn, "volatile_statuses", None) or ()
    if "protosynthesisspe" in volatiles:
        speed *= 1.5
    elif weather_sun and ability == "protosynthesis":
        highest = max(
            float(stats.get(stat_key, 0) or 0)
            for stat_key in (
                constants.ATTACK,
                constants.DEFENSE,
                constants.SPECIAL_ATTACK,
                constants.SPECIAL_DEFENSE,
                constants.SPEED,
            )
        )
        if float(stats.get(constants.SPEED, 0) or 0) >= highest:
            speed *= 1.5
    return speed


def _legal_opponent_move_names(opp_battler) -> list[str]:
    opp = getattr(opp_battler, "active", None)
    if opp is None:
        return []
    last_move = _last_move_name(opp_battler)
    volatiles = getattr(opp, "volatile_statuses", None) or ()
    moves = [
        normalize_name(m.name)
        for m in getattr(opp, "moves", [])
        if getattr(m, "name", "")
        and m.name != "none"
        and not getattr(m, "disabled", False)
        and getattr(m, "current_pp", 1) > 0
    ]
    if "encore" in volatiles and last_move and last_move in moves:
        return [last_move]
    item = normalize_name(getattr(opp, "item", "") or "")
    last_used = getattr(opp_battler, "last_used_move", None)
    if (
        item in constants.CHOICE_ITEMS
        and last_used is not None
        and normalize_name(getattr(last_used, "pokemon_name", "") or "") == normalize_name(opp.name)
        and last_move
        and last_move in moves
    ):
        return [last_move]
    return moves


def _probe_max_damage_pct(
    battle, user_probe_move: str, opp_move: str, user_first: bool, target_hp: int
) -> float:
    import poke_engine

    if target_hp <= 0:
        return 1.0
    state = battle_to_poke_engine_state(battle)
    _, opp_rolls = poke_engine.calculate_damage(state, user_probe_move, opp_move, user_first)
    if not opp_rolls:
        return 0.0
    return max(opp_rolls) / float(target_hp)


ROCK_WEAK_TYPES = {"fire", "ice", "flying", "bug"}
ROCK_RESIST_TYPES = {"fighting", "ground", "steel"}


def _sr_chip_fraction(pkmn) -> float:
    item = normalize_name(getattr(pkmn, "item", "") or "")
    if item == "heavydutyboots":
        return 0.0
    types = [normalize_name(t) for t in (getattr(pkmn, "types", None) or ()) if t]
    if not types:
        return 0.25 if normalize_name(getattr(pkmn, "name", "")) == "scovillain" else 0.125
    mult = 1.0
    for t in types:
        if t in ROCK_WEAK_TYPES:
            mult *= 2.0
        elif t in ROCK_RESIST_TYPES:
            mult *= 0.5
    return 0.125 * mult


def _has_sunny_day(pkmn) -> bool:
    return any(
        normalize_name(getattr(m, "name", "") or "") == "sunnyday"
        and not getattr(m, "disabled", False)
        and getattr(m, "current_pp", 1) > 0
        for m in getattr(pkmn, "moves", [])
    )


def _is_sun_abuser(pkmn) -> bool:
    if pkmn is None or not pkmn.is_alive() or getattr(pkmn, "max_hp", 0) <= 0:
        return False
    ability = normalize_name(getattr(pkmn, "ability", "") or "")
    if ability in SUN_ABUSER_ABILITIES:
        return True
    # Backward compat for synthetic unit tests that omit Scovillain's ability
    return not ability and normalize_name(getattr(pkmn, "name", "")) == "scovillain"


def _find_primary_sun_abuser(battler, *, own_sr: bool = False):
    active = getattr(battler, "active", None)
    candidates = [
        pkmn for pkmn in [active, *getattr(battler, "reserve", [])] if _is_sun_abuser(pkmn)
    ]
    if not candidates:
        return None
    non_setters = [p for p in candidates if not _has_sunny_day(p)]
    if non_setters:
        candidates = non_setters
    if active in candidates:
        return active

    def _effective_entry_hp(p) -> float:
        raw_hp = float(p.hp) / float(p.max_hp)
        return max(0.0, raw_hp - (_sr_chip_fraction(p) if own_sr else 0.0))

    candidates.sort(
        key=lambda p: (
            _effective_entry_hp(p) >= 0.35,
            normalize_name(getattr(p, "ability", "") or "") != "solarpower",
            _effective_entry_hp(p),
        ),
        reverse=True,
    )
    return candidates[0]


def _find_pokemon(battler, species: str):
    active = getattr(battler, "active", None)
    if active is not None and normalize_name(getattr(active, "name", "")) == species:
        return active
    for pkmn in getattr(battler, "reserve", []):
        if normalize_name(getattr(pkmn, "name", "")) == species:
            return pkmn
    return None


def _swap_user_active_for_eval(sampled_battle, target_species: str, target_hp_pct: float, turn: int):
    sim = deepcopy(sampled_battle)
    sim.force_switch = False
    sim.weather = constants.Weather.SUN
    sim.weather_turns_remaining = max(1, int(getattr(sampled_battle, "weather_turns_remaining", 5) or 5))
    if sim.user.active is not None and normalize_name(sim.user.active.name) == target_species:
        return sim
    for idx, res in enumerate(sim.user.reserve):
        if normalize_name(res.name) == target_species:
            prev_active = sim.user.active
            swapped = sim.user.reserve.pop(idx)
            if prev_active is not None:
                sim.user.reserve.append(prev_active)
            swapped.boosts = defaultdict(lambda: 0)
            swapped.volatile_statuses = []
            swapped.hp = max(1, int(round(swapped.max_hp * max(target_hp_pct, 0.01))))
            sim.user.active = swapped
            sim.user.last_used_move = LastUsedMove(swapped.name, f"switch {swapped.name}", turn)
            return sim
    return None


def _damaging_move_names(pkmn) -> list[str]:
    names = []
    for m in getattr(pkmn, "moves", []):
        mv = normalize_name(getattr(m, "name", "") or "")
        if not mv or mv == "none" or getattr(m, "disabled", False) or getattr(m, "current_pp", 1) <= 0:
            continue
        info = all_move_json.get(mv, {})
        if info.get(constants.CATEGORY) in constants.DAMAGING_CATEGORIES:
            names.append(mv)
    return names


def analyze_sun_safety(
    battle,
    sampled_battles: list[tuple[Any, float]],
) -> dict[str, Any] | None:
    """Assess safe Sun setup & Sun abuser arrival across sampled belief worlds.

    Supports any Sun team with a Chlorophyll or Solar Power abuser (e.g.
    Scovillain, Venusaur, Charizard, Leafeon, Shiftry).  Uses only the
    reconstructed public ``ObservedBattleState`` battle and sampled belief
    worlds alongside ``poke_engine.calculate_damage``.  Never inspects hidden
    opponent ground truth.
    """
    if (
        getattr(battle, "team_preview", False)
        or not sampled_battles
        or getattr(battle.user, "active", None) is None
        or getattr(battle.opponent, "active", None) is None
    ):
        return None

    own_sr = bool(battle.user.side_conditions.get(constants.STEALTH_ROCK, 0))
    abuser = _find_primary_sun_abuser(battle.user, own_sr=own_sr)
    if abuser is None:
        return {"abuser_alive": False, "scovillain_alive": False}

    abuser_species = normalize_name(getattr(abuser, "name", ""))
    active = battle.user.active
    abuser_is_active = normalize_name(getattr(active, "name", "")) == abuser_species
    abuser_hp_pct = float(abuser.hp) / float(abuser.max_hp)
    sr_chip = _sr_chip_fraction(abuser) if (not abuser_is_active and own_sr) else 0.0
    abuser_after_sr_hp_pct = max(0.0, abuser_hp_pct - sr_chip)

    sun_active = battle.weather in SUN_WEATHER
    active_moves = {
        normalize_name(m.name)
        for m in getattr(active, "moves", [])
        if getattr(m, "name", "") and not getattr(m, "disabled", False) and getattr(m, "current_pp", 1) > 0
    }
    has_sunny_day = "sunnyday" in active_moves
    has_pivot = bool(active_moves & PIVOT_MOVES)
    abuser_dmg_moves = _damaging_move_names(abuser)
    abuser_probe_attack = abuser_dmg_moves[0] if abuser_dmg_moves else "flamethrower"
    active_dmg_moves = _damaging_move_names(active)
    active_probe_move = "sunnyday" if has_sunny_day else (active_dmg_moves[0] if active_dmg_moves else "switch")

    opp_last_move = _last_move_name(battle.opponent)
    opp_encored = bool(
        "encore" in (getattr(battle.opponent.active, "volatile_statuses", None) or ())
    )
    opp_locked_passive = bool(opp_encored and opp_last_move in PASSIVE_MOVES)

    abuser_outspeeds_all = True
    opp_max_dmg_to_abuser = 0.0
    opp_max_priority_dmg_to_abuser = 0.0
    opp_can_cripple_status = False
    setter_gets_sun_all = has_sunny_day
    setter_facing_lethal_any = False
    active_outspeeds_opp_all = True
    active_facing_lethal_any = False
    opp_active_sun_abuser = False
    opp_healthy_sun_abusers = False
    abuser_ohkos_opp_all = abuser_is_active and bool(abuser_dmg_moves)

    turn = int(getattr(battle, "turn", 0) or 0)

    try:
        import poke_engine

        for sampled_battle, _weight in sampled_battles:
            opp_active = getattr(sampled_battle.opponent, "active", None)
            if opp_active is None or not opp_active.is_alive():
                continue

            for opp_pkmn in [opp_active, *getattr(sampled_battle.opponent, "reserve", [])]:
                if (
                    opp_pkmn is not None
                    and opp_pkmn.is_alive()
                    and getattr(opp_pkmn, "max_hp", 0) > 0
                    and normalize_name(getattr(opp_pkmn, "ability", "") or "") in SUN_ABUSER_ABILITIES
                    and (opp_pkmn.hp / opp_pkmn.max_hp) > 0.50
                ):
                    opp_healthy_sun_abusers = True
                    if opp_pkmn is opp_active:
                        opp_active_sun_abuser = True

            opp_speed_sun = _effective_speed(opp_active, weather_sun=True)
            opp_speed_cur = _effective_speed(opp_active, weather_sun=sun_active)

            # Build Sun-switched state for Sun abuser safety and speed checks
            sim_abuser = _swap_user_active_for_eval(
                sampled_battle, abuser_species, abuser_after_sr_hp_pct, turn
            )
            if sim_abuser is not None:
                abuser_sim = sim_abuser.user.active
                abuser_speed_sun = _effective_speed(abuser_sim, weather_sun=True)
                if not (abuser_speed_sun > opp_speed_sun):
                    abuser_outspeeds_all = False

                opp_moves = _legal_opponent_move_names(sampled_battle.opponent)
                for mv in opp_moves:
                    info = all_move_json.get(mv, {})
                    if info.get(constants.CATEGORY) == constants.MoveCategory.STATUS:
                        if mv in CRIPPLING_STATUS_MOVES:
                            opp_can_cripple_status = True
                        continue
                    prio = int(info.get(constants.PRIORITY, 0) or 0)
                    # Check switch-in damage when Sun abuser comes in via switch or pivot
                    try:
                        switch_dmg = _probe_max_damage_pct(
                            sim_abuser, "switch", mv, True, abuser_sim.max_hp
                        )
                        opp_max_dmg_to_abuser = max(opp_max_dmg_to_abuser, switch_dmg)
                        if prio > 0 or not (abuser_speed_sun > opp_speed_sun):
                            hit_dmg = _probe_max_damage_pct(
                                sim_abuser,
                                abuser_probe_attack,
                                mv,
                                False,
                                abuser_sim.max_hp,
                            )
                            opp_max_dmg_to_abuser = max(opp_max_dmg_to_abuser, hit_dmg)
                            if prio > 0:
                                opp_max_priority_dmg_to_abuser = max(
                                    opp_max_priority_dmg_to_abuser, hit_dmg
                                )
                    except Exception:
                        pass

                if abuser_is_active and abuser_ohkos_opp_all and opp_active.hp > 0:
                    ohko_found = False
                    state_sun = battle_to_poke_engine_state(sim_abuser)
                    opp_probe = opp_moves[0] if opp_moves else "switch"
                    for my_mv in abuser_dmg_moves:
                        try:
                            my_rolls, _ = poke_engine.calculate_damage(
                                state_sun, my_mv, opp_probe, abuser_speed_sun > opp_speed_sun
                            )
                            if my_rolls and min(my_rolls) >= opp_active.hp:
                                ohko_found = True
                                break
                        except Exception:
                            pass
                    if not ohko_found:
                        abuser_ohkos_opp_all = False

            # Active setter / pivot safety checks
            if not getattr(battle, "force_switch", False) and active.is_alive() and active.max_hp > 0:
                user_speed_cur = _effective_speed(active, weather_sun=sun_active)
                user_outspeeds_cur = user_speed_cur > opp_speed_cur
                if not user_outspeeds_cur:
                    active_outspeeds_opp_all = False

                opp_moves = _legal_opponent_move_names(sampled_battle.opponent)
                max_active_dmg = 0.0
                for mv in opp_moves:
                    info = all_move_json.get(mv, {})
                    if info.get(constants.CATEGORY) == constants.MoveCategory.STATUS:
                        continue
                    prio = int(info.get(constants.PRIORITY, 0) or 0)
                    user_first = user_outspeeds_cur and prio <= 0
                    try:
                        dmg_pct = _probe_max_damage_pct(
                            sampled_battle, active_probe_move, mv, user_first, active.max_hp
                        )
                        max_active_dmg = max(max_active_dmg, dmg_pct)
                    except Exception:
                        pass

                active_hp_pct = float(active.hp) / float(active.max_hp)
                is_lethal = max_active_dmg >= active_hp_pct
                if is_lethal:
                    active_facing_lethal_any = True
                    if has_sunny_day:
                        setter_facing_lethal_any = True
                is_prankster_sun = (
                    normalize_name(getattr(active, "ability", "") or "") == "prankster"
                )
                if has_sunny_day and not (
                    is_prankster_sun or user_outspeeds_cur or not is_lethal
                ):
                    setter_gets_sun_all = False
    except Exception:
        return None

    active_hp_pct = float(active.hp) / float(active.max_hp) if active.max_hp > 0 else 0.0
    spa_boost = int((getattr(abuser, "boosts", {}) or {}).get(constants.SPECIAL_ATTACK, 0) or 0)
    result: dict[str, Any] = {
        "abuser_species": abuser_species,
        "abuser_alive": True,
        "abuser_hp_pct": round(abuser_hp_pct, 4),
        "abuser_after_sr_hp_pct": round(abuser_after_sr_hp_pct, 4),
        "abuser_spa_boost": spa_boost,
        "abuser_outspeeds_opp_in_sun": abuser_outspeeds_all,
        "opp_max_dmg_to_abuser_pct": round(opp_max_dmg_to_abuser, 4),
        "opp_max_priority_dmg_to_abuser_pct": round(opp_max_priority_dmg_to_abuser, 4),
        "opp_locked_passive": opp_locked_passive,
        "opp_can_status_cripple_abuser": opp_can_cripple_status,
        "setter_gets_sunny_day_off": setter_gets_sun_all,
        "setter_facing_lethal": setter_facing_lethal_any,
        "setter_hp_pct": round(active_hp_pct, 4),
        "setter_has_pivot_or_encore": bool(active_moves & (PIVOT_MOVES | {"encore"})),
        "active_slow_pivot_safe": bool(has_pivot and not active_outspeeds_opp_all and not active_facing_lethal_any),
        "active_survives_or_first": bool(active_outspeeds_opp_all or not active_facing_lethal_any),
        "opp_active_is_sun_abuser": opp_active_sun_abuser,
        "opp_healthy_sun_abusers": opp_healthy_sun_abusers,
        "abuser_guaranteed_ohkos_opp": abuser_ohkos_opp_all,
        "opp_last_move_passive": bool(opp_last_move in PASSIVE_MOVES),
    }
    if abuser_species == "scovillain":
        result.update(
            {
                "scovillain_alive": True,
                "scovillain_hp_pct": result["abuser_hp_pct"],
                "scovillain_after_sr_hp_pct": result["abuser_after_sr_hp_pct"],
                "scovillain_spa_boost": spa_boost,
                "scovillain_outspeeds_opp_in_sun": abuser_outspeeds_all,
                "opp_max_dmg_to_scovillain_pct": result["opp_max_dmg_to_abuser_pct"],
                "opp_max_priority_dmg_to_scovillain_pct": result["opp_max_priority_dmg_to_abuser_pct"],
                "opp_can_status_cripple_scovillain": opp_can_cripple_status,
                "scovillain_guaranteed_ohkos_opp": abuser_ohkos_opp_all,
            }
        )
    return result


def _apply_sun_v2(
    context: dict[str, Any],
    eligible: dict[str, float],
    safety: dict[str, Any] | None,
) -> list[dict[str, Any]]:
    multipliers: list[dict[str, Any]] = []
    if context["teamPreview"] or not safety:
        return multipliers
    abuser_alive = bool(safety.get("abuser_alive", safety.get("scovillain_alive", False)))
    if not abuser_alive:
        return multipliers

    abuser_species = normalize_name(str(safety.get("abuser_species") or "scovillain"))
    switch_abuser = f"switch {abuser_species}"
    sun_active = context["weather"] in {str(weather) for weather in SUN_WEATHER}
    turns_left = int(context.get("weatherTurnsRemaining", 0) or 0)
    force_switch = bool(context["forceSwitch"])
    active_species = context["activeSpecies"]
    abuser_after_sr = float(safety.get("abuser_after_sr_hp_pct", safety.get("scovillain_after_sr_hp_pct", 0.0)))
    abuser_hp = float(safety.get("abuser_hp_pct", safety.get("scovillain_hp_pct", 0.0)))
    outspeeds = bool(safety.get("abuser_outspeeds_opp_in_sun", safety.get("scovillain_outspeeds_opp_in_sun", False)))
    max_dmg = float(safety.get("opp_max_dmg_to_abuser_pct", safety.get("opp_max_dmg_to_scovillain_pct", 1.0)))
    max_prio = float(safety.get("opp_max_priority_dmg_to_abuser_pct", safety.get("opp_max_priority_dmg_to_scovillain_pct", 0.0)))
    locked_passive = bool(safety["opp_locked_passive"])
    cripple_status = bool(safety.get("opp_can_status_cripple_abuser", safety.get("opp_can_status_cripple_scovillain", False)))

    def _boost(action: str, mult: float, reason: str, *, floor: float | None = None) -> None:
        if action not in eligible:
            return
        before = eligible[action]
        base = max(before, floor) if floor is not None else before
        after = base * mult
        eligible[action] = after
        multipliers.append(
            {"action": action, "before": round(before, 6), "after": round(after, 6), "reason": reason}
        )

    # Rule 1: Free Safe Force-Switch vs. Fast-Pivot Force-Switch
    if force_switch:
        if context.get("opponentPendingMoveOnPivot"):
            if switch_abuser in eligible:
                safe_fast_pivot_entry = (
                    sun_active
                    and (turns_left >= 3 or turns_left < 0)
                    and abuser_after_sr >= 0.50
                    and outspeeds
                    and (
                        locked_passive
                        or (max_dmg <= 0.25 * abuser_after_sr and not cripple_status)
                    )
                )
                if safe_fast_pivot_entry:
                    _boost(switch_abuser, 1.8, "safe_fast_pivot_force_switch")
                elif max_dmg >= 0.45 * max(abuser_after_sr, 0.01) and len(eligible) > 1:
                    _boost(switch_abuser, 0.25, "dampen_unsafe_fast_pivot_switch")
        elif (
            sun_active
            and (turns_left >= 2 or turns_left < 0)
            and switch_abuser in eligible
            and abuser_after_sr >= 0.35
            and outspeeds
            and max_prio < abuser_after_sr * 0.75
        ):
            _boost(switch_abuser, 2.5, "safe_force_switch_in_sun", floor=0.15)
        return multipliers

    # Rule 2: Safe Pivot Handoff in Sun
    if sun_active and (turns_left >= 3 or turns_left < 0) and abuser_after_sr >= 0.50 and outspeeds:
        if "partingshot" in eligible and safety.get("active_survives_or_first"):
            _boost("partingshot", 2.2, "safe_parting_shot_handoff")
        elif safety.get("active_slow_pivot_safe"):
            for pivot in ("uturn", "voltswitch", "flipturn", "chillyreception", "teleport"):
                if pivot in eligible:
                    _boost(pivot, 2.2, "safe_slow_pivot_handoff")
        elif max_dmg <= 0.25 * abuser_after_sr:
            for pivot in ("uturn", "voltswitch", "flipturn"):
                if pivot in eligible:
                    _boost(pivot, 1.8, "safe_fast_pivot_handoff")

        if "encore" in eligible and safety.get("opp_last_move_passive"):
            _boost("encore", 1.6, "encore_passive_setup_window")

    # Rule 3: Strict Hard-Switch Safety Gate (never blindly switch Sun abuser into heavy damage)
    if switch_abuser in eligible:
        safe_hard_switch = (
            sun_active
            and (turns_left >= 3 or turns_left < 0)
            and abuser_after_sr >= 0.50
            and outspeeds
            and (
                locked_passive
                or (max_dmg <= 0.25 * abuser_after_sr and not cripple_status)
            )
        )
        if safe_hard_switch:
            _boost(switch_abuser, 1.8, "verified_safe_hard_switch")
        elif max_dmg >= 0.45 * max(abuser_after_sr, 0.01) and len(eligible) > 1:
            _boost(switch_abuser, 0.25, "dampen_unsafe_hard_switch")

    # Rule 4: Sac-for-Sun & Healthy Proactive Sunny Day
    if not sun_active and "sunnyday" in eligible and abuser_after_sr >= 0.50:
        opp_abuser_ahead = bool(safety.get("opp_active_is_sun_abuser")) and not outspeeds
        if safety.get("setter_gets_sunny_day_off") and not opp_abuser_ahead:
            if safety.get("setter_facing_lethal"):
                _boost("sunnyday", 4.0, "sac_for_sun_free_entry", floor=0.15)
            elif safety.get("setter_hp_pct", 0.0) >= 0.50 and not safety.get("opp_active_is_sun_abuser"):
                if (not safety.get("opp_healthy_sun_abusers")) or safety.get("setter_has_pivot_or_encore"):
                    _boost("sunnyday", 1.75, "healthy_proactive_sun")

    # Rule 5: Safe Growth vs Direct Attack when Sun abuser is active under Sun
    if (
        active_species == abuser_species
        and sun_active
        and (turns_left >= 2 or turns_left < 0)
        and outspeeds
        and "growth" in eligible
    ):
        spa_boost = int(safety.get("abuser_spa_boost", safety.get("scovillain_spa_boost", 0)) or 0)
        guaranteed_ohko = bool(safety.get("abuser_guaranteed_ohkos_opp", safety.get("scovillain_guaranteed_ohkos_opp", False)))
        if (
            spa_boost < 2
            and not guaranteed_ohko
            and (locked_passive or (max_dmg <= 0.40 * abuser_hp and not cripple_status))
        ):
            _boost("growth", 1.6, "safe_sun_growth_setup")
        elif max_dmg >= 0.85 * max(abuser_hp, 0.01) and len(eligible) > 1:
            _boost("growth", 0.4, "dampen_unsafe_growth")

    return multipliers


def apply_sun_policy(
    policy: str,
    context: dict[str, Any],
    policy_support: dict[str, float],
    safety: dict[str, Any] | None = None,
) -> tuple[dict[str, float], dict[str, Any] | None]:
    """Constrain or adjust aggregate root actions and return auditable evidence."""

    if policy == "none":
        return dict(policy_support), None
    if policy not in POLICIES:
        raise ValueError(f"Unsupported PDL Sun policy {policy!r}")
    if not policy_support:
        raise ValueError("PDL Sun policy received no mechanically legal root actions")

    original = dict(policy_support)
    eligible = dict(original)
    excluded: list[str] = []
    forced_action = None
    multipliers_applied: list[dict[str, Any]] = []

    scovillain_alive = bool(_alive(context, "ownPokemon", "scovillain"))
    sun_active = context["weather"] in {str(weather) for weather in SUN_WEATHER}
    own_alive = int(_alive(context, "ownPokemon"))
    opponent_alive = int(_alive(context, "opponentPokemon"))
    late_sun_window = context["turn"] >= 11 or own_alive <= 4 or opponent_alive <= 4
    active_whimsicott = context["activeSpecies"] == "whimsicott"
    successful_memento = context["successfulMementoSelfFaint"]
    whimsicott_fainted = any(
        pokemon["species"] == "whimsicott" and not pokemon["alive"]
        for pokemon in context["ownPokemon"]
    )

    if policy == "sun-sequence-v2":
        multipliers_applied = _apply_sun_v2(context, eligible, safety)
        if multipliers_applied:
            total = sum(eligible.values())
            if total > 0:
                for act in list(eligible):
                    eligible[act] = eligible[act] / total
    else:
        if context["teamPreview"]:
            excluded = [action for action in eligible if action == "switch drednaw"]
            for action in excluded:
                eligible.pop(action)

        if policy == "sun-sequence-v1" and not context["teamPreview"]:
            if active_whimsicott and scovillain_alive and not sun_active:
                memento_actions = [action for action in eligible if _is_memento(action)]
                excluded.extend(memento_actions)
                for action in memento_actions:
                    eligible.pop(action)
                if late_sun_window and "sunnyday" in original:
                    forced_action = "sunnyday"

            if (
                context["forceSwitch"]
                and active_whimsicott
                and whimsicott_fainted
                and successful_memento
                and sun_active
                and scovillain_alive
            ):
                forced_action = "switch scovillain"

        if forced_action is not None:
            if forced_action not in original:
                raise ValueError(
                    f"PDL Sun policy forced {forced_action}, but it is not mechanically legal"
                )
            eligible = {forced_action: original[forced_action]}

    if not eligible:
        raise ValueError("PDL Sun policy removed every mechanically legal action")

    evidence = {
        "policy": policy,
        "predicates": {
            "teamPreview": context["teamPreview"],
            "forceSwitch": context["forceSwitch"],
            "turn": context["turn"],
            "activeSpecies": context["activeSpecies"],
            "scovillainAlive": scovillain_alive,
            "sunActive": sun_active,
            "ownAlive": own_alive,
            "opponentAlive": opponent_alive,
            "lateSunWindow": late_sun_window,
            "whimsicottFainted": whimsicott_fainted,
            "successfulMementoSelfFaintThisTurn": successful_memento,
        },
        "originalMechanicallyLegalSupport": original,
        "eligibleActions": sorted(eligible),
        "excludedActions": sorted(set(excluded)),
        "forcedAction": forced_action,
    }
    if policy == "sun-sequence-v2":
        evidence["safety"] = safety
        evidence["multipliersApplied"] = multipliers_applied
    return eligible, evidence
