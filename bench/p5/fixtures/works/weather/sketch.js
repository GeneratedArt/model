// Intentionally variable: every viewing has different clouds. The ground never moves.
const sky = document.getElementById("sky");
sky.width = $ga.width;
sky.height = $ga.height;
const pen = sky.getContext("2d");
const clouds = Array.from({ length: 6 }, () => ({
  x: Math.random() * sky.width,
  y: Math.random() * sky.height * 0.4,
  size: 4 + Math.random() * 8,
}));

function draw(time) {
  pen.fillStyle = "#9cc4e4";
  pen.fillRect(0, 0, sky.width, sky.height);
  pen.fillStyle = "#ffffff";
  for (const { x, y, size } of clouds) {
    pen.fillRect((x + time / 100) % sky.width, y, size, size / 2);
  }
  pen.fillStyle = "#3a5a2a";
  pen.fillRect(0, sky.height * 0.75, sky.width, sky.height * 0.25);
  requestAnimationFrame(draw);
}
draw(0);
