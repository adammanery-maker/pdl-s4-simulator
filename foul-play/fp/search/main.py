import atexit
import concurrent.futures
import logging
import json
import math
import urllib.request
from hashlib import sha256
from concurrent.futures import ProcessPoolExecutor
from copy import deepcopy

from fp import constants
from fp.battle.helpers import calculate_stats
from fp.battle.state import Battle, Move
from fp.config import FoulPlayConfig

from poke_engine import (
    State as PokeEngineState,
    monte_carlo_tree_search,
    monte_carlo_tree_search_seeded,
    MctsResult,
    MctsSideResult,
    iterative_deepening_expectiminimax,
    IterativeDeepeningResult,
    evaluate_state_breakdown,
    evaluator_metadata,
    set_trick_room_eval_enabled,
    set_weather_eval_enabled,
)

from fp.search.poke_engine_helpers import battle_to_poke_engine_state
from fp.runtime_contract import engine_fingerprint, evaluator_fingerprint

logger = logging.getLogger(__name__)

_DEFAULT_PROCESS_POOL = ProcessPoolExecutor
_SEARCH_POOLS: dict[int, ProcessPoolExecutor] = {}


def _shutdown_search_pools() -> None:
    for pool in _SEARCH_POOLS.values():
        pool.shutdown(wait=False, cancel_futures=True)
    _SEARCH_POOLS.clear()


atexit.register(_shutdown_search_pools)


def _get_persistent_search_pool(max_workers: int) -> ProcessPoolExecutor:
    pool = _SEARCH_POOLS.get(max_workers)
    if pool is None:
        pool = _DEFAULT_PROCESS_POOL(max_workers=max_workers)
        _SEARCH_POOLS[max_workers] = pool
    return pool


def apply_pdl_tera_confidence_gate(
    choice: str,
    policy_support: dict[str, float],
    minimum_margin: float | None = None,
) -> str:
    """Require a clear aggregate visit-support edge before a PDL Tera action.

    Values are weighted MCTS policy support, not match-win probabilities.
    """
    if minimum_margin is None:
        minimum_margin = FoulPlayConfig.tera_gate_minimum_support_margin
    if not choice.endswith("-tera"):
        return choice
    tera_support = policy_support.get(choice, 0.0)
    best_non_tera_support = max(
        (support for action, support in policy_support.items() if not action.endswith("-tera")),
        default=0.0,
    )
    margin = tera_support - best_non_tera_support
    logger.info(
        f"PDL Tera gate: action={choice} policy_support={tera_support:.4f} "
        f"best_non_tera_support={best_non_tera_support:.4f} margin={margin:.4f} "
        f"required={minimum_margin:.4f}"
    )
    if margin >= minimum_margin:
        return choice
    # The gate is part of action selection, so a rejected Tera action must fall
    # back to the strongest aggregate non-Tera action. Merely removing the
    # suffix could manufacture a weaker base move while a better switch exists.
    return min(
        (
            (-support, action)
            for action, support in policy_support.items()
            if not action.endswith("-tera")
        ),
        default=(0.0, choice.removesuffix("-tera")),
    )[1]


