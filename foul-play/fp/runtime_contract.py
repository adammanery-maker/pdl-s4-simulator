"""Versioned description and preflight for the canonical local PDL runtime."""

from __future__ import annotations

import hashlib
import json
import sys


RUNTIME_ID = "pdl-s4-foul-play-showdown-local-v6"
OBSERVATION_SCHEMA = "pdl.observed-battle.v1"
EXPECTED_ENGINE = ("poke-engine", "0.0.48", "genx-static-v0.0.48-weather-v1-mech-v1")
EXPECTED_EVALUATOR_SHA256 = "5784f3fc7cb62b01606412e66f397732b5a65b32d18e01b232e7b6a0433d48a3"
EXPECTED_ENGINE_SOURCE_SHA256 = "b92b1c0b637364a865e577840046093c7ce339bc073957f22c9436c084b94ad7"
VALID_ENGINE_SOURCE_SHA256S = {
    EXPECTED_ENGINE_SOURCE_SHA256,
}


def evaluator_fingerprint() -> str:
    try:
        from poke_engine import evaluator_source
    except ImportError as error:
        raise RuntimeError(
            "Canonical PDL runtime requires an evaluator-source-aware poke-engine build."
        ) from error
    return hashlib.sha256(evaluator_source().encode("utf-8")).hexdigest()


def engine_fingerprint() -> str:
    try:
        from poke_engine import engine_source_sha256
    except ImportError as error:
        raise RuntimeError(
            "Canonical PDL runtime requires a complete-source-attesting poke-engine build."
        ) from error
    return str(engine_source_sha256())


def runtime_contract(config: object | None = None) -> dict[str, object]:
    try:
        from poke_engine import engine_source_sha256, evaluator_metadata, evaluate_state, evaluate_state_breakdown
    except ImportError as error:
        raise RuntimeError(
            "Canonical PDL runtime requires the instrumented local poke-engine v0.0.48 build; "
            "install it from ../poke-engine/poke-engine-py."
        ) from error

    metadata = tuple(evaluator_metadata())
    if metadata != EXPECTED_ENGINE:
        raise RuntimeError(
            f"Unexpected poke-engine evaluator {metadata!r}; expected {EXPECTED_ENGINE!r}."
        )
    if not callable(evaluate_state) or not callable(evaluate_state_breakdown) or not callable(engine_source_sha256):
        raise RuntimeError("Installed poke-engine does not expose its native evaluator instrumentation.")
    fingerprint = evaluator_fingerprint()
    if fingerprint != EXPECTED_EVALUATOR_SHA256:
        raise RuntimeError(
            f"Unexpected poke-engine evaluator source SHA-256 {fingerprint}; "
            f"expected {EXPECTED_EVALUATOR_SHA256}."
        )
    engine_source_fingerprint = engine_fingerprint()
    if engine_source_fingerprint not in VALID_ENGINE_SOURCE_SHA256S:
        raise RuntimeError(
            f"Unexpected poke-engine source SHA-256 {engine_source_fingerprint}; "
            f"expected {EXPECTED_ENGINE_SOURCE_SHA256}."
        )

    offline = True if config is None else bool(getattr(config, "offline_runtime", False))
    search_engine = "mcts" if config is None else str(getattr(config, "search_engine", ""))
    action_policy = "argmax" if config is None else str(getattr(config, "action_policy", ""))

    if config is not None and (not offline or search_engine != "mcts" or action_policy != "argmax"):
        raise RuntimeError(
            "The canonical PDL S4 runtime requires --offline-runtime, "
            "--search-engine mcts, and --action-policy argmax."
        )

    fixed_iterations = None if config is None else getattr(config, "evaluation_fixed_iterations", None)
    total_iteration_budget = None if config is None else getattr(config, "pdl_total_iteration_budget", None)
    effective_fixed_iterations = total_iteration_budget if total_iteration_budget is not None else fixed_iterations
    resolved_configuration = ({
        "offlineRuntime": offline, "searchEngine": search_engine, "actionPolicy": action_policy,
        "fixedIterations": effective_fixed_iterations, "searchThreads": 1, "seedScheme": "sha256-v1",
    } if effective_fixed_iterations is not None else {
        "offlineRuntime": offline, "searchEngine": search_engine, "actionPolicy": action_policy,
    })
    sun_policy = "none" if config is None else str(getattr(config, "pdl_sun_policy", "none"))
    if sun_policy != "none":
        resolved_configuration.update({
            "sunPolicy": sun_policy,
            "candidateId": str(getattr(config, "pdl_candidate_id", "")),
        })
    if config is not None:
        weather_eval = str(getattr(config, "pdl_weather_eval", "on"))
        if weather_eval != "on":
            resolved_configuration["weatherEval"] = weather_eval
        conditional_compute = str(getattr(config, "pdl_conditional_compute", "auto"))
        if conditional_compute != "auto":
            resolved_configuration["conditionalCompute"] = conditional_compute
        adaptive_world_doubling = bool(getattr(config, "pdl_adaptive_world_doubling", True))
        if not adaptive_world_doubling:
            resolved_configuration["adaptiveWorldDoubling"] = False
        if str(getattr(config, "pdl_trick_room_eval", "off")) != "off":
            resolved_configuration["trickRoomEval"] = str(getattr(config, "pdl_trick_room_eval"))
        if str(getattr(config, "pdl_info_aware_opp", "off")) != "off":
            resolved_configuration["infoAwareOpp"] = str(getattr(config, "pdl_info_aware_opp"))
        if str(getattr(config, "pdl_posterior_splice", "off")) != "off":
            resolved_configuration["posteriorSplice"] = str(getattr(config, "pdl_posterior_splice"))
        if getattr(config, "pdl_prior_server", None):
            resolved_configuration["priorServer"] = str(getattr(config, "pdl_prior_server"))
        critic_weight = float(getattr(config, "pdl_critic_weight", 0.0) or 0.0)
        if critic_weight != 0.0:
            resolved_configuration["criticWeight"] = critic_weight
        if total_iteration_budget is not None:
            resolved_configuration["totalIterationBudget"] = int(total_iteration_budget)

    return {
        "id": "pdl-s4-foul-play-eval-fixediter-v1" if effective_fixed_iterations is not None else RUNTIME_ID,
        "authoritativeEngine": "pokemon-showdown-local",
        "agent": "foul-play",
        "searchEngine": f"poke-engine-{search_engine}",
        "actionPolicy": action_policy,
        "informationBoundary": OBSERVATION_SCHEMA,
        "networkPolicy": "showdown-loopback-only" if offline else "unrestricted",
        "modelInference": "forbidden",
        "resolvedConfiguration": resolved_configuration,
        "evaluator": {
            "engine": metadata[0],
            "version": metadata[1],
            "id": metadata[2],
            "sourceSha256": fingerprint,
            "engineSourceSha256": engine_source_fingerprint,
            "feature": "terastallization",
            "components": ["pokemon", "hazards", "active_effects", "boosts", "tera", "side_conditions", "weather"],
        },
    }


def main() -> None:
    try:
        print(json.dumps(runtime_contract(), sort_keys=True))
    except RuntimeError as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(2) from error


if __name__ == "__main__":
    main()
