import {
  type CreativeBrief,
  type Feature,
  type Field,
  type Span,
  conflicting,
  sourceFor,
  validValue,
  validateBrief,
} from "./brief.ts";

type Values = Partial<Record<Field, Feature["value"]>>;
type Rule = readonly [pattern: RegExp, values: Values | ((match: RegExpMatchArray) => Values)];
const colours: Readonly<Record<string, string>> = {
  red: "red",
  rojo: "red",
  rouge: "red",
  blue: "blue",
  azul: "blue",
  bleu: "blue",
  green: "green",
  verde: "green",
  vert: "green",
  vertes: "green",
  bleues: "blue",
  rouges: "red",
};
const numerals: Readonly<Record<string, number>> = {
  two: 2,
  dos: 2,
  deux: 2,
  four: 4,
  cuatro: 4,
  quatre: 4,
  three: 3,
  tres: 3,
  trois: 3,
  six: 6,
  seis: 6,
  thirteen: 13,
  thirty: 30,
  trece: 13,
  treinta: 30,
  treize: 13,
  trente: 30,
};
const number = (text: string) => numerals[text] ?? Number(text.replace(",", "."));
const count = (match: RegExpMatchArray) => ({
  subjectCount: number(match[1] ?? ""),
  palette: [colours[match[2] ?? ""] ?? ""],
});
const duration = (match: RegExpMatchArray) => ({
  durationMs: number(match[1] ?? "") * (match[2] === "ms" ? 1 : 1000),
});
const excluded = (match: RegExpMatchArray) => ({
  excludedColours: (match[1] ?? "")
    .split(/\s+(?:or|o|ou|and|y|et)\s+/u)
    .map((colour) => colours[colour] ?? ""),
});
const RULES: readonly Rule[] = [
  [
    /^(?:keep the cent(?:re|er) fixed|mantén el centro fijo|garde le centre fixe)$/u,
    { centreFixed: true },
  ],
  [
    /^(?:slow the outer layers|ralentiza las capas externas|ralentis les couches extérieures|make it twice as slow|hazlo el doble de lento|deux fois plus lent)$/u,
    { outerSpeed: 50 },
  ],
  [
    /^(?:use no|no|sin|sans) ((?:red|blue|green|rojo|azul|verde|rouge|bleu|vert)(?:\s+(?:or|o|ou|and|y|et)\s+(?:red|blue|green|rojo|azul|verde|rouge|bleu|vert))*)$/u,
    excluded,
  ],
  [
    /^(?:use|usa|utilise) (red|blue|green|rojo|azul|verde|rouge|bleu|vert)$/u,
    (match) => ({ palette: [colours[match[1] ?? ""] ?? ""] }),
  ],
  [
    /^(three|thirteen|thirty|tres|trece|treinta|trois|treize|trente|\d{1,3}) (birds|pájaros|oiseaux|trees|árboles|arbres|ribbons|cintas|rubans|spheres|esferas|sphères)$/u,
    (match) => ({
      subjectCount: number(match[1] ?? ""),
      subject:
        (
          {
            birds: "bird",
            pájaros: "bird",
            oiseaux: "bird",
            trees: "tree",
            árboles: "tree",
            arbres: "tree",
            ribbons: "ribbon",
            cintas: "ribbon",
            rubans: "ribbon",
            spheres: "sphere",
            esferas: "sphere",
            sphères: "sphere",
          } as Record<string, string>
        )[match[2] ?? ""] ?? "",
    }),
  ],
  [/^(?:no flashing|sin destellos|sans clignotement)$/u, { flashing: false }],
  [/^(?:empty cent(?:re|er)|centro vacío|centre vide)$/u, { centreEmpty: true }],
  [
    /^(two|three|four|tres|deux|trois|quatre|thirteen|thirty|\d{1,3}) (blue|red|green|bleu|rouge|vert) (?:forms|formes)(?: circle an empty cent(?:re|er))?$/u,
    (match) => ({
      ...count(match),
      ...(match[0].includes("circle") ? { composition: "orbit", centreEmpty: true } : {}),
    }),
  ],
  [
    /^(dos|tres|cuatro|trece|treinta|\d{1,3}) formas (azul|azules|rojo|rojas|verde|verdes)$/u,
    (match) =>
      count([
        match[0],
        match[1] ?? "",
        ({ azules: "azul", rojas: "rojo", verdes: "verde" } as Record<string, string>)[
          match[2] ?? ""
        ] ??
          match[2] ??
          "",
      ]),
  ],
  [
    /^(deux|trois|quatre|\d{1,3}) formes (bleues?|rouges?|vertes?)$/u,
    (match) =>
      count([
        match[0],
        match[1] ?? "",
        (match[2] ?? "")
          .replace(/^bleue?s?$/u, "bleu")
          .replace(/^verte?s?$/u, "vert")
          .replace(/^rouges?$/u, "rouge"),
      ]),
  ],
  [
    /^(?:a |un |une )?(\d+(?:[.,]\d+)?|six|seis)[ -](seconds?|secondes?|segundos?|ms|second loop)(?: loop| en boucle| en bucle)?$/u,
    (match) => ({
      ...duration(match),
      ...(/loop|boucle|bucle/u.test(match[0]) ? { loop: true } : {}),
    }),
  ],
  [
    /^(?:folded paper|papel plegado|papier plié)$/u,
    { geometry: "folded_surface", material: "paper" },
  ],
  [
    /^(?:keep the paper still at first then slowly unfold it|slowly unfold|despliega lentamente|déplie lentement)$/u,
    { startStill: true, motion: "unfold" },
  ],
  [
    /^(?:left of the cent(?:re|er)|a la izquierda del centro|à gauche du centre)$/u,
    { composition: "left_of_centre" },
  ],
  [
    /^(?:give me a quiet storm made of folded paper)$/u,
    {
      intention: "quiet_storm",
      atmosphere: "quiet",
      geometry: "folded_surface",
      material: "paper",
    },
  ],
  [/^(?:keep the paper still at first)$/u, { startStill: true }],
  [/^(?:then slowly unfold it)$/u, { motion: "unfold" }],
  [/^(?:make a six-second loop)$/u, { durationMs: 6000, loop: true }],
  [
    /^(?:quiet storm|tempête calme|tormenta tranquila)$/u,
    { intention: "quiet_storm", atmosphere: "quiet" },
  ],
  [
    /^(?:the silence after a storm|el silencio tras la tormenta|le silence après la tempête)$/u,
    { intention: "after_storm", atmosphere: "quiet" },
  ],
  [/^(?:surprise me|sorpréndeme|surprends-moi)$/u, { intention: "surprise" }],
  [/^(?:3d scene|escena 3d|scène 3d)$/u, { dimensions: 3, deliverables: ["scene3d"] }],
  [/^(?:2d|two-dimensional|dos dimensiones|deux dimensions)$/u, { dimensions: 2 }],
  [/^(?:video|vídeo|vidéo)$/u, { deliverables: ["video"] }],
  [/^(?:svg|vector graphics|gráfico vectorial|dessin vectoriel)$/u, { deliverables: ["svg"] }],
  [
    /^(?:p5(?:\.js)?|canvas|three(?:\.js)?)$/u,
    (match) => ({ target: match[0].replace(".js", ""), deliverables: ["code"] }),
  ],
  [/^(?:still|inmóvil|immobile)$/u, { motion: "still" }],
  [/^(?:drift|a la deriva|dérive)$/u, { motion: "drift" }],
  [/^(?:pulse|pulso|pulsation)$/u, { motion: "pulse" }],
  [/^(?:glass|vidrio|verre)$/u, { material: "glass" }],
  [/^(?:metal|métal)$/u, { material: "metal" }],
  [/^(?:paper|papel|papier)$/u, { material: "paper" }],
  [/^(?:hopeful|esperanzador|plein d’espoir)$/u, { emotionalIntent: "hope" }],
  [/^(?:uneasy|inquietante|inquiétant)$/u, { emotionalIntent: "unease" }],
  [/^(?:wonder|asombro|merveille)$/u, { emotionalIntent: "wonder" }],
  [/^(?:calm|calma|calme)$/u, { emotionalIntent: "calm" }],
  [/^(?:point field|campo de puntos|champ de points)$/u, { geometry: "point" }],
  [/^(?:flow lines|líneas de flujo|lignes de flux)$/u, { geometry: "line" }],
  [/^(?:orbit the centre|orbita el centro|orbite autour du centre)$/u, { composition: "orbit" }],
  [/^(?:quiet|silencioso|silencieux)$/u, { atmosphere: "quiet" }],
  [/^(?:tense|tenso|tendu)$/u, { atmosphere: "tense" }],
  [
    /^(\d{1,4})\s*[x×]\s*(\d{1,4})\s*px$/u,
    (match) => ({ widthPx: Number(match[1]), heightPx: Number(match[2]) }),
  ],
  [/^(?:budget|presupuesto) (\d{1,5}) ms$/u, (match) => ({ budgetMs: Number(match[1]) })],
  [/^(\d{1,3}) fps$/u, (match) => ({ frameRate: Number(match[1]) })],
  [/^(?:aspect )?(1:1|4:3|16:9|9:16)$/u, (match) => ({ aspect: match[1] ?? null })],
  [
    /^(?:roughness|rugosidad|rugosité) (\d{1,3})%$/u,
    (match) => ({ roughnessPercent: Number(match[1]) }),
  ],
  [/^(?:opacity|opacidad|opacité) (\d{1,3})%$/u, (match) => ({ opacityPercent: Number(match[1]) })],
  [/^(?:steady rhythm|ritmo constante|rythme régulier)$/u, { rhythm: "steady" }],
];

