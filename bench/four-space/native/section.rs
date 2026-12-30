//! Bounded f64 intersection kernel for the original four-space fixtures.
pub type Point = [f64; 4];
const EPSILON: f64 = 1e-8;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Source {
    Vertex(usize),
    Edge(usize, usize),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Hit {
    pub source: Source,
    pub point: Point,
}

fn signed_distance(point: Point, normal: Point, offset: f64) -> f64 {
    point.iter().zip(normal).map(|(coordinate, axis)| coordinate * axis).sum::<f64>() - offset
}

pub fn intersect(vertices: &[Point], edges: &[[usize; 2]], normal: Point, offset: f64)
    -> Result<Vec<Hit>, &'static str>
{
    if vertices.len() > 128 || edges.len() > 512 {
        return Err("slice_budget");
    }
    if !offset.is_finite()
        || !normal.iter().all(|value| value.is_finite())
        || (normal.iter().map(|value| value * value).sum::<f64>().sqrt() - 1.0).abs() > EPSILON
        || vertices.iter().flatten().any(|value| !value.is_finite() || value.abs() > 1000.0)
    {
        return Err("invalid_section_plane");
    }
    let signed: Vec<f64> = vertices.iter()
        .map(|&point| signed_distance(point, normal, offset)).collect();
    let mut hits = Vec::with_capacity(vertices.len() + edges.len());
    for (index, (&distance, &point)) in signed.iter().zip(vertices).enumerate() {
        if distance.abs() <= EPSILON {
            hits.push(Hit { source: Source::Vertex(index), point });
        }
    }
    let mut unique = std::collections::BTreeSet::new();
    for &[a, b] in edges {
        if a >= b || b >= vertices.len() || !unique.insert((a, b)) {
            return Err("broken_incidence");
        }
        let (left, right) = (signed[a], signed[b]);
        if (left < -EPSILON && right > EPSILON) || (left > EPSILON && right < -EPSILON) {
            let t = left / (left - right);
            let point = std::array::from_fn(|axis| {
                vertices[a][axis] + t * (vertices[b][axis] - vertices[a][axis])
            });
            hits.push(Hit { source: Source::Edge(a, b), point });
        }
    }
    Ok(hits)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cube() -> (Vec<Point>, Vec<[usize; 2]>) {
        let vertices = (0..16).map(|corner| {
            std::array::from_fn(|axis| if corner & (1 << axis) == 0 { -0.5 } else { 0.5 })
        }).collect();
        let edges = (0..16).flat_map(|corner| (0..4).filter_map(move |axis| {
            let next = corner ^ (1 << axis);
            (next > corner).then_some([corner, next])
        })).collect();
        (vertices, edges)
    }

    #[test]
    fn center_boundary_and_exterior_keep_the_expected_source_ids() {
        let (points, edges) = cube();
        let plane = [0.0, 0.0, 0.0, 1.0];
        let center = intersect(&points, &edges, plane, 0.0).unwrap();
        assert_eq!(center.len(), 8);
        assert!(center.iter().all(|hit| hit.point[3] == 0.0));
        assert_eq!(center[0].source, Source::Edge(0, 8));
        let boundary = intersect(&points, &edges, plane, 0.5).unwrap();
        assert_eq!(boundary.len(), 8);
        assert_eq!(boundary[0].source, Source::Vertex(8));
        assert!(intersect(&points, &edges, plane, 0.6).unwrap().is_empty());
    }

    #[test]
    fn rejects_invalid_topology_and_input_budget() {
        let (points, edges) = cube();
        assert_eq!(intersect(&points, &edges, [0.0; 4], 0.0), Err("invalid_section_plane"));
        assert_eq!(intersect(&points, &[[1, 0]], [0.0, 0.0, 0.0, 1.0], 0.0), Err("broken_incidence"));
        assert_eq!(intersect(&points, &[[0, 1]; 513], [0.0, 0.0, 0.0, 1.0], 0.0), Err("slice_budget"));
    }
}
