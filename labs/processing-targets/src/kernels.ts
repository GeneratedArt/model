export const PYTHON_KERNEL = `
def mark(x, y, radius=1.6):
    return {"x": x, "y": y, "z": 0.0, "radius": radius, "ink": 0, "alpha": 1.0}

def stream(seed, name):
    state = (seed ^ 0x811c9dc5) & 0xffffffff
    for letter in name:
        state = ((state ^ ord(letter)) * 0x01000193) & 0xffffffff
    def take():
        nonlocal state
        state = (state + 0x6d2b79f5) & 0xffffffff
        mix = ((state ^ (state >> 15)) * (state | 1)) & 0xffffffff
        mix ^= (mix + ((mix ^ (mix >> 7)) * (mix | 61))) & 0xffffffff
        return (mix ^ (mix >> 14)) / 4294967296.0
    return take

def noise(seed, x, y):
    ix, iy = math.floor(x), math.floor(y)
    def cell(cx, cy):
        v = ((cx * 374761393) ^ (cy * 668265263) ^ seed) & 0xffffffff
        v = ((v ^ (v >> 13)) * 1274126177) & 0xffffffff
        return (v ^ (v >> 16)) / 2147483648.0 - 1.0
    def blend(a, b, q):
        return a + (b - a) * (q * q * (3 - 2 * q))
    return blend(blend(cell(ix, iy), cell(ix + 1, iy), x - ix),
                 blend(cell(ix, iy + 1), cell(ix + 1, iy + 1), x - ix), y - iy)

def scatter(count, spread, radius, rng):
    marks = []
    for _ in range(int(count)):
        angle = math.tau * rng()
        dist = math.sqrt(rng()) * spread
        marks.append(mark(WIDTH * (0.5 + dist * 0.45 * math.cos(angle)),
                          HEIGHT * (0.5 + dist * 0.45 * math.sin(angle)),
                          radius * (0.55 + rng() * 0.45)))
    return marks

def flow(count, steps, stride, rng, phase):
    marks = []
    seed = int(rng() * 4294967296)
    for _ in range(int(count)):
        x, y = WIDTH * rng(), HEIGHT * rng()
        for step in range(int(steps)):
            t = math.tau * noise(seed, x / 35 + phase, y / 32)
            x, y = x + math.cos(t) * stride, y + math.sin(t) * stride
            marks.append(dict(mark(x, y, 1.1 + (step / steps) * 1.4),
                              alpha=0.3 + 0.7 * step / steps))
    return marks

def stroke(count, sweep, radius):
    return [mark(WIDTH * (0.12 + (i / (count - 1)) * 0.76),
                 HEIGHT * (0.5 + math.sin(i / (count - 1) * math.tau) * sweep * 0.4), radius)
            for i in range(int(count))]

def warp(layer, amplitude, frequency, angle):
    phase = angle * math.pi / 180
    return [dict(point,
                 x=point["x"] + amplitude * math.sin(point["y"] / HEIGHT * math.tau * frequency + phase),
                 y=point["y"] + amplitude * math.cos(point["x"] / WIDTH * math.tau * frequency + phase))
            for point in layer]

def transform(layer, dx, dy, scale, angle):
    cosine, sine = math.cos(angle * math.pi / 180), math.sin(angle * math.pi / 180)
    result = []
    for point in layer:
        x, y = point["x"] - WIDTH / 2, point["y"] - HEIGHT / 2
        result.append(dict(point, x=WIDTH / 2 + dx + scale * (x * cosine - y * sine),
                           y=HEIGHT / 2 + dy + scale * (x * sine + y * cosine),
                           radius=point["radius"] * scale))
    return result

def animate(layer, amplitude, cycles, offset, phase):
    delta = math.sin(phase * math.tau * cycles + offset * math.pi / 180) * amplitude
    return [dict(point, x=point["x"] + delta, z=delta) for point in layer]

def pointer_layer(layer, gain, dx, dy, px, py):
    return [dict(point, x=point["x"] + (px - 0.5) * WIDTH * gain + dx,
                 y=point["y"] + (py - 0.5) * HEIGHT * gain + dy) for point in layer]

def material(layer, ink, opacity, scale):
    return [dict(point, ink=int(ink), alpha=point["alpha"] * opacity,
                 radius=point["radius"] * scale) for point in layer]
`;