def select_move_from_mcts_results(
    mcts_results: list[(MctsResult, float, int)],
    pdl_s4: bool = False,
    battle_turn: int | None = None,
    root_evaluations: list[dict] | None = None,
    decision_context: dict | None = None,
    evaluation_metadata: dict | None = None,
    sun_policy: str = "none",
    sun_policy_context: dict | None = None,
    sun_safety: dict | None = None,
) -> str:
    final_policy = {}
    for mcts_result, sample_chance, index in mcts_results:
        this_policy = max(mcts_result.side_one, key=lambda x: x.visits)
        total_visits = mcts_result.total_visits or 0
        visit_pct = round(100 * this_policy.visits / total_visits, 2) if total_visits > 0 else 0.0
        avg_score = round(this_policy.total_score / this_policy.visits, 3) if this_policy.visits > 0 else 0.0
        logger.info(
            "Policy {}: {} visited {}% avg_score={} sample_chance_multiplier={}".format(
                index,
                this_policy.move_choice,
                visit_pct,
                avg_score,
                round(sample_chance, 3),
            )
        )
        for s1_option in mcts_result.side_one:
            option_share = (s1_option.visits / total_visits) if total_visits > 0 else (1.0 / len(mcts_result.side_one))
            final_policy[s1_option.move_choice] = final_policy.get(
                s1_option.move_choice, 0
            ) + (sample_chance * option_share)

    policy_support = dict(final_policy)
    native_selected_before_policy = min(
        ((-support, action) for action, support in policy_support.items())
    )[1]
    effective_policy_support = policy_support
    sun_policy_evidence = None
    if sun_policy != "none":
        if sun_policy_context is None:
            raise ValueError("Enabled PDL Sun policy requires public observation context")
        from fp.pdl.sun_policy import apply_sun_policy

        effective_policy_support, sun_policy_evidence = apply_sun_policy(
            sun_policy, sun_policy_context, policy_support, safety=sun_safety
        )
    final_policy = effective_policy_support
    final_policy = sorted(final_policy.items(), key=lambda x: (-x[1], x[0]))

    highest_percentage = final_policy[0][1]
    near_best_ratio = getattr(FoulPlayConfig, "near_best_sample_ratio", None)
    threshold_ratio = near_best_ratio if near_best_ratio is not None else 0.75
    considered_policy = [i for i in final_policy if i[1] >= highest_percentage * threshold_ratio]
    logger.info("Considered Choices:")
    for i, policy in enumerate(considered_policy):
        logger.info(f"\t{round(policy[1] * 100, 3)}%: {policy[0]}")

    if near_best_ratio is not None or FoulPlayConfig.action_policy == "stochastic":
        import random

        weights = [p[1] for p in considered_policy]
        if sum(weights) > 0:
            eval_seed = getattr(FoulPlayConfig, "evaluation_mcts_seed", None)
            if eval_seed:
                ordinal = (decision_context or {}).get("decisionOrdinal", 0)
                digest = sha256(f"{eval_seed}:{battle_turn}:{ordinal}:sample".encode("utf-8")).digest()
                rng = random.Random(int.from_bytes(digest[:8], "big"))
                choice = rng.choices(considered_policy, weights=weights)[0]
            else:
                choice = random.choices(considered_policy, weights=weights)[0]
        else:
            choice = final_policy[0]
    else:
        choice = final_policy[0]
    selected_before_gate = choice[0]
    selected = apply_pdl_tera_confidence_gate(selected_before_gate, effective_policy_support) if pdl_s4 else selected_before_gate
    if sun_policy_evidence is not None:
        sun_policy_evidence.update({
            "selectedBeforePolicy": native_selected_before_policy,
            "selectedAfterPolicy": selected_before_gate,
            "selectedAfterTeraGate": selected,
        })
    if pdl_s4:
        samples = []
        for world_index, (result, chance, index) in enumerate(mcts_results):
            best = max(result.side_one, key=lambda option: option.visits)
            opponent_options = getattr(result, "side_two", [])
            best_response = (
                max(opponent_options, key=lambda option: option.visits)
                if opponent_options
                else None
            )
            samples.append({
                "index": index,
                "beliefWeight": chance,
                "rootEvaluation": root_evaluations[world_index] if root_evaluations else None,
                "totalVisits": result.total_visits,
                "topAction": best.move_choice,
                "topActionVisits": best.visits,
                "topActionAverageRolloutUtility": best.total_score / best.visits if best.visits else None,
                "actions": [
                    {
                        "action": option.move_choice,
                        "visits": option.visits,
                        "policySupport": option.visits / result.total_visits if result.total_visits else 0.0,
                        "meanRolloutUtility": option.total_score / option.visits if option.visits else None,
                    }
                    for option in result.side_one
                ],
                "topOpponentResponse": None if best_response is None else {
                    "action": best_response.move_choice,
                    "visits": best_response.visits,
                    "policySupport": best_response.visits / result.total_visits if result.total_visits else 0.0,
                    "meanRolloutUtility": best_response.total_score / best_response.visits if best_response.visits else None,
                },
            })
        engine_name, engine_version, evaluator_id = evaluator_metadata()
        evidence_json = json.dumps({
            "turn": battle_turn,
            # Scalars reconstructed from the actor's own request before the
            # request is removed at the observation boundary.  They make a
            # recorded DecisionReplayBundle fail closed on request/actor/
            # ordinal drift without giving the search access to the request.
            **(decision_context or {}),
            "evaluator": {"engine": engine_name, "version": engine_version, "id": evaluator_id, "sourceSha256": evaluator_fingerprint(), "engineSourceSha256": engine_fingerprint()},
            "legalSearchActions": sorted(policy_support),
            "aggregatePolicySupport": policy_support,
            "selectedBeforeTeraGate": selected_before_gate,
            "selected": selected,
            "actionPolicy": FoulPlayConfig.action_policy,
            "teraGateMinimumSupportMargin": FoulPlayConfig.tera_gate_minimum_support_margin,
            "beliefSamples": samples,
            "valueSemantics": "native MCTS mean rollout utility after sigmoid(root-relative evaluator delta); not a raw state score or match-win probability",
            "deterministicEvaluation": evaluation_metadata,
            **({"sunPolicy": sun_policy_evidence} if sun_policy_evidence is not None else {}),
        }, sort_keys=True)
        logger.info(f"PDL_DECISION_EVIDENCE {evidence_json}")
    return selected


def get_result_from_expectiminimax(
    state: str, search_time_ms: int, index: int
) -> IterativeDeepeningResult:
    logger.debug("Calling expectiminimax with %d state: %s", index, state)
    poke_engine_state = PokeEngineState.from_string(state)
    res = iterative_deepening_expectiminimax(poke_engine_state, duration_ms=search_time_ms)
    logger.info(
        "Expectiminimax %d: depth_searched=%d safest_move=%s",
        index,
        res.depth_searched,
        res.get_safest_move(),
    )
    return res


