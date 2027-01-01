"""Research cases bind narrow observations to explicitly contemporary experiments."""

from dataclasses import dataclass

# Title, region/material scope through the claim, comparative source, operation, metric and counterexample.
ROWS = (
    (
        "roman-temple",
        "Part and whole in Vitruvius",
        "vitruvius-temple-proportion",
        "met-renaissance",
        "proportion",
        "span-to-height ratio",
        "Uniform scaling changes size without changing the proportion.",
    ),
    (
        "medieval-page",
        "Medieval manuscript page lead",
        "smith-medieval-lead",
        "met-renaissance",
        "hierarchy",
        "title to field size",
        "A historical-looking border alone leaves the reading order unchanged.",
    ),
    (
        "renaissance-proportion",
        "A Renaissance architecture lead",
        "met-renaissance-lead",
        "vitruvius",
        "axis",
        "distance from a declared centerline",
        "A contemporary symmetrical facade does not establish Renaissance date.",
    ),
    (
        "mannerist-displacement",
        "Mannerist composition lead",
        "met-mannerism-lead",
        "met-renaissance",
        "proportion",
        "aspect ratio of the central shape",
        "Cropping a figure is visually different from elongating its structure.",
    ),
    (
        "baroque-diagonal",
        "Regional Baroque composition lead",
        "smarthistory-baroque-lead",
        "met-mannerism",
        "gesture",
        "vertical excursion of a path",
        "A single diagonal does not identify a painter or a regional practice.",
    ),
    (
        "leather-relief",
        "Stamped leather catalogued to Holland",
        "dutch-stamped-leather-material",
        "met-rococo",
        "ornament",
        "repeated relief mark count",
        "An ink outline has no evidence of a stamped surface.",
    ),
    (
        "neoclassical-axis",
        "Neoclassical organization lead",
        "met-neoclassic-lead",
        "vitruvius",
        "axis",
        "offset of forms from the axis",
        "A projected image of a ruin is not an antiquity.",
    ),
    (
        "romantic-weather",
        "Rain Storm",
        "turner-rain-storm-date",
        "met-romantic",
        "light",
        "number of directional light bands",
        "Digital desaturation alone does not model atmospheric depth.",
    ),
    (
        "romantic-print",
        "Newton as a mixed-media object",
        "blake-newton-material",
        "met-romantic",
        "texture",
        "count of bounded texture marks",
        "Material identification alone does not establish a viewing intent.",
    ),
    (
        "impressionist-sequence",
        "Poplars on the Epte",
        "poplars-epte-class-0",
        "moma-neo",
        "repetition",
        "number of recurring vertical features",
        "Regular repetitions do not account for the original pigment application.",
    ),
    (
        "neo-impressionist-spacing",
        "Neo-Impressionist colour lead",
        "moma-neo-lead",
        "tate-monet-2",
        "texture",
        "mark density",
        "A continuous gradient has no discrete mark-density parameter.",
    ),
    (
        "cubist-material",
        "Bottle, glass, guitar and newspaper",
        "picasso-papers-material",
        "moma-perspective",
        "viewpoint",
        "occlusion and projected plane offsets",
        "A colour filter leaves the projected planes in place.",
    ),
    (
        "futurist-cast",
        "Boccioni model and cast",
        "boccioni-forms-date",
        "moma-kinetic",
        "rhythm",
        "spacing of successive accents",
        "A bronze cast date is different evidence from the original modeled form.",
    ),
    (
        "surrealist-procedure",
        "Surrealist procedure lead",
        "met-surrealism-lead",
        "moma-minimalism",
        "gesture",
        "path excursions",
        "A randomly bent stroke is not proof of automatism.",
    ),
    (
        "optical-spacing",
        "Blaze and catalogue classification",
        "riley-blaze-class-0",
        "moma-kinetic",
        "line-weight",
        "line width at a constant frame",
        "Animated displacement is not a static optical illusion.",
    ),
    (
        "abstract-colour-field",
        "Black on Maroon (1959)",
        "rothko-black-1959-class-0",
        "moma-minimalism",
        "mass",
        "filled area share",
        "A common colour palette does not create an equivalent field.",
    ),
    (
        "minimal-structure",
        "Untitled by Donald Judd",
        "judd-untitled-1980-class-0",
        "moma-minimalism",
        "negative-space",
        "inset width",
        "Sparse marks alone do not describe the fabrication of the object.",
    ),
    (
        "instruction-wall",
        "LeWitt wall work",
        "lewitt-wall-1970-credit",
        "vam-plotter",
        "grid",
        "number of divisions",
        "A wall drawing credit does not grant permission to reuse its instructions.",
    ),
    (
        "javanese-batik",
        "Indonesian cotton batik",
        "indonesia-sarong-technique",
        "met-geometry",
        "texture",
        "mark count",
        "A tile can model periodicity without transmitting its floral motif.",
    ),
    (
        "asante-assembly",
        "Prestige cloth from Ghana",
        "ghana-prestige-cloth-technique",
        "met-asante",
        "repetition",
        "neutral strip count",
        "Alternating crossings do not identify a wearer or certify a cloth.",
    ),
    (
        "early-islamic-embroidery",
        "Embroidered square",
        "early-islamic-square-technique",
        "met-geometry",
        "ornament",
        "number of border elements",
        "A neutral polygon grid does not re-create the embroidered bird.",
    ),
    (
        "mughal-fragment",
        "Embroidered fragment from India",
        "indian-embroidered-fragment-technique",
        "met-india-modern",
        "ornament",
        "motif count",
        "A fragment does not reveal the original full border arrangement.",
    ),
    (
        "workshop-drawing",
        "Jacquard pattern drawing",
        "jacquard-pattern-drawing-technique",
        "archive-bauhaus",
        "grid",
        "count of layout bays",
        "Paper planning is different evidence from execution on a loom.",
    ),
    (
        "handscroll-window",
        "Chinese handscroll window lead",
        "met-scroll-lead",
        "svg-coordinates",
        "viewpoint",
        "record IDs revealed by a fixed aperture",
        "A moving crop is a contemporary viewing device, not a reconstruction.",
    ),
    (
        "modern-revival",
        "De Stijl exhibition poster",
        "de-stijl-exhibition-poster-date",
        "moma-de-stijl",
        "hierarchy",
        "independent title scale",
        "A 1977 exhibition date is not a date of movement inception.",
    ),
    (
        "pattern-revival",
        "Art Nouveau pattern bookpaper",
        "art-nouveau-revival-paper-date",
        "vam-art-nouveau",
        "rhythm",
        "alternating gap widths",
        "The 1966 bookpaper is a later record, not a period start date.",
    ),
    (
        "abstract-plot",
        "Plotter practice lead",
        "vam-plotter-lead",
        "svg-coordinates",
        "line-weight",
        "plot stroke width",
        "An SVG export alone says nothing about a historical plotter or its pen.",
    ),
    (
        "twelfth-century-material",
        "Silk and gilded vellum in a dated manuscript-era textile",
        "silk-embroidered-roundels-medium",
        "cooper-medieval-panorama-cover",
        "repetition",
        "number of neutral strip intersections",
        "A modern grid supplies no evidence about the fragment's iconography or provenance.",
    ),
    (
        "modern-medieval-revival",
        "A twentieth-century book jacket about the Middle Ages",
        "medieval-panorama-cover-date",
        "cooper-silk-embroidered-roundels",
        "hierarchy",
        "relative width of nominal title bands",
        "A modern book jacket's subject cannot determine its physical date.",
    ),
    (
        "kinetic-work-and-replica",
        "Standing Wave object and replica chronology",
        "gabo-standing-wave-date",
        "tate-riley-1",
        "motion",
        "coordinate delta between two explicit snapshots",
        "A static optical cue does not imply actual displacement. A replica need not share the work's date.",
    ),
    (
        "computer-ink-method",
        "Computer ink plotting in a museum medium field",
        "computer-ink-plot-medium",
        "cooper-gowing-refugee-poster",
        "sampling",
        "number of independently drawn marks",
        "A medium field does not identify a plotting algorithm, date or artist.",
    ),
    (
        "digital-identity-layout",
        "A dated computer-generated typographic study",
        "toronto-type-identity-date",
        "cooper-hirano-theatre-poster",
        "hierarchy",
        "change in original layout block count",
        "A computer-generated design card does not identify its underlying software.",
    ),
    (
        "audiovisual-automation",
        "Timestamped Web Audio automation",
        "web-audio-parameter-timing",
        "svg-coordinates",
        "timing",
        "count and order of artist-authored cue points",
        "The coordinate system of a graphic provides no evidence of an audio clock.",
    ),

)


