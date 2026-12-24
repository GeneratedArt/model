# Methods

One entry per task. Each gives the rule, its domain, what correct behaviour looks like, how it is checked without the implementation, where it breaks, its cost and what an artist can vary.

Timings are medians of five warm runs on one shared 2.1 GHz Xeon core with Node 22.24 ([data](../results/cpu-2026-12-24.json)). Expect other machines to differ. No GPU was involved.

Historical notes and publications are pointers from general knowledge. They were not checked against the originals in this session, so [#20](https://github.com/GeneratedArt/model/issues/20) should verify them before a research card cites them. All code here was written for this repository.

"Artistic variability" describes which parameters change the result. It is not a judgement of quality.

## Random sources

### Seeded generator — `seeded-prng`

- **Rule.** A 32-bit counter advances by `0x6D2B79F5`. Two multiply and xor-shift rounds mix it. Output is the mixed word divided by 2³².
- **Domain.** Any number, reduced to an unsigned 32-bit seed. −1 and 4294967295 are the same seed.
- **Expected.** Values on [0, 1) in steps of 2⁻³². The same seed always gives the same stream. Streams are independent objects.
- **Oracle.** Big-integer vectors for six seeds, including both ends of the range. Repeat identity, range, and a chi-squared test with 16 bins.
- **Breaks when.** The mix is read as signed, or state is shared between two generators.
- **Limits.** Period 2³², and only 2³² streams exist. An edition of 10,000 works with uniform seeds expects about 0.012 repeated streams. Not for security.
- **Cost.** Constant per value. 9 ms per million.
- **Artistic variability.** Everything built on it varies by seed. Drawing one extra value early shifts every later choice, so adding a feature to a released sketch changes old works.
- **Origin.** Mulberry32 by Tommy Ettinger. It is also the GeneratedArt product generator.

### Normal samples — `normal-variates`

- **Rule.** Box–Muller: `√(−2 ln(1−u))` times the cosine and sine of `2πv`.
- **Domain.** A uniform source on [0, 1) that may return exactly 0.
- **Expected.** Mean 0, variance 1, and the normal distribution function.
- **Oracle.** Moments within five standard errors the distribution at 25 points against `erf` values, and no correlation between nearby samples or their squares.
- **Breaks when.** `ln(u)` is used directly, because one zero gives infinity. That happens about once in four billion draws, which is easy to miss in review.
- **Precision.** With 32-bit input the largest value is about 6.66.
- **Cost.** 33 ms per million.
- **Artistic variability.** Soft clustering around a center, with rare strays. Clamp the strays only as a deliberate choice.
- **Origin.** Box and Muller, 1958.

### Gradient noise — `gradient-noise`

- **Rule.** Each lattice point `(i, j)` gets one of eight gradients: `(1,0) (−1,0) (0,1) (0,−1) (1,1) (−1,1) (1,−1) (−1,−1)`. The index comes from 32-bit arithmetic: `h = i·374761393 + j·668265263 + seed`, then `h = (h xor h>>>13)·1274126177`, then `(h xor h>>>16) and 7`. Four corner products are blended with `6t⁵ − 15t⁴ + 10t³`.
- **Domain.** Finite coordinates within the signed 32-bit range.
- **Expected.** Zero on every lattice point, within [−1, 1], and smooth across cell borders, including negative coordinates.
- **Oracle.** Exact rational evaluation at 27 points, plus continuity of value and slope at cell borders.
- **Breaks when.** Coordinates are truncated instead of floored, which mirrors the field at zero, or a linear blend leaves visible creases.
- **Precision.** Detail fades as coordinates grow, because doubles spend digits on the integer part.
- **Cost.** 26 ms for 512 × 512 samples.
- **Artistic variability.** Frequency, octave count and falloff. Sampling only integer coordinates gives a blank field.
- **Origin.** After Perlin, 1985 and 2002. This gradient set and hash are this project's own, so output differs from p5's `noise()`.

### Poisson-disk sampling — `poisson-disk`

- **Rule.** Bridson's method. Try up to 30 candidates between r and 2r from an active point and drop the point when none fits.
- **Domain.** Positive width, height and radius. More than a million grid cells is refused.
- **Expected.** No two points closer than r. Nearly every location is within 2r of a point.
- **Oracle.** All pairwise distances, 500 coverage probes per seed and a single point when r exceeds the area.
- **Breaks when.** Only adjacent grid cells are searched, or sampling stops early and leaves gaps.
- **Termination.** Each point is retired after a bounded number of tries, and cells hold one point.
- **Cost.** Linear in points. 153 ms for a 200 × 200 area with r = 2.
- **Artistic variability.** Radius sets density. A radius that changes across the plane needs a different grid.
- **Origin.** Bridson, 2007.

### Iterated function systems — `iterated-function-system`

- **Rule.** Repeatedly apply one of several affine maps, chosen by weight.
- **Domain.** Contractive maps. The first needs a unique fixed point. Weights are non-negative with a positive sum.
- **Expected.** Every point lies on the attractor, because the walk starts on it.
- **Oracle.** For the right-angled Sierpinski gasket, a point belongs exactly when the binary digits of x and y never share a 1. A rotating system checks that the matrix is applied, not its transpose.
- **Breaks when.** The walk starts elsewhere without discarding early points, or `b` and `c` are swapped. Symmetric examples hide the second fault.
- **Limits.** The library does not check that maps contract. A map that expands sends points to infinity.
- **Cost.** 110 ms per million points.
- **Artistic variability.** Maps set the shape. Weights change only the shading of a long run, though in a short run they also change which parts appear.
- **Origin.** Hutchinson, 1981. Barnsley, 1988.

## Systems

### Escape time — `escape-time`

- **Rule.** Count iterations of `z → z² + c` from 0 until |z| > 2.
- **Domain.** Any finite c. The limit is an integer from 1 to a million, so every pixel ends.
- **Expected.** Interior points reach the limit. |c| > 2 gives 1. Conjugate points agree.
- **Oracle.** 256-bit fixed-point counts at 16 points, and closed forms for the main cardioid and the period-2 disk.
- **Breaks when.** |z| = 2 counts as escaped, which wrongly ejects c = −2, or there is no limit.
- **Precision.** Doubles run out near a zoom of 10¹³ and neighbouring pixels merge. Points close to the boundary may differ by engine, so use the bounded class for deep zooms.
- **Cost.** Pixels times limit. 5 ms for 128 × 128 at 500.
- **Artistic variability.** Window, limit and color mapping. The set itself has no seed.
- **Origin.** Mandelbrot, 1980.

### Life — `life-automaton`

- **Rule.** A cell is born with three live neighbours and survives with two or three. Edges wrap, so on a board under three cells wide or high a cell reached from two sides counts twice.
- **Domain.** Any width and height, cells 0 or 1.
- **Expected.** The blinker repeats after 2 steps, the block is still, and a glider moves one cell diagonally in 4.
- **Oracle.** Those patterns, a rectangular board, narrow boards against a tiled copy of themselves, and 200 generations of the R-pentomino counted by a set-based program.
- **Breaks when.** The board is updated in place, or width and height are swapped. Square test boards hide the second fault.
- **Cost.** 33 ms per 512 × 512 generation.
- **Artistic variability.** Starting pattern, board shape and how age is drawn. On a finite board every run ends in a cycle.
- **Origin.** Conway. Published by Gardner, 1970.

### Elementary automata — `elementary-automaton`

- **Rule.** Three neighbours form a number from 0 to 7 that selects a bit of the rule.
- **Domain.** Rules 0 to 255. Cells outside the row are 0.
- **Expected.** From one cell, rule 90 draws Pascal's triangle modulo 2.
- **Oracle.** Whole-row integer arithmetic for six rules, and Lucas's theorem for rule 90.
- **Breaks when.** The bit order is reversed or the row is mirrored. Rule 90 is symmetric and hides mirroring, so rules 30 and 110 are tested too.
- **Limits.** Once the pattern reaches the edge, the result depends on the zero boundary.
- **Cost.** 17 ms for 1000 × 1000.
- **Artistic variability.** 256 rules, 88 of them distinct up to mirroring and complement, and the first row.
- **Origin.** Wolfram, 1983.

### L-systems — `l-system`

- **Rule.** Replace every symbol at once.
- **Domain.** Any string. Symbols are UTF-16 code units, so use the basic plane.
- **Expected.** The algae system has Fibonacci lengths. Symbol counts follow the production matrix.
- **Oracle.** Those two closed forms, constants, erasing rules and an exact length limit.
- **Breaks when.** Rules are applied one after another, so new symbols are rewritten in the same step.
- **Termination.** Growth is usually exponential. The next length is computed first, and exceeding the limit is an error, not a silent cut.
- **Cost.** 22 ms to reach half a million symbols.
- **Artistic variability.** Axiom, rules, angle and step. Random choice between rules needs its own random stream.
- **Origin.** Lindenmayer, 1968.

### Ordinary differential equations — `ode-integrator`

- **Rule.** Classical fourth-order Runge–Kutta.
- **Domain.** A finite step, which may be negative.
- **Expected.** Halving the step divides the error by about 16. The oscillator returns after 2π. Lorenz trajectories keep the symmetry (x, y, z) → (−x, −y, z).
- **Oracle.** Measured convergence order, a cubic in time that must be exact, and a 50-digit Taylor solution of Lorenz at t = 1.
- **Breaks when.** Euler's method is used, or stages receive the wrong time.
- **Precision.** Lorenz errors grow about 2.5-fold per time unit. Exact long trajectories are a property of one engine and step, not of the equation. Freeze both, or promise only the shape of the attractor.
- **Cost.** 112 ms for 100,000 Lorenz steps.
- **Artistic variability.** Starting point, parameters, step and projection.
- **Origin.** Runge, 1895. Kutta, 1901. Lorenz, 1963.

### Logistic map — `logistic-lyapunov`

- **Rule.** Mean of ln|r(1−2x)| along x → rx(1−x).
- **Domain.** r from 0 to 4 and x from 0 to 1.
- **Expected.** Negative for stable cycles, positive in chaos, ln 2 at r = 4.
- **Oracle.** Closed forms: ln|2−r| for a stable fixed point, ½ ln|4+2r−r²| for a stable 2-cycle.
- **Breaks when.** The start-up phase is included, or the absolute value is lost.
- **Limits.** A superstable orbit gives −∞, so clamp it before using it as a color.
- **Cost.** 15 ms per million steps.
- **Artistic variability.** r sweeps from order to chaos, with periodic windows inside the chaos.
- **Origin.** May, 1976.

### Even modular rhythms — `euclidean-rhythm`

- **Rule.** Step i sounds when `i·pulses mod steps < pulses`.
- **Domain.** 0 ≤ pulses ≤ steps.
- **Expected.** Any d consecutive pulses span the floor or ceiling of d·steps/pulses.
- **Oracle.** That definition, checked for every pair up to 24 steps.
- **Breaks when.** A fixed integer gap leaves one long gap at the end.
- **Cost.** 43 ms for a million steps.
- **Artistic variability.** Two integers and a rotation. Other valid rotations exist. This task fixes one.
- **Origin.** Bjorklund's timing work, named by Toussaint, 2005.

## Geometry and graphs

### Delaunay triangulation — `delaunay`

- **Rule.** No point lies strictly inside the circle through any triangle.
- **Domain.** Finite coordinates up to 10⁹. Repeated points count once. Collinear input has no triangles.
- **Expected.** Exactly 2n − 2 − b triangles for n distinct points with b on the hull boundary.
- **Oracle.** Exact integer arithmetic for orientation, area and every circle. Grids, squares and slivers are included. Any answer is accepted for cocircular points.
- **Breaks when.** Hull triangles are lost, which is the usual fault of a super-triangle that is not large enough.
- **Precision.** The library's tests are exact for integer coordinates up to about 4000. Beyond that near-cocircular points may be misjudged. A flip cap still guarantees an end.
- **Cost.** Quadratic at worst. 18 ms for 2000 points.
- **Artistic variability.** Point distribution. On regular grids the choice of diagonal is arbitrary, so jitter the points or fix a rule.
- **Origin.** Delaunay, 1934. Edge flipping after Lawson, 1977.

### Voronoi cells — `voronoi`

- **Rule.** Each cell is the part of the box nearest one site.
- **Domain.** A box of positive size. A repeated site gets an empty cell.
- **Expected.** Cells tile the box. Inner corners are equally far from at least three sites.
- **Oracle.** Total area, nearest-site checks at every corner, and the exact bisector of two sites.
- **Breaks when.** The bisector is off center or a neighbour is skipped.
- **Cost.** Quadratic. 92 ms for 500 sites.
- **Artistic variability.** Sites, metric and inset. Repeatedly moving sites to cell centers evens them out.
- **Origin.** Dirichlet, 1850. Voronoi, 1908.

### Torus mesh — `torus-mesh`

- **Rule.** A grid of shared vertices wrapped in both directions.
- **Domain.** major > minor > 0 and at least three segments each way.
- **Expected.** Closed, consistently oriented, Euler characteristic 0, volume tending to 2π²Rr².
- **Oracle.** Every directed edge appears once with its reverse once. Each vertex satisfies the surface equation.
- **Breaks when.** The seam is left open, one face is flipped, or all normals point inward.
- **Limits.** With no seam there is no room for distinct texture coordinates at the wrap. A textured torus needs duplicated vertices and would fail this contract on purpose.
- **Cost.** 15 ms for 256 × 256.
- **Artistic variability.** Radii, resolution and displacement. Displacing vertices keeps the mesh closed.

### Minimum spanning forest — `spanning-forest`

- **Rule.** Kruskal's method: take the lightest edge that joins two parts.
- **Domain.** Any multigraph. Weights may be negative or tied.
- **Expected.** No cycles, every component joined and least total weight.
- **Oracle.** Exhaustive search on five small graphs, and the cycle property on random ones.
- **Breaks when.** Cycles are not checked, or only one component is spanned.
- **Cost.** Sorting dominates. 117 ms for 100,000 edges.
- **Artistic variability.** With ties several forests are optimal. The library takes the lower index, so input order matters.
- **Origin.** Kruskal, 1956.

### Two-opt tours — `two-opt-tour`

- **Rule.** Reverse a section of a closed tour whenever that shortens it.
- **Domain.** Any points, including repeats, and any starting order.
- **Expected.** The same stops, never longer, with no improving reversal left. This is a local optimum, not the shortest tour.
- **Oracle.** Every possible reversal is tried. Points on a circle have only one uncrossed tour, so the exact optimum is known there.
- **Breaks when.** Moves that do not strictly improve are accepted, which can loop forever on ties.
- **Cost.** 20 ms for 200 points. The number of passes varies, so budget by time for thousands.
- **Artistic variability.** The starting order decides which local optimum appears.
- **Origin.** Croes, 1958.