def select_move_from_expectiminimax_results(
    results: list[(IterativeDeepeningResult, float, int)],
    pdl_s4: bool = False,
    battle_turn: int | None = None,
    decision_context: dict | None = None,
) -> str:
    aggregate_scores = {}
    action_counts = {}

    for res, sample_chance, index in results:
        num_s1 = len(res.side_one)
        num_s2 = len(res.side_two)
        logger.info(
            "Expectiminimax %d (weight %.3f): depth=%d safest=%s actions=%d",
            index,
            sample_chance,
            res.depth_searched,
            res.get_safest_move(),
            num_s1,
        )
        for i, s1_act in enumerate(res.side_one):
            scores = []
            for j in range(num_s2):
                val = res.matrix[i * num_s2 + j]
                if not math.isnan(val):
                    scores.append(val)
            min_score = min(scores) if scores else -99999.0
            aggregate_scores[s1_act] = aggregate_scores.get(s1_act, 0.0) + (
                sample_chance * min_score
            )
            action_counts[s1_act] = action_counts.get(s1_act, 0) + 1

    sorted_actions = sorted(aggregate_scores.items(), key=lambda x: x[1], reverse=True)
    logger.info("Minimax Ranked Choices:")
    for act, score in sorted_actions[:6]:
        logger.info("\t%.3f: %s", score, act)

    selected_before_gate = sorted_actions[0][0]
    selected = selected_before_gate

    if pdl_s4 and selected_before_gate.endswith("-tera"):
        best_non_tera = max(
            (score for act, score in sorted_actions if not act.endswith("-tera")),
            default=-99999.0,
        )
        tera_score = aggregate_scores[selected_before_gate]
        margin = tera_score - best_non_tera
        if margin < FoulPlayConfig.tera_gate_minimum_support_margin:
            logger.info(
                "Tera gate: tera score %.3f vs non-tera %.3f (margin %.3f < %.3f), stripping tera",
                tera_score,
                best_non_tera,
                margin,
                FoulPlayConfig.tera_gate_minimum_support_margin,
            )
            selected = selected_before_gate.removesuffix("-tera")
        else:
            logger.info("Tera gate passed: margin %.3f >= %.3f", margin, FoulPlayConfig.tera_gate_minimum_support_margin)

    if pdl_s4:
        samples = [
            {
                "index": index,
                "beliefWeight": chance,
                "depthSearched": res.depth_searched,
                "safestMove": res.get_safest_move(),
            }
            for res, chance, index in results
        ]
        evidence_json = json.dumps(
            {
                "turn": battle_turn,
                **(decision_context or {}),
                "legalSearchActions": sorted(aggregate_scores),
                "aggregateMinimaxScores": {
                    k: round(v, 3) for k, v in aggregate_scores.items()
                },
                "selectedBeforeTeraGate": selected_before_gate,
                "selected": selected,
                "beliefSamples": samples,
                "valueSemantics": "native Rust iterative-deepening expectiminimax minimax value",
            },
            sort_keys=True,
        )
        logger.info(f"PDL_DECISION_EVIDENCE {evidence_json}")

    return selected


def get_result_from_mcts(
    state: str,
    search_time_ms: int,
    index: int,
    threads: int,
    fixed_iterations: int | None = None,
    seed: int | None = None,
    weather_eval_enabled: bool | None = None,
    trick_room_eval_enabled: bool | None = None,
    s1_priors: dict[str, float] | None = None,
    s2_priors: dict[str, float] | None = None,
    s1_value_biases: dict[str, float] | None = None,
) -> MctsResult:
    if weather_eval_enabled is not None:
        set_weather_eval_enabled(weather_eval_enabled)
    if trick_room_eval_enabled is not None:
        set_trick_room_eval_enabled(trick_room_eval_enabled)
    logger.debug("Calling with {} state: {}".format(index, state))
    poke_engine_state = PokeEngineState.from_string(state)

    extra_kwargs = {}
    if s1_priors is not None:
        extra_kwargs["s1_priors"] = s1_priors
    if s2_priors is not None:
        extra_kwargs["s2_priors"] = s2_priors
    if s1_value_biases is not None:
        extra_kwargs["s1_value_biases"] = s1_value_biases
    res = (monte_carlo_tree_search_seeded(poke_engine_state, fixed_iterations, seed, **extra_kwargs)
           if fixed_iterations is not None and seed is not None
           else monte_carlo_tree_search(poke_engine_state, search_time_ms, threads=threads, **extra_kwargs))
    logger.info("Iterations {}: {}".format(index, res.total_visits))
    return res


