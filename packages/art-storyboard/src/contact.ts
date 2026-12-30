import { sampleStory, type compileStoryboard } from "./timeline.ts";

type Timeline = ReturnType<typeof compileStoryboard>;
function escape(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
export function contactSheet(timeline: Timeline, frames: readonly number[], reduceMotion = false) {
  if (frames.length < 1 || frames.length > 16) throw new Error("contact_sheet_budget");
  const cards = frames.map((frame, index) => {
    const scene = sampleStory(timeline, frame, reduceMotion);
    const strokes = [];
    for (const subject of timeline.story.subjects) {
      const p = scene.subjects.get(subject.id);
      if (p === undefined || p.opacity === 0) continue;
      const [x, y, w, h] = subject.box;
      const zoom = scene.camera.zoom;
      const cx = (x + w / 2 + p.x - 0.5 - scene.camera.x) * zoom + 0.5;
      const cy = (y + h / 2 + p.y - 0.5 - scene.camera.y) * zoom + 0.5;
      const width = w * p.scale * zoom,
        height = h * p.scale * zoom;
      strokes.push(
        `<rect x="${cx - width / 2}" y="${cy - height / 2}" width="${width}" height="${height}" transform="rotate(${p.angle} ${cx} ${cy})" fill="none" stroke="#286965" stroke-width=".008"/>`,
      );
    }
    const seconds = (scene.stamp.numerator / scene.stamp.denominator).toFixed(3);
    return `<g transform="translate(${(index % 4) * 164} ${Math.floor(index / 4) * 112})"><svg width="156" height="84" viewBox="0 0 1 1" preserveAspectRatio="none"><rect width="1" height="1" fill="#eff3ed"/>${strokes.join("")}</svg><text x="0" y="101" font-size="9">${seconds}s · ${escape(scene.shot.caption.slice(0, 20))}</text></g>`;
  });
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.min(frames.length, 4) * 164}" height="${Math.ceil(frames.length / 4) * 112}">${cards.join("")}</svg>\n`,
    timeline: timeline.digest,
    samples: [...frames],
    reduceMotion,
  };
}
