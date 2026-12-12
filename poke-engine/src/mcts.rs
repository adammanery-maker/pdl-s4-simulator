use crate::engine::evaluate::evaluate;
use crate::engine::generate_instructions::generate_instructions_from_move_pair;
use crate::engine::state::MoveChoice;
use crate::instruction::StateInstructions;
use crate::state::State;
use rand::prelude::*;
use rand::rng;
use rand::rngs::StdRng;
use std::collections::HashMap;
use std::time::Duration;

fn sigmoid(x: f32) -> f32 {
    // Tuned so that ~200 points is very close to 1.0
    1.0 / (1.0 + (-0.0125 * x).exp())
}

#[derive(Debug)]
pub struct Node {
    pub root: bool,
    pub parent: *mut Node,
    pub times_visited: u32,

    // represents the instructions & s1/s2 moves that led to this node from the parent
    pub instructions: StateInstructions,
    pub s1_choice: u8,
    pub s2_choice: u8,

    // represents the total score and number of visits for this node
    // de-coupled for s1 and s2
    pub s1_options: Option<Vec<MoveNode>>,
    pub s2_options: Option<Vec<MoveNode>>,
}

impl Node {
    fn new() -> Node {
        Node {
            root: false,
            parent: std::ptr::null_mut(),
            instructions: StateInstructions::default(),
            times_visited: 0,
            s1_choice: 0,
            s2_choice: 0,
            s1_options: None,
            s2_options: None,
        }
    }
    unsafe fn populate(&mut self, s1_options: Vec<MoveChoice>, s2_options: Vec<MoveChoice>) {
        let s1_options_vec: Vec<MoveNode> = s1_options
            .iter()
            .map(|x| MoveNode {
                move_choice: x.clone(),
                total_score: 0.0,
                visits: 0,
                prior: 0.0,
                value_bias: 0.0,
            })
            .collect();
        let s2_options_vec: Vec<MoveNode> = s2_options
            .iter()
            .map(|x| MoveNode {
                move_choice: x.clone(),
                total_score: 0.0,
                visits: 0,
                prior: 0.0,
                value_bias: 0.0,
            })
            .collect();

        self.s1_options = Some(s1_options_vec);
        self.s2_options = Some(s2_options_vec);
    }

    pub fn maximize_ucb_for_side(&self, side_map: &[MoveNode]) -> usize {
        let mut choice = 0;
        let mut best_ucb1 = f32::MIN;
        for (index, node) in side_map.iter().enumerate() {
            let this_ucb1 = node.ucb1(self.times_visited);
            if this_ucb1 > best_ucb1 {
                best_ucb1 = this_ucb1;
                choice = index;
            }
        }
        choice
    }

    pub unsafe fn selection(
        &mut self,
        state: &mut State,
        children: &mut HashMap<(usize, usize, usize), Box<[Node]>>,
        rng: &mut impl Rng,
    ) -> (*mut Node, usize, usize) {
        if self.s1_options.is_none() {
            let (s1_options, s2_options) = state.get_all_options();
            self.populate(s1_options, s2_options);
        }

        let s1_mc_index = self.maximize_ucb_for_side(self.s1_options.as_ref().unwrap());
        let s2_mc_index = self.maximize_ucb_for_side(self.s2_options.as_ref().unwrap());
        let key = (self as *mut Node as usize, s1_mc_index, s2_mc_index);
        match children.get_mut(&key) {
            Some(child_vector) => {
                let child_vec_ptr = child_vector as *mut Box<[Node]>;
                let chosen_child = self.sample_node(child_vec_ptr, rng);
                state.apply_instructions(&(*chosen_child).instructions.instruction_list);
                (*chosen_child).selection(state, children, rng)
            }
            None => (self as *mut Node, s1_mc_index, s2_mc_index),
        }
    }

