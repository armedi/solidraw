use solidraw_core::{
    CubicBezier, Path, PathSegment, Point, Rect, nearest_on_cubic, nearest_on_polyline,
    nearest_on_segment,
};

#[test]
fn segment_distance_handles_interior_endpoints_and_degenerate() {
    let a = Point::new(0.0, 0.0);
    let b = Point::new(10.0, 0.0);

    let interior = nearest_on_segment(Point::new(4.0, 3.0), a, b);
    assert_eq!(interior.point, Point::new(4.0, 0.0));
    assert_eq!(interior.distance, 3.0);
    assert!((interior.t - 0.4).abs() < 1e-12);

    let beyond = nearest_on_segment(Point::new(-5.0, 4.0), a, b);
    assert_eq!(beyond.point, a);
    assert_eq!(beyond.t, 0.0);
    assert_eq!(beyond.distance, (25.0_f64 + 16.0).sqrt());

    let after = nearest_on_segment(Point::new(13.0, 4.0), a, b);
    assert_eq!(after.point, b);
    assert_eq!(after.t, 1.0);
    assert_eq!(after.distance, 5.0);

    let degenerate = nearest_on_segment(Point::new(3.0, 4.0), a, a);
    assert_eq!(degenerate.t, 0.0);
    assert_eq!(degenerate.point, a);
    assert_eq!(degenerate.distance, 5.0);
}

#[test]
fn polyline_hit_testing_picks_nearest_segment_and_breaks_ties_by_index() {
    let points = [
        Point::new(0.0, 0.0),
        Point::new(10.0, 0.0),
        Point::new(10.0, 10.0),
    ];
    assert_eq!(nearest_on_polyline(Point::new(0.0, 0.0), &[]), None);
    let single = nearest_on_polyline(Point::new(3.0, 4.0), &[Point::new(0.0, 0.0)]).unwrap();
    assert_eq!(single.segment, 0);
    assert_eq!(single.t, 0.0);
    assert_eq!(single.distance, 5.0);

    let hit = nearest_on_polyline(Point::new(8.0, 2.0), &points).unwrap();
    assert_eq!(hit.segment, 0);
    assert_eq!(hit.point, Point::new(8.0, 0.0));
    assert_eq!(hit.distance, 2.0);
    assert!((hit.t - 0.8).abs() < 1e-12);

    let corner = nearest_on_polyline(Point::new(12.0, 10.0), &points).unwrap();
    assert_eq!(corner.segment, 1);
    assert_eq!(corner.point, Point::new(10.0, 10.0));
    assert_eq!(corner.distance, 2.0);

    // A point equidistant from both segments at the shared corner belongs to
    // the lowest segment index.
    let tie = nearest_on_polyline(Point::new(10.0, 0.0), &points).unwrap();
    assert_eq!(tie.segment, 0);
    assert_eq!(tie.distance, 0.0);
}

#[test]
fn cubic_bezier_sampling_bounds_and_point_evaluation() {
    let line = CubicBezier::new(
        Point::new(0.0, 0.0),
        Point::new(3.0, 0.0),
        Point::new(6.0, 0.0),
        Point::new(9.0, 0.0),
    );
    assert_eq!(line.point_at(0.0), Point::new(0.0, 0.0));
    assert_eq!(line.point_at(1.0), Point::new(9.0, 0.0));
    let mid = line.point_at(0.5);
    assert!((mid.x - 4.5).abs() < 1e-12);
    assert_eq!(line.bounds(), Rect::new(0.0, 0.0, 9.0, 0.0));

    let curve = CubicBezier::new(
        Point::new(0.0, 0.0),
        Point::new(0.0, 100.0),
        Point::new(100.0, 100.0),
        Point::new(100.0, 0.0),
    );
    let hit = curve.nearest(Point::new(50.0, 90.0));
    assert_eq!(hit.segment, 0);
    assert!((hit.point.x - 50.0).abs() < 0.05);
    assert!((hit.point.y - 75.0).abs() < 0.05);
    assert!((hit.distance - 15.0).abs() < 0.05);
    // Refinement should not be worse than dense brute-force sampling.
    let mut brute = f64::INFINITY;
    for index in 0..=10_000 {
        let point = curve.point_at(index as f64 / 10_000.0);
        brute = brute.min(point.distance(Point::new(50.0, 90.0)));
    }
    assert!(hit.distance <= brute + 1e-6);

    let bounds = curve.bounds();
    assert!((bounds.x - 0.0).abs() < 1e-9);
    assert!((bounds.right() - 100.0).abs() < 1e-9);
    assert!((bounds.y - 0.0).abs() < 1e-9);
    assert!((bounds.bottom() - 75.0).abs() < 0.05);

    assert_eq!(nearest_on_cubic(Point::new(5.0, 1.0), &line).distance, 1.0);
}