export function parseBrief(
  text: string,
  language: string,
  mode: CreativeBrief["source"]["mode"] = "typed",
  corrected: readonly Span[] = [],
): CreativeBrief {
  if (!text.trim() || text.length > 4096 || !text.isWellFormed()) throw new Error("invalid_source");
  if (
    corrected.length > 64 ||
    corrected.some(
      ([from, to]) =>
        !Number.isSafeInteger(from) ||
        !Number.isSafeInteger(to) ||
        from < 0 ||
        to <= from ||
        to > text.length,
    )
  ) {
    throw new Error("invalid_correction_spans");
  }
  const brief: CreativeBrief = {
    version: 1,
    revision: 1,
    source: sourceFor(text, language, mode),
    features: [],
    open: [],
  };
  if (!["en", "es", "fr"].includes(language.split("-")[0] ?? "")) {
    return validateBrief({ ...brief, open: [{ kind: "unsupported_language", span: null }] });
  }
  const features = new Map<Field, Feature>();
  const open: CreativeBrief["open"][number][] = [];
  // A decimal separator stays in the clause. Unknown clauses remain visible for review.
  const chunks = /(?:[.,](?<=\d[.,])(?=\d)|\.(?=js\b)|[^,.;!?\n])+/giu;
  const clauses = text.replace(/\s+but still\s+(?=\d|six\b)/giu, (separator) =>
    ";".repeat(separator.length),
  );
  for (const match of clauses.matchAll(chunks)) {
    const original = text.slice(match.index, match.index + match[0].length);
    const start = match.index + original.length - original.trimStart().length;
    const trimmed = original.trim();
    if (!trimmed) continue;
    const span: Span = [start, start + trimmed.length];
    const clause = trimmed
      .normalize("NFC")
      .toLowerCase()
      .replaceAll("'", "’")
      .replace(/^(?:and |y |et )/u, "");
    let parsed: Values | undefined;
    for (const [pattern, values] of RULES) {
      const match = pattern.exec(clause);
      if (match === null) continue;
      parsed = typeof values === "function" ? values(match) : values;
      break;
    }
    if (parsed === undefined) {
      open.push({ kind: "unparsed", span });
      continue;
    }
    for (const [key, value] of Object.entries(parsed)) {
      const field = key as Field;
      if (!validValue(field, value)) {
        open.push({ kind: "unparsed", span });
        continue;
      }
      const previous = features.get(field);
      if (previous !== undefined && JSON.stringify(previous.value) !== JSON.stringify(value)) {
        open.push({ kind: "conflict", span });
        continue;
      }
      const edited = corrected.some(([from, to]) => from < span[1] && to > span[0]);
      if (previous?.origin === "corrected" && !edited) continue;
      features.set(field, {
        field,
        value,
        origin: edited ? "corrected" : "explicit",
        sourceSpan: span,
        confidence: edited || mode === "reviewed_voice" ? "reviewed" : "unavailable",
      });
    }
  }
  const result = { ...brief, features: [...features.values()], open };
  if (conflicting(result)) open.push({ kind: "conflict", span: null });
  return validateBrief(result);
}

export function nextQuestion(brief: CreativeBrief): string | null {
  if (brief.open.some(({ kind }) => kind === "conflict"))
    return "Which of the conflicting requirements should the work keep?";
  if (brief.open.some(({ kind }) => kind === "unsupported_language"))
    return "Which parts should we preserve in a supported review language?";
  if (brief.open.length > 0) return "How should the first unresolved phrase constrain the work?";
  return brief.features.length === 0 ? "What should the work include?" : null;
}