    /// Diagnostic-only selection with an optional side-one root visit floor.
    /// Once every root action reaches the floor, it is identical to normal
    /// selection. Descendant selection always remains ordinary UCB.
    pub unsafe fn selection_diagnostic(
        &mut self,
        state: &mut State,
        children: &mut HashMap<(usize, usize, usize), Box<[Node]>>,
        rng: &mut impl Rng,
        root_visit_floor: u32,
        side_one_path: &mut Vec<String>,
    ) -> (*mut Node, usize, usize) {
        if self.s1_options.is_none() {
            let (s1_options, s2_options) = state.get_all_options();
            self.populate(s1_options, s2_options);
        }

        let s1_options = self.s1_options.as_ref().unwrap();
        let s1_mc_index = if self.root && root_visit_floor > 0 {
            s1_options
                .iter()
                .enumerate()
                .filter(|(_, option)| option.visits < root_visit_floor)
                .min_by_key(|(index, option)| (option.visits, *index))
                .map(|(index, _)| index)
                .unwrap_or_else(|| self.maximize_ucb_for_side(s1_options))
        } else {
            self.maximize_ucb_for_side(s1_options)
        };
        let s2_mc_index = self.maximize_ucb_for_side(self.s2_options.as_ref().unwrap());
        side_one_path.push(
            s1_options[s1_mc_index]
                .move_choice
                .to_string(&state.side_one),
        );
        let key = (self as *mut Node as usize, s1_mc_index, s2_mc_index);
        match children.get_mut(&key) {
            Some(child_vector) => {
                let child_vec_ptr = child_vector as *mut Box<[Node]>;
                let chosen_child = self.sample_node(child_vec_ptr, rng);
                state.apply_instructions(&(*chosen_child).instructions.instruction_list);
                (*chosen_child).selection_diagnostic(state, children, rng, 0, side_one_path)
            }
            None => (self as *mut Node, s1_mc_index, s2_mc_index),
        }
    }

    unsafe fn sample_node(&self, move_vector: *mut Box<[Node]>, rng: &mut impl Rng) -> *mut Node {
        let nodes = &mut **move_vector;

        let total_weight: f32 = nodes
            .iter()
            .map(|n| n.instructions.percentage.max(0.0))
            .sum();

        let mut threshold = rng.random_range(0.0..total_weight);

        for node in nodes.iter_mut() {
            threshold -= node.instructions.percentage.max(0.0);
            if threshold <= 0.0 {
                return node as *mut Node;
            }
        }

        // fallback: return last node (handles float rounding issues that can come up)
        &mut nodes[nodes.len() - 1] as *mut Node
    }

    pub unsafe fn expand(
        &mut self,
        state: &mut State,
        s1_move_index: usize,
        s2_move_index: usize,
        children: &mut HashMap<(usize, usize, usize), Box<[Node]>>,
        rng: &mut impl Rng,
    ) -> *mut Node {
        let s1_move = &self.s1_options.as_ref().unwrap()[s1_move_index].move_choice;
        let s2_move = &self.s2_options.as_ref().unwrap()[s2_move_index].move_choice;
        // if the battle is over or both moves are none there is no need to expand
        if (state.battle_is_over() != 0.0 && !self.root)
            || (s1_move == &MoveChoice::None && s2_move == &MoveChoice::None)
        {
            return self as *mut Node;
        }
        let should_branch_on_damage = self.root || (*self.parent).root;
        let mut new_instructions =
            generate_instructions_from_move_pair(state, s1_move, s2_move, should_branch_on_damage);
        let mut this_pair_vec = Vec::with_capacity(new_instructions.len());
        for state_instructions in new_instructions.drain(..) {
            let mut new_node = Node::new();
            new_node.parent = self;
            new_node.instructions = state_instructions;
            new_node.s1_choice = s1_move_index as u8;
            new_node.s2_choice = s2_move_index as u8;
            this_pair_vec.push(new_node);
        }

        // sample a node from the new instruction list.
        // this is the node that the rollout will be done on.
        // into_boxed_slice drops the Vec's spare capacity and, more importantly,
        // makes it a type that cannot be resized, which ensures the node
        // addresses are stable for the children map keys
        let mut boxed = this_pair_vec.into_boxed_slice();
        let new_node_ptr = self.sample_node(&mut boxed, rng);
        state.apply_instructions(&(*new_node_ptr).instructions.instruction_list);

        let key = (self as *mut Node as usize, s1_move_index, s2_move_index);
        children.insert(key, boxed);
        new_node_ptr
    }