#[test]
fn cubic_bezier_loop_finds_all_local_minima() {
    let loop_curve = CubicBezier::new(
        Point::new(0.0, 0.0),
        Point::new(120.0, 100.0),
        Point::new(-20.0, 100.0),
        Point::new(100.0, 0.0),
    );
    let query = Point::new(50.0, 60.0);
    let hit = loop_curve.nearest(query);
    let mut brute = f64::INFINITY;
    for index in 0..=20_000 {
        let point = loop_curve.point_at(index as f64 / 20_000.0);
        brute = brute.min(point.distance(query));
    }
    assert!(
        hit.distance <= brute + 1e-5,
        "hit {} vs brute {}",
        hit.distance,
        brute
    );
    assert!(hit.distance >= brute - 1e-5);
}

#[test]
fn cubic_bezier_refines_endpoint_minima() {
    let line = CubicBezier::new(
        Point::new(0.0, 0.0),
        Point::new(400.0, 0.0),
        Point::new(800.0, 0.0),
        Point::new(1200.0, 0.0),
    );
    for (query, expected_t) in [
        (Point::new(6.0, 0.0), 0.005),
        (Point::new(1194.0, 0.0), 0.995),
    ] {
        let hit = line.nearest(query);
        assert!(
            hit.distance < 1e-4,
            "endpoint hit distance {}",
            hit.distance
        );
        assert!((hit.t - expected_t).abs() < 1e-4, "t {}", hit.t);
    }

    let mut path = Path::new(Point::new(0.0, 0.0));
    path.segments.push(PathSegment::Cubic {
        c1: Point::new(400.0, 0.0),
        c2: Point::new(800.0, 0.0),
        to: Point::new(1200.0, 0.0),
    });
    assert!(path.hit_test(Point::new(6.0, 0.0), 4.0).is_some());
    assert!(path.hit_test(Point::new(1194.0, 0.0), 4.0).is_some());
}

#[test]
fn composite_path_hit_testing_and_bounds() {
    let mut path = Path::new(Point::new(0.0, 0.0));
    path.segments.push(PathSegment::Line {
        to: Point::new(10.0, 0.0),
    });
    path.segments.push(PathSegment::Cubic {
        c1: Point::new(10.0, 20.0),
        c2: Point::new(20.0, 20.0),
        to: Point::new(20.0, 0.0),
    });

    assert!(
        Path::new(Point::new(0.0, 0.0))
            .nearest(Point::new(1.0, 1.0))
            .is_none()
    );
    assert_eq!(
        Path::new(Point::new(1.0, 2.0)).bounds(),
        Rect::new(1.0, 2.0, 0.0, 0.0)
    );

    let line_hit = path.nearest(Point::new(5.0, 3.0)).unwrap();
    assert_eq!(line_hit.segment, 0);
    assert_eq!(line_hit.distance, 3.0);

    let curve_hit = path.nearest(Point::new(15.0, 25.0)).unwrap();
    assert_eq!(curve_hit.segment, 1);
    assert!((curve_hit.point.x - 15.0).abs() < 0.05);
    assert!((curve_hit.point.y - 15.0).abs() < 0.05);
    assert!((curve_hit.distance - 10.0).abs() < 0.05);

    assert!(path.hit_test(Point::new(5.0, 0.5), 1.0).is_some());
    assert!(path.hit_test(Point::new(5.0, 1.5), 1.0).is_none());
    assert!(path.hit_test(Point::new(5.0, 0.0), 0.0).is_some());

    let bounds = path.bounds();
    assert_eq!(bounds.x, 0.0);
    assert_eq!(bounds.right(), 20.0);
    assert_eq!(bounds.y, 0.0);
    assert!(bounds.bottom() > 10.0);
    assert!(bounds.bottom() <= 15.0);
}
