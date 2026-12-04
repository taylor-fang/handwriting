#!/usr/bin/env node
/*
 * Run the freeform reader on a photo made by make_freeform.py and score it against truth.json.
 *
 *   node test/freeform-check.js SAMPLE_DIR [--weights js/model-weights.js] [--json]
 *
 * Prints how many characters were found where they really are, which were put in the wrong
 * place, and which the page asks to write again. Exits 1 if fewer than --min (default 58)
 * of the characters were placed correctly.
 */
'use strict';
var fs = require('fs');
var path = require('path');
var ROOT = path.join(__dirname, '..');
var CL = require(path.join(ROOT, 'js/classify.js'));
var FF = require(path.join(ROOT, 'js/freeform.js'));

function readPGM(file) {
  var buf = fs.readFileSync(file), pos = 0, fields = [];
  while (fields.length < 4) {
    while (/\s/.test(String.fromCharCode(buf[pos]))) pos++;
    if (buf[pos] === 35) { while (buf[pos] !== 10) pos++; continue; }
    var s = '';
    while (!/\s/.test(String.fromCharCode(buf[pos]))) s += String.fromCharCode(buf[pos++]);
    fields.push(s);
  }
  pos++;
  var w = +fields[1], h = +fields[2];
  return { w: w, h: h, data: new Uint8ClampedArray(buf.buffer, buf.byteOffset + pos, w * h) };
}

function arg(name, def) { var i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : def; }

function main() {
  var dir = process.argv[2];
  var weights = arg('--weights', path.join(ROOT, 'js/model-weights.js'));
  var net = CL.load(require(path.resolve(weights)));
  var gray = readPGM(path.join(dir, 'photo.pgm'));
  var truth = JSON.parse(fs.readFileSync(path.join(dir, 'truth.json'), 'utf8'));
  var target = arg('--target', null);
  var t0 = Date.now();
  var an = FF.analyze(gray, net, target ? { target: target } : {});
  var t1 = Date.now();
  var rv = FF.review(an);
  FF.extract(an, {});
  var t2 = Date.now();
  var where = {};
  truth.chars.forEach(function (c) { where[c.ch] = c.box; });
  var right = 0, wrong = [], missing = [], A = an.frame.A, f = an.workF;
  an.glyphs.forEach(function (g) {
    if (g.missing) { missing.push(g.ch); return; }
    var X = (g.rect.x0 + g.rect.x1) / 2 * f, Y = (g.rect.y0 + g.rect.y1) / 2 * f;
    var x = A[0] * X + A[1] * Y + A[2], y = A[3] * X + A[4] * Y + A[5], b = where[g.ch];
    if (b && x >= b[0] - 3 && x <= b[2] + 3 && y >= b[1] - 3 && y <= b[3] + 3) right++;
    else wrong.push(g.ch);
  });
  // the page's cross-photo size check (small letters as tall as their capitals)
  var sizes = FF.sizeNotes(an.glyphs.filter(function (g) { return g.cut; }).map(function (g) { return { ch: g.ch, tall: (g.cut.baseline - g.cut.box.y0) / an.capPx }; }));
  Object.keys(sizes).forEach(function (ch) {
    var g = an.glyphs.find(function (x) { return x.ch === ch; });
    g.issues.push(sizes[ch]);
    if (rv.flagged.indexOf(ch) < 0) rv.flagged.push(ch);
  });
  var issues = an.glyphs.filter(function (g) { return g.issues && g.issues.length; }).map(function (g) {
    return g.ch + ':' + g.issues.map(function (s) { return s.code; }).join('+');
  });
  var res = {
    sample: path.basename(dir), font: truth.font, right: right, of: truth.chars.length, wrong: wrong.join(''), missing: missing.join(''),
    rewrite: rv.flagged.join(''), issues: issues.join(' '), rows: an.rows, typH: an.typH, angle: +(an.frame.phi * 180 / Math.PI).toFixed(1),
    linesRemoved: an.linesRemoved, extras: an.extras.length, capPx: an.capPx && Math.round(an.capPx), ms: [t1 - t0, t2 - t1],
  };
  if (process.argv.indexOf('--json') > 0) console.log(JSON.stringify(res));
  else console.log(res);
  var min = +arg('--min', 58);
  process.exit(right >= Math.min(min, truth.chars.length) ? 0 : 1);
}
main();