    pub unsafe fn backpropagate(&mut self, score: f32, state: &mut State) {
        self.times_visited += 1;
        if self.root {
            return;
        }

        let parent_s1_movenode =
            &mut (*self.parent).s1_options.as_mut().unwrap()[self.s1_choice as usize];
        let s1_score = if (*self.parent).root
            && score != 0.0
            && score != 1.0
            && parent_s1_movenode.value_bias != 0.0
        {
            (score + parent_s1_movenode.value_bias).clamp(0.0, 1.0)
        } else {
            score
        };
        parent_s1_movenode.total_score += s1_score;
        parent_s1_movenode.visits += 1;

        let parent_s2_movenode =
            &mut (*self.parent).s2_options.as_mut().unwrap()[self.s2_choice as usize];
        parent_s2_movenode.total_score += 1.0 - score;
        parent_s2_movenode.visits += 1;

        state.reverse_instructions(&self.instructions.instruction_list);
        (*self.parent).backpropagate(score, state);
    }

    pub fn rollout(&mut self, state: &mut State, root_eval: &f32) -> f32 {
        let battle_is_over = state.battle_is_over();
        if battle_is_over == 0.0 {
            let eval = evaluate(state);
            sigmoid(eval - root_eval)
        } else {
            if battle_is_over == -1.0 {
                0.0
            } else {
                battle_is_over
            }
        }
    }
}

#[derive(Debug)]
pub struct MoveNode {
    pub move_choice: MoveChoice,
    pub total_score: f32,
    pub visits: u32,
    pub prior: f32,
    pub value_bias: f32,
}

impl MoveNode {
    pub fn ucb1(&self, parent_visits: u32) -> f32 {
        if self.visits == 0 {
            return f32::INFINITY;
        }
        let q = self.total_score / self.visits as f32;
        if self.prior > 0.0 {
            q + 1.5 * self.prior * (parent_visits as f32).sqrt() / (1.0 + self.visits as f32)
        } else {
            q + (2.0 * (parent_visits as f32).ln() / self.visits as f32).sqrt()
        }
    }
    pub fn average_score(&self) -> f32 {
        let score = self.total_score / self.visits as f32;
        score
    }
}

#[derive(Clone)]
pub struct MctsSideResult {
    pub move_choice: MoveChoice,
    pub total_score: f32,
    pub visits: u32,
}

impl MctsSideResult {
    pub fn average_score(&self) -> f32 {
        if self.visits == 0 {
            return 0.0;
        }
        let score = self.total_score / self.visits as f32;
        score
    }
}

pub struct MctsResult {
    pub s1: Vec<MctsSideResult>,
    pub s2: Vec<MctsSideResult>,
    pub iteration_count: u32,
}

/// Diagnostic-only structural information keyed by the side-one root action.
///
/// A depth is the number of expanded simultaneous move-pair transitions from
/// the root to the evaluated leaf. A joint move resolution is one transition,
/// regardless of how many stochastic instruction outcomes it has.
#[derive(Clone, Debug, Default)]
pub struct RootActionTreeStats {
    pub direct_move_pairs: u32,
    pub descendant_nodes: u64,
    pub evaluated_leaves: u64,
    pub terminal_leaves: u64,
    pub static_leaves: u64,
    pub leaf_depths: Vec<u16>,
    pub leaf_turn_depths: Vec<u16>,
}

#[derive(Clone, Debug, Default)]
pub struct PathPrefixStats {
    pub evaluations: u64,
    pub total_utility: f32,
    pub max_continuation_depth: u16,
}

#[derive(Clone, Debug, Default)]
pub struct MctsDiagnostics {
    pub roots: Vec<RootActionTreeStats>,
    pub focus_root_action: Option<String>,
    pub path_prefixes: HashMap<Vec<String>, PathPrefixStats>,
}

pub struct MctsDiagnosticResult {
    pub result: MctsResult,
    pub diagnostics: MctsDiagnostics,
    pub root_visit_floor: u32,
}

