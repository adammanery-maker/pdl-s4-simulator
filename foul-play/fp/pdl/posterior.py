"""Evidence-backed PDL beliefs without access to opponent ground truth."""

from __future__ import annotations

from dataclasses import dataclass
from math import isfinite
from typing import Mapping

from fp.battle.helpers import normalize_name
from fp.pdl.belief_data import PdlBeliefData, PdlSetCandidate


@dataclass(frozen=True)
class EvidenceRecord:
    turn: int
    source: str
    observation: str
    affected_variables: tuple[str, ...]
    hard_constraint: bool
    likelihoods: tuple[tuple[str, float], ...] = ()
    fallback_used: bool = False


@dataclass
class PosteriorCandidate:
    candidate: PdlSetCandidate
    prior_weight: float
    posterior_weight: float

    @property
    def key(self) -> str:
        return self.candidate.encoded


class PdlPosterior:
    """Correlated template posterior with evidence provenance.

    Template fields stay together: a likelihood can reweight one complete set,
    but this class never independently combines a move from one candidate with
    an item or spread from another.
    """

    def __init__(self, candidates: Mapping[str, tuple[PdlSetCandidate, ...]], *, allow_splicing: bool = False):
        self._allow_splicing = allow_splicing
        self._by_species = {
            normalize_name(species): [PosteriorCandidate(c, c.weight, c.weight) for c in sets]
            for species, sets in candidates.items()
        }
        self._evidence = {species: [] for species in self._by_species}
        self._fallback_used = {species: False for species in self._by_species}
        self._hard_constraints: dict[str, list[tuple[str, object]]] = {
            species: [] for species in self._by_species
        }
        self._observed_moves: dict[str, list[str]] = {species: [] for species in self._by_species}
        self._observed_item: dict[str, str | None] = {species: None for species in self._by_species}
        self._observed_ability: dict[str, str | None] = {species: None for species in self._by_species}
        self._observed_tera: dict[str, str | None] = {species: None for species in self._by_species}
        self._impossible_items: dict[str, set[str]] = {species: set() for species in self._by_species}
        self._impossible_abilities: dict[str, set[str]] = {species: set() for species in self._by_species}
        self._cannot_have_choice: dict[str, bool] = {species: False for species in self._by_species}
        self._spliced_count: dict[str, int] = {species: 0 for species in self._by_species}
        for species in self._by_species:
            self._normalize(species)

    @classmethod
    def from_belief_data(cls, belief: PdlBeliefData, *, allow_splicing: bool = False) -> "PdlPosterior":
        return cls(belief.candidates, allow_splicing=allow_splicing)

    @classmethod
    def from_candidates(cls, candidates: Mapping[str, tuple[PdlSetCandidate, ...]], *, allow_splicing: bool = False) -> "PdlPosterior":
        return cls(candidates, allow_splicing=allow_splicing)

    def for_species(self, species: str) -> tuple[PosteriorCandidate, ...]:
        return tuple(candidate for candidate in self._species(species) if candidate.posterior_weight > 0)

    def all_candidates(self, species: str) -> tuple[PosteriorCandidate, ...]:
        return tuple(self._species(species))

    def weights(self, species: str) -> dict[str, float]:
        return {candidate.key: candidate.posterior_weight for candidate in self.for_species(species)}

    def evidence_for(self, species: str) -> tuple[EvidenceRecord, ...]:
        return tuple(self._evidence[normalize_name(species)])

    def active_count(self, species: str) -> int:
        return len(self.for_species(species))

    def fallback_used(self, species: str) -> bool:
        return self._fallback_used[normalize_name(species)]

    def spliced_count(self, species: str) -> int:
        return self._spliced_count[normalize_name(species)]

    def apply_revealed_move(self, species: str, move: str, *, turn: int) -> None:
        norm = normalize_name(species)
        move = normalize_name(move)
        if norm in self._observed_moves and move not in self._observed_moves[norm]:
            self._observed_moves[norm].append(move)
        self._apply_hard_constraint(species, "move", f"move:{move}", turn, lambda candidate: move in candidate.moves)

    def apply_revealed_item(self, species: str, item: str, *, turn: int) -> None:
        norm = normalize_name(species)
        item = normalize_name(item)
        if norm in self._observed_item:
            self._observed_item[norm] = item
        self._apply_hard_constraint(species, "item", f"item:{item}", turn, lambda candidate: candidate.item == item)

    def apply_revealed_ability(self, species: str, ability: str, *, turn: int) -> None:
        norm = normalize_name(species)
        ability = normalize_name(ability)
        if norm in self._observed_ability:
            self._observed_ability[norm] = ability
        self._apply_hard_constraint(species, "ability", f"ability:{ability}", turn, lambda candidate: candidate.ability == ability)

    def apply_revealed_tera(self, species: str, tera_type: str, *, turn: int) -> None:
        norm = normalize_name(species)
        tera_type = normalize_name(tera_type)
        if norm in self._observed_tera:
            self._observed_tera[norm] = tera_type
        self._apply_hard_constraint(species, "tera", f"tera:{tera_type}", turn, lambda candidate: candidate.tera_type == tera_type)

    def apply_impossible_item(self, species: str, item: str, *, turn: int) -> None:
        norm = normalize_name(species)
        item = normalize_name(item)
        if norm not in self._impossible_items or not item or item in self._impossible_items[norm]:
            return
        self._impossible_items[norm].add(item)
        self._apply_hard_constraint(species, "item", f"not-item:{item}", turn, lambda candidate: candidate.item != item)

    def apply_impossible_ability(self, species: str, ability: str, *, turn: int) -> None:
        norm = normalize_name(species)
        ability = normalize_name(ability)
        if norm not in self._impossible_abilities or not ability or ability in self._impossible_abilities[norm]:
            return
        self._impossible_abilities[norm].add(ability)
        self._apply_hard_constraint(species, "ability", f"not-ability:{ability}", turn, lambda candidate: candidate.ability != ability)

    def apply_cannot_have_choice(self, species: str, choice_items: tuple[str, ...] | set[str], *, turn: int) -> None:
        norm = normalize_name(species)
        if norm not in self._cannot_have_choice or self._cannot_have_choice[norm]:
            return
        self._cannot_have_choice[norm] = True
        blocked = {normalize_name(i) for i in choice_items}
        self._apply_hard_constraint(species, "item", "not-item:choice", turn, lambda candidate: candidate.item not in blocked)

    def apply_damage_likelihood(self, species: str, likelihoods: Mapping[str, float], *, turn: int) -> None:
        entries = self._species(species)
        for entry in entries:
            likelihood = likelihoods.get(entry.key, 0.0)
            if not isfinite(likelihood) or likelihood < 0:
                raise ValueError("Damage likelihoods must be finite and non-negative")
            entry.posterior_weight *= likelihood
        _normalized, fallback_used = self._normalize(species, restore_on_zero=True)
        self._record(species, EvidenceRecord(turn, "damage", "damage-likelihood", ("evs", "nature", "item", "ability"), False, tuple(sorted(likelihoods.items())), fallback_used))

    def apply_speed_order(self, species: str, speeds: Mapping[str, int], *, reference_speed: int, opponent_moved_first: bool, turn: int) -> None:
        if reference_speed <= 0:
            raise ValueError("Reference speed must be positive")
        # Equality remains possible due to speed ties. Priority, Trick Room,
        # Tailwind, paralysis, and temporary ability modifiers must be screened
        # by the protocol layer before it calls this raw-speed constraint.
        if opponent_moved_first:
            def allowed(entry):
                return speeds.get(entry.key, -1) >= reference_speed
        else:
            def allowed(entry):
                return speeds.get(entry.key, float("inf")) <= reference_speed
        self._apply_hard_constraint(species, "speed", f"speed-order:{reference_speed}", turn, lambda candidate: allowed(self._entry_for(species, candidate)))

    def _apply_hard_constraint(self, species: str, variable: str, observation: str, turn: int, predicate) -> None:
        norm = normalize_name(species)
        self._hard_constraints[norm].append((variable, predicate))
        entries = self._species(species)
        for entry in entries:
            if not predicate(entry.candidate):
                entry.posterior_weight = 0.0
        _normalized, fallback_used = self._normalize(species, restore_on_zero=True)
        self._record(species, EvidenceRecord(turn, "reveal" if variable != "speed" else "speed", observation, (variable,), True, fallback_used=fallback_used))

    def _score_constraints(self, norm: str, entries: list[PosteriorCandidate]) -> list[int]:
        constraints = self._hard_constraints.get(norm, [])
        scores = []
        for entry in entries:
            s = 0
            for var, pred in constraints:
                try:
                    ok = bool(pred(entry.candidate))
                except Exception:
                    ok = False
                if ok:
                    s += 2 if var != "speed" else 1
            scores.append(s)
        return scores

    def _splice_candidates(self, norm: str, entries: list[PosteriorCandidate]) -> bool:
        from fp import constants
        from fp.data.sets.base import PokemonMoveset, PokemonSet, PredictedPokemonSet

        obs_moves = self._observed_moves.get(norm, [])
        obs_item = self._observed_item.get(norm)
        obs_ability = self._observed_ability.get(norm)
        obs_tera = self._observed_tera.get(norm)
        if not (obs_moves or obs_item or obs_ability or obs_tera):
            return False

        imp_items = self._impossible_items.get(norm, set())
        imp_abilities = self._impossible_abilities.get(norm, set())
        no_choice = self._cannot_have_choice.get(norm, False)

        scores = self._score_constraints(norm, entries) if self._hard_constraints.get(norm) else [0] * len(entries)
        ranked = sorted(
            zip(scores, entries),
            key=lambda pair: (-pair[0], -pair[1].prior_weight),
        )[:4]

        existing_keys = {entry.key for entry in entries}
        spliced: list[PosteriorCandidate] = []
        for _score, parent in ranked:
            c = parent.candidate
            item = obs_item or c.item
            if not obs_item and (item in imp_items or (no_choice and item in constants.CHOICE_ITEMS)):
                item = "leftovers" if "leftovers" not in imp_items else "heavydutyboots"
            ability = obs_ability or c.ability
            if not obs_ability and ability in imp_abilities:
                continue
            moves = (
                ("transform",)
                if norm == "ditto"
                else tuple((obs_moves + [m for m in c.moves if m not in obs_moves])[:4])
            )
            ps = PokemonSet(
                ability=ability,
                item=item,
                nature=c.nature,
                evs=c.evs,
                count=parent.prior_weight,
                tera_type=obs_tera or c.tera_type,
            )
            if not PredictedPokemonSet(pkmn_set=ps, pkmn_moveset=PokemonMoveset(moves=moves)).set_makes_logical_sense():
                continue
            cand = PdlSetCandidate(
                weight=parent.prior_weight,
                ability=ability,
                item=item,
                nature=c.nature,
                evs=c.evs,
                moves=moves,
                tera_type=obs_tera or c.tera_type,
            )
            if cand.encoded in existing_keys:
                continue
            existing_keys.add(cand.encoded)
            spliced.append(PosteriorCandidate(cand, parent.prior_weight, parent.prior_weight))

        if not spliced:
            return False
        for entry in entries:
            entry.posterior_weight = 0.0
        entries.extend(spliced)
        self._spliced_count[norm] += len(spliced)
        return True

    def _normalize(self, species: str, *, restore_on_zero: bool = False) -> tuple[bool, bool]:
        norm = normalize_name(species)
        entries = self._species(species)
        total = sum(entry.posterior_weight for entry in entries)
        fallback_used = False
        if total <= 0 and restore_on_zero:
            if self._allow_splicing and self._splice_candidates(norm, entries):
                total = sum(entry.posterior_weight for entry in entries)
            else:
                fallback_used = True
                self._fallback_used[norm] = True
                constraints = self._hard_constraints.get(norm, [])
                if constraints:
                    scores = self._score_constraints(norm, entries)
                    max_score = max(scores, default=0)
                    if max_score > 0:
                        for entry, s in zip(entries, scores):
                            entry.posterior_weight = entry.prior_weight if s == max_score else 0.0
                    else:
                        for entry in entries:
                            entry.posterior_weight = entry.prior_weight
                else:
                    for entry in entries:
                        entry.posterior_weight = entry.prior_weight
                total = sum(entry.posterior_weight for entry in entries)
        if total <= 0:
            return False, False
        for entry in entries:
            entry.posterior_weight /= total
        return True, fallback_used

    def _record(self, species: str, evidence: EvidenceRecord) -> None:
        self._evidence[normalize_name(species)].append(evidence)

    def _species(self, species: str) -> list[PosteriorCandidate]:
        normalized = normalize_name(species)
        if normalized not in self._by_species:
            raise KeyError(f"No PDL posterior exists for {normalized}")
        return self._by_species[normalized]

    def _entry_for(self, species: str, candidate: PdlSetCandidate) -> PosteriorCandidate:
        return next(entry for entry in self._species(species) if entry.candidate is candidate)
