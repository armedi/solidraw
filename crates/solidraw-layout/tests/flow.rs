//! `<flow>` graph layout and `<note anchor>` placement.

mod common;

use common::{Scene, overlap, scene};
use serde_json::{Value, json};

fn boxes(ids: &[&str]) -> Vec<Value> {
    ids.iter()
        .map(|id| json!(["box", {"id": id, "w": 80, "h": 40}]))
        .collect()
}

fn flow(props: Value, nodes: Vec<Value>, edges: &[(&str, &str)]) -> Value {
    let mut parts = vec![json!("flow"), props];
    parts.extend(nodes);
    parts.extend(
        edges
            .iter()
            .map(|(from, to)| json!(["arrow", {"from": from, "to": to}])),
    );
    Value::Array(parts)
}

fn assert_disjoint(scene: &Scene, ids: &[&str]) {
    for (index, a) in ids.iter().enumerate() {
        for b in &ids[index + 1..] {
            let (ra, rb) = (scene.rect(a), scene.rect(b));
            assert!(!overlap(&ra, &rb), "{a} {ra:?} overlaps {b} {rb:?}");
        }
    }
}

fn assert_close(actual: f64, expected: f64) {
    assert!(
        (actual - expected).abs() < 0.01,
        "expected {expected}, got {actual}"
    );
}

#[test]
fn diamond_graph_honors_direction_gap_and_rank_gap() {
    let edges = [("a", "b"), ("a", "c"), ("b", "d"), ("c", "d")];
    for (direction, horizontal, reversed) in [
        ("LR", true, false),
        ("right", true, false),
        ("left", true, true),
        ("TB", false, false),
        ("down", false, false),
        ("up", false, true),
    ] {
        let scene = scene(json!([flow(
            json!({"id": "f", "direction": direction, "gap": 30, "rankGap": 50}),
            boxes(&["a", "b", "c", "d"]),
            &edges,
        )]));
        // (main start, main end, cross start, cross end)
        let span = |id: &str| {
            let r = scene.rect(id);
            if horizontal {
                (r.x, r.right(), r.y, r.bottom())
            } else {
                (r.y, r.bottom(), r.x, r.right())
            }
        };
        let ranks = if reversed {
            [("d", "b"), ("b", "a")]
        } else {
            [("a", "b"), ("b", "d")]
        };
        for (first, second) in ranks {
            assert_close(span(second).0 - span(first).1, 50.0);
        }
        assert_close(span("b").0, span("c").0);
        assert_close(span("c").2 - span("b").3, 30.0);
        // Balanced: the single nodes sit halfway between the pair.
        let middle = (span("b").2 + span("c").3) / 2.0;
        for id in ["a", "d"] {
            assert_close((span(id).2 + span(id).3) / 2.0, middle);
        }
        let hull = scene.rect("a").union(&scene.rect("d"));
        let hull = hull.union(&scene.rect("b")).union(&scene.rect("c"));
        assert_eq!(scene.rect("f"), hull);
    }
}

#[test]
fn rich_nested_nodes_get_their_measured_size() {
    let service = json!(["col", {"id": "svc", "gap": 8, "pad": 10},
        ["box", {"id": "auth", "label": "Authentication"}],
        ["row", {"gap": 4}, ["box", {"label": "cache"}], ["box", {"id": "db", "label": "db"}]]]);
    let table = json!(["table", {"id": "users", "title": "users"},
        ["tr", {}, ["th", {}, "column"], ["th", {}, "type"]],
        ["tr", {"id": "email"}, ["td", {}, "email"], ["td", {}, "text not null"]]]);
    let alone = scene(json!([service, table]));
    for direction in ["LR", "TB"] {
        let flow = scene(json!([[
            "flow", {"direction": direction},
            ["box", {"id": "in", "label": "in"}], service, table,
            ["box", {"id": "out", "label": "out", "shape": "diamond"}],
            ["arrow", {"from": "in", "to": "auth"}],
            ["arrow", {"from": "db", "to": "email"}],
            ["arrow", {"from": "in", "to": "users"}],
            ["arrow", {"from": "users", "to": "out"}],
        ]]));
        assert_disjoint(&flow, &["in", "svc", "users", "out"]);
        for id in ["svc", "users", "auth", "email"] {
            let (inside, outside) = (flow.rect(id), alone.rect(id));
            assert_close(inside.w, outside.w);
            assert_close(inside.h, outside.h);
        }
        // The arrow between nested elements ranks the nodes containing them.
        let main = |id: &str| {
            let r = flow.rect(id);
            if direction == "LR" { r.x } else { r.y }
        };
        assert!(main("in") < main("svc"));
        assert!(main("svc") < main("users"));
        assert!(main("users") < main("out"));
        // Subtrees move as a whole.
        let (svc, auth) = (flow.rect("svc"), flow.rect("auth"));
        assert_close(auth.x - svc.x, alone.rect("auth").x - alone.rect("svc").x);
        assert_close(auth.y - svc.y, alone.rect("auth").y - alone.rect("svc").y);
    }
}

