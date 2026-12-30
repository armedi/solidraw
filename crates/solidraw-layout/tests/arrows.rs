//! `<arrow>` endpoints, sides, shared ports, routes and labels.

mod common;

use common::{Scene, overlap, scene};
use serde_json::{Value, json};
use solidraw_core::{ArrowHead, CubicBezier, Path, PathSegment, Point, Rect, Side};
use solidraw_layout::Turn;

fn node(id: &str, x: f64, y: f64) -> Value {
    json!(["box", {"id": id, "x": x, "y": y, "w": 80, "h": 40}])
}

fn canvas(children: Vec<Value>) -> Scene {
    let mut parts = vec![json!("canvas"), json!({})];
    parts.extend(children);
    scene(json!([parts]))
}

fn end(path: &Path) -> Point {
    match *path.segments.last().unwrap() {
        PathSegment::Line { to } | PathSegment::Cubic { to, .. } => to,
    }
}

/// Densely sampled points of a path.
fn samples(path: &Path) -> Vec<Point> {
    let mut out = vec![path.start];
    for segment in &path.segments {
        let from = *out.last().unwrap();
        out.extend((1..=200).map(|n| {
            let t = f64::from(n) / 200.0;
            match *segment {
                PathSegment::Line { to } => from.lerp(to, t),
                PathSegment::Cubic { c1, c2, to } => CubicBezier::new(from, c1, c2, to).point_at(t),
            }
        }));
    }
    out
}

fn enters(path: &Path, rect: &Rect) -> bool {
    let inner = rect.inflate(-0.5);
    samples(path).iter().any(|point| inner.contains(*point))
}

fn on_border(point: Point, rect: &Rect) -> bool {
    rect.inflate(0.01).contains(point) && !rect.inflate(-0.01).contains(point)
}

fn is_orthogonal(path: &Path) -> bool {
    let mut from = path.start;
    path.segments.iter().all(|segment| match *segment {
        PathSegment::Line { to } => {
            let straight = (from.x - to.x).abs() < 1e-6 || (from.y - to.y).abs() < 1e-6;
            from = to;
            straight
        }
        PathSegment::Cubic { to, .. } => {
            from = to;
            true
        }
    })
}

fn curves(path: &Path) -> usize {
    path.segments
        .iter()
        .filter(|segment| matches!(segment, PathSegment::Cubic { .. }))
        .count()
}

#[test]
fn sides_follow_the_relative_position_unless_a_port_is_given() {
    for (x, y, from, to) in [
        (300.0, 10.0, Side::Right, Side::Left),
        (-300.0, 10.0, Side::Left, Side::Right),
        (10.0, 300.0, Side::Bottom, Side::Top),
        (10.0, -300.0, Side::Top, Side::Bottom),
    ] {
        let scene = canvas(vec![
            node("a", 0.0, 0.0),
            node("b", x, y),
            json!(["arrow", {"id": "auto", "from": "a", "to": "b"}]),
            json!(["arrow", {"id": "ports", "from": "a", "to": "b", "route": "ortho",
                "fromPort": "top", "toPort": "bottom"}]),
        ]);
        let auto = scene.arrow("auto");
        assert_eq!((auto.start_side, auto.end_side), (Some(from), Some(to)));
        assert!(on_border(auto.path.start, &scene.rect("a")));
        assert!(on_border(end(&auto.path), &scene.rect("b")));
        let ports = scene.arrow("ports");
        assert!((ports.path.start.y - scene.rect("a").y).abs() < 0.01);
        assert!((end(&ports.path).y - scene.rect("b").bottom()).abs() < 0.01);
        assert!(!enters(&ports.path, &scene.rect("a")));
        assert!(!enters(&ports.path, &scene.rect("b")));
    }
}