export const JAVA_KERNEL = `
class Mark {
  double x, y, z, radius, alpha;
  int ink;
  Mark(double x, double y, double radius) {
    this.x = x; this.y = y; this.radius = radius; this.alpha = 1;
  }
  Mark copy() {
    Mark q = new Mark(x, y, radius);
    q.z = z; q.alpha = alpha; q.ink = ink;
    return q;
  }
}

class Stream {
  int state;
  Stream(int seed, String name) {
    state = seed ^ 0x811c9dc5;
    for (int i = 0; i < name.length(); i++) state = (state ^ name.charAt(i)) * 0x01000193;
  }
  double take() {
    state += 0x6d2b79f5;
    int mix = (state ^ (state >>> 15)) * (state | 1);
    mix ^= mix + (mix ^ (mix >>> 7)) * (mix | 61);
    return Integer.toUnsignedLong(mix ^ (mix >>> 14)) / 4294967296.0;
  }
}

double noiseCell(int seed, int x, int y) {
  int v = x * 374761393 ^ y * 668265263 ^ seed;
  v = (v ^ (v >>> 13)) * 1274126177;
  return Integer.toUnsignedLong(v ^ (v >>> 16)) / 2147483648.0 - 1.0;
}
double smoothMix(double a, double b, double q) { return a + (b - a) * (q * q * (3 - 2 * q)); }
double fieldNoise(int seed, double x, double y) {
  int ix = (int)Math.floor(x), iy = (int)Math.floor(y);
  return smoothMix(smoothMix(noiseCell(seed, ix, iy), noiseCell(seed, ix + 1, iy), x - ix),
                   smoothMix(noiseCell(seed, ix, iy + 1), noiseCell(seed, ix + 1, iy + 1), x - ix), y - iy);
}

ArrayList<Mark> scatter(double count, double spread, double radius, Stream rng) {
  ArrayList<Mark> result = new ArrayList<Mark>();
  for (int i = 0; i < (int)count; i++) {
    double angle = 2 * Math.PI * rng.take();
    double dist = Math.sqrt(rng.take()) * spread;
    result.add(new Mark(WIDTH * (0.5 + dist * 0.45 * Math.cos(angle)),
                        HEIGHT * (0.5 + dist * 0.45 * Math.sin(angle)),
                        radius * (0.55 + rng.take() * 0.45)));
  }
  return result;
}
ArrayList<Mark> flow(double count, double steps, double stride, Stream rng, double phase) {
  ArrayList<Mark> result = new ArrayList<Mark>();
  int seed = (int)(long)Math.floor(rng.take() * 4294967296.0);
  for (int n = 0; n < (int)count; n++) {
    double x = WIDTH * rng.take(), y = HEIGHT * rng.take();
    for (int step = 0; step < (int)steps; step++) {
      double t = 2 * Math.PI * fieldNoise(seed, x / 35 + phase, y / 32);
      x += Math.cos(t) * stride; y += Math.sin(t) * stride;
      Mark point = new Mark(x, y, 1.1 + (step / steps) * 1.4);
      point.alpha = 0.3 + 0.7 * step / steps;
      result.add(point);
    }
  }
  return result;
}
ArrayList<Mark> drawStroke(double count, double sweep, double radius) {
  ArrayList<Mark> result = new ArrayList<Mark>();
  for (int i = 0; i < (int)count; i++) {
    double t = i / (count - 1);
    result.add(new Mark(WIDTH * (0.12 + t * 0.76), HEIGHT * (0.5 + Math.sin(t * (2 * Math.PI)) * sweep * 0.4), radius));
  }
  return result;
}

ArrayList<Mark> applyWarp(ArrayList<Mark> input, double amplitude, double frequency, double angle) {
  ArrayList<Mark> result = new ArrayList<Mark>();
  double phase = angle * Math.PI / 180;
  for (Mark p : input) {
    Mark q = p.copy();
    q.x += amplitude * Math.sin(p.y / HEIGHT * (2 * Math.PI) * frequency + phase);
    q.y += amplitude * Math.cos(p.x / WIDTH * (2 * Math.PI) * frequency + phase);
    result.add(q);
  }
  return result;
}
ArrayList<Mark> applyTransform(ArrayList<Mark> input, double dx, double dy, double scaleBy, double angle) {
  ArrayList<Mark> result = new ArrayList<Mark>();
  double c = Math.cos(angle * Math.PI / 180), s = Math.sin(angle * Math.PI / 180);
  for (Mark p : input) {
    Mark q = p.copy();
    double x = p.x - WIDTH / 2.0, y = p.y - HEIGHT / 2.0;
    q.x = WIDTH / 2.0 + dx + scaleBy * (x * c - y * s);
    q.y = HEIGHT / 2.0 + dy + scaleBy * (x * s + y * c);
    q.radius *= scaleBy;
    result.add(q);
  }
  return result;
}
ArrayList<Mark> animateLayer(ArrayList<Mark> input, double amplitude, double cycles, double offset, double phase) {
  ArrayList<Mark> result = new ArrayList<Mark>();
  double delta = Math.sin(phase * (2 * Math.PI) * cycles + offset * Math.PI / 180) * amplitude;
  for (Mark p : input) {
    Mark q = p.copy(); q.x += delta; q.z = delta; result.add(q);
  }
  return result;
}
ArrayList<Mark> pointerLayer(ArrayList<Mark> input, double gain, double dx, double dy, double px, double py) {
  ArrayList<Mark> result = new ArrayList<Mark>();
  for (Mark p : input) {
    Mark q = p.copy();
    q.x += (px - 0.5) * WIDTH * gain + dx;
    q.y += (py - 0.5) * HEIGHT * gain + dy;
    result.add(q);
  }
  return result;
}
ArrayList<Mark> applyMaterial(ArrayList<Mark> input, double ink, double opacity, double scaleBy) {
  ArrayList<Mark> result = new ArrayList<Mark>();
  for (Mark p : input) {
    Mark q = p.copy(); q.ink = (int)ink; q.alpha *= opacity; q.radius *= scaleBy; result.add(q);
  }
  return result;
}
`;
