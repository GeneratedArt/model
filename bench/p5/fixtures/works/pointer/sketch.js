// Dragging leaves a trail. Releasing ends the line. "c" clears the sheet.
let lines = [];
let current = null;

function setup() {
  createCanvas($ga.width, $ga.height);
  noFill();
  strokeWeight(2);
}

function draw() {
  background(250);
  stroke(20, 60, 160);
  for (const points of lines) {
    beginShape();
    for (const [x, y] of points) vertex(x, y);
    endShape();
  }
}

function mousePressed() {
  current = [[mouseX, mouseY]];
  lines.push(current);
}

function mouseDragged() {
  if (current) current.push([mouseX, mouseY]);
}

function mouseReleased() {
  current = null;
}

function keyPressed() {
  if (key === "c") lines = [];
}

window.__state = () => ({ drawing: current !== null, lines });