def _mask_user_for_opponent_view(battle: Battle) -> Battle:
    # shortcut: masks root-turn opponent prior only (descendant tree nodes still share full State); upgrade to full ISMCTS if live eval warrants it
    masked = deepcopy(battle)
    belief = getattr(getattr(masked.mode, "team_datasets", None), "belief", None)
    for mon in [masked.user.active, *masked.user.reserve]:
        if mon is None:
            continue
        known_moves = getattr(mon, "publicly_known_moves", set()) or set()
        revealed = [mv for mv in mon.moves if mv.name in known_moves]
        if not revealed and belief is not None:
            try:
                cands = belief.candidates_for(mon.name)
                if cands:
                    revealed = [Move(m) for m in cands[0].moves]
            except Exception:
                revealed = []
        mon.moves = revealed if revealed else list(mon.moves)
        if not getattr(mon, "publicly_known_item", False):
            mon.item = constants.UNKNOWN_ITEM
        if not getattr(mon, "publicly_known_ability", False):
            mon.ability = None
        if not getattr(mon, "terastallized", False):
            mon.tera_type = "typeless"
    return masked


def _merge_mcts_results(base: MctsResult, ext: MctsResult) -> MctsResult:
    def merge_side(a: list[MctsSideResult], b: list[MctsSideResult]) -> list[MctsSideResult]:
        by_choice = {
            opt.move_choice: [opt.total_score, opt.visits] for opt in a
        }
        order = [opt.move_choice for opt in a]
        for opt in b:
            if opt.move_choice in by_choice:
                by_choice[opt.move_choice][0] += opt.total_score
                by_choice[opt.move_choice][1] += opt.visits
            else:
                by_choice[opt.move_choice] = [opt.total_score, opt.visits]
                order.append(opt.move_choice)
        return [
            MctsSideResult(move_choice=c, total_score=by_choice[c][0], visits=by_choice[c][1])
            for c in order
        ]

    return MctsResult(
        side_one=merge_side(base.side_one, ext.side_one),
        side_two=merge_side(base.side_two, ext.side_two),
        total_visits=(base.total_visits or 0) + (ext.total_visits or 0),
    )


def _should_extend_entropy(mcts_results: list[tuple[MctsResult, float, int]], threshold: float = 0.25) -> bool:
    support: dict[str, float] = {}
    for res, chance, _ in mcts_results:
        total = res.total_visits or 0
        for opt in res.side_one:
            share = (opt.visits / total) if total > 0 else (1.0 / max(1, len(res.side_one)))
            support[opt.move_choice] = support.get(opt.move_choice, 0.0) + chance * share
    if len(support) < 2:
        return False
    ranked = sorted(support.values(), reverse=True)
    return (ranked[0] - ranked[1]) < threshold


def _serialize_mon_for_prior(pkmn, *, is_opponent: bool) -> dict:
    from fp.data import all_move_json, pokedex

    if is_opponent:
        known_moves = getattr(pkmn, "publicly_known_moves", set()) or set()
        moves = [m for m in pkmn.moves if m.name in known_moves]
        item = pkmn.item if getattr(pkmn, "publicly_known_item", False) else constants.UNKNOWN_ITEM
        ability = pkmn.ability if getattr(pkmn, "publicly_known_ability", False) else None
        tera_type = pkmn.tera_type if pkmn.terastallized else "typeless"
    else:
        moves = list(pkmn.moves)
        item = pkmn.item
        ability = pkmn.ability
        tera_type = pkmn.tera_type or "typeless"
    max_hp = max(1, int(getattr(pkmn, "max_hp", 1) or 1))
    bs = pokedex.get(pkmn.name, {}).get("baseStats", {})
    move_dicts = []
    for m in moves[:4]:
        mj = all_move_json.get(m.name, {})
        acc = mj.get("accuracy")
        acc_val = 1.0 if acc is True or acc is None else float(acc) / 100.0
        move_dicts.append({
            "name": m.name,
            "type": mj.get("type", "normal"),
            "category": mj.get("category", "status"),
            "base_power": mj.get("basePower", 0),
            "accuracy": acc_val,
            "priority": mj.get("priority", 0),
            "current_pp": getattr(m, "current_pp", 16),
            "max_pp": getattr(m, "max_pp", 16),
        })
    return {
        "name": pkmn.name,
        "base_name": getattr(pkmn, "base_name", pkmn.name),
        "level": int(getattr(pkmn, "level", 100) or 100),
        "hp_pct": max(0.0, float(getattr(pkmn, "hp", 0)) / max_hp),
        "types": list(getattr(pkmn, "types", ())),
        "tera_type": tera_type,
        "item": item,
        "ability": ability,
        "status": str(getattr(pkmn, "status", None) or "none"),
        "volatiles": list(getattr(pkmn, "volatile_statuses", []) or []),
        "boosts": dict(getattr(pkmn, "boosts", {}) or {}),
        "base_stats": dict(bs),
        "moves": move_dicts,
    }


def _compute_critic_biases(
    q_values: dict[str, float] | None,
    weight: float,
) -> dict[str, float] | None:
    if not q_values or weight == 0.0:
        return None
    mean_q = sum(q_values.values()) / len(q_values)
    return {
        act: max(-0.25, min(0.25, float(weight) * (float(q) - mean_q)))
        for act, q in q_values.items()
    }


