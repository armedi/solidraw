//! `<note anchor>` placement.

mod common;

use common::{Scene, overlap, scene};
use serde_json::json;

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

#[test]
fn a_note_missing_anchor_stays_in_normal_layout() {
    let scene = scene(json!([["col", {},
        ["note", {"id": "n"}, "text"],
        ["box", {"id": "after", "w": 10, "h": 10}]]]));
    assert_close(scene.rect("n").y, 0.0);
    assert!(scene.rect("after").y >= scene.rect("n").bottom());
}
