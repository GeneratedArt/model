// Text set in a font of plain rectangles, drawn once the font has loaded.
const sheet = document.getElementById("sheet");
const ratio = window.devicePixelRatio;
sheet.width = $ga.width * ratio;
sheet.height = $ga.height * ratio;
sheet.style.width = `${$ga.width}px`;
sheet.style.height = `${$ga.height}px`;
const pen = sheet.getContext("2d");
pen.scale(ratio, ratio);

function paint() {
  pen.fillStyle = "#ffffff";
  pen.fillRect(0, 0, $ga.width, $ga.height);
  pen.fillStyle = "#202020";
  pen.font = '20px "Lab Boxes"';
  pen.fillText("AB", 4, 24);
  pen.fillStyle = "#c03020";
  pen.font = '13px "Lab Boxes"';
  pen.fillText("BAB", 5.5, 48.5);
}
document.fonts.load('20px "Lab Boxes"', "AB").then(paint, paint);