#[test]
fn cycles_and_self_loops_keep_the_authored_direction_where_possible() {
    let ids = ["start", "a", "b", "c"];
    let scene = scene(json!([flow(
        json!({"id": "f"}),
        boxes(&ids),
        &[
            ("start", "a"),
            ("a", "b"),
            ("b", "c"),
            ("c", "a"),
            ("b", "a"),
            ("c", "c"),
        ],
    )]));
    assert_disjoint(&scene, &ids);
    for pair in ids.windows(2) {
        assert!(scene.rect(pair[0]).right() < scene.rect(pair[1]).x);
    }
    assert_eq!(scene.result.arrows.len(), 6);
}

#[test]
fn a_graph_that_is_one_big_cycle_is_laid_out() {
    let ids: Vec<String> = (0..60).map(|n| format!("n{n}")).collect();
    let names: Vec<&str> = ids.iter().map(String::as_str).collect();
    let mut edges: Vec<(&str, &str)> = names.windows(2).map(|p| (p[0], p[1])).collect();
    edges.push((names[59], names[0]));
    let scene = scene(json!([flow(json!({}), boxes(&names), &edges)]));
    assert_disjoint(&scene, &names);
}

#[test]
fn disconnected_components_are_kept_apart() {
    let ids = ["a", "b", "c", "x", "y", "lone"];
    let scene = scene(json!([flow(
        json!({"gap": 20}),
        boxes(&ids),
        &[("a", "b"), ("a", "c"), ("x", "y"), ("y", "x")],
    )]));
    assert_disjoint(&scene, &ids);
    let first = scene.rect("b").union(&scene.rect("c"));
    let second = scene.rect("x").union(&scene.rect("y"));
    assert_close(second.y - first.bottom(), 20.0);
    assert_close(scene.rect("lone").y - second.bottom(), 20.0);
}

#[test]
fn ranks_are_ordered_to_avoid_crossings() {
    // Document order crosses every edge; swapping the targets crosses none.
    let scene = scene(json!([flow(
        json!({}),
        boxes(&["a", "b", "c", "x", "y", "z"]),
        &[("a", "z"), ("b", "y"), ("c", "x"), ("a", "y"), ("b", "x")],
    )]));
    let y = |id: &str| scene.rect(id).y;
    assert_eq!(y("a") < y("b"), y("z") < y("y"));
    assert_eq!(y("b") < y("c"), y("y") < y("x"));
}

#[test]
fn nudges_move_only_the_nudged_node_and_xy_is_ignored() {
    let edges = [("a", "b"), ("b", "c")];
    let plain = scene(json!([flow(json!({}), boxes(&["a", "b", "c"]), &edges)]));
    let mut nodes = boxes(&["a", "b", "c"]);
    nodes[1] = json!(["box", {"id": "b", "w": 80, "h": 40, "dx": 7, "dy": -9, "x": 500, "y": 500}]);
    let nudged = scene(json!([flow(json!({}), nodes, &edges)]));
    assert_eq!(nudged.rect("a"), plain.rect("a"));
    assert_eq!(nudged.rect("c"), plain.rect("c"));
    assert_close(nudged.rect("b").x, plain.rect("b").x + 7.0);
    assert_close(nudged.rect("b").y, plain.rect("b").y - 9.0);
}

