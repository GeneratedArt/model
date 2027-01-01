"""Pure shared kernel. The fixture driver supplies logical WIDTH and HEIGHT."""

import math

# BEGIN PORTABLE KERNEL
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
# END PORTABLE KERNEL