def _fetch_metamon_guidance(
    battle: Battle, server_url: str
) -> tuple[dict[str, float] | None, dict[str, float] | None]:
    if battle.user.active is None or battle.opponent.active is None:
        return None, None
    legal_actions = []
    if not battle.force_switch:
        can_tera = bool(getattr(battle.user.active, "can_terastallize", False))
        for m in battle.user.active.moves:
            if not getattr(m, "disabled", False) and getattr(m, "current_pp", 1) > 0:
                legal_actions.append(m.name)
                if can_tera and getattr(battle.user.active, "tera_type", "typeless") not in {None, "", "typeless"}:
                    legal_actions.append(f"{m.name}-tera")
    if not getattr(battle.user, "trapped", False):
        for p in battle.user.reserve:
            if p is not None and p.hp > 0:
                legal_actions.append(f"switch {p.name}")
    if not legal_actions:
        return None, None

    def active_conds(sc):
        return [k for k, v in (sc or {}).items() if v]

    payload = {
        "battle_tag": getattr(battle, "battle_tag", "battle"),
        "turn": int(getattr(battle, "turn", 0) or 0),
        "force_switch": bool(getattr(battle, "force_switch", False)),
        "can_tera": bool(getattr(battle.user.active, "can_terastallize", False)),
        "weather": str(getattr(battle, "weather", None) or "none"),
        "user_conditions": active_conds(getattr(battle.user, "side_conditions", None)),
        "opponent_conditions": active_conds(getattr(battle.opponent, "side_conditions", None)),
        "user_active": _serialize_mon_for_prior(battle.user.active, is_opponent=False),
        "user_reserve": [
            _serialize_mon_for_prior(p, is_opponent=False)
            for p in battle.user.reserve if p is not None and p.hp > 0
        ],
        "opponent_active": _serialize_mon_for_prior(battle.opponent.active, is_opponent=True),
        "opponent_reserve_names": [
            p.name for p in [battle.opponent.active, *battle.opponent.reserve] if p is not None and p.name
        ],
        "opponents_remaining": sum(1 for p in [battle.opponent.active, *battle.opponent.reserve] if p is not None and p.hp > 0),
        "user_prev_move": {"name": battle.user.last_used_move.move} if getattr(battle.user, "last_used_move", None) else None,
        "opponent_prev_move": {"name": battle.opponent.last_used_move.move} if getattr(battle.opponent, "last_used_move", None) else None,
        "legal_actions": legal_actions,
    }
    try:
        req = urllib.request.Request(
            f"{server_url.rstrip('/')}/prior",
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=0.5) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        raw_priors = data.get("priors")
        raw_q = data.get("q_values")
        priors = raw_priors if isinstance(raw_priors, dict) and raw_priors else None
        q_values = raw_q if isinstance(raw_q, dict) and raw_q else None
        return priors, q_values
    except Exception as exc:
        logger.debug("Metamon prior request skipped: %s", exc)
        return None, None


def _fetch_metamon_priors(battle: Battle, server_url: str) -> dict[str, float] | None:
    return _fetch_metamon_guidance(battle, server_url)[0]


def _evaluation_seed(top_level: str, team_id: str, ordinal: int, subsystem: str) -> int:
    material = f"{top_level}|{team_id}|{ordinal}|{subsystem}".encode("utf-8")
    return int.from_bytes(sha256(material).digest()[:8], "big")


def _resolve_revive_max_hp(pkmn) -> int:
    if pkmn.name == "shedinja":
        return 1
    if getattr(pkmn, "max_hp", 0) and pkmn.max_hp > 0:
        return int(pkmn.max_hp)
    stats = calculate_stats(pkmn.base_stats, pkmn.level, nature=pkmn.nature, evs=pkmn.evs)
    return max(1, int(stats.get(constants.HITPOINTS, 1)))