fn mcts_iteration(
    root_node: &mut Node,
    state: &mut State,
    root_eval: &f32,
    children: &mut HashMap<(usize, usize, usize), Box<[Node]>>,
    rng: &mut impl Rng,
) {
    let (mut new_node, s1_move, s2_move) = unsafe { root_node.selection(state, children, rng) };
    new_node = unsafe { (*new_node).expand(state, s1_move, s2_move, children, rng) };
    let rollout_result = unsafe { (*new_node).rollout(state, root_eval) };
    unsafe { (*new_node).backpropagate(rollout_result, state) }
}

enum SearchLimit {
    Time(Duration),
    Iterations(u32),
}

fn run_mcts_loop(
    root_node: &mut Node,
    state: &mut State,
    root_eval: &f32,
    children: &mut HashMap<(usize, usize, usize), Box<[Node]>>,
    limit: SearchLimit,
    rng: &mut impl Rng,
) {
    let start_time = std::time::Instant::now();
    loop {
        let batch = match limit {
            SearchLimit::Iterations(n) => (n.saturating_sub(root_node.times_visited)).min(1000),
            SearchLimit::Time(_) => 1000,
        };
        if batch == 0 { break; }
        for _ in 0..batch {
            mcts_iteration(root_node, state, root_eval, children, rng);
        }
        if root_node.times_visited >= 10_000_000 {
            break;
        }
        match limit {
            SearchLimit::Time(max_time) => {
                if start_time.elapsed() >= max_time {
                    break;
                }
            }
            SearchLimit::Iterations(n) => {
                if root_node.times_visited >= n {
                    break;
                }
            }
        }
    }
}

fn apply_priors(nodes: Option<&mut Vec<MoveNode>>, priors: Option<&[f32]>) {
    let (Some(nodes), Some(priors)) = (nodes, priors) else {
        return;
    };
    let total: f32 = nodes
        .iter()
        .zip(priors.iter())
        .map(|(_, p)| p.max(0.0))
        .sum();
    if total <= 0.0 {
        return;
    }
    for (node, p) in nodes.iter_mut().zip(priors.iter()) {
        node.prior = p.max(0.0) / total;
    }
}

fn apply_value_biases(nodes: Option<&mut Vec<MoveNode>>, biases: Option<&[f32]>) {
    let (Some(nodes), Some(biases)) = (nodes, biases) else {
        return;
    };
    for (node, b) in nodes.iter_mut().zip(biases.iter()) {
        node.value_bias = *b;
    }
}

fn perform_mcts_with_rng(
    state: &mut State,
    side_one_options: Vec<MoveChoice>,
    side_two_options: Vec<MoveChoice>,
    max_time: Duration,
    max_iterations: u32,
    rng: &mut impl Rng,
    s1_priors: Option<&[f32]>,
    s2_priors: Option<&[f32]>,
    s1_value_biases: Option<&[f32]>,
) -> MctsResult {
    let mut root_node = Node::new();
    unsafe { root_node.populate(side_one_options, side_two_options); }
    apply_priors(root_node.s1_options.as_mut(), s1_priors);
    apply_priors(root_node.s2_options.as_mut(), s2_priors);
    apply_value_biases(root_node.s1_options.as_mut(), s1_value_biases);
    root_node.root = true;
    let mut children: HashMap<(usize, usize, usize), Box<[Node]>> = HashMap::new();
    let root_eval = evaluate(state);
    let search_limit = if max_iterations > 0 {
        SearchLimit::Iterations(max_iterations)
    } else {
        SearchLimit::Time(max_time)
    };
    run_mcts_loop(&mut root_node, state, &root_eval, &mut children, search_limit, rng);
    result_from_root(&root_node)
}

pub fn perform_mcts(
    state: &mut State,
    side_one_options: Vec<MoveChoice>,
    side_two_options: Vec<MoveChoice>,
    max_time: Duration,
    max_iterations: u32,
) -> MctsResult {
    perform_mcts_with_priors(state, side_one_options, side_two_options, max_time, max_iterations, None, None, None)
}

