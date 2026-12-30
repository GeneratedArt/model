/** Pure visual-program v1 operator kernel, shared with the offline emitters. */
const TAU = Math.PI * 2;
const rad = (degrees) => (degrees * Math.PI) / 180;
const mark = (x, y, radius = 1.6) => ({ x, y, z: 0, radius, ink: 0, alpha: 1 });

export function stream(seed, name) {
  let state = (seed ^ 0x811c9dc5) >>> 0;
  for (const letter of name) state = Math.imul(state ^ letter.charCodeAt(0), 0x01000193) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mix = Math.imul(state ^ (state >>> 15), state | 1);
    mix ^= mix + Math.imul(mix ^ (mix >>> 7), mix | 61);
    return ((mix ^ (mix >>> 14)) >>> 0) / 4294967296;
  };
}

function noise(seed, x, y) {
  const xi = Math.floor(x),
    yi = Math.floor(y);
  const sx = x - xi,
    sy = y - yi;
  const smooth = (fraction) => fraction * fraction * (3 - 2 * fraction);
  const blend = (a, b, weight) => a + (b - a) * smooth(weight);
  const cell = (cx, cy) => {
    let v = Math.imul(cx, 374761393) ^ Math.imul(cy, 668265263) ^ seed;
    v = Math.imul(v ^ (v >>> 13), 1274126177);
    return ((v ^ (v >>> 16)) >>> 0) / 2147483648 - 1;
  };
  return blend(
    blend(cell(xi, yi), cell(xi + 1, yi), sx),
    blend(cell(xi, yi + 1), cell(xi + 1, yi + 1), sx),
    sy,
  );
}

const generate = {
  lattice([spacing, jitter, radius], { width, height, random }) {
    const points = [];
    const grain = Math.floor(random() * 0x100000000);
    for (let y = spacing / 2; y < height; y += spacing) {
      for (let x = spacing / 2; x < width; x += spacing) {
        const sample = noise(grain, x / 22, y / 22);
        points.push(
          mark(
            x + (sample * jitter * spacing) / 2,
            y + (noise(grain + 1, x / 22, y / 22) * jitter * spacing) / 2,
            radius * (1 + sample * jitter * 0.45),
          ),
        );
      }
    }
    return points;
  },
  grammar([depth, spread, length], { width, height }) {
    const points = [];
    function branch(x, y, angle, reach, remaining) {
      if (remaining === 0) return;
      const dx = Math.cos(angle) * reach;
      const dy = Math.sin(angle) * reach;
      points.push(mark(x + dx * 0.55, y + dy * 0.55, Math.max(1.2, reach * 0.17)));
      points.push(mark(x + dx, y + dy, Math.max(1.2, reach * 0.12)));
      branch(x + dx, y + dy, angle - rad(spread), reach * 0.68, remaining - 1);
      branch(x + dx, y + dy, angle + rad(spread) * 0.8, reach * 0.61, remaining - 1);
    }
    branch(width / 2, height * 0.86, -Math.PI / 2, length, depth);
    return points;
  },
  recurse([depth, contraction, radius], { width, height }) {
    const points = [];
    function nest(x, y, size, remaining, angle) {
      points.push(mark(x, y, Math.max(0.9, size * 0.29)));
      if (remaining === 0) return;
      for (let child = 0; child < 3; child++) {
        const turn = angle + (child * TAU) / 3;
        nest(
          x + Math.cos(turn) * size,
          y + Math.sin(turn) * size,
          size * contraction,
          remaining - 1,
          turn + 0.4,
        );
      }
    }
    nest(width / 2, height / 2, radius, depth, -Math.PI / 2);
    return points;
  },
  scatter([count, spread, radius], { width, height, random }) {
    return Array.from({ length: count }, () => {
      const t = TAU * random();
      const rr = Math.sqrt(random()) * spread;
      return mark(
        width * (0.5 + rr * 0.45 * Math.cos(t)),
        height * (0.5 + rr * 0.45 * Math.sin(t)),
        radius * (0.55 + random() * 0.45),
      );
    });
  },
  flow([count, steps, stride], { width, height, random, phase }) {
    const points = [];
    const seed = Math.floor(random() * 0x100000000);
    for (let n = 0; n < count; n++) {
      let x = width * random(),
        y = height * random();
      for (let step = 0; step < steps; step++) {
        const angle = TAU * noise(seed, x / 35 + phase, y / 32);
        x += Math.cos(angle) * stride;
        y += Math.sin(angle) * stride;
        points.push({
          ...mark(x, y, 1.1 + (step / steps) * 1.4),
          alpha: 0.3 + (0.7 * step) / steps,
        });
      }
    }
    return points;
  },
  packing([count, radius, gap], { width, height, random }) {
    if (radius * 2 > Math.min(width, height)) return [];
    const points = [];
    for (let i = 0; points.length < count && i < count * 12; i++) {
      const x = radius + random() * (width - radius * 2);
      const y = radius + random() * (height - radius * 2);
      if (points.every((p) => Math.hypot(p.x - x, p.y - y) >= radius * 2 + gap))
        points.push(mark(x, y, radius));
    }
    return points;
  },
  cells([size, density, steps], { width, height, random, frame }) {
    let live = Array.from({ length: size * size }, () => random() < density);
    const get = (x, y) => live[((y + size) % size) * size + ((x + size) % size)];
    const generations = Math.min(frame, steps);
    for (let generation = 0; generation < generations; generation++) {
      live = live.map((cell, index) => {
        const x = index % size,
          y = Math.floor(index / size);
        let neighbors = 0;
        for (let dx = -1; dx <= 1; dx++)
          for (let dy = -1; dy <= 1; dy++) {
            if ((dx || dy) && get(x + dx, y + dy)) neighbors++;
          }
        return neighbors === 3 || (cell && neighbors === 2);
      });
    }
    return live.flatMap((cell, index) =>
      cell
        ? [
            mark(
              (((index % size) + 0.5) * width) / size,
              ((Math.floor(index / size) + 0.5) * height) / size,
              (Math.min(width, height) / size) * 0.38,
            ),
          ]
        : [],
    );
  },
  attractor([count, folding, spread], { width, height, random }) {
    let x = random() - 0.5,
      y = random() - 0.5;
    return Array.from({ length: count }, () => {
      [x, y] = [
        Math.sin(folding * y) + 0.7 * Math.cos(folding * x),
        Math.sin(-1.6 * x) + 0.65 * Math.cos(1.35 * y),
      ];
      return mark(width * (0.5 + x * 0.26 * spread), height * (0.5 + y * 0.26 * spread), 1.15);
    });
  },
  distance([step, radius, band], { width, height }) {
    const points = [];
    const offset = radius * 0.56;
    for (let y = step / 2; y < height; y += step)
      for (let x = step / 2; x < width; x += step) {
        const dx = x - width / 2,
          dy = y - height / 2;
        const outer = Math.min(Math.hypot(dx - offset, dy), Math.hypot(dx + offset, dy)) - radius;
        const hole = Math.hypot(dx, dy) - radius * 0.42;
        const distance = Math.max(outer, -hole);
        if (Math.abs(distance) <= band) points.push(mark(x, y, Math.max(0.9, step * 0.36)));
      }
    return points;
  },
  centre([radius], { width, height }) {
    return [mark(width / 2, height / 2, radius)];
  },
  stroke([count, sweep, radius], { width, height }) {
    return Array.from({ length: count }, (_, i) => {
      const t = i / (count - 1);
      return mark(
        width * (0.12 + t * 0.76),
        height * (0.5 + Math.sin(t * TAU) * sweep * 0.4),
        radius,
      );
    });
  },
};

