//! Layered (Sugiyama) graph layout for `<flow>`.
//!
//! The module knows nothing about scene nodes: it works on extents along the
//! *main* axis (the direction ranks advance) and the *cross* axis, so every
//! flow direction shares one implementation.

use std::collections::{BTreeMap, BTreeSet};

/// Barycenter sweeps over the whole graph; each is one pass down and one up.
const ORDER_SWEEPS: usize = 12;
/// Coordinate sweeps that align each rank with one neighbour rank at a time.
const ALIGN_SWEEPS: usize = 8;
/// Final sweeps that balance every vertex between both neighbour ranks.
const BALANCE_SWEEPS: usize = 4;

/// A position or size along the two flow axes.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct Extent {
    pub main: f64,
    pub cross: f64,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Edge {
    pub from: usize,
    pub to: usize,
    /// Space the edge needs between its ranks, for a label.
    pub min_gap: f64,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Spacing {
    /// Between neighbours of one rank, and between disconnected components.
    pub gap: f64,
    /// Minimum distance between two ranks.
    pub rank_gap: f64,
}

/// Lay out a directed graph. Returns the top-left of every node and the total
/// extent. Cycles, self-loops, parallel edges and disconnected parts are fine.
pub(crate) fn layout_graph(
    sizes: &[Extent],
    edges: &[Edge],
    spacing: Spacing,
) -> (Vec<Extent>, Extent) {
    let mut positions = vec![Extent::default(); sizes.len()];
    let mut total = Extent::default();
    for (index, members) in components(sizes.len(), edges).iter().enumerate() {
        let local: BTreeMap<usize, usize> =
            members.iter().enumerate().map(|(i, n)| (*n, i)).collect();
        let local_sizes: Vec<Extent> = members.iter().map(|n| sizes[*n]).collect();
        let local_edges: Vec<Edge> = edges
            .iter()
            .filter(|edge| edge.from != edge.to)
            .filter_map(|edge| {
                Some(Edge {
                    from: *local.get(&edge.from)?,
                    to: *local.get(&edge.to)?,
                    min_gap: edge.min_gap,
                })
            })
            .collect();
        let (placed, extent) = layout_component(&local_sizes, &local_edges, spacing);
        let offset = if index == 0 {
            0.0
        } else {
            total.cross + spacing.gap
        };
        for (node, position) in members.iter().zip(placed) {
            positions[*node] = Extent {
                main: position.main,
                cross: position.cross + offset,
            };
        }
        total.main = total.main.max(extent.main);
        total.cross = offset + extent.cross;
    }
    (positions, total)
}

/// Weakly connected components, ordered by their first node.
fn components(count: usize, edges: &[Edge]) -> Vec<Vec<usize>> {
    let mut neighbours = vec![Vec::new(); count];
    for edge in edges {
        neighbours[edge.from].push(edge.to);
        neighbours[edge.to].push(edge.from);
    }
    let mut seen = vec![false; count];
    let mut out = Vec::new();
    for start in 0..count {
        if std::mem::replace(&mut seen[start], true) {
            continue;
        }
        let mut members = vec![start];
        let mut cursor = 0;
        while let Some(node) = members.get(cursor).copied() {
            cursor += 1;
            for next in &neighbours[node] {
                if !std::mem::replace(&mut seen[*next], true) {
                    members.push(*next);
                }
            }
        }
        members.sort_unstable();
        out.push(members);
    }
    out
}

/// Reverse the back edges of a depth-first search, and merge the parallel
/// edges that remain. The result is acyclic.
fn acyclic_edges(count: usize, edges: &[Edge]) -> BTreeMap<(usize, usize), f64> {
    let mut successors = vec![Vec::new(); count];
    let mut has_input = vec![false; count];
    for edge in edges {
        successors[edge.from].push(edge.to);
        has_input[edge.to] = true;
    }
    // Starting from real sources keeps the authored direction wherever the
    // graph has one; nodes only reachable through a cycle follow in order.
    let starts = (0..count)
        .filter(|n| !has_input[*n])
        .chain((0..count).filter(|n| has_input[*n]));

    #[derive(Clone, Copy, PartialEq)]
    enum Visit {
        New,
        Active,
        Done,
    }
    let mut visit = vec![Visit::New; count];
    let mut back = BTreeSet::new();
    for start in starts {
        if visit[start] != Visit::New {
            continue;
        }
        visit[start] = Visit::Active;
        // An explicit stack: long chains must not overflow the call stack.
        let mut stack = vec![(start, 0)];
        while let Some((node, next)) = stack.last_mut() {
            let node = *node;
            let Some(target) = successors[node].get(*next).copied() else {
                visit[node] = Visit::Done;
                stack.pop();
                continue;
            };
            *next += 1;
            match visit[target] {
                Visit::New => {
                    visit[target] = Visit::Active;
                    stack.push((target, 0));
                }
                Visit::Active => {
                    back.insert((node, target));
                }
                Visit::Done => {}
            }
        }
    }

    let mut merged = BTreeMap::new();
    for edge in edges {
        let key = if back.contains(&(edge.from, edge.to)) {
            (edge.to, edge.from)
        } else {
            (edge.from, edge.to)
        };
        let min_gap: &mut f64 = merged.entry(key).or_default();
        *min_gap = min_gap.max(edge.min_gap);
    }
    merged
}

/// Longest-path ranks. Sources are then pulled next to their first successor
/// so a late input does not drag an edge across the whole graph.
fn assign_ranks(count: usize, edges: &BTreeMap<(usize, usize), f64>) -> Vec<usize> {
    let mut successors = vec![Vec::new(); count];
    let mut inputs = vec![0usize; count];
    for (from, to) in edges.keys() {
        successors[*from].push(*to);
        inputs[*to] += 1;
    }
    let sources: Vec<usize> = (0..count).filter(|n| inputs[*n] == 0).collect();
    let mut ranks = vec![0usize; count];
    let mut queue = sources.clone();
    let mut cursor = 0;
    while let Some(node) = queue.get(cursor).copied() {
        cursor += 1;
        for next in &successors[node] {
            ranks[*next] = ranks[*next].max(ranks[node] + 1);
            inputs[*next] -= 1;
            if inputs[*next] == 0 {
                queue.push(*next);
            }
        }
    }
    for source in sources {
        if let Some(first) = successors[source].iter().map(|n| ranks[*n]).min() {
            ranks[source] = first - 1;
        }
    }
    ranks
}

/// Ranked graph in which every edge connects adjacent ranks. Vertices past
/// `real` are dummies that reserve a channel for a longer edge.
struct Layers {
    real: usize,
    order: Vec<Vec<usize>>,
    above: Vec<Vec<usize>>,
    below: Vec<Vec<usize>>,
}

impl Layers {
    fn new(ranks: &[usize], edges: &BTreeMap<(usize, usize), f64>) -> Self {
        let real = ranks.len();
        let rank_count = ranks.iter().max().map_or(0, |rank| rank + 1);
        // Sort key: a dummy starts out beside the edge's source.
        let mut keyed: Vec<Vec<(usize, usize)>> = vec![Vec::new(); rank_count];
        for (node, rank) in ranks.iter().enumerate() {
            keyed[*rank].push((node, node));
        }
        let mut layers = Self {
            real,
            order: Vec::new(),
            above: vec![Vec::new(); real],
            below: vec![Vec::new(); real],
        };
        for (from, to) in edges.keys() {
            let mut previous = *from;
            for layer in &mut keyed[ranks[*from] + 1..ranks[*to]] {
                let dummy = layers.above.len();
                layers.above.push(Vec::new());
                layers.below.push(Vec::new());
                layer.push((*from, dummy));
                layers.link(previous, dummy);
                previous = dummy;
            }
            layers.link(previous, *to);
        }
        layers.order = keyed
            .into_iter()
            .map(|mut layer| {
                layer.sort_unstable();
                layer.into_iter().map(|(_, vertex)| vertex).collect()
            })
            .collect();
        layers
    }

    fn link(&mut self, upper: usize, lower: usize) {
        self.below[upper].push(lower);
        self.above[lower].push(upper);
    }

    fn slots(&self) -> Vec<usize> {
        let mut slots = vec![0; self.above.len()];
        for layer in &self.order {
            for (slot, vertex) in layer.iter().enumerate() {
                slots[*vertex] = slot;
            }
        }
        slots
    }

    fn crossings(&self) -> usize {
        let slots = self.slots();
        self.order
            .windows(2)
            .map(|pair| {
                // Inversions among lower endpoints, counted with a Fenwick tree.
                let mut tree = vec![0usize; pair[1].len() + 1];
                let mut seen = 0;
                let mut crossings = 0;
                for upper in &pair[0] {
                    let mut lower: Vec<usize> =
                        self.below[*upper].iter().map(|v| slots[*v]).collect();
                    lower.sort_unstable();
                    for slot in &lower {
                        let mut index = slot + 1;
                        let mut not_after = 0;
                        while index > 0 {
                            not_after += tree[index];
                            index &= index - 1;
                        }
                        crossings += seen - not_after;
                    }
                    for slot in &lower {
                        let mut index = slot + 1;
                        while index < tree.len() {
                            tree[index] += 1;
                            index += index.isolate_lowest_one();
                        }
                        seen += 1;
                    }
                }
                crossings
            })
            .sum()
    }

    /// Barycenter ordering that keeps the best arrangement seen.
    fn minimize_crossings(&mut self) {
        let mut best = self.order.clone();
        let mut fewest = self.crossings();
        for _ in 0..ORDER_SWEEPS {
            if fewest == 0 {
                break;
            }
            for downward in [true, false] {
                let ranks = self.order.len();
                for step in 1..ranks {
                    let rank = if downward { step } else { ranks - 1 - step };
                    self.sort_rank(rank, downward);
                }
                let crossings = self.crossings();
                if crossings < fewest {
                    fewest = crossings;
                    best.clone_from(&self.order);
                }
            }
        }
        self.order = best;
    }

    fn sort_rank(&mut self, rank: usize, by_above: bool) {
        let slots = self.slots();
        let links = if by_above { &self.above } else { &self.below };
        let mut keyed: Vec<(f64, usize)> = self.order[rank]
            .iter()
            .map(|vertex| {
                let linked = &links[*vertex];
                let key = if linked.is_empty() {
                    slots[*vertex] as f64
                } else {
                    linked.iter().map(|v| slots[*v] as f64).sum::<f64>() / linked.len() as f64
                };
                (key, *vertex)
            })
            .collect();
        // Stable: ties keep their current, document-derived order.
        keyed.sort_by(|a, b| a.0.total_cmp(&b.0));
        self.order[rank] = keyed.into_iter().map(|(_, vertex)| vertex).collect();
    }

    /// Cross-axis centers: each rank is repeatedly moved to the least-squares
    /// optimum for its neighbours, subject to the minimum separations.
    fn cross_centers(&self, sizes: &[Extent], gap: f64) -> Vec<f64> {
        let half = |vertex: usize| sizes.get(vertex).map_or(0.0, |size| size.cross / 2.0);
        // Offsets of each vertex when its rank is packed tightly.
        let mut packed = vec![0.0; self.above.len()];
        for layer in &self.order {
            for pair in layer.windows(2) {
                packed[pair[1]] = packed[pair[0]] + half(pair[0]) + gap + half(pair[1]);
            }
        }
        let mut centers = packed.clone();
        let ranks = self.order.len();
        let mut settle = |rank: usize, use_above: bool, use_below: bool| {
            let targets: Vec<(f64, f64)> = self.order[rank]
                .iter()
                .map(|vertex| {
                    let above = self.above[*vertex].iter().filter(|_| use_above);
                    let below = self.below[*vertex].iter().filter(|_| use_below);
                    let (sum, count) = above.chain(below).fold((0.0, 0.0), |(sum, count), v| {
                        (sum + centers[*v], count + 1.0)
                    });
                    if count == 0.0 {
                        // Nothing to align with: stay put, but yield easily.
                        (centers[*vertex] - packed[*vertex], 0.1)
                    } else {
                        // Dummies pull harder so that long edges run straight.
                        let weight = if *vertex < self.real { 1.0 } else { 4.0 };
                        (sum / count - packed[*vertex], weight)
                    }
                })
                .collect();
            for (vertex, base) in self.order[rank].iter().zip(isotonic(&targets)) {
                centers[*vertex] = base + packed[*vertex];
            }
        };
        for _ in 0..ALIGN_SWEEPS {
            for rank in 1..ranks {
                settle(rank, true, false);
            }
            for rank in (0..ranks.saturating_sub(1)).rev() {
                settle(rank, false, true);
            }
        }
        for _ in 0..BALANCE_SWEEPS {
            for rank in 0..ranks {
                settle(rank, true, true);
            }
        }
        centers
    }
}

/// Weighted least-squares fit of a non-decreasing sequence to
/// `(target, weight)` pairs, by pooling adjacent violators.
fn isotonic(targets: &[(f64, f64)]) -> Vec<f64> {
    let mut pools: Vec<(f64, f64, usize)> = Vec::new();
    for (target, weight) in targets {
        let mut pool = (*target, *weight, 1);
        while let Some(previous) = pools.last().copied() {
            if previous.0 <= pool.0 {
                break;
            }
            pools.pop();
            let weight = previous.1 + pool.1;
            let mean = (previous.0 * previous.1 + pool.0 * pool.1) / weight;
            pool = (mean, weight, previous.2 + pool.2);
        }
        pools.push(pool);
    }
    pools
        .into_iter()
        .flat_map(|(value, _, count)| std::iter::repeat_n(value, count))
        .collect()
}

fn layout_component(sizes: &[Extent], edges: &[Edge], spacing: Spacing) -> (Vec<Extent>, Extent) {
    let edges = acyclic_edges(sizes.len(), edges);
    let ranks = assign_ranks(sizes.len(), &edges);
    let mut layers = Layers::new(&ranks, &edges);
    layers.minimize_crossings();
    let centers = layers.cross_centers(sizes, spacing.gap);

    let rank_count = layers.order.len();
    let mut depth = vec![0.0_f64; rank_count];
    for (rank, size) in ranks.iter().zip(sizes) {
        depth[*rank] = depth[*rank].max(size.main);
    }
    let mut gaps = vec![spacing.rank_gap; rank_count.saturating_sub(1)];
    for ((from, to), min_gap) in &edges {
        let middle = (ranks[*from] + ranks[*to] - 1) / 2;
        gaps[middle] = gaps[middle].max(*min_gap);
    }
    let mut starts = vec![0.0_f64; rank_count];
    for rank in 1..rank_count {
        starts[rank] = starts[rank - 1] + depth[rank - 1] + gaps[rank - 1];
    }

    let low = (0..sizes.len())
        .map(|n| centers[n] - sizes[n].cross / 2.0)
        .fold(f64::INFINITY, f64::min);
    let positions: Vec<Extent> = (0..sizes.len())
        .map(|n| Extent {
            main: starts[ranks[n]] + (depth[ranks[n]] - sizes[n].main) / 2.0,
            cross: centers[n] - sizes[n].cross / 2.0 - low,
        })
        .collect();
    let extent = positions
        .iter()
        .zip(sizes)
        .fold(Extent::default(), |extent, (position, size)| Extent {
            main: extent.main.max(position.main + size.main),
            cross: extent.cross.max(position.cross + size.cross),
        });
    (positions, extent)
}