#[test]
fn flow_arrows_default_to_ortho_and_follow_the_ranks() {
    let scene = scene(json!([["flow", {"direction": "LR", "gap": 200},
        ["box", {"id": "a"}, "a"], ["box", {"id": "b"}, "b"], ["box", {"id": "c"}, "c"],
        ["arrow", {"id": "ab", "from": "a", "to": "b"}],
        ["arrow", {"id": "ac", "from": "a", "to": "c"}]]]));
    // The targets are much further away vertically than horizontally.
    let arrow = scene.arrow("ab");
    assert_eq!(arrow.route, solidraw_core::Route::Ortho);
    assert_eq!(
        (arrow.start_side, arrow.end_side),
        (Some(Side::Right), Some(Side::Left))
    );
    assert!(is_orthogonal(&arrow.path));
    assert_eq!(curves(&arrow.path), 2, "both corners are rounded");
}

#[test]
fn every_route_goes_around_obstacles() {
    for route in ["ortho", "elbow", "curve", "straight"] {
        let scene = canvas(vec![
            node("a", 0.0, 100.0),
            node("b", 500.0, 100.0),
            json!(["box", {"id": "wall", "x": 200, "y": -900, "w": 20, "h": 2000}]),
            json!(["box", {"id": "wall2", "x": 320, "y": 100, "w": 60, "h": 200}]),
            json!(["arrow", {"id": "e", "from": "a", "to": "b", "route": route}]),
        ]);
        let path = &scene.arrow("e").path;
        for id in ["a", "b", "wall", "wall2"] {
            assert!(!enters(path, &scene.rect(id)), "{route} enters {id}");
        }
        match route {
            "ortho" => assert!(is_orthogonal(path) && curves(path) > 0),
            "elbow" => assert!(is_orthogonal(path) && curves(path) == 0),
            "curve" => assert!(curves(path) > 0),
            _ => assert!(curves(path) == 0 && !is_orthogonal(path)),
        }
    }
}

#[test]
fn unobstructed_straight_and_curve_are_single_segments() {
    let scene = canvas(vec![
        node("a", 0.0, 0.0),
        node("b", 300.0, 200.0),
        json!(["arrow", {"id": "line", "from": "a", "to": "b", "route": "straight"}]),
        json!(["arrow", {"id": "curve", "from": "a", "to": "b", "route": "curve"}]),
    ]);
    let line = &scene.arrow("line").path;
    assert!(matches!(line.segments[..], [PathSegment::Line { .. }]));
    let curve = &scene.arrow("curve").path;
    let [PathSegment::Cubic { c1, c2, to }] = curve.segments[..] else {
        panic!("expected one cubic, got {curve:?}");
    };
    // Leaves and arrives perpendicular to the sides.
    assert!((c1.y - curve.start.y).abs() < 1e-9 && c1.x > curve.start.x);
    assert!((c2.y - to.y).abs() < 1e-9 && c2.x < to.x);
}

#[test]
fn bend_displaces_the_middle_of_a_curve() {
    let middle = |bend: f64| {
        let scene = canvas(vec![
            json!(["arrow", {"id": "e", "from": [0, 0], "to": {"x": 200, "y": 0},
                "route": "curve", "bend": bend}]),
        ]);
        let points = samples(&scene.arrow("e").path);
        points[points.len() / 2]
    };
    // Positive bends to the right of travel, which is down for y-down axes.
    assert!((middle(30.0).y - 30.0).abs() < 1e-6);
    assert!((middle(-30.0).y + 30.0).abs() < 1e-6);
    assert!(middle(0.0).y.abs() < 1e-6);
}

#[test]
fn arrows_sharing_a_side_are_spread_in_the_order_of_their_targets() {
    let scene = canvas(vec![
        node("hub", 0.0, 200.0),
        node("low", 300.0, 400.0),
        node("mid", 300.0, 200.0),
        node("high", 300.0, 0.0),
        json!(["arrow", {"id": "to_low", "from": "hub", "to": "low", "route": "ortho", "fromPort": "right"}]),
        json!(["arrow", {"id": "to_mid", "from": "hub", "to": "mid", "route": "ortho", "fromPort": "right"}]),
        json!(["arrow", {"id": "to_high", "from": "hub", "to": "high", "route": "ortho", "fromPort": "right"}]),
    ]);
    let hub = scene.rect("hub");
    let y = |id: &str| {
        let start = scene.arrow(id).path.start;
        assert!(on_border(start, &hub));
        start.y
    };
    assert!(y("to_mid") - y("to_high") >= 8.0);
    assert!(y("to_low") - y("to_mid") >= 8.0);
}