pub fn perform_mcts_with_priors(
    state: &mut State,
    side_one_options: Vec<MoveChoice>,
    side_two_options: Vec<MoveChoice>,
    max_time: Duration,
    max_iterations: u32,
    s1_priors: Option<&[f32]>,
    s2_priors: Option<&[f32]>,
    s1_value_biases: Option<&[f32]>,
) -> MctsResult {
    let mut random = rng();
    perform_mcts_with_rng(
        state,
        side_one_options,
        side_two_options,
        max_time,
        max_iterations,
        &mut random,
        s1_priors,
        s2_priors,
        s1_value_biases,
    )
}

/// Production-equivalent single-threaded MCTS with an exact iteration budget
/// and caller-owned deterministic RNG seed. This deliberately shares the
/// ordinary selection/expansion/rollout/backpropagation path above; unlike the
/// diagnostic collector it records no extra tree metrics.
pub fn perform_mcts_seeded(
    state: &mut State,
    side_one_options: Vec<MoveChoice>,
    side_two_options: Vec<MoveChoice>,
    iterations: u32,
    seed: u64,
) -> MctsResult {
    perform_mcts_seeded_with_priors(state, side_one_options, side_two_options, iterations, seed, None, None, None)
}

pub fn perform_mcts_seeded_with_priors(
    state: &mut State,
    side_one_options: Vec<MoveChoice>,
    side_two_options: Vec<MoveChoice>,
    iterations: u32,
    seed: u64,
    s1_priors: Option<&[f32]>,
    s2_priors: Option<&[f32]>,
    s1_value_biases: Option<&[f32]>,
) -> MctsResult {
    let mut random = StdRng::seed_from_u64(seed);
    perform_mcts_with_rng(
        state,
        side_one_options,
        side_two_options,
        Duration::ZERO,
        iterations,
        &mut random,
        s1_priors,
        s2_priors,
        s1_value_biases,
    )
}

fn result_from_root(root_node: &Node) -> MctsResult {
    MctsResult {
        s1: root_node
            .s1_options
            .as_ref()
            .unwrap()
            .iter()
            .map(|v| MctsSideResult {
                move_choice: v.move_choice.clone(),
                total_score: v.total_score,
                visits: v.visits,
            })
            .collect(),
        s2: root_node
            .s2_options
            .as_ref()
            .unwrap()
            .iter()
            .map(|v| MctsSideResult {
                move_choice: v.move_choice.clone(),
                total_score: v.total_score,
                visits: v.visits,
            })
            .collect(),
        iteration_count: root_node.times_visited,
    }
}

unsafe fn root_action_and_depth(node: *mut Node, root_choice: usize) -> (usize, u16, u16) {
    let mut current = node;
    let mut depth: u16 = 0;
    let mut turn_depth: u16 = 0;
    loop {
        if (*current).root {
            return (root_choice, depth, turn_depth);
        }
        depth += 1;
        let parent = (*current).parent;
        let s1_opt = (*parent)
            .s1_options
            .as_ref()
            .and_then(|opts| opts.get((*current).s1_choice as usize))
            .map(|m| m.move_choice);
        let s2_opt = (*parent)
            .s2_options
            .as_ref()
            .and_then(|opts| opts.get((*current).s2_choice as usize))
            .map(|m| m.move_choice);
        if matches!(s1_opt, Some(m) if m != MoveChoice::None)
            && matches!(s2_opt, Some(m) if m != MoveChoice::None)
        {
            turn_depth += 1;
        }
        if (*parent).root {
            return ((*current).s1_choice as usize, depth, turn_depth);
        }
        current = parent;
    }
}