const modify = {
  warp([amplitude, frequency, angle], [marks], { width, height }) {
    return marks.map((point) => ({
      ...point,
      x: point.x + amplitude * Math.sin((point.y / height) * TAU * frequency + rad(angle)),
      y: point.y + amplitude * Math.cos((point.x / width) * TAU * frequency + rad(angle)),
    }));
  },
  transform([dx, dy, scale, angle], [marks], { width, height }) {
    const cosine = Math.cos(rad(angle)),
      sine = Math.sin(rad(angle));
    return marks.map((point) => {
      const x = point.x - width / 2,
        y = point.y - height / 2;
      return {
        ...point,
        x: width / 2 + dx + scale * (x * cosine - y * sine),
        y: height / 2 + dy + scale * (x * sine + y * cosine),
        radius: point.radius * scale,
      };
    });
  },
  animate([amplitude, cycles, offset], [marks], { phase }) {
    const angle = phase * TAU * cycles + rad(offset);
    return marks.map((point) => ({
      ...point,
      x: point.x + Math.sin(angle) * amplitude,
      z: Math.sin(angle) * amplitude,
    }));
  },
  pointer([gain, dx, dy], [marks], { pointer, width, height }) {
    return marks.map((point) => ({
      ...point,
      x: point.x + (pointer.x - 0.5) * width * gain + dx,
      y: point.y + (pointer.y - 0.5) * height * gain + dy,
    }));
  },
  material([ink, opacity, scale], [marks]) {
    return marks.map((point) => ({
      ...point,
      ink,
      alpha: point.alpha * opacity,
      radius: point.radius * scale,
    }));
  },
  mask([dx, dy, radius], [marks], { width, height }) {
    return marks.filter(
      ({ x, y }) => Math.hypot(x - width / 2 - dx, y - height / 2 - dy) <= radius,
    );
  },
  feedback([steps, distance, decay], [marks], { frame }) {
    const result = [];
    // Finite feedback from the source marks, regenerated at a given frame without hidden buffers.
    for (let age = Math.min(steps, frame); age >= 0; age--) {
      for (const point of marks) {
        result.push({
          ...point,
          x: point.x + distance * age,
          y: point.y - distance * age * 0.45,
          alpha: point.alpha * decay ** age,
        });
      }
    }
    return result;
  },
  blend(_, layers) {
    return layers.flat();
  },
  output(_, [layer]) {
    return layer;
  },
};

export function evaluate(program, frame, pointer = { x: 0.5, y: 0.5 }) {
  if (
    !Number.isSafeInteger(frame) ||
    frame < 0 ||
    frame >= program.frames ||
    ![pointer.x, pointer.y].every((v) => Number.isFinite(v) && 0 <= v && v <= 1)
  ) {
    throw new RangeError("invalid_frame_or_pointer");
  }
  const controls = new Map(program.controls.map(({ name, value }) => [name, value]));
  const layers = new Map();
  const context = {
    width: program.width,
    height: program.height,
    frame,
    phase: frame / program.frames,
    pointer,
  };
  for (const node of program.nodes) {
    const args = node.args.map((arg) =>
      typeof arg === "number" ? arg : controls.get(arg.control),
    );
    const input = node.inputs.map((id) => layers.get(id));
    const layer = Object.hasOwn(generate, node.op)
      ? generate[node.op](args, {
          ...context,
          random: node.stream === null ? null : stream(program.seed, node.stream),
        })
      : modify[node.op](args, input, context);
    layers.set(node.id, layer);
  }
  return layers;
}