#[test]
fn opposite_and_parallel_arrows_do_not_share_endpoints_or_cross() {
    let scene = scene(
        json!([["flow", {}, ["box", {"id": "a"}, "a"], ["box", {"id": "b"}, "b"],
        ["arrow", {"id": "e0", "from": "a", "to": "b"}],
        ["arrow", {"id": "e1", "from": "b", "to": "a"}],
        ["arrow", {"id": "e2", "from": "a", "to": "b"}]]]),
    );
    let mut ys: Vec<f64> = ["e0", "e1", "e2"]
        .iter()
        .map(|id| {
            let path = &scene.arrow(id).path;
            assert!(
                (path.start.y - end(path).y).abs() < 0.01,
                "{id} is straight"
            );
            path.start.y
        })
        .collect();
    ys.sort_by(f64::total_cmp);
    assert!(ys[1] - ys[0] > 4.0 && ys[2] - ys[1] > 4.0);
}

#[test]
fn ports_touch_the_outline_of_shaped_boxes() {
    for shape in ["ellipse", "diamond"] {
        let mut children = vec![
            json!(["box", {"id": "s", "x": 0, "y": 0, "w": 120, "h": 100, "shape": shape}]),
            node("t", 400.0, 20.0),
        ];
        for id in ["e0", "e1", "e2"] {
            children.push(json!(["arrow", {"id": id, "from": "s", "to": "t"}]));
        }
        let scene = canvas(children);
        for id in ["e0", "e1", "e2"] {
            let start = scene.arrow(id).path.start;
            let (dx, dy) = ((start.x - 60.0) / 60.0, (start.y - 50.0) / 50.0);
            let distance = if shape == "ellipse" {
                dx.hypot(dy)
            } else {
                dx.abs() + dy.abs()
            };
            assert!((distance - 1.0).abs() < 1e-6, "{shape} {id} at {start:?}");
        }
    }
}

#[test]
fn waypoints_are_visited_in_order() {
    let waypoints = [Point::new(150.0, 200.0), Point::new(250.0, -80.0)];
    for route in ["ortho", "elbow", "curve", "straight"] {
        let scene = canvas(vec![
            node("a", 0.0, 0.0),
            node("b", 400.0, 0.0),
            json!(["arrow", {"id": "e", "from": "a", "to": "b", "route": route,
                "waypoints": [[150, 200], {"x": 250, "y": -80}]}]),
        ]);
        let points = samples(&scene.arrow("e").path);
        // A rounded corner passes just inside its waypoint.
        let visits = waypoints.map(|waypoint| {
            points
                .iter()
                .position(|point| point.distance(waypoint) < 4.0)
                .unwrap_or_else(|| panic!("{route} misses {waypoint:?}"))
        });
        assert!(visits[0] < visits[1]);
    }
}

#[test]
fn explicit_points_are_relative_to_the_parent() {
    let scene = scene(json!([["canvas", {"x": 100, "y": 50, "pad": 10},
        ["box", {"id": "a", "x": 0, "y": 0, "w": 40, "h": 40}],
        ["arrow", {"id": "e", "from": {"x": 60, "y": 20}, "to": [90, 25]}]]]));
    let arrow = scene.arrow("e");
    assert_eq!(arrow.path.start, Point::new(170.0, 80.0));
    assert_eq!(end(&arrow.path), Point::new(200.0, 85.0));
    assert_eq!((arrow.start_side, arrow.end_side), (None, None));
}