#[test]
fn flow_composes_with_other_containers() {
    let inner = flow(
        json!({"id": "inner", "direction": "TB"}),
        boxes(&["a", "b"]),
        &[("a", "b")],
    );
    let scene = scene(
        json!([["frame", {"id": "frame", "title": "Frame", "pad": 20},
        ["row", {"gap": 10},
            ["flow", {"id": "outer"}, ["box", {"id": "in", "w": 50, "h": 30}], inner,
                ["arrow", {"from": "in", "to": "inner"}]],
            ["box", {"id": "after", "w": 50, "h": 30}]]]]),
    );
    let (outer, inner) = (scene.rect("outer"), scene.rect("inner"));
    assert!(scene.rect("in").right() < inner.x);
    assert!(scene.rect("a").bottom() < scene.rect("b").y);
    assert_close(outer.right(), inner.right());
    assert_close(scene.rect("after").x, outer.right() + 10.0);
    assert_close(
        scene.rect("frame").right(),
        scene.rect("after").right() + 20.0,
    );
}

#[test]
fn labels_widen_the_rank_gap_only_when_they_need_it() {
    let gap = |label: &str| {
        let scene = scene(json!([["flow", {"rankGap": 60},
            ["box", {"id": "a", "w": 40, "h": 30}], ["box", {"id": "b", "w": 40, "h": 30}],
            ["arrow", {"id": "e", "from": "a", "to": "b", "label": label}]]]));
        let label = scene.arrow("e").label_rect.unwrap();
        for id in ["a", "b"] {
            assert!(!overlap(&label, &scene.rect(id)));
        }
        scene.rect("b").x - scene.rect("a").right()
    };
    assert_close(gap("ok"), 60.0);
    assert!(gap("a considerably longer label") > 150.0);
}

#[test]
fn anchored_notes_sit_beside_their_target_and_take_no_space() {
    let target = json!(["box", {"id": "t", "w": 100, "h": 60}]);
    let after = json!(["box", {"id": "after", "w": 100, "h": 60}]);
    let bare = scene(json!([["col", {"gap": 10}, target, after]]));
    for side in ["top", "right", "bottom", "left"] {
        let scene = scene(json!([["col", {"gap": 10},
            ["note", {"id": "n", "anchor": "t", "side": side}, "why"], target, after]]));
        let (note, target) = (scene.rect("n"), scene.rect("t"));
        assert_eq!(target, bare.rect("t"));
        assert_eq!(scene.rect("after"), bare.rect("after"));
        let margin = solidraw_layout::NOTE_ANCHOR_MARGIN;
        match side {
            "top" => assert_close(target.y - note.bottom(), margin),
            "bottom" => assert_close(note.y - target.bottom(), margin),
            "left" => assert_close(target.x - note.right(), margin),
            _ => assert_close(note.x - target.right(), margin),
        }
        if matches!(side, "top" | "bottom") {
            assert_close(note.center().x, target.center().x);
        } else {
            assert_close(note.center().y, target.center().y);
        }
    }
}

#[test]
fn anchored_notes_avoid_each_other_and_pick_a_free_side() {
    let scene = scene(json!([["row", {"gap": 10},
        ["box", {"id": "t", "w": 100, "h": 60}], ["box", {"id": "next", "w": 100, "h": 60}],
        ["note", {"id": "auto", "anchor": "t"}, "auto"],
        ["note", {"id": "one", "anchor": "next", "side": "right"}, "one"],
        ["note", {"id": "two", "anchor": "next", "side": "right"}, "two"],
        ["note", {"id": "chained", "anchor": "two", "side": "bottom"}, "chained"]]]));
    assert_disjoint(&scene, &["t", "next", "auto", "one", "two", "chained"]);
    assert!(scene.rect("chained").y > scene.rect("two").bottom());
}

#[test]
fn notes_without_a_usable_anchor_stay_in_normal_layout() {
    for anchor in [
        json!(null),
        json!("nope"),
        json!("n"),
        json!("other"),
        json!(3),
    ] {
        let scene = scene(json!([["col", {},
            ["note", {"id": "n", "anchor": anchor}, "text"],
            ["note", {"id": "other", "anchor": "n"}, "text"],
            ["box", {"id": "after", "w": 10, "h": 10}]]]));
        assert_close(scene.rect("n").y, 0.0);
        assert!(scene.rect("after").y >= scene.rect("n").bottom());
    }
}
