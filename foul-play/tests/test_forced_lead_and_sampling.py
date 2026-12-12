import asyncio
import random
from types import SimpleNamespace

import pytest

from fp.config import FoulPlayConfig
from fp.modes.base import handle_team_preview, resolve_forced_lead_slot
from fp.search.main import select_move_from_mcts_results


def _make_reserve():
    return [
        SimpleNamespace(name="Uxie"),
        SimpleNamespace(name="Bruxish"),
        SimpleNamespace(name="tatsugiricurly"),
        SimpleNamespace(name="Brute Bonnet"),
        SimpleNamespace(name="Scovillain"),
        SimpleNamespace(name="Rotom-Mow"),
    ]


def test_resolve_forced_lead_slot_numeric_and_species():
    reserve = _make_reserve()
    assert resolve_forced_lead_slot(reserve, "1") == 1
    assert resolve_forced_lead_slot(reserve, "6") == 6
    assert resolve_forced_lead_slot(reserve, "Brute Bonnet") == 4
    assert resolve_forced_lead_slot(reserve, "Rotom-Mow") == 6
    assert resolve_forced_lead_slot(reserve, "Tatsugiri") == 3

    with pytest.raises(ValueError):
        resolve_forced_lead_slot(reserve, "0")
    with pytest.raises(ValueError):
        resolve_forced_lead_slot(reserve, "7")
    with pytest.raises(ValueError):
        resolve_forced_lead_slot(reserve, "Infernape")


def test_handle_team_preview_uses_forced_lead_without_search(monkeypatch):
    reserve = _make_reserve()
    sent = []

    class DummyWS:
        async def send_message(self, tag, msgs):
            sent.append((tag, msgs))

    async def boom(_battle):
        raise AssertionError("async_pick_move should not be called when forced_lead is set")

    monkeypatch.setattr("fp.modes.base.async_pick_move", boom)
    monkeypatch.setattr(FoulPlayConfig, "forced_lead", "4", raising=False)

    battle = SimpleNamespace(
        battle_tag="battle-gen9pdls4-12345",
        rqid=7,
        turn=0,
        user=SimpleNamespace(reserve=reserve, last_selected_move=None),
        opponent=SimpleNamespace(),
    )

    asyncio.run(handle_team_preview(battle, DummyWS()))

    assert sent == [("battle-gen9pdls4-12345", ["/team 412356|7"])]
    assert battle._pdl_next_decision_ordinal == 1
    assert battle.user.last_selected_move.move == "switch Brute Bonnet"


def test_select_move_near_best_sample_ratio_and_argmax_default(monkeypatch):
    result = SimpleNamespace(
        total_visits=100,
        side_one=[
            SimpleNamespace(move_choice="flamethrower", visits=50, total_score=25.0),
            SimpleNamespace(move_choice="overheat", visits=36, total_score=18.0),  # 0.72 * top
            SimpleNamespace(move_choice="energyball", visits=14, total_score=7.0),  # 0.28 * top
        ],
    )

    # Default (None + argmax) always picks strictly top move
    monkeypatch.setattr(FoulPlayConfig, "action_policy", "argmax", raising=False)
    monkeypatch.setattr(FoulPlayConfig, "near_best_sample_ratio", None, raising=False)
    for _ in range(25):
        assert select_move_from_mcts_results([(result, 1.0, 0)], pdl_s4=False, battle_turn=2) == "flamethrower"

    # With 0.70 near-best sampling, overheat (0.72*top) is eligible, energyball (0.28*top) is excluded
    monkeypatch.setattr(FoulPlayConfig, "near_best_sample_ratio", 0.70, raising=False)
    random.seed(42)
    picks = {
        select_move_from_mcts_results([(result, 1.0, 0)], pdl_s4=False, battle_turn=2)
        for _ in range(120)
    }
    assert picks == {"flamethrower", "overheat"}


def test_config_rejects_invalid_near_best_sample_ratio(monkeypatch):
    saved_state = dict(FoulPlayConfig.__dict__)
    monkeypatch.setattr(
        "sys.argv",
        [
            "run.py",
            "--websocket-uri", "ws://127.0.0.1:8001/showdown/websocket",
            "--ps-username", "TestUser",
            "--bot-mode", "accept_challenge",
            "--pokemon-format", "gen9randombattle",
            "--near-best-sample-ratio", "1.5",
        ],
    )
    try:
        with pytest.raises(ValueError, match="--near-best-sample-ratio"):
            FoulPlayConfig.configure()
    finally:
        FoulPlayConfig.__dict__.clear()
        FoulPlayConfig.__dict__.update(saved_state)


def test_seeded_near_best_sampling_is_deterministic_across_matching_seeds(monkeypatch):
    result = SimpleNamespace(
        total_visits=100,
        side_one=[
            SimpleNamespace(move_choice="flamethrower", visits=50, total_score=25.0),
            SimpleNamespace(move_choice="overheat", visits=36, total_score=18.0),
            SimpleNamespace(move_choice="energyball", visits=14, total_score=7.0),
        ],
    )
    monkeypatch.setattr(FoulPlayConfig, "action_policy", "argmax", raising=False)
    monkeypatch.setattr(FoulPlayConfig, "near_best_sample_ratio", 0.70, raising=False)
    monkeypatch.setattr(FoulPlayConfig, "evaluation_mcts_seed", "matched-seed-alpha", raising=False)

    first = select_move_from_mcts_results(
        [(result, 1.0, 0)],
        pdl_s4=False,
        battle_turn=4,
        decision_context={"decisionOrdinal": 5},
    )
    second = select_move_from_mcts_results(
        [(result, 1.0, 0)],
        pdl_s4=False,
        battle_turn=4,
        decision_context={"decisionOrdinal": 5},
    )
    assert first == second

    picks = set()
    for idx in range(100):
        monkeypatch.setattr(FoulPlayConfig, "evaluation_mcts_seed", f"seed-{idx}", raising=False)
        picks.add(
            select_move_from_mcts_results(
                [(result, 1.0, 0)],
                pdl_s4=False,
                battle_turn=4,
                decision_context={"decisionOrdinal": 5},
            )
        )
    assert picks == {"flamethrower", "overheat"}