#[test]
fn labels_keep_clear_of_boxes_and_of_each_other() {
    let mut children = vec![node("a", 0.0, 0.0), node("b", 260.0, 0.0)];
    for id in ["e0", "e1", "e2"] {
        children.push(json!(["arrow", {"id": id, "from": "a", "to": "b", "label": "label", "route": "ortho"}]));
    }
    let scene = canvas(children);
    let labels: Vec<Rect> = ["e0", "e1", "e2"]
        .iter()
        .map(|id| {
            let arrow = scene.arrow(id);
            let label = arrow.label_rect.unwrap();
            assert_eq!(arrow.label_lines[0].text, "label");
            assert!(label.contains(arrow.label_lines[0].rect.center()));
            // Next to its own arrow.
            let nearest = arrow.path.nearest(label.center()).unwrap().distance;
            assert!(nearest <= label.w);
            label
        })
        .collect();
    for (index, label) in labels.iter().enumerate() {
        assert!(!overlap(label, &scene.rect("a")) && !overlap(label, &scene.rect("b")));
        for other in &labels[index + 1..] {
            assert!(!overlap(label, other), "{label:?} covers {other:?}");
        }
    }
}

#[test]
fn labels_of_close_parallel_arrows_do_not_cover_each_other() {
    // Neither label touches the other arrow, only the other label.
    let scene = canvas(vec![
        json!(["arrow", {"id": "e0", "from": [0, 0], "to": [300, 0], "label": "label"}]),
        json!(["arrow", {"id": "e1", "from": [0, 14], "to": [300, 14], "label": "label"}]),
    ]);
    let label = |id: &str| scene.arrow(id).label_rect.unwrap();
    assert!(!overlap(&label("e0"), &label("e1")));
}

#[test]
fn a_lone_label_sits_in_the_middle_of_its_arrow() {
    let scene = canvas(vec![
        node("a", 0.0, 0.0),
        node("b", 300.0, 0.0),
        json!(["arrow", {"id": "e", "from": "a", "to": "b", "label": "mid"}]),
    ]);
    let center = scene.arrow("e").label_rect.unwrap().center();
    assert!(center.distance(Point::new(190.0, 20.0)) < 0.01);
}

#[test]
fn arrows_into_a_container_and_onto_themselves_are_drawn() {
    let scene = scene(json!([["col", {"id": "outer", "pad": 60},
        ["box", {"id": "inner", "w": 80, "h": 40}],
        ["arrow", {"id": "in", "from": "outer", "to": "inner", "route": "ortho"}],
        ["arrow", {"id": "loop", "from": "inner", "to": "inner", "route": "ortho"}]]]));
    let inner = scene.rect("inner");
    let into = scene.arrow("in");
    assert!(on_border(into.path.start, &scene.rect("outer")));
    assert!(on_border(end(&into.path), &inner));
    assert!(!enters(&into.path, &inner));
    let own = scene.arrow("loop");
    assert!(own.path.bounds().w > 0.0 && own.path.bounds().h > 0.0);
    assert!(!enters(&own.path, &inner));
}

#[test]
fn heads_and_bounds_are_reported() {
    let scene = canvas(vec![
        json!(["arrow", {"id": "plain", "from": [0, 0], "to": [500, 0]}]),
        json!(["arrow", {"id": "styled", "from": [0, 0], "to": [0, 300],
            "startHead": "circle", "endHead": "none"}]),
        json!(["arrow", {"id": "broken", "from": "ghost", "to": [0, 0]}]),
    ]);
    let (plain, styled) = (scene.arrow("plain"), scene.arrow("styled"));
    assert_eq!(
        (plain.start_head, plain.end_head),
        (ArrowHead::None, ArrowHead::Arrow)
    );
    assert_eq!(
        (styled.start_head, styled.end_head),
        (ArrowHead::Circle, ArrowHead::None)
    );
    assert!(scene.result.arrow(scene.id("broken")).is_none());
    assert_eq!(scene.result.bounds, Rect::new(0.0, 0.0, 500.0, 300.0));
}

