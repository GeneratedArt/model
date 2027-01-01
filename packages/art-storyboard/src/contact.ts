import { sampleStory, type compileStoryboard, type Subject } from "./timeline.ts";

type Timeline = ReturnType<typeof compileStoryboard>;
function escape(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
function screenPose(scene: ReturnType<typeof sampleStory>, subject: Subject) {
  const pose = scene.subjects.get(subject.id);
  if (!pose || pose.opacity === 0) return null;
  const [x, y, w, h] = subject.box;
  const zoom = scene.camera.zoom;
  return {
    cx: (x + w / 2 + pose.x - 0.5 - scene.camera.x) * zoom + 0.5,
    cy: (y + h / 2 + pose.y - 0.5 - scene.camera.y) * zoom + 0.5,
    width: w * pose.scale * zoom,
    height: h * pose.scale * zoom,
    angle: pose.angle,
  };
}
export function contactSheet(timeline: Timeline, frames: readonly number[], reduceMotion = false) {
  if (frames.length < 1 || frames.length > 16) throw new Error("contact_sheet_budget");
  const cards = frames.map((frame, index) => {
    const scene = sampleStory(timeline, frame, reduceMotion);
    const earlier = Math.max(scene.shot.start, frame - 24);
    const trails = [];
    if (!reduceMotion && earlier < frame) {
      const poses = Array.from({ length: 7 }, (_, i) =>
        sampleStory(timeline, Math.round(earlier + ((frame - earlier) * i) / 6)),
      );
      for (const subject of timeline.story.subjects) {
        const points = poses.flatMap((pose) => {
          const at = screenPose(pose, subject);
          return at ? [`${at.cx},${at.cy}`] : [];
        });
        if (points.length === 7 && new Set(points).size > 1)
          trails.push(
            `<polyline data-path="${subject.id}" points="${points.join(" ")}" fill="none" stroke="#698a86" stroke-width=".004"/>`,
          );
      }
    }
    const strokes = timeline.story.subjects.flatMap((subject) => {
      const p = screenPose(scene, subject);
      if (!p) return [];
      const { cx, cy, width, height, angle } = p;
      return [
        `<rect data-subject="${subject.id}" x="${cx - width / 2}" y="${cy - height / 2}" width="${width}" height="${height}" transform="rotate(${angle} ${cx} ${cy})" fill="none" stroke="#286965" stroke-width=".008"/>`,
      ];
    });
    const seconds = (scene.stamp.numerator / scene.stamp.denominator).toFixed(3);
    const caption = escape(Array.from(scene.shot.caption).slice(0, 20).join(""));
    return `<g data-frame="${frame}" data-shot="${scene.shot.id}" data-cues="${scene.cues.join(" ")}" transform="translate(${(index % 4) * 164} ${Math.floor(index / 4) * 112})"><svg width="156" height="84" viewBox="0 0 1 1" preserveAspectRatio="none"><rect width="1" height="1" fill="#eff3ed"/>${trails.join("")}${strokes.join("")}</svg><text x="0" y="101" font-size="9">${seconds}s · ${caption}</text></g>`;
  });
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.min(frames.length, 4) * 164}" height="${Math.ceil(frames.length / 4) * 112}">${cards.join("")}</svg>\n`,
    timeline: timeline.digest,
    samples: [...frames],
    reduceMotion,
  };
}
