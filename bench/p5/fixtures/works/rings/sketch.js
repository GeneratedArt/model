// Vector work. Coordinates are user units of the viewBox: x from -20 to 100, y from 0 to 60.
const svg = document.getElementById("rings");
const add = (name, attributes) => {
  const node = document.createElementNS("http://www.w3.org/2000/svg", name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  svg.append(node);
  return node;
};
add("rect", { id: "frame", x: -20, y: 0, width: 120, height: 60, fill: "#d8d2c0" });
add("rect", { id: "mark", x: 0, y: 20, width: 10, height: 10, fill: "#b03020" });
for (let i = 0; i < 5; i++) {
  add("circle", {
    class: "ring",
    cx: 40 + Math.round($ga.rand() * 40),
    cy: 30,
    r: 4 + 4 * i,
    fill: "none",
    stroke: "#204080",
    "stroke-width": 1,
  });
}