#[test]
fn routed_layout_round_trips_through_json() {
    let scene = canvas(vec![
        node("a", 0.0, 0.0),
        node("b", 300.0, 90.0),
        json!(["arrow", {"id": "e", "from": "a", "to": "b", "route": "ortho", "label": "x"}]),
    ]);
    let json = serde_json::to_string(&scene.result).unwrap();
    let back: solidraw_layout::LayoutResult = serde_json::from_str(&json).unwrap();
    assert_eq!(back, scene.result);
    let arrow = serde_json::to_value(scene.arrow("e")).unwrap();
    assert_eq!(arrow["route"], "ortho");
    assert_eq!(arrow["segments"][0]["type"], "line");
    assert!(arrow["start"]["x"].is_number() && arrow["labelRect"]["w"].is_number());
}

#[test]
fn arrows_attach_to_the_turned_outline_of_a_rotated_box() {
    for route in ["straight", "curve", "ortho"] {
        let scene = canvas(vec![
            json!(["box", {"id": "bar", "x": 0, "y": 200, "w": 200, "h": 30, "rotation": 90}]),
            node("b", 400.0, 195.0),
            json!(["arrow", {"id": "e", "from": "bar", "to": "b", "route": route}]),
        ]);
        let bar = scene.rect("bar").center();
        let arrow = scene.arrow("e");
        assert_eq!(arrow.start_side, Some(Side::Right));
        // Drawn 30 wide and 200 high.
        assert!(
            (arrow.path.start.x - (bar.x + 15.0)).abs() < 1e-6,
            "{route}: {:?} from {bar:?}",
            arrow.path.start
        );
        assert!((arrow.path.start.y - bar.y).abs() < 100.0);
        assert_eq!(arrow.path.segments.len(), 1, "{route} runs directly");
    }
}

#[test]
fn arrows_touch_a_slanted_outline() {
    let scene = canvas(vec![
        json!(["box", {"id": "a", "x": 100, "y": 100, "w": 200, "h": 40, "radius": 0, "rotation": 45}]),
        node("b", 500.0, 100.0),
        json!(["arrow", {"id": "e", "from": "a", "to": "b", "route": "straight"}]),
    ]);
    let center = scene.rect("a").center();
    let start = scene.arrow("e").path.start;
    // Turn the start back upright: it has to be on the box's border.
    let (dx, dy) = (start.x - center.x, start.y - center.y);
    let half = std::f64::consts::FRAC_1_SQRT_2;
    let upright = Point::new(center.x + (dx + dy) * half, center.y + (dy - dx) * half);
    assert!(
        on_border(upright, &scene.rect("a")),
        "{upright:?} is not on {:?}",
        scene.rect("a")
    );
    assert_eq!(scene.arrow("e").path.segments.len(), 1);
}

#[test]
fn an_arrow_inside_a_rotated_parent_reaches_a_box_outside_it() {
    let scene = canvas(vec![
        json!(["canvas", {"id": "in", "x": 100, "y": 100, "w": 200, "h": 200, "pad": 0, "rotation": 90},
            json!(["box", {"id": "a", "x": 80, "y": 80, "w": 40, "h": 40}]),
            json!(["arrow", {"id": "e", "from": "a", "to": "b", "route": "straight"}])
        ]),
        json!(["box", {"id": "b", "x": 500, "y": 180, "w": 80, "h": 40}]),
    ]);
    let turn = Turn::of(&scene.graph, &scene.result, scene.id("e"));
    let drawn = turn.point(end(&scene.arrow("e").path));
    assert!(
        on_border(drawn, &scene.rect("b")) && (drawn.x - scene.rect("b").x).abs() < 1e-6,
        "{drawn:?} should be on the left of {:?}",
        scene.rect("b")
    );
}