/// Exact-iteration, seeded MCTS used only by the Phase 3 diagnostic harness.
/// It deliberately reuses normal selection, expansion, rollout and
/// backpropagation unchanged; production `perform_mcts` does not call this.
pub fn perform_mcts_with_diagnostics(
    state: &mut State,
    side_one_options: Vec<MoveChoice>,
    side_two_options: Vec<MoveChoice>,
    iterations: u32,
    seed: u64,
    root_visit_floor: u32,
    focus_root_action: Option<String>,
) -> MctsDiagnosticResult {
    let mut root_node = Node::new();
    let root_count = side_one_options.len();
    unsafe {
        root_node.populate(side_one_options, side_two_options);
    }
    root_node.root = true;
    let root_eval = evaluate(state);
    let mut children: HashMap<(usize, usize, usize), Box<[Node]>> = HashMap::new();
    let mut diagnostics = MctsDiagnostics {
        roots: vec![RootActionTreeStats::default(); root_count],
        focus_root_action,
        path_prefixes: HashMap::new(),
    };
    let mut rng = StdRng::seed_from_u64(seed);

    while root_node.times_visited < iterations && root_node.times_visited < 10_000_000 {
        let mut side_one_path = Vec::with_capacity(5);
        let (selected_node, s1_move, s2_move) = unsafe {
            root_node.selection_diagnostic(
                state,
                &mut children,
                &mut rng,
                root_visit_floor,
                &mut side_one_path,
            )
        };
        let (root_action, selected_depth, selected_turn_depth) =
            unsafe { root_action_and_depth(selected_node, s1_move) };
        let expansion_key = (selected_node as usize, s1_move, s2_move);
        let had_branch = children.contains_key(&expansion_key);
        let selected_is_root = unsafe { (*selected_node).root };
        let new_node =
            unsafe { (*selected_node).expand(state, s1_move, s2_move, &mut children, &mut rng) };
        let (leaf_action, expanded_depth, expanded_turn_depth) =
            unsafe { root_action_and_depth(new_node, s1_move) };
        debug_assert_eq!(root_action, leaf_action);
        let leaf_depth = expanded_depth.max(selected_depth);
        let leaf_turn_depth = expanded_turn_depth.max(selected_turn_depth);
        let terminal = state.battle_is_over() != 0.0;
        let stats = &mut diagnostics.roots[root_action];
        stats.evaluated_leaves += 1;
        if terminal {
            stats.terminal_leaves += 1;
        } else {
            stats.static_leaves += 1;
        }
        stats.leaf_depths.push(leaf_depth);
        stats.leaf_turn_depths.push(leaf_turn_depth);
        if !had_branch && new_node != selected_node {
            let branch_len = children
                .get(&expansion_key)
                .map(|branch| branch.len())
                .unwrap_or(0);
            stats.descendant_nodes += branch_len as u64;
            if selected_is_root {
                stats.direct_move_pairs += 1;
            }
        }
        let rollout_result = unsafe { (*new_node).rollout(state, &root_eval) };
        if diagnostics
            .focus_root_action
            .as_ref()
            .is_some_and(|focus| side_one_path.first() == Some(focus))
        {
            for length in 1..=usize::min(5, side_one_path.len()) {
                let stats = diagnostics
                    .path_prefixes
                    .entry(side_one_path[..length].to_vec())
                    .or_default();
                stats.evaluations += 1;
                stats.total_utility += rollout_result;
                stats.max_continuation_depth = stats.max_continuation_depth.max(leaf_depth);
            }
        }
        unsafe { (*new_node).backpropagate(rollout_result, state) };
    }

    MctsDiagnosticResult {
        result: result_from_root(&root_node),
        diagnostics,
        root_visit_floor,
    }
}

#[cfg(test)]
mod diagnostic_tests {
    use super::{perform_mcts_seeded, perform_mcts_with_diagnostics};
    use crate::state::State;

    #[test]
    fn diagnostic_root_floor_visits_each_action_before_unrestricted_ucb() {
        let mut state = State::default();
        let (s1, s2) = state.root_get_all_options();
        assert!(
            s1.len() > 1,
            "default state must expose multiple root actions"
        );
        let root_count = s1.len();
        let result = perform_mcts_with_diagnostics(&mut state, s1, s2, 100, 7, 2, None);

        assert_eq!(result.result.iteration_count, 100);
        assert_eq!(result.diagnostics.roots.len(), root_count);
        assert!(result.result.s1.iter().all(|option| option.visits >= 2));
    }