def _select_reviving_target(battle: Battle, battles: list[tuple[Battle, float]]) -> str:
    """Pick the highest-value fainted teammate for Revival Blessing via poke-engine evaluation."""
    reviving_candidates = [p for p in battle.user.reserve if getattr(p, "reviving", False)]
    total_weight = sum(chance for _, chance in battles) or 1.0
    candidate_scores: dict[str, float] = {}

    for cand in reviving_candidates:
        weighted_score = 0.0
        for sampled_battle, chance in battles:
            sim_battle = deepcopy(sampled_battle)
            sim_battle.force_switch = False
            for reserve_mon in sim_battle.user.reserve:
                if reserve_mon.index == cand.index or reserve_mon.name == cand.name:
                    revive_max_hp = _resolve_revive_max_hp(reserve_mon)
                    reserve_mon.reviving = False
                    reserve_mon.fainted = False
                    reserve_mon.status = None
                    reserve_mon.rest_turns = 0
                    reserve_mon.sleep_turns = 0
                    reserve_mon.max_hp = revive_max_hp
                    reserve_mon.hp = max(1, revive_max_hp // 2)
                else:
                    reserve_mon.reviving = False
            state_str = battle_to_poke_engine_state(sim_battle).to_string()
            breakdown = evaluate_state_breakdown(PokeEngineState.from_string(state_str))
            weighted_score += (chance / total_weight) * breakdown.total
        candidate_scores[cand.name] = weighted_score

    best_cand = min(
        reviving_candidates,
        key=lambda p: (-candidate_scores[p.name], p.index, p.name),
    )
    choice = f"switch {best_cand.name}"
    logger.info("Revival Blessing candidate scores:")
    for cand in sorted(reviving_candidates, key=lambda p: (-candidate_scores[p.name], p.index, p.name)):
        logger.info("\t%s: eval=%.3f", cand.name, candidate_scores[cand.name])

    if battle.format_spec.pdl_s4:
        engine_name, engine_version, evaluator_id = evaluator_metadata()
        evidence_json = json.dumps(
            {
                "turn": getattr(battle, "turn", None),
                **(getattr(battle, "pdl_decision_evidence_context", None) or {}),
                "legalSearchActions": sorted(f"switch {p.name}" for p in reviving_candidates),
                "reviveEvaluations": {f"switch {k}": round(v, 3) for k, v in candidate_scores.items()},
                "selectedBeforeTeraGate": choice,
                "selected": choice,
                "evaluator": {
                    "engine": engine_name,
                    "version": engine_version,
                    "id": evaluator_id,
                    "sourceSha256": evaluator_fingerprint(),
                    "engineSourceSha256": engine_fingerprint(),
                },
                "valueSemantics": "native Rust static evaluator score for post-revive 50% HP state",
            },
            sort_keys=True,
        )
        logger.info(f"PDL_DECISION_EVIDENCE {evidence_json}")

    logger.info("Choice: %s", choice)
    return choice


def find_best_move(battle: Battle) -> str:
    battle = deepcopy(battle)
    sun_policy = getattr(FoulPlayConfig, "pdl_sun_policy", "none")
    sun_policy_context = None
    if sun_policy != "none":
        from fp.pdl.sun_policy import capture_sun_policy_context

        sun_policy_context = capture_sun_policy_context(battle)
    if battle.team_preview:
        battle.user.active = battle.user.reserve.pop(0)
        battle.opponent.active = battle.opponent.reserve.pop(0)

    total_iteration_budget = getattr(FoulPlayConfig, "pdl_total_iteration_budget", None)
    evaluation = (FoulPlayConfig.evaluation_fixed_iterations is not None) or (total_iteration_budget is not None)
    ordinal = int(getattr(battle, "turn", 0))
    stable_agent_id = FoulPlayConfig.pdl_team_id or "non-pdl"
    num_battles, search_time_per_battle = battle.mode.search_params(battle)
    cond_compute_mode = getattr(FoulPlayConfig, "pdl_conditional_compute", "auto")
    cond_compute_active = (cond_compute_mode == "on") or (
        cond_compute_mode == "auto" and sun_policy == "sun-sequence-v2"
    )
    if (
        cond_compute_active
        and not evaluation
        and not battle.team_preview
        and (battle.time_remaining is None or battle.time_remaining > 60)
    ):
        from fp.battle.helpers import normalize_name as _norm

        sun_abuser_alive = any(
            p is not None
            and p.is_alive()
            and (
                _norm(getattr(p, "ability", "") or "") in {"chlorophyll", "solarpower"}
                or _norm(getattr(p, "name", "")) == "scovillain"
            )
            for p in [battle.user.active, *battle.user.reserve]
        )
        sun_active_now = battle.weather in {constants.Weather.SUN, constants.Weather.DESOLATE_LAND}
        has_sunny_day_now = (
            battle.user.active is not None
            and any(
                _norm(getattr(m, "name", "")) == "sunnyday"
                and not getattr(m, "disabled", False)
                and getattr(m, "current_pp", 1) > 0
                for m in battle.user.active.moves
            )
        )
        if sun_abuser_alive and (sun_active_now or has_sunny_day_now):
            search_time_per_battle = min(1000, max(int(search_time_per_battle * 2.5), 500))
    if evaluation:
        import random
        # Fixed iteration evaluation uses explicit independent belief/world streams.
        belief_rng = random.Random(_evaluation_seed(FoulPlayConfig.evaluation_belief_seed, stable_agent_id, ordinal, "belief"))
        battles = battle.mode.prepare_battles(battle, num_battles, rng=belief_rng)
    else:
        battles = battle.mode.prepare_battles(battle, num_battles)

    sun_safety = None
    if sun_policy == "sun-sequence-v2" and not battle.team_preview:
        from fp.pdl.sun_policy import analyze_sun_safety

        sun_safety = analyze_sun_safety(battle, battles)

    user_reserve = getattr(getattr(battle, "user", None), "reserve", ()) or ()
    if any(getattr(p, "reviving", False) for p in user_reserve):
        return _select_reviving_target(battle, battles)

    info_aware_opp = getattr(FoulPlayConfig, "pdl_info_aware_opp", "off") == "on" and not battle.team_preview
    search_inputs = [
        (battle_to_poke_engine_state(b).to_string(), chance, index)
        for index, (b, chance) in enumerate(battles)
    ]
    masked_by_orig_idx = (
        {
            index: battle_to_poke_engine_state(_mask_user_for_opponent_view(b)).to_string()
            for index, (b, _chance) in enumerate(battles)
        }
        if info_aware_opp
        else {}
    )
    evaluation_metadata = None
    per_world_iterations = (
        max(1, int(total_iteration_budget) // max(1, len(search_inputs)))
        if total_iteration_budget is not None
        else FoulPlayConfig.evaluation_fixed_iterations
    )
    if evaluation:
        # Canonicalize complete worlds before allocating search.  World order is evidence.
        search_inputs = sorted(search_inputs, key=lambda value: (value[0], value[2]))
        if info_aware_opp:
            masked_by_orig_idx = {
                new_idx: masked_by_orig_idx[orig_idx]
                for new_idx, (_state, _chance, orig_idx) in enumerate(search_inputs)
            }
        normalized_weight = 1.0 / len(search_inputs) if search_inputs else 0.0
        worlds = [{"index": index, "state": state, "weight": normalized_weight, "fingerprint": sha256(state.encode()).hexdigest()}
                  for index, (state, _chance, _original) in enumerate(search_inputs)]
        digest_payload = json.dumps(worlds, sort_keys=True, separators=(",", ":"))
        evaluation_metadata = {
            "runtime": "pdl-s4-foul-play-eval-fixediter-v1",
            "worldAllocationSeed": _evaluation_seed(FoulPlayConfig.evaluation_world_seed, stable_agent_id, ordinal, "world"),
            "fixedIterations": per_world_iterations,
            "totalIterationBudget": total_iteration_budget,
            "worldCount": len(search_inputs),
            "searchThreads": 1, "worldWorkers": 1, "seedScheme": "sha256-v1",
            "worldAllocationDigest": sha256(digest_payload.encode()).hexdigest(),
            "worlds": [{k: v for k, v in world.items() if k != "state"} for world in worlds],
        }
        search_inputs = [(state, normalized_weight, index) for index, (state, _chance, _old) in enumerate(search_inputs)]

    if FoulPlayConfig.search_engine == "expectiminimax":
        logger.info("Searching for a move using native Rust iterative-deepening Expectiminimax...")
        logger.info(
            "Sampling %d belief states at %dms each", num_battles, search_time_per_battle
        )
        if FoulPlayConfig.parallelism == 1:
            em_results = [
                (get_result_from_expectiminimax(state, search_time_per_battle, index), chance, index)
                for state, chance, index in search_inputs
            ]
        else:
            with ProcessPoolExecutor(max_workers=FoulPlayConfig.parallelism) as executor:
                futures = [
                    (
                        executor.submit(
                            get_result_from_expectiminimax,
                            state,
                            search_time_per_battle,
                            index,
                        ),
                        chance,
                        index,
                    )
                    for state, chance, index in search_inputs
                ]
            em_results = [(future.result(), chance, index) for future, chance, index in futures]
        choice = select_move_from_expectiminimax_results(
            em_results,
            battle.format_spec.pdl_s4,
            getattr(battle, "turn", None),
            getattr(battle, "pdl_decision_evidence_context", None),
        )
        logger.info("Choice: {}".format(choice))
        return choice

    logger.info("Searching for a move using MCTS...")
    logger.info(
        "Sampling {} battles at {}ms each".format(num_battles, search_time_per_battle)
    )
    root_evaluations = None
    if battle.format_spec.pdl_s4:
        engine_name, engine_version, evaluator_id = evaluator_metadata()
        root_evaluations = []
        for index, (state, chance, _) in enumerate(search_inputs):
            breakdown = evaluate_state_breakdown(PokeEngineState.from_string(state))
            root_evaluations.append({
                "worldIndex": index,
                "worldFingerprint": sha256(state.encode()).hexdigest(),
                "beliefWeight": chance,
                "evaluator": evaluator_id,
                "evaluatorSourceSha256": evaluator_fingerprint(),
                "engineSourceSha256": engine_fingerprint(),
                "components": {
                    "pokemon": breakdown.pokemon,
                    "hazards": breakdown.hazards,
                    "activeEffects": breakdown.active_effects,
                    "boosts": breakdown.boosts,
                    "tera": breakdown.tera,
                    "sideConditions": breakdown.side_conditions,
                    "weather": breakdown.weather,
                },
                "total": breakdown.total,
            })
        root_evaluations_json = json.dumps({
            "engine": engine_name,
            "version": engine_version,
            "evaluator": evaluator_id,
            "engineSourceSha256": engine_fingerprint(),
            "worlds": root_evaluations,
            "semantics": "native static evaluator score; MCTS rollout utility is sigmoid(evaluate(leaf)-evaluate(root))",
        }, sort_keys=True)
        logger.info(f"PDL_ROOT_EVALUATIONS {root_evaluations_json}")
    weather_eval_flag = getattr(FoulPlayConfig, "pdl_weather_eval", "on") == "on"
    trick_room_eval_flag = getattr(FoulPlayConfig, "pdl_trick_room_eval", "off") == "on"
    set_weather_eval_enabled(weather_eval_flag)
    set_trick_room_eval_enabled(trick_room_eval_flag)

    prior_server = getattr(FoulPlayConfig, "pdl_prior_server", None)
    critic_weight = float(getattr(FoulPlayConfig, "pdl_critic_weight", 0.0) or 0.0)
    if prior_server and not battle.team_preview:
        s1_priors, q_values = _fetch_metamon_guidance(battle, prior_server)
        s1_value_biases = _compute_critic_biases(q_values, critic_weight)
    else:
        s1_priors, s1_value_biases = None, None

    def _run_world(state: str, index: int, iters: int | None, ms: int, seed_tag: str, opp_priors: dict[str, float] | None):
        seed_val = (
            _evaluation_seed(
                FoulPlayConfig.evaluation_mcts_seed,
                stable_agent_id,
                ordinal,
                f"{seed_tag}:{sha256(state.encode()).hexdigest()}",
            )
            if evaluation
            else None
        )
        # Preserve 4-arg call signature when no optional PDL/eval overrides are active (for simple unit mocks).
        if (
            not getattr(battle.format_spec, "pdl_s4", False)
            and iters is None
            and seed_val is None
            and s1_priors is None
            and opp_priors is None
            and s1_value_biases is None
        ):
            return get_result_from_mcts(state, ms, index, FoulPlayConfig.search_threads)
        return get_result_from_mcts(
            state,
            ms,
            index,
            FoulPlayConfig.search_threads,
            iters,
            seed_val,
            weather_eval_enabled=weather_eval_flag,
            trick_room_eval_enabled=trick_room_eval_flag,
            s1_priors=s1_priors,
            s2_priors=opp_priors,
            s1_value_biases=s1_value_biases,
        )

    s2_priors_by_idx: dict[int, dict[str, float]] = {}
    if info_aware_opp:
        opp_iters = max(1, per_world_iterations // 5) if evaluation else None
        opp_ms = max(20, search_time_per_battle // 5)
        main_iters = max(1, per_world_iterations - opp_iters) if evaluation else None
        main_ms = max(20, search_time_per_battle - opp_ms)
        for state, _chance, index in search_inputs:
            opp_res = _run_world(masked_by_orig_idx[index], index, opp_iters, opp_ms, "mcts-opp", None)
            total_v = opp_res.total_visits or 0
            if total_v > 0:
                s2_priors_by_idx[index] = {
                    opt.move_choice: opt.visits / total_v for opt in opp_res.side_two
                }
    else:
        main_iters = per_world_iterations
        main_ms = search_time_per_battle

    if FoulPlayConfig.parallelism == 1 or evaluation:
        mcts_results = [
            (
                _run_world(state, index, main_iters, main_ms, "mcts", s2_priors_by_idx.get(index)),
                chance,
                index,
            )
            for state, chance, index in search_inputs
        ]
    elif ProcessPoolExecutor is _DEFAULT_PROCESS_POOL:
        executor = _get_persistent_search_pool(FoulPlayConfig.parallelism)
        futures = [
            (
                executor.submit(
                    get_result_from_mcts,
                    state,
                    main_ms,
                    index,
                    FoulPlayConfig.search_threads,
                    None,
                    None,
                    weather_eval_flag,
                    trick_room_eval_flag,
                    s1_priors,
                    s2_priors_by_idx.get(index),
                    s1_value_biases,
                ),
                chance,
                index,
            )
            for state, chance, index in search_inputs
        ]
        mcts_results = [(future.result(), chance, index) for future, chance, index in futures]
    else:
        with ProcessPoolExecutor(max_workers=FoulPlayConfig.parallelism) as executor:
            futures = [
                (
                    executor.submit(
                        get_result_from_mcts,
                        state,
                        main_ms,
                        index,
                        FoulPlayConfig.search_threads,
                        None,
                        None,
                        weather_eval_flag,
                        trick_room_eval_flag,
                        s1_priors,
                        s2_priors_by_idx.get(index),
                        s1_value_biases,
                    ),
                    chance,
                    index,
                )
                for state, chance, index in search_inputs
            ]
        mcts_results = [(future.result(), chance, index) for future, chance, index in futures]

    if (
        cond_compute_mode == "entropy"
        and not battle.team_preview
        and (battle.time_remaining is None or battle.time_remaining > 60)
        and _should_extend_entropy(mcts_results)
    ):
        ext_iters = max(1, int(per_world_iterations * 1.5)) if evaluation else None
        ext_ms = min(500, int(search_time_per_battle * 1.5))
        mcts_results = [
            (
                _merge_mcts_results(
                    res,
                    _run_world(state, index, ext_iters, ext_ms, "mcts-ext", s2_priors_by_idx.get(index)),
                ),
                chance,
                index,
            )
            for (res, chance, index), (state, _, _) in zip(mcts_results, search_inputs)
        ]
    choice = select_move_from_mcts_results(
        mcts_results,
        battle.format_spec.pdl_s4,
        getattr(battle, "turn", None),
        root_evaluations,
        getattr(battle, "pdl_decision_evidence_context", None),
        evaluation_metadata,
        sun_policy,
        sun_policy_context,
        sun_safety=sun_safety,
    )
    logger.info("Choice: {}".format(choice))
    return choice