@dataclass(frozen=True)
class Case:
    id: str
    caption: str
    claim: str
    comparison_source: str
    operator: str
    metric: str
    counterexample: str


CASES = tuple(Case(*row) for row in ROWS)

COMPARISON_SPANS = {
    "twelfth-century-material": "$.date",
    "modern-medieval-revival": "$.date",
    "kinetic-work-and-replica": "$.dateText",
    "computer-ink-method": "$.medium",
    "digital-identity-layout": "$.medium",
    "audiovisual-automation": "Chapter Coordinate Systems, Transformations and Units, viewBox",
}



def audit(graph):
    results = []
    for case in CASES:
        claim = graph.claims[case.claim]
        state = graph.state(claim.id)
        # Comparison material can stay pending. It is never upgraded to a second verification.
        other = graph.sources[case.comparison_source]
        if (
            state == "withdrawn"
            or other.id in graph.withdrawals()
            or other.permission == "restricted"
        ):
            continue
        results.append(
            {
                "case": case.id,
                "caption": case.caption,
                "place": claim.place,
                "medium": claim.medium,
                "date": None
                if claim.date is None
                else [claim.date.start, claim.date.end],
                "viewingConditions": "study reads the original source scope; physical viewing unverified",
                "observed": graph.citations(claim),
                "comparison": {
                    "url": other.url,
                    "status": other.access,
                    "revision": other.revision,
                    "locator": COMPARISON_SPANS.get(case.id),
                    "role": "comparative context",
                },
                "interpretation": {
                    "role": "contemporary experiment",
                    "operator": case.operator,
                    "measure": case.metric,
                    "counterexample": case.counterexample,
                },
                "historicalContextEligible": state == "approved",
                "historicalGenerationEligible": graph.request_use(claim.id, "transform")["outcome"] == "eligible",
                "reviewGap": "independent scholarly review pending" if state != "approved" else None,
                "state": state,
            }
        )
    return tuple(results)
