// A lattice of tiles. Noise picks each tile's color, random picks its size.
// The two p5 streams are seeded from separate draws of the token stream.
function setup() {
  createCanvas($ga.width, $ga.height);
  randomSeed(Math.floor($ga.rand() * 4294967296));
  noiseSeed(Math.floor($ga.rand() * 4294967296));
  noStroke();
  noLoop();
}

function draw() {
  background(244, 240, 230);
  const cell = 8;
  for (let y = 0; y < height; y += cell) {
    for (let x = 0; x < width; x += cell) {
      const tone = Math.floor(noise(x / 24, y / 24) * 256);
      const side = 2 + Math.floor(random(0, 6));
      fill(tone, 60, 255 - tone);
      rect(x + 1, y + 1, side, side);
    }
  }
}