    #[test]
    fn diagnostic_mcts_accounts_for_every_fixed_iteration() {
        let mut state = State::default();
        let (s1, s2) = state.root_get_all_options();
        let result = perform_mcts_with_diagnostics(&mut state, s1, s2, 100, 7, 0, None);

        assert_eq!(result.result.iteration_count, 100);
        assert_eq!(
            result
                .result
                .s1
                .iter()
                .map(|option| option.visits)
                .sum::<u32>(),
            100
        );
        assert_eq!(
            result
                .diagnostics
                .roots
                .iter()
                .map(|root| root.evaluated_leaves)
                .sum::<u64>(),
            100
        );
    }

    #[test]
    fn seeded_ordinary_mcts_is_repeatable_and_exact() {
        let mut first = State::default();
        let (first_s1, first_s2) = first.root_get_all_options();
        let first_result = perform_mcts_seeded(&mut first, first_s1, first_s2, 137, 42);
        let mut second = State::default();
        let (second_s1, second_s2) = second.root_get_all_options();
        let second_result = perform_mcts_seeded(&mut second, second_s1, second_s2, 137, 42);
        assert_eq!(first_result.iteration_count, 137);
        assert_eq!(first_result.iteration_count, second_result.iteration_count);
        assert_eq!(first_result.s1.len(), second_result.s1.len());
        for (left, right) in first_result.s1.iter().zip(second_result.s1.iter()) {
            assert_eq!(left.visits, right.visits);
            assert_eq!(left.total_score, right.total_score);
        }
        assert_eq!(first_result.s1.iter().map(|entry| entry.visits).sum::<u32>(), 137);
    }

    #[test]
    fn root_priors_none_matches_baseline_and_biases_visits_when_set() {
        use super::perform_mcts_seeded_with_priors;

        let mut base_s = State::default();
        let (s1, s2) = base_s.root_get_all_options();
        let base_res = perform_mcts_seeded(&mut base_s, s1.clone(), s2.clone(), 200, 99);

        let mut none_s = State::default();
        let none_res = perform_mcts_seeded_with_priors(&mut none_s, s1.clone(), s2.clone(), 200, 99, None, None, None);
        for (a, b) in base_res.s1.iter().zip(none_res.s1.iter()) {
            assert_eq!(a.visits, b.visits);
            assert_eq!(a.total_score, b.total_score);
        }

        if s1.len() > 1 {
            let mut biased = vec![0.01_f32; s1.len()];
            biased[s1.len() - 1] = 0.99;
            let mut prior_s = State::default();
            let prior_res = perform_mcts_seeded_with_priors(
                &mut prior_s,
                s1,
                s2,
                200,
                99,
                Some(&biased),
                None,
                None,
            );
            assert!(prior_res.s1.last().unwrap().visits > 0);
        }
    }

    #[test]
    fn root_value_bias_none_matches_baseline_and_biases_visits_when_set() {
        use super::perform_mcts_seeded_with_priors;

        let mut base_s = State::default();
        let (s1, s2) = base_s.root_get_all_options();
        let base_res = perform_mcts_seeded(&mut base_s, s1.clone(), s2.clone(), 200, 77);

        let zero_biases = vec![0.0_f32; s1.len()];
        let mut zero_s = State::default();
        let zero_res = perform_mcts_seeded_with_priors(
            &mut zero_s,
            s1.clone(),
            s2.clone(),
            200,
            77,
            None,
            None,
            Some(&zero_biases),
        );
        for (a, b) in base_res.s1.iter().zip(zero_res.s1.iter()) {
            assert_eq!(a.visits, b.visits);
            assert_eq!(a.total_score, b.total_score);
        }

        if s1.len() > 1 {
            let mut biases = vec![-0.25_f32; s1.len()];
            biases[s1.len() - 1] = 0.25;
            let mut bias_s = State::default();
            let bias_res = perform_mcts_seeded_with_priors(
                &mut bias_s,
                s1,
                s2,
                200,
                77,
                None,
                None,
                Some(&biases),
            );
            assert!(bias_res.s1.last().unwrap().visits > base_res.s1.last().unwrap().visits);
        }
    }
}
