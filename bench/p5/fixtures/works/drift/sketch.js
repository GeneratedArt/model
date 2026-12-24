// A block moves 60 pixels a second. Its place comes from elapsed time, so the
// clock is part of the work. Noise sets its height and a tick counts drawn frames.
let level;

function setup() {
  createCanvas($ga.width, $ga.height);
  noiseSeed(Math.floor($ga.rand() * 4294967296));
  level = Math.floor(noise(0) * (height - 12));
  noStroke();
}

function draw() {
  background(16, 20, 32);
  fill(240, 180, 40);
  rect(Math.round((millis() * 60) / 1000) % width, level, 8, 8);
  fill(90, 200, 250);
  rect((frameCount - 1) % width, height - 2, 1, 2);
}