#[test]
fn a_note_keeps_clear_of_its_rotated_target() {
    let scene = canvas(vec![
        json!(["box", {"id": "bar", "x": 200, "y": 200, "w": 200, "h": 30, "rotation": 90}]),
        json!(["note", {"id": "n", "anchor": "bar", "side": "bottom"}, "Hi"]),
    ]);
    let bar = scene.rect("bar").center();
    let note = scene.rect("n");
    let gap = note.y - (bar.y + 100.0);
    assert!((0.0..40.0).contains(&gap), "gap below the bar is {gap}");
}

#[test]
fn a_direct_arrow_does_not_cross_the_fill_of_its_slanted_box() {
    for route in ["curve", "straight"] {
        for (from, to) in [("a", "b"), ("b", "a")] {
            let scene = canvas(vec![
                json!(["box", {"id": "a", "x": 100, "y": 100, "w": 200, "h": 30, "radius": 0, "rotation": 30}]),
                node("b", 420.0, 260.0),
                json!(["arrow", {"id": "e", "from": from, "to": to, "route": route}]),
            ]);
            let turn = Turn::of(&scene.graph, &scene.result, scene.id("a"));
            let inside = scene.rect("a").inflate(-0.5);
            let path = &scene.arrow("e").path;
            assert!(
                !samples(path)
                    .iter()
                    .any(|point| inside.contains(turn.undo_point(*point))),
                "{route} from {from} crosses the box: {path:?}"
            );
        }
    }
}

#[test]
fn a_note_in_a_rotated_parent_picks_a_side_that_is_free_as_drawn() {
    let scene = canvas(vec![
        json!(["canvas", {"id": "in", "x": 0, "y": 0, "w": 100, "h": 300, "pad": 0, "rotation": 90},
            json!(["note", {"id": "n", "anchor": "t"}, "Hi"])
        ]),
        json!(["box", {"id": "t", "x": 500, "y": 400, "w": 80, "h": 40}]),
        json!(["box", {"id": "below", "x": 440, "y": 450, "w": 200, "h": 100}]),
    ]);
    let turn = Turn::of(&scene.graph, &scene.result, scene.id("n"));
    let note = turn.bounds(scene.rect("n"));
    for name in ["t", "below"] {
        assert!(
            !note.intersects(&scene.rect(name)),
            "{note:?} covers {name}"
        );
    }
}

#[test]
fn a_rotated_note_is_placed_by_the_room_it_takes_as_drawn() {
    let note = |props: Value, others: Vec<Value>| {
        let mut all = json!({"id": "n", "anchor": "t", "w": 160, "h": 40, "rotation": 90});
        all.as_object_mut()
            .unwrap()
            .extend(props.as_object().unwrap().clone());
        let mut children = vec![
            json!(["box", {"id": "t", "x": 400, "y": 400, "w": 80, "h": 40}]),
            json!(["note", all, "Hi"]),
        ];
        children.extend(others);
        let scene = canvas(children);
        let turn = Turn::of(&scene.graph, &scene.result, scene.id("n"));
        (turn.bounds(scene.rect("n")), scene)
    };
    // Drawn 40 wide and 160 high, with the usual gap on each side.
    let upright = canvas(vec![
        node("t", 400.0, 400.0),
        json!(["note", {"id": "n", "anchor": "t", "side": "right"}, "Hi"]),
    ]);
    let gap = upright.rect("n").x - upright.rect("t").right();
    let (right, scene) = note(json!({"side": "right"}), vec![]);
    assert!((right.x - scene.rect("t").right() - gap).abs() < 1e-6);
    let (below, scene) = note(json!({"side": "bottom"}), vec![]);
    assert!((below.y - scene.rect("t").bottom() - gap).abs() < 1e-6);

    // Above the upright note on the right, but in the way of the turned one.
    let (picked, scene) = note(
        json!({}),
        vec![json!(["box", {"id": "o", "x": 485, "y": 345, "w": 80, "h": 30}])],
    );
    assert!(!picked.intersects(&scene.rect("o")), "{picked:?} covers it");
    assert!(!picked.intersects(&scene.rect("t")));
}
