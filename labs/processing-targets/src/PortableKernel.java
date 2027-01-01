import java.util.ArrayList;
import java.util.Locale;
import java.util.Scanner;

public class PortableKernel {
  final int WIDTH;
  final int HEIGHT;

  PortableKernel(int width, int height) {
    WIDTH = width;
    HEIGHT = height;
  }

// BEGIN PORTABLE KERNEL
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
// END PORTABLE KERNEL

  ArrayList<Mark> layer(String operation, ArrayList<ArrayList<Mark>> inputs,
                        double[] a, Stream rng, double phase, double px, double py) {
    return switch (operation) {
      case "centre" -> new ArrayList<>(java.util.List.of(new Mark(WIDTH / 2.0, HEIGHT / 2.0, a[0])));
      case "stroke" -> drawStroke(a[0], a[1], a[2]);
      case "scatter" -> scatter(a[0], a[1], a[2], rng);
      case "flow" -> flow(a[0], a[1], a[2], rng, phase);
      case "warp" -> applyWarp(inputs.get(0), a[0], a[1], a[2]);
      case "transform" -> applyTransform(inputs.get(0), a[0], a[1], a[2], a[3]);
      case "animate" -> animateLayer(inputs.get(0), a[0], a[1], a[2], phase);
      case "pointer" -> pointerLayer(inputs.get(0), a[0], a[1], a[2], px, py);
      case "material" -> applyMaterial(inputs.get(0), a[0], a[1], a[2]);
      case "blend" -> {
        var merged = new ArrayList<Mark>();
        for (var input : inputs) merged.addAll(input);
        yield merged;
      }
      case "output" -> inputs.get(0);
      default -> throw new IllegalArgumentException("unsupported_probe_operator");
    };
  }

  private record Step(String operation, String stream, int[] inputs, double[] args) {}

  // Only the test fixture driver is executed. A Processing project adds a different host.
  public static void main(String[] args) {
    var tokens = new Scanner(System.in).useLocale(Locale.ROOT);
    int cases = tokens.nextInt();
    for (int c = 0; c < cases; c++) {
      var kernel = new PortableKernel(tokens.nextInt(), tokens.nextInt());
      int frames = tokens.nextInt(), seed = Integer.parseUnsignedInt(tokens.next());
      int count = tokens.nextInt(), output = tokens.nextInt(), samples = tokens.nextInt();
      Step[] steps = new Step[count];
      for (int i = 0; i < count; i++) {
        String operation = tokens.next(), stream = tokens.next();
        int[] inputs = new int[tokens.nextInt()];
        for (int j = 0; j < inputs.length; j++) inputs[j] = tokens.nextInt();
        double[] bindings = new double[tokens.nextInt()];
        for (int j = 0; j < bindings.length; j++) bindings[j] = Double.parseDouble(tokens.next());
        steps[i] = new Step(operation, stream, inputs, bindings);
      }
      for (int sample = 0; sample < samples; sample++) {
        int frame = tokens.nextInt();
        double px = Double.parseDouble(tokens.next()), py = Double.parseDouble(tokens.next());
        var layers = new ArrayList<ArrayList<Mark>>();
        for (Step step : steps) {
          var inputs = new ArrayList<ArrayList<Mark>>();
          for (int from : step.inputs()) inputs.add(layers.get(from));
          layers.add(kernel.layer(step.operation(), inputs, step.args(),
              kernel.new Stream(seed, step.stream()), (double) frame / frames, px, py));
        }
        var marks = layers.get(output);
        var line = new StringBuilder().append(frame).append(' ').append(marks.size());
        for (var mark : marks) line.append(' ').append(mark.x).append(' ').append(mark.y)
            .append(' ').append(mark.z).append(' ').append(mark.radius)
            .append(' ').append(mark.ink).append(' ').append(mark.alpha);
        System.out.println(line);
      }
    }
    if (tokens.hasNext()) throw new IllegalArgumentException("unexpected_probe_input");
  }
}
