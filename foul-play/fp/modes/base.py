import asyncio
import concurrent.futures
import hashlib
import json
import logging
import random
from copy import copy, deepcopy
from pathlib import Path

from fp import constants
from fp.battle.helpers import normalize_name
from fp.battle.state import Battle, Battler, LastUsedMove, Pokemon
from fp.config import FoulPlayConfig
from fp.constants import BattleType
from fp.data.sets import SmogonSets
from fp.search.main import find_best_move
from fp.websocket_client import PSWebsocketClient

logger = logging.getLogger(__name__)


def append_pdl_decision_capture(observed, context, request, selected_action):
    """Append an exact actor-private diagnostic input after action selection.

    The optional sidecar captures the observation *at live decision time*.
    It is needed because a raw Showdown protocol cannot necessarily recreate
    every client-side inference field. It records no opponent request or
    ground-truth audit and is never read by live search.
    """
    path = FoulPlayConfig.pdl_decision_bundle_path
    if not path:
        return
    payload = {
        "schemaVersion": 1,
        **(context or {}),
        "observation": observed.serialized,
        "observationSha256": observed.digest,
        "sourceRequestSha256": hashlib.sha256(
            json.dumps(request, sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest(),
        "selectedAction": selected_action,
    }
    destination = Path(path)
    destination.parent.mkdir(parents=True, exist_ok=True)
    with destination.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(payload, sort_keys=True, separators=(",", ":")) + "\n")


class BattleMode:
    name: str
    requires_team: bool

    def __deepcopy__(self, memo):
        # battle copies share the mode (and its datasets), matching the
        # behaviour of the module-level singletons this replaced
        return self

    async def start_battle(
        self, ps_websocket_client: PSWebsocketClient, pokemon_battle_type, team_dict
    ) -> Battle:
        raise NotImplementedError

    def search_params(self, battle) -> tuple[int, int]:
        raise NotImplementedError

    def prepare_battles(self, battle, num_battles) -> list[tuple[Battle, float]]:
        raise NotImplementedError

    def opponent_possible_mega_evolutions(
        self, battle: Battle, smogon_sets: SmogonSets
    ) -> list:
        mega_formes = battle.opponent.possible_mega_evolutions()
        mega_formes_to_select_from = []
        for pkmn, possible_mega_evos in mega_formes.items():
            for mega_info in possible_mega_evos:
                if not smogon_sets.mega_lower_usage_than_non_mega(pkmn, mega_info[0]):
                    mega_usage_rate = smogon_sets.get_raw_count(mega_info[0])
                    mega_formes_to_select_from.append(
                        (pkmn, mega_info, mega_usage_rate)
                    )

        return mega_formes_to_select_from

    def sample_mega_evolution(
        self, battle: Battle, index: int, smogon_sets: SmogonSets
    ):
        battler = battle.opponent
        if battler.mega_revealed():
            logger.info("Mega evolution already revealed for {}".format(battler.name))
            return

        mega_formes_to_select_from = self.opponent_possible_mega_evolutions(
            battle, smogon_sets
        )
        if not mega_formes_to_select_from:
            logger.info("No possible mega evolutions for {}".format(battler.name))
            return

        # Sample every mega in BSS team preview because we are in a bring 6 pick 3 scenario
        # It is likely that every possible mega does in fact have its mega stone
        if battle.mode.name == BattleType.BSS and battle.team_preview:
            to_mega = mega_formes_to_select_from
        else:
            to_mega = random.choices(
                mega_formes_to_select_from,
                weights=[i[2] for i in mega_formes_to_select_from],
            )

        mega_applied = {}
        for selected_mega, (mega_pkmn_name, mega_item), count in to_mega:
            # if a pokemon can mega-evolve into multiple formes, only get the most likely one
            if mega_applied.get(selected_mega, -1) > count:
                continue

            if battler.active.name == selected_mega:
                pkmn = battler.active
            else:
                pkmn = battler.find_pokemon_in_reserves(selected_mega)

            pkmn.item = mega_item
            pkmn.mega_name = mega_pkmn_name
            pkmn.revealed = True
            logger.info(
                "Sampled mega evolution {}->{} with item {} for battle {}".format(
                    selected_mega, mega_pkmn_name, mega_item, index
                )
            )
            mega_applied[selected_mega] = count

    def get_all_remaining_sets(self, pkmn) -> list:
        raise ValueError("Only random battles are supported")

    def dataset_possibilities(self, battle) -> tuple[list, list | None, bool]:
        raise NotImplementedError

    def assume_spread_for_speed_check(self, battle, battle_copy):
        raise NotImplementedError

    def add_revealed_pokemon(self, battle, pkmn):
        pass

    def check_zoroark_from_move(
        self, battle, side, pkmn, move_name, split_msg, zoroark_from_reserves
    ) -> Pokemon:
        return pkmn

    def check_zoroark_from_immune(self, battle, side, pkmn, zoroark_from_reserves):
        pass

    async def start_battle_common(
        self, ps_websocket_client: PSWebsocketClient, pokemon_battle_type
    ):
        battle_tag, opponent_name = await get_battle_tag_and_opponent(
            ps_websocket_client
        )
        if FoulPlayConfig.log_to_file:
            FoulPlayConfig.file_log_handler.do_rollover(
                "{}_{}.log".format(battle_tag, opponent_name)
            )

        battle = Battle(battle_tag)
        battle.opponent.account_name = opponent_name
        battle.pokemon_format = pokemon_battle_type
        battle.generation = battle.format_spec.generation
        battle.battle_type = battle.format_spec.battle_type
        battle.mode = self

        # wait until the opponent's identifier is received. This will be `p1` or `p2`.
        #
        # e.g.
        # '>battle-gen9randombattle-44733
        # |player|p1|OpponentName|2|'
        while True:
            msg = await ps_websocket_client.receive_message()
            if "|player|" in msg and battle.opponent.account_name in msg:
                battle.opponent.name = msg.split("|")[2]
                battle.user.name = constants.ID_LOOKUP[battle.opponent.name]
                break

        return battle, msg

    async def handle_team_preview(self, battle, ps_websocket_client):
        await handle_team_preview(battle, ps_websocket_client)


def format_decision(battle, decision):
    # Formats a decision for communication with Pokemon-Showdown
    # If the move can be used as a Z-Move, it will be

    if FoulPlayConfig.format_spec.pdl_s4:
        from fp.pdl.tera import filter_pdl_tera_decision

        if FoulPlayConfig.pdl_belief is None or not FoulPlayConfig.pdl_team_id:
            raise ValueError("gen9pdls4 requires loaded local PDL belief data and team id")
        decision = filter_pdl_tera_decision(
            battle, decision, FoulPlayConfig.pdl_belief, FoulPlayConfig.pdl_team_id
        )

    if decision.startswith(constants.SWITCH_STRING + " "):
        switch_pokemon = decision.split("switch ")[-1]
        for pkmn in battle.user.reserve:
            if pkmn.name == switch_pokemon:
                message = "/switch {}".format(pkmn.index)
                break
        else:
            raise ValueError("Tried to switch to: {}".format(switch_pokemon))
    else:
        tera = False
        mega = False
        if decision.endswith("-tera"):
            decision = decision.replace("-tera", "")
            tera = True
        elif decision.endswith("-mega"):
            decision = decision.replace("-mega", "")
            mega = True
        message = "/choose move {}".format(decision)

        if battle.user.active.can_mega_evo and mega:
            message = "{} {}".format(message, constants.MEGA)
        elif battle.user.active.can_ultra_burst:
            message = "{} {}".format(message, constants.ULTRA_BURST)

        # only dynamax on last pokemon
        if battle.user.active.can_dynamax and all(
            p.hp == 0 for p in battle.user.reserve
        ):
            message = "{} {}".format(message, constants.DYNAMAX)

        if tera:
            message = "{} {}".format(message, constants.TERASTALLIZE)

        if battle.user.active.get_move(decision).can_z:
            message = "{} {}".format(message, constants.ZMOVE)

    return [message, str(battle.rqid)]


async def async_pick_move(battle):
    # This is diagnostic metadata only.  It is derived from the acting side's
    # own request before that request is discarded at the observation boundary.
    # Search receives only the reconstructed ObservedBattleState plus these
    # scalar labels; it never receives the request itself.
    pdl_decision_context = None
    if battle.format_spec.pdl_s4:
        if battle.team_preview:
            category = "team-preview"
            active_species = "teampreview"
        elif battle.request_json and battle.request_json.get("forceSwitch"):
            category = "forced-switch"
            active_species = battle.user.active.name.lower() if battle.user.active else None
        else:
            category = "move"
            active_species = battle.user.active.name.lower() if battle.user.active else None
        ordinal = getattr(battle, "_pdl_next_decision_ordinal", 0)
        battle._pdl_next_decision_ordinal = ordinal + 1
        pdl_decision_context = {
            "actor": battle.user.name,
            "decisionOrdinal": ordinal,
            "requestType": category,
            "activeSpecies": active_species,
        }
        if getattr(FoulPlayConfig, "pdl_sun_policy", "none") != "none":
            pdl_decision_context["strategyPolicy"] = FoulPlayConfig.pdl_sun_policy
    battle_copy = deepcopy(battle)
    if not battle_copy.team_preview:
        battle_copy.user.update_from_request_json(battle_copy.request_json)

    observed = None
    original_request = battle_copy.request_json
    if battle_copy.format_spec.pdl_s4:
        from fp.pdl.observation import ObservedBattleState

        observed = ObservedBattleState.capture(battle_copy)
        logger.info(f"PDL_OBSERVATION schema=pdl.observed-battle.v1 digest={observed.digest}")
        battle_copy = observed.reconstruct(battle.mode)
        battle_copy.pdl_decision_evidence_context = pdl_decision_context

    loop = asyncio.get_event_loop()
    with concurrent.futures.ThreadPoolExecutor() as pool:
        best_move = await loop.run_in_executor(pool, find_best_move, battle_copy)
    if observed is not None:
        append_pdl_decision_capture(
            observed, pdl_decision_context, original_request, best_move
        )
    battle.user.last_selected_move = LastUsedMove(
        battle.user.active.name,
        best_move.removesuffix("-tera").removesuffix("-mega"),
        battle.turn,
    )
    return format_decision(battle_copy, best_move)


def resolve_forced_lead_slot(reserve, forced_lead: str) -> int:
    """Resolve a forced Team Preview lead (1-based slot or species name) into a 1-based slot."""
    raw = str(forced_lead).strip()
    if raw.isdigit():
        slot = int(raw)
        if 1 <= slot <= len(reserve):
            return slot
        raise ValueError(f"--forced-lead slot {slot} out of range 1..{len(reserve)}")
    target = normalize_name(raw)
    if not target:
        raise ValueError("--forced-lead cannot be empty")
    exact = [i + 1 for i, pkmn in enumerate(reserve) if normalize_name(pkmn.name) == target]
    if len(exact) == 1:
        return exact[0]
    prefix = [
        i + 1
        for i, pkmn in enumerate(reserve)
        if normalize_name(pkmn.name).startswith(target) or target.startswith(normalize_name(pkmn.name))
    ]
    if len(prefix) == 1:
        return prefix[0]
    available = [pkmn.name for pkmn in reserve]
    raise ValueError(f"--forced-lead {forced_lead!r} did not uniquely match reserve {available}")


async def handle_team_preview(battle, ps_websocket_client):
    forced_lead = getattr(FoulPlayConfig, "forced_lead", None)
    if forced_lead:
        choice_digit = resolve_forced_lead_slot(battle.user.reserve, forced_lead)
        pkmn_name = battle.user.reserve[choice_digit - 1].name
        battle._pdl_next_decision_ordinal = 1
        battle.user.last_selected_move = LastUsedMove(
            "teampreview", "switch {}".format(pkmn_name), battle.turn
        )
        team_list_indexes = list(range(1, len(battle.user.reserve) + 1))
        team_list_indexes.remove(choice_digit)
        message = [
            "/team {}{}|{}".format(
                choice_digit, "".join(str(x) for x in team_list_indexes), battle.rqid
            )
        ]
        logger.info("Forced team preview lead: slot %d (%s)", choice_digit, pkmn_name)
        await ps_websocket_client.send_message(battle.battle_tag, message)
        return

    battle_copy = deepcopy(battle)
    battle_copy.user.active = Pokemon.get_dummy()
    battle_copy.opponent.active = Pokemon.get_dummy()
    battle_copy.team_preview = True

    best_move = await async_pick_move(battle_copy)
    # `async_pick_move` received a throwaway preview clone. Continue its
    # diagnostic ordinal on the live battle for the first regular request.
    battle._pdl_next_decision_ordinal = getattr(battle_copy, "_pdl_next_decision_ordinal", 1)

    # because we copied the battle before sending it in, we need to update the last selected move here
    pkmn_name = battle.user.reserve[int(best_move[0].split()[1]) - 1].name
    battle.user.last_selected_move = LastUsedMove(
        "teampreview", "switch {}".format(pkmn_name), battle.turn
    )

    size_of_team = len(battle.user.reserve) + 1
    team_list_indexes = list(range(1, size_of_team))
    choice_digit = int(best_move[0].split()[-1])

    team_list_indexes.remove(choice_digit)
    message = [
        "/team {}{}|{}".format(
            choice_digit, "".join(str(x) for x in team_list_indexes), battle.rqid
        )
    ]

    await ps_websocket_client.send_message(battle.battle_tag, message)


async def get_battle_tag_and_opponent(ps_websocket_client: PSWebsocketClient):
    while True:
        msg = await ps_websocket_client.receive_message()
        split_msg = msg.split("|")
        first_msg = split_msg[0]
        if "battle" in first_msg:
            battle_tag = first_msg.replace(">", "").strip()
            user_name = FoulPlayConfig.username
            opponent_name = (
                split_msg[4].replace(user_name, "").replace("vs.", "").strip()
            )
            logger.info("Initialized {} against: {}".format(battle_tag, opponent_name))
            return battle_tag, opponent_name


async def get_first_request_json(
    ps_websocket_client: PSWebsocketClient, battle: Battle
):
    while True:
        msg = await ps_websocket_client.receive_message()
        msg_split = msg.split("|")
        if msg_split[1].strip() == "request" and msg_split[2].strip():
            user_json = json.loads(msg_split[2].strip("'"))
            battle.request_json = user_json
            battle.user.initialize_first_turn_user_from_json(user_json)
            battle.rqid = user_json[constants.RQID]
            return


def _switch_active_with_zoroark_from_reserves(
    opponent_side: Battler, zoroark_from_reserves: Pokemon
):
    """
    This is called when we are 100% sure that the opponent's active pkmn is a zoroark
    This swaps the active pkmn with the zoroark from the reserves

    Assumptions:
        - The `zoroark_from_reserves` MUST be in `opponent_side.reserve`
    """
    pkmn = opponent_side.active

    # any moves used by this pkmn since switching in need to be removed because we cannot guarantee that they
    # belong to this pkmn
    for mv in pkmn.moves_used_since_switch_in:
        logger.info(
            "Removing {} from {}'s moves because it is {}".format(
                mv, pkmn.name, zoroark_from_reserves.name
            )
        )
        pkmn.remove_move(mv)
        if zoroark_from_reserves.get_move(mv) is None:
            zoroark_from_reserves.add_move(mv)

    # set attributes on zoroark that were on the pokemon that we thought was zoroark
    # and clear those attributes from the pokemon that we thought was zoroark
    pkmn_hp_percent = float(pkmn.hp) / pkmn.max_hp
    zoroark_from_reserves.hp = zoroark_from_reserves.max_hp * pkmn_hp_percent
    zoroark_from_reserves.boosts = copy(pkmn.boosts)
    zoroark_from_reserves.status = pkmn.status
    zoroark_from_reserves.volatile_statuses = copy(pkmn.volatile_statuses)
    zoroark_from_reserves.terastallized = pkmn.terastallized
    zoroark_from_reserves.tera_type = pkmn.tera_type
    pkmn.boosts.clear()
    pkmn.status = None
    pkmn.volatile_statuses.clear()
    pkmn.volatile_status_durations.clear()

    if pkmn.terastallized:
        pkmn.terastallized = False
        pkmn.tera_type = None

    zoroark_from_reserves.zoroark_disguised_as = pkmn.name

    # swap the pkmn places
    opponent_side.reserve.append(pkmn)
    opponent_side.active = zoroark_from_reserves
    opponent_side.reserve.remove(zoroark_from_reserves)
