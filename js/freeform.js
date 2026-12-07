/*
 * Paper Hand freeform reading: a photo of the alphabet written on any paper becomes
 * one cut-out per character, with notes on which ones to write again.
 *
 *   analyze(gray, net, opts)    find the writing, straighten it, split it into characters and
 *                               match them to the expected order (a-z, A-Z, 0-9 by default)
 *   extract(analysis, opts)     cut each character out of the full-size photo for tracing
 *
 * No template, boxes or corner marks: the only thing the page relies on is the order the
 * characters were written in. Ink is found relative to the paper around it, so shadows,
 * coloured paper and light ruled or squared lines don't count; darker printed lines are
 * removed by their shape. The tiny classifier (classify.js) only has to say how well each
 * piece of ink fits the character expected there, which is a much easier job than reading.
 *
 * A "gray" image is { w, h, data } with one value (0..255) per pixel.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./classify.js'));
  else root.PaperHandFreeform = factory(root.PaperHandClassify, root);
})(typeof self !== 'undefined' ? self : this, function (CL, root) {
  'use strict';
  // on the page the classifier may load after this file (only when there is no worker)
  function classifier() { return CL || (CL = root.PaperHandClassify); }

  // The page asks for capitals, small letters, digits; small letters first is read just as well.
  var ORDER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  var ORDERS = [ORDER, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'];
  var DESCENDERS = 'gjpqyQJf';
  var CASE_PAIRS = ['cC', 'oO', 'sS', 'uU', 'vV', 'wW', 'xX', 'zZ'];
  var WORK_SIDE = 1200; // segmentation happens at this size; cutting out uses the full photo

  /* ---------- small image helpers ---------- */

  function percentile(arr, p) {
    var a = Array.prototype.slice.call(arr).sort(function (x, y) { return x - y; });
    if (!a.length) return NaN;
    return a[Math.min(a.length - 1, Math.max(0, Math.floor(p * (a.length - 1))))];
  }
  function median(a) { return percentile(a, 0.5); }

  // area-average downscale by an integer factor so the long side is at most maxSide
  function shrink(gray, maxSide) {
    var f = Math.max(1, Math.ceil(Math.max(gray.w, gray.h) / maxSide));
    var w = Math.floor(gray.w / f), h = Math.floor(gray.h / f), out = new Float32Array(w * h), d = gray.data;
    for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) {
      var s = 0;
      for (var j = 0; j < f; j++) { var row = (y * f + j) * gray.w + x * f; for (var i = 0; i < f; i++) s += d[row + i]; }
      out[y * w + x] = s / (f * f);
    }
    return { w: w, h: h, data: out, f: f };
  }

  function localMean(data, w, h, r) {
    var I = new Float64Array((w + 1) * (h + 1)), out = new Float32Array(w * h), x, y;
    for (y = 0; y < h; y++) {
      var run = 0;
      for (x = 0; x < w; x++) { run += data[y * w + x]; I[(y + 1) * (w + 1) + x + 1] = I[y * (w + 1) + x + 1] + run; }
    }
    for (y = 0; y < h; y++) {
      var ya = Math.max(0, y - r), yb = Math.min(h, y + r + 1);
      for (x = 0; x < w; x++) {
        var xa = Math.max(0, x - r), xb = Math.min(w, x + r + 1);
        out[y * w + x] = (I[yb * (w + 1) + xb] - I[ya * (w + 1) + xb] - I[yb * (w + 1) + xa] + I[ya * (w + 1) + xa]) / ((yb - ya) * (xb - xa));
      }
    }
    return out;
  }

  // The paper's brightness around every pixel: a local mean that ignores the ink in it.
  function background(img, r) {
    var n = img.w * img.h, m = localMean(img.data, img.w, img.h, r), clip = new Float32Array(n);
    for (var pass = 0; pass < 2; pass++) {
      for (var i = 0; i < n; i++) clip[i] = img.data[i] < m[i] * 0.92 ? m[i] : img.data[i];
      m = localMean(clip, img.w, img.h, r);
    }
    return m;
  }

  function blur3(data, w, h) {
    var tmp = new Float32Array(w * h), out = new Float32Array(w * h), x, y;
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) tmp[y * w + x] = (data[y * w + Math.max(0, x - 1)] + data[y * w + x] + data[y * w + Math.min(w - 1, x + 1)]) / 3;
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) out[y * w + x] = (tmp[Math.max(0, y - 1) * w + x] + tmp[y * w + x] + tmp[Math.min(h - 1, y + 1) * w + x]) / 3;
    return out;
  }

  // Connected components (8-way). labels: Int32Array, 0 = none. edgeMask (optional) marks
  // pixels at the edge of the photo, for a turned photo whose edge is not the image border.
  function components(mask, w, h, edgeMask) {
    var labels = new Int32Array(w * h), stack = new Int32Array(w * h), comps = [];
    for (var start = 0; start < w * h; start++) {
      if (!mask[start] || labels[start]) continue;
      var id = comps.length + 1, sp = 0;
      var c = { id: id, area: 0, x0: w, y0: h, x1: -1, y1: -1, sx: 0, sy: 0, edge: false };
      labels[start] = id; stack[sp++] = start;
      while (sp) {
        var p = stack[--sp], x = p % w, y = (p - x) / w;
        c.area++; c.sx += x; c.sy += y;
        if (x < c.x0) c.x0 = x; if (x > c.x1) c.x1 = x;
        if (y < c.y0) c.y0 = y; if (y > c.y1) c.y1 = y;
        if (x === 0 || y === 0 || x === w - 1 || y === h - 1 || (edgeMask && edgeMask[p])) c.edge = true;
        for (var dy = -1; dy <= 1; dy++) {
          var ny = y + dy; if (ny < 0 || ny >= h) continue;
          for (var dx = -1; dx <= 1; dx++) {
            var nx = x + dx; if (nx < 0 || nx >= w || (!dx && !dy)) continue;
            var q = ny * w + nx;
            if (mask[q] && !labels[q]) { labels[q] = id; stack[sp++] = q; }
          }
        }
      }
      c.x1++; c.y1++; // exclusive
      c.cx = c.sx / c.area; c.cy = c.sy / c.area;
      comps.push(c);
    }
    return { labels: labels, comps: comps };
  }

  /* ---------- straightening ---------- */

  /*
   * Angle (radians, -90..90 degrees) that makes the rows of writing horizontal. Uses the
   * centres of letter-sized pieces of ink, so ruled lines, a margin or the paper's edge
   * (one long piece each) don't pull it: rows of letters make the sharpest profile.
   */
  function skewAngle(mask, w, h, edgeMask) {
    var cc = components(mask, w, h, edgeMask), typH = typicalHeight(cc.comps, w, h);
    var pts = cc.comps.filter(function (c) {
      var bw = c.x1 - c.x0, bh = c.y1 - c.y0;
      return c.area >= 0.01 * typH * typH && Math.max(bw, bh) < 3 * typH && Math.max(bw, bh) > 0.3 * typH && !c.edge;
    }).map(function (c) { return [c.cx, c.cy]; });
    // a few letters can line up any way: then trust the phone, which already turned the photo upright,
    // and only straighten a slight tilt
    if (pts.length < 3) return 0;
    var range = pts.length < 8 ? 10 : 90;
    var diag = Math.hypot(w, h), bin = Math.max(2, typH * 0.25), bins = Math.ceil(2 * diag / bin) + 2, hist = new Float64Array(bins);
    function score(a) {
      var s = Math.sin(a), c = Math.cos(a), t = 0;
      hist.fill(0);
      for (var j = 0; j < pts.length; j++) {
        var v = (-pts[j][0] * s + pts[j][1] * c + diag) / bin, b = Math.floor(v), fr = v - b;
        hist[b] += 1 - fr; hist[b + 1] += fr; // split between two bins, so the score is smooth in the angle
      }
      for (j = 0; j < bins; j++) t += hist[j] * hist[j];
      return t;
    }
    var best = 0, bestS = -1, a, deg, sc;
    for (deg = -range; deg < range; deg += 1) { a = deg * Math.PI / 180; sc = score(a); if (sc > bestS) { bestS = sc; best = deg; } }
    var fine = best;
    for (deg = best - 1; deg <= best + 1.001; deg += 0.1) { a = deg * Math.PI / 180; sc = score(a); if (sc > bestS) { bestS = sc; fine = deg; } }
    return fine * Math.PI / 180;
  }

  // Which way the longest straight things run: ruled lines if there are any, else rows of writing.
  function lineAngle(mask, w, h) {
    var xs = [], ys = [], n = 0, i, k = 0;
    for (i = 0; i < w * h; i++) if (mask[i]) n++;
    if (n < 50) return 0;
    var step = Math.max(1, Math.floor(n / 30000));
    for (i = 0; i < w * h; i++) if (mask[i] && (k++ % step === 0)) { xs.push(i % w); ys.push((i / w) | 0); }
    var diag = Math.hypot(w, h), bins = Math.ceil(diag) + 2, hist = new Float64Array(bins);
    function score(a) {
      var s = Math.sin(a), c = Math.cos(a), t = 0;
      hist.fill(0);
      for (var j = 0; j < xs.length; j++) hist[Math.floor((-xs[j] * s + ys[j] * c + diag) / 2)]++;
      for (j = 0; j < bins; j++) t += hist[j] * hist[j];
      return t;
    }
    var best = 0, bestS = -1, deg, sc;
    for (deg = -90; deg < 90; deg += 1) { sc = score(deg * Math.PI / 180); if (sc > bestS) { bestS = sc; best = deg; } }
    var fine = best;
    for (deg = best - 1; deg <= best + 1.001; deg += 0.2) { sc = score(deg * Math.PI / 180); if (sc > bestS) { bestS = sc; fine = deg; } }
    return fine * Math.PI / 180;
  }

  // Straightened frame: (X, Y) there -> (x, y) in the original photo, both in full-size pixels.
  function frame(W, H, phi) {
    var c = Math.cos(phi), s = Math.sin(phi), xs = [], ys = [];
    [[0, 0], [W, 0], [0, H], [W, H]].forEach(function (p) { xs.push(p[0] * c + p[1] * s); ys.push(-p[0] * s + p[1] * c); });
    var ox = Math.min.apply(null, xs), oy = Math.min.apply(null, ys);
    return {
      w: Math.ceil(Math.max.apply(null, xs) - ox), h: Math.ceil(Math.max.apply(null, ys) - oy), phi: phi,
      A: [c, -s, ox * c - oy * s, s, c, ox * s + oy * c],
    };
  }

  function bilinear(img, x, y, fill) {
    x -= 0.5; y -= 0.5;
    var x0 = Math.floor(x), y0 = Math.floor(y);
    if (x0 < 0 || y0 < 0 || x0 >= img.w - 1 || y0 >= img.h - 1) return fill;
    var fx = x - x0, fy = y - y0, o = y0 * img.w + x0, d = img.data;
    var a = d[o] + (d[o + 1] - d[o]) * fx, b = d[o + img.w] + (d[o + img.w + 1] - d[o + img.w]) * fx;
    return a + (b - a) * fy;
  }

  // A straightened copy of src (which is the photo shrunk by srcF) at 1/outF of full size.
  // .edge marks pixels within about 3 px of where the photo ends
  function warp(src, srcF, fr, outF, fill, noEdge) {
    var w = Math.ceil(fr.w / outF), h = Math.ceil(fr.h / outF), out = new Float32Array(w * h), A = fr.A;
    var edge = noEdge ? null : new Uint8Array(w * h), m = 1.5 + 3 * outF / srcF;
    var sw = src.w, sh = src.h, d = src.data, k = outF / srcF;
    var dxu = A[0] * k, dyu = A[3] * k; // source step per output pixel
    for (var v = 0; v < h; v++) {
      var Y = (v + 0.5) * outF, X0 = 0.5 * outF;
      var sx = (A[0] * X0 + A[1] * Y + A[2]) / srcF, sy = (A[3] * X0 + A[4] * Y + A[5]) / srcF;
      for (var u = 0, i = v * w; u < w; u++, i++, sx += dxu, sy += dyu) {
        var x = sx - 0.5, y = sy - 0.5, x0 = Math.floor(x), y0 = Math.floor(y);
        if (x0 < 0 || y0 < 0 || x0 >= sw - 1 || y0 >= sh - 1) out[i] = fill;
        else {
          var fx = x - x0, fy = y - y0, o = y0 * sw + x0;
          var a = d[o] + (d[o + 1] - d[o]) * fx, b = d[o + sw] + (d[o + sw + 1] - d[o + sw]) * fx;
          out[i] = a + (b - a) * fy;
        }
        if (edge && (sx < m || sy < m || sx > sw - m || sy > sh - m)) edge[i] = 1;
      }
    }
    return { w: w, h: h, data: out, edge: edge };
  }

  /* ---------- finding the ink ---------- */

  function inkFromRatio(img, bg, t, table) {
    var n = img.w * img.h, mask = new Uint8Array(n), soft = blur3(img.data, img.w, img.h), ratio = new Float32Array(n);
    var paperLevel = percentile(subsample(bg, 20000), 0.9);
    for (var i = 0; i < n; i++) {
      ratio[i] = soft[i] / Math.max(bg[i], 1);
      // dark table or shadow far darker than the paper: not part of the page
      mask[i] = ratio[i] < t && bg[i] > paperLevel * 0.45 && !(table && table[i] > 127) ? 1 : 0;
    }
    return { mask: mask, ratio: ratio };
  }

  /*
   * The table round the sheet: dark areas joined to the edge of the photo. Next to the paper
   * the paper's brightness blurs into it, so without this a dark frame of "ink" would surround
   * the page. Returned as an image (255 = table) so it can be turned with the photo.
   */
  function tableMask(small, paperLevel) {
    var w = small.w, h = small.h, dark = new Uint8Array(w * h), i, e = Math.max(3, Math.round(Math.max(w, h) / 300));
    for (i = 0; i < w * h; i++) dark[i] = small.data[i] < paperLevel * 0.5 ? 1 : 0;
    // only thick dark areas count: shrinking by a few pixels wipes out ruled lines and pen strokes, not a table
    var core = boxAll(boxAll(dark, w, h, e, true), w, h, e, false);
    var cc = components(core, w, h), table = {}, any = false;
    cc.comps.forEach(function (c) { if (c.edge && c.area > w * h * 0.003) { table[c.id] = 1; any = true; } });
    if (!any) return null;
    var m = new Uint8Array(w * h);
    for (i = 0; i < w * h; i++) m[i] = table[cc.labels[i]] ? 1 : 0;
    // grow back, a little further than it shrank
    var grown = boxAny(boxAny(m, w, h, e + 2, true), w, h, e + 2, false), out = new Float32Array(w * h);
    for (i = 0; i < w * h; i++) out[i] = grown[i] ? 255 : 0;
    return { w: w, h: h, data: out };
  }

  // 1 where every pixel within r along one direction is set (erosion) / where any is (dilation)
  function boxAll(m, w, h, r, across) { return boxRun(m, w, h, r, across, true); }
  function boxAny(m, w, h, r, across) { return boxRun(m, w, h, r, across, false); }
  function boxRun(m, w, h, r, across, all) {
    var out = new Uint8Array(w * h), A = across ? h : w, B = across ? w : h;
    for (var a = 0; a < A; a++) {
      var cnt = 0, at = function (b) { return across ? a * w + b : b * w + a; };
      for (var b = 0; b < Math.min(B, r); b++) cnt += m[at(b)];
      for (b = 0; b < B; b++) {
        if (b + r < B) cnt += m[at(b + r)];
        if (b - r - 1 >= 0) cnt -= m[at(b - r - 1)];
        var span = Math.min(B - 1, b + r) - Math.max(0, b - r) + 1;
        out[at(b)] = all ? (cnt === span ? 1 : 0) : (cnt > 0 ? 1 : 0);
      }
    }
    return out;
  }

  function subsample(arr, n) {
    var step = Math.max(1, Math.floor(arr.length / n)), out = [];
    for (var i = 0; i < arr.length; i += step) out.push(arr[i]);
    return out;
  }

  // Ink height that most of the writing has (area-weighted median of component heights).
  function typicalHeight(comps, w, h) {
    // not the table or paper edge (touching the border), not a big shadow, not a ruled line
    var list = comps.filter(function (c) {
      var bw = c.x1 - c.x0, bh = c.y1 - c.y0;
      return c.area >= 12 && bh >= 4 && !c.edge && bw < w * 0.25 && bh < h * 0.25 && c.area < w * h * 0.01 &&
        Math.max(bw, bh) / Math.max(1, Math.min(bw, bh)) < 12;
    });
    // specks and grid dots can far outnumber the letters: look only at the biggest pieces
    list.sort(function (a, b) { return b.area - a.area; });
    list = list.slice(0, Math.max(8, Math.min(70, Math.round(list.length * 0.5))));
    list.sort(function (a, b) { return (a.y1 - a.y0) - (b.y1 - b.y0); });
    var tot = 0, acc = 0, i;
    for (i = 0; i < list.length; i++) tot += list[i].area;
    for (i = 0; i < list.length; i++) { acc += list[i].area; if (acc >= tot / 2) return list[i].y1 - list[i].y0; }
    return Math.max(8, Math.round(Math.min(w, h) / 30));
  }

  /*
   * Printed lines (ruling, a grid, a margin, the edge of the page) are found as long straight
   * runs of ink, at any slope within 6 degrees of across or down, so a photo taken at an angle
   * still has its lines found. They are erased where they are thin, except where a pen stroke
   * is clearly darker than the line or crosses it, so letters written on a line keep their strokes.
   * Runs are looked for at half size, which is plenty for something this long and four times faster.
   */
  function removeLines(mask, ratio, w, h, edgeMask) {
    var typH = typicalHeight(components(mask, w, h, edgeMask).comps, w, h);
    var L = Math.min(0.6 * Math.max(w, h), Math.max(3 * typH, 0.1 * Math.min(w, h)));
    var w2 = Math.ceil(w / 2), h2 = Math.ceil(h / 2), m2 = new Uint8Array(w2 * h2), x, y, i;
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) if (mask[y * w + x]) m2[(y >> 1) * w2 + (x >> 1)] = 1;
    var mark2 = new Uint8Array(w2 * h2), found = 0, L2 = L / 2, slopes = [];
    for (var deg = -6; deg <= 6; deg++) slopes.push(Math.tan(deg * Math.PI / 180));
    [true, false].forEach(function (across) {
      // thicken by a pixel each side across the line, so a slightly jagged line stays one run
      var A = across ? w2 : h2, B = across ? h2 : w2, thick = new Uint8Array(w2 * h2), bit = across ? 1 : 2;
      function at(a, b) { return across ? b * w2 + a : a * w2 + b; } // a runs along the line, b across it
      for (var a = 0; a < A; a++) for (var b = 0; b < B; b++) {
        if (m2[at(a, b)] || (b > 0 && m2[at(a, b - 1)]) || (b < B - 1 && m2[at(a, b + 1)])) thick[at(a, b)] = 1;
      }
      var off = new Int32Array(A + 1), sa = across ? 1 : w2, sb = across ? w2 : 1; // index = a * sa + b * sb
      slopes.forEach(function (sl) {
        var lo = Math.floor(Math.min(0, -sl * (A - 1))), hi = Math.ceil(Math.max(B - 1, B - 1 - sl * (A - 1)));
        for (var a1 = 0; a1 <= A; a1++) off[a1] = Math.round(sl * a1);
        for (var b0 = lo; b0 <= hi; b0++) {
          var start = -1, last = -1;
          for (var a2 = 0; a2 <= A; a2++) {
            var bb = b0 + off[a2], on = a2 < A && bb >= 0 && bb < B && thick[a2 * sa + bb * sb];
            if (on) { if (start < 0) start = a2; last = a2; }
            else if (start >= 0 && (a2 === A || a2 - last > 2)) {
              if (last - start + 1 >= L2) {
                found++;
                for (var k = start; k <= last; k++) {
                  var bk = b0 + off[k];
                  for (var d = -1; d <= 1; d++) if (bk + d >= 0 && bk + d < B) mark2[at(k, bk + d)] |= bit;
                }
              }
              start = -1;
            }
          }
        }
      });
    });
    if (!found) return { removed: 0, found: 0 };
    // thin ink under the marks is line; how dark the lines are decides which pixels go
    var maxT = Math.max(4, Math.round(typH * 0.22)), samples = [], cuts = [];
    function scan(across) {
      var A = across ? w : h, B = across ? h : w, bit = across ? 1 : 2;
      function at(a, b) { return across ? b * w + a : a * w + b; }
      for (var a = 0; a < A; a++) {
        var b = 0;
        while (b < B) {
          var p = at(a, b);
          if (!mask[p]) { b++; continue; }
          var e = b, marked = false;
          while (e < B && mask[at(a, e)]) {
            var q = at(a, e);
            if (mark2[((across ? e : a) >> 1) * w2 + ((across ? a : e) >> 1)] & bit) marked = true;
            e++;
          }
          if (marked && e - b <= maxT) for (var k = b; k < e; k++) { var qq = at(a, k); samples.push(ratio[qq]); cuts.push(qq); }
          b = e;
        }
      }
    }
    scan(true); scan(false);
    var crossings = [];
    // where an across line meets a down line (a grid), each looks like a stroke crossing the other: take those too
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      var q = y * w + x;
      if (mask[q] && mark2[(y >> 1) * w2 + (x >> 1)] === 3) crossings.push(q);
    }
    if (!cuts.length && !crossings.length) return { removed: 0, found: found };
    var level = samples.length ? median(samples) : 0.5, removed = 0;
    for (i = 0; i < cuts.length; i++) {
      if (mask[cuts[i]] && ratio[cuts[i]] > level - 0.12) { mask[cuts[i]] = 0; removed++; }
    }
    // crossings come out darker than either line alone (two lines' worth of ink, blurred together)
    for (i = 0; i < crossings.length; i++) {
      if (mask[crossings[i]] && ratio[crossings[i]] > level - 0.25) { mask[crossings[i]] = 0; removed++; }
    }
    return { removed: removed, found: found, level: level };
  }

  /* ---------- characters and rows ---------- */

  function rect(list) {
    var r = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity, area: 0 };
    list.forEach(function (c) {
      r.x0 = Math.min(r.x0, c.x0); r.y0 = Math.min(r.y0, c.y0); r.x1 = Math.max(r.x1, c.x1); r.y1 = Math.max(r.y1, c.y1); r.area += c.area;
    });
    return r;
  }

  function overlapX(a, b) { return Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)); }

  // Group components into rows of writing, top to bottom, each left to right.
  function findRows(comps, typH) {
    var big = comps.filter(function (c) { return c.y1 - c.y0 >= typH * 0.4 || c.x1 - c.x0 >= typH * 0.6; });
    var small = comps.filter(function (c) { return big.indexOf(c) < 0; });
    if (!big.length) return [];
    // first split: a profile down the page of how many letters cover each line of pixels (the middle
    // of each letter only, so tails and tops overlapping the next row barely count); rows are its hills
    var top = Infinity, bot = -Infinity, i;
    big.forEach(function (c) { top = Math.min(top, c.y0); bot = Math.max(bot, c.y1); });
    var n = bot - top + 1, P = new Float64Array(n), S = new Float64Array(n), r = Math.max(1, Math.round(typH * 0.08));
    big.forEach(function (c) {
      var hh = c.y1 - c.y0, a = Math.round(c.y0 + 0.2 * hh), b = Math.round(c.y1 - 0.2 * hh);
      for (var y = a; y < b; y++) P[y - top] += 1;
    });
    for (i = 0; i < n; i++) { var sm = 0, k = 0; for (var d = -r; d <= r; d++) if (i + d >= 0 && i + d < n) { sm += P[i + d]; k++; } S[i] = sm / k; }
    var cuts = [], run0 = -1;
    for (i = 0; i <= n; i++) {
      var on = i < n && S[i] > 0.3;
      if (on && run0 < 0) run0 = i;
      if (!on && run0 >= 0) { cuts.push([run0, i]); run0 = -1; }
    }
    // inside a hill, a deep valley between two peaks at least most of a letter apart is a row break too
    var bands = [];
    cuts.forEach(function (cr) {
      var a = cr[0], b = cr[1], win = Math.round(typH * 1.5), start = a;
      for (var y = a + 1; y < b - 1; y++) {
        if (!(S[y] <= S[y - 1] && S[y] <= S[y + 1])) continue;
        var ml = 0, mr = 0, yl = y, yr = y;
        for (var q = Math.max(start, y - win); q < y; q++) if (S[q] > ml) { ml = S[q]; yl = q; }
        for (q = y + 1; q < Math.min(b, y + win); q++) if (S[q] > mr) { mr = S[q]; yr = q; }
        if (S[y] <= 0.35 * Math.min(ml, mr) && yr - yl >= typH * 0.8 && Math.min(ml, mr) >= 1.5) { bands.push([start, y]); start = y; }
      }
      bands.push([start, b]);
    });
    var rows = bands.map(function () { return []; });
    big.forEach(function (c) {
      var y = c.cy - top, bi = 0, bd = Infinity;
      bands.forEach(function (bd2, k) { var dd = y < bd2[0] ? bd2[0] - y : y > bd2[1] ? y - bd2[1] : 0; if (dd < bd) { bd = dd; bi = k; } });
      rows[bi].push(c);
    });
    rows = rows.filter(function (rr) { return rr.length; });
    // refine: fit a straight line through each row's centres and give every piece to the nearest row
    for (var iter = 0; iter < 3; iter++) {
      var fits = rows.filter(function (r) { return r.length; }).map(fitRow);
      rows = fits.map(function () { return []; });
      big.forEach(function (c) {
        var bi = 0, bd = Infinity;
        fits.forEach(function (f, k) { var d = Math.abs(c.cy - (f.a + f.b * c.cx)); if (d < bd) { bd = d; bi = k; } });
        rows[bi].push(c);
      });
      rows = rows.filter(function (r) { return r.length; });
      // merge rows whose lines run within half a letter of each other
      fits = rows.map(fitRow);
      for (var k = rows.length - 1; k > 0; k--) {
        var f0 = fits[k - 1], f1 = fits[k], xm = (rect(rows[k]).x0 + rect(rows[k]).x1) / 2;
        if (Math.abs((f1.a + f1.b * xm) - (f0.a + f0.b * xm)) < typH * 0.45) { rows[k - 1] = rows[k - 1].concat(rows[k]); rows.splice(k, 1); fits.splice(k, 1); }
      }
    }
    var fitsF = rows.map(fitRow);
    // dots and small marks join the row they sit in, or just above (the dot of an i or j)
    small.forEach(function (c) {
      var bi = -1, bd = Infinity;
      fitsF.forEach(function (f, k) {
        var mid = f.a + f.b * c.cx, d = c.cy < mid ? (mid - c.cy) * 0.7 : (c.cy - mid) * 1.2;
        if (d < bd) { bd = d; bi = k; }
      });
      if (bi >= 0 && bd < typH * 1.1) rows[bi].push(c);
    });
    rows.forEach(function (r) { r.sort(function (a, b) { return a.cx - b.cx; }); });
    var order = rows.map(function (r, k) { return { r: r, y: fitsF[k].a + fitsF[k].b * (rect(r).x0 + rect(r).x1) / 2 }; });
    order.sort(function (a, b) { return a.y - b.y; });
    var out = order.map(function (o) { return o.r; });
    out.fits = out.map(fitRow);
    return out;
  }

  /*
   * A piece of ink that reaches across two rows (a y whose tail touches the Q below) is cut
   * in two at its thinnest point between the rows. Returns the new list of pieces.
   */
  function splitAcrossRows(comps, rows, labels, w, typH) {
    var next = 0, out = [];
    comps.forEach(function (c) { next = Math.max(next, c.id); });
    comps.forEach(function (c) {
      var h = c.y1 - c.y0;
      if (h < 1.4 * typH || c.x1 - c.x0 > 4 * typH) { out.push(c); return; }
      // the centre lines of rows this piece reaches into (a row's centre can sit a little above a small letter's top)
      var mids = rows.fits.map(function (f) { return f.a + f.b * c.cx; }).filter(function (y) { return y > c.y0 - 0.25 * typH && y < c.y1 + 0.25 * typH; });
      if (mids.length < 2) { out.push(c); return; }
      var prof = new Float64Array(h);
      for (var y = c.y0; y < c.y1; y++) for (var x = c.x0; x < c.x1; x++) if (labels[y * w + x] === c.id) prof[y - c.y0]++;
      var lo = Math.round(mids[0] + 0.2 * (mids[1] - mids[0])) - c.y0, hi = Math.round(mids[1] - 0.2 * (mids[1] - mids[0])) - c.y0, cut = -1, best = Infinity;
      for (y = Math.max(2, lo); y < Math.min(h - 2, hi); y++) if (prof[y] < best) { best = prof[y]; cut = y; }
      if (cut < 0 || best > 0.25 * typH) { out.push(c); return; }
      var id = ++next, a = blank(c.id, w, c), b = blank(id, w, c);
      for (y = c.y0; y < c.y1; y++) for (x = c.x0; x < c.x1; x++) {
        var p = y * w + x;
        if (labels[p] !== c.id) continue;
        var t = y - c.y0 < cut ? a : (labels[p] = id, b);
        t.area++; t.sx += x; t.sy += y;
        t.x0 = Math.min(t.x0, x); t.x1 = Math.max(t.x1, x + 1); t.y0 = Math.min(t.y0, y); t.y1 = Math.max(t.y1, y + 1);
      }
      [a, b].forEach(function (t) { if (t.area) { t.cx = t.sx / t.area; t.cy = t.sy / t.area; out.push(t); } });
    });
    return out;
    function blank(id, w2, c) { return { id: id, area: 0, x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity, sx: 0, sy: 0, edge: c.edge }; }
  }

  function fitRow(list) {
    var n = list.length, sx = 0, sy = 0, sxx = 0, sxy = 0;
    list.forEach(function (c) { sx += c.cx; sy += c.cy; sxx += c.cx * c.cx; sxy += c.cx * c.cy; });
    var den = n * sxx - sx * sx, b = n >= 3 && Math.abs(den) > 1e-6 ? (n * sxy - sx * sy) / den : 0;
    b = Math.max(-0.15, Math.min(0.15, b));
    return { a: (sy - b * sx) / n, b: b };
  }

  // Inside a row: pieces that sit over each other (an i and its dot, a broken stroke) become one.
  function piecesInRow(row, typH) {
    var segs = [];
    var big = row.filter(function (c) { return c.y1 - c.y0 >= typH * 0.4 || c.x1 - c.x0 >= typH * 0.6; });
    var small = row.filter(function (c) { return big.indexOf(c) < 0; });
    big.forEach(function (c) {
      var hit = null;
      segs.forEach(function (s) {
        var ov = overlapX(s.r, c), narrow = Math.min(s.r.x1 - s.r.x0, c.x1 - c.x0);
        if (ov >= narrow * 0.55) hit = s;
      });
      if (hit) { hit.comps.push(c); hit.r = rect(hit.comps); }
      else segs.push({ comps: [c], r: rect([c]) });
    });
    small.forEach(function (c) {
      var best = null, bd = Infinity, mid = (c.x0 + c.x1) / 2;
      segs.forEach(function (s) {
        var d = mid < s.r.x0 ? s.r.x0 - mid : mid > s.r.x1 ? mid - s.r.x1 : 0;
        if (d < bd) { bd = d; best = s; }
      });
      if (best && bd <= typH * 0.15) { best.comps.push(c); best.r = rect(best.comps); }
      else segs.push({ comps: [c], r: rect([c]), tiny: true });
    });
    segs.sort(function (a, b) { return (a.r.x0 + a.r.x1) - (b.r.x0 + b.r.x1); });
    return segs;
  }

  /* ---------- classification of candidate pieces ---------- */

  // mask of the given components (optionally only columns [cx0, cx1)) inside their box
  function unitMask(labels, w, comps, cx0, cx1) {
    var ids = {}, r = rect(comps);
    comps.forEach(function (c) { ids[c.id] = 1; });
    var x0 = Math.max(r.x0, cx0 == null ? -Infinity : cx0), x1 = Math.min(r.x1, cx1 == null ? Infinity : cx1);
    var bw = x1 - x0, bh = r.y1 - r.y0, m = new Uint8Array(Math.max(0, bw * bh)), box = null;
    for (var y = 0; y < bh; y++) for (var x = 0; x < bw; x++) {
      if (ids[labels[(y + r.y0) * w + x + x0]]) {
        m[y * bw + x] = 1;
        if (!box) box = { x0: x, y0: y, x1: x + 1, y1: y + 1 };
        else { box.x0 = Math.min(box.x0, x); box.x1 = Math.max(box.x1, x + 1); box.y1 = y + 1; }
      }
    }
    return { mask: m, w: bw, h: bh, box: box, ox: x0, oy: r.y0 };
  }

  function groupIndex(net) {
    var g = {}, labels = net.labels;
    for (var i = 0; i < labels.length; i++) g[labels[i]] = [i];
    (net.groups || []).forEach(function (grp) {
      var ids = grp.split('').map(function (ch) { return labels.indexOf(ch); });
      grp.split('').forEach(function (ch) { g[ch] = ids; });
    });
    return g;
  }

  /* ---------- matching pieces to the expected order ---------- */

  var COST = { miss: 5.0, extra: 3.5, extraTiny: 1.2, merge2: 0.8, merge3: 1.8, split: 1.2, floor: 1e-4 };

  // free: whole rows of writing before the first character and after the last cost nothing (a title, a note)
  function align(units, target, scorer, free) {
    var N = units.segs.length, T = target.length, INF = 1e9, segs = units.segs;
    function rowStart(i) { return i === 0 || segs[i - 1].row !== segs[i].row; }
    function nextRow(i) { var k = i + 1; while (k < N && segs[k].row === segs[i].row) k++; return k; }
    var dp = [], from = [];
    for (var i = 0; i <= N; i++) { dp.push(new Float64Array(T + 1).fill(INF)); from.push(new Array(T + 1)); }
    dp[0][0] = 0;
    function relax(i, j, ni, nj, cost, how) {
      if (ni > N || nj > T) return;
      var c = dp[i][j] + cost;
      if (c < dp[ni][nj]) { dp[ni][nj] = c; from[ni][nj] = { i: i, j: j, how: how }; }
    }
    for (i = 0; i <= N; i++) for (var j = 0; j <= T; j++) {
      if (dp[i][j] >= INF) continue;
      if (i < N) relax(i, j, i + 1, j, units.segs[i].tiny ? COST.extraTiny : COST.extra, { kind: 'extra', seg: i });
      if (free && i < N && rowStart(i) && (j === 0 || j === T)) {
        var to = j === 0 ? nextRow(i) : N;
        if (to > i) relax(i, j, to, j, 0, { kind: 'extra', seg: i, n: to - i });
      }
      if (j < T) relax(i, j, i, j + 1, COST.miss, { kind: 'missing', ch: target[j] });
      if (i < N && j < T) {
        for (var k = 1; k <= 3 && i + k <= N; k++) {
          if (k > 1 && !units.canJoin(i, k)) break;
          var sc = scorer.unit(i, k, target[j]);
          relax(i, j, i + k, j + 1, sc.cost + (k === 2 ? COST.merge2 : k === 3 ? COST.merge3 : 0), { kind: k > 1 ? 'merge' : 'match', seg: i, n: k, ch: target[j], p: sc.p });
        }
        if (j + 1 < T && units.canSplit(i)) {
          var sp = scorer.split(i, target[j], target[j + 1]);
          if (sp) relax(i, j, i + 1, j + 2, sp.cost + COST.split, { kind: 'split', seg: i, cut: sp.cut, ch: target[j], ch2: target[j + 1], p: sp.p1, p2: sp.p2 });
        }
      }
    }
    var steps = [], ci = N, cj = T;
    while (ci > 0 || cj > 0) { var f = from[ci][cj]; steps.push(f.how); ci = f.i; cj = f.j; }
    steps.reverse();
    return { cost: dp[N][T], steps: steps };
  }

  /*
   * analyze(gray, net, opts)
   *   gray:  the whole photo, full size
   *   net:   PaperHandClassify.load(PaperHandModel)
   *   opts:  { target: 'abc...', threshold: 0.6, speck: 1, onProgress(fraction, text) }
   *          Without a target, the whole alphabet in either order (ORDERS), with other writing
   *          before or after it skipped.
   */
  function analyze(gray, net, opts) {
    opts = opts || {};
    classifier();
    var targets = opts.target ? [opts.target] : ORDERS, target = targets[0].split('');
    var t = opts.threshold || 0.62;
    var progress = opts.onProgress || function () {};
    progress(0.05, 'Finding the writing');
    var small = shrink(gray, WORK_SIDE);
    var fill = percentile(subsample(small.data, 20000), 0.9);
    // the paper's brightness, once, on the photo as taken (it is smooth, so it can be turned with the photo)
    var bg0 = { w: small.w, h: small.h, data: background(small, Math.round(Math.max(small.w, small.h) / 25)) };
    var bgFill = percentile(subsample(bg0.data, 20000), 0.9);
    // 1. lines first: turn the photo so its longest straight things run across, and take them out
    var table0 = tableMask(small, fill);
    var ink0 = inkFromRatio(small, bg0.data, t, table0 && table0.data);
    var alpha = lineAngle(ink0.mask, small.w, small.h);
    var s0 = inkAt(alpha), rl = removeLines(s0.ink.mask, s0.ink.ratio, s0.work.w, s0.work.h, s0.work.edge);
    if (!rl.found && Math.abs(alpha) > 0.05) {
      // no printed lines after all (the longest straight things were pen strokes): start from the photo as taken
      alpha = 0;
      s0 = inkAt(0);
    }
    progress(0.3, 'Straightening it');
    // 2. then the writing: which way do the rows of letters run?
    var theta = alpha + skewAngle(s0.ink.mask, s0.work.w, s0.work.h, s0.work.edge);
    var first = readAt(theta), result = first;
    // upside down? A sideways photo is caught by the angle; 180 degrees needs the letters to tell.
    // The biggest pieces are read both ways up (turning the classifier's input round is cheap),
    // and only if upside down reads better is the whole photo read again that way.
    if (first.flipVote > 0 || first.score < 0.3) {
      progress(0.6, 'Trying it upside down');
      var flipped = readAt(theta + Math.PI);
      if (flipped.score > first.score) result = flipped;
    }
    result.gray = gray;
    return result;

    function inkAt(phi) {
      var fr = frame(gray.w, gray.h, phi);
      var work = warp(small, small.f, fr, small.f, fill), bgw = warp(bg0, small.f, fr, small.f, bgFill, true);
      var tab = table0 ? warp(table0, small.f, fr, small.f, 255, true).data : null;
      return { fr: fr, work: work, bg: bgw.data, ink: inkFromRatio(work, bgw.data, t, tab) };
    }

    function readAt(phi) {
      var st = inkAt(phi), fr = st.fr, work = st.work, bg = st.bg, ink = st.ink;
      var w = work.w, h = work.h;
      var lines = removeLines(ink.mask, ink.ratio, w, h, work.edge);
      var cc = components(ink.mask, w, h, work.edge);
      var typH = typicalHeight(cc.comps, w, h);
      var speckArea = Math.max(4, (opts.speck == null ? 1 : opts.speck) * 0.004 * typH * typH);
      var dropped = { specks: 0, lines: 0, edge: 0 };
      var keep = cc.comps.filter(function (c) {
        var bw = c.x1 - c.x0, bh = c.y1 - c.y0;
        if (c.area < speckArea) { dropped.specks++; return false; }
        if ((bw > 3 * typH && bh < 0.35 * typH) || (bh > 3 * typH && bw < 0.35 * typH)) { dropped.lines++; return false; }
        if (c.edge && (bw > 2 * typH || bh > 2 * typH)) { dropped.edge++; return false; }
        if (bw > 8 * typH && bh > 3 * typH) { dropped.lines++; return false; }
        if (bh > 5 * typH || bw > 10 * typH) { dropped.edge++; return false; } // no letter is that big: a shadow, the page edge, a scribble
        return true;
      });
      progress(0.4, 'Reading the letters');
      var rows = findRows(keep, typH);
      var split = splitAcrossRows(keep, rows, cc.labels, w, typH);
      if (split.length !== keep.length) { keep = split; rows = findRows(keep, typH); }
      var segs = [];
      rows.forEach(function (row, ri) {
        piecesInRow(row, typH).forEach(function (s) { s.row = ri; segs.push(s); });
      });
      var widths = segs.filter(function (s) { return !s.tiny; }).map(function (s) { return s.r.x1 - s.r.x0; });
      var medW = median(widths) || typH;
      var units = {
        segs: segs,
        canJoin: function (i, k) {
          for (var q = i + 1; q < i + k; q++) {
            if (segs[q].row !== segs[i].row || segs[q].tiny) return false;
            if (segs[q].r.x0 - segs[q - 1].r.x1 > typH * 0.3) return false;
          }
          var r = rect(segs.slice(i, i + k).reduce(function (a, s) { return a.concat(s.comps); }, []));
          return r.x1 - r.x0 < Math.max(medW * 2.2, typH * 1.6);
        },
        canSplit: function (i) {
          var r = segs[i].r;
          return !segs[i].tiny && r.x1 - r.x0 > Math.max(medW * 1.35, typH * 0.8);
        },
      };
      var groups = groupIndex(net), cache = {};
      function probs(key, comps, cx0, cx1) {
        if (cache[key]) return cache[key];
        var u = unitMask(cc.labels, w, comps, cx0, cx1);
        var p = u.box ? CL.classify(net, CL.normalize(u.mask, u.w, u.h, u.box, net.size, net.box)) : null;
        cache[key] = p;
        return p;
      }
      function fit(p, ch) {
        if (!p) return 0;
        var ids = groups[ch] || [net.labels.indexOf(ch)], s = 0;
        for (var q = 0; q < ids.length; q++) s += p[ids[q]];
        return s;
      }
      function unitComps(i, k) { return segs.slice(i, i + k).reduce(function (a, s) { return a.concat(s.comps); }, []); }
      var scorer = {
        unit: function (i, k, ch) {
          var pr = fit(probs('u' + i + ',' + k, unitComps(i, k)), ch);
          return { cost: -Math.log(Math.max(COST.floor, pr)), p: pr };
        },
        split: function (i, a, b) {
          var s = segs[i], cuts = splitCuts(cc.labels, w, s), best = null;
          cuts.forEach(function (cut) {
            var p1 = fit(probs('l' + i + ',' + cut, s.comps, null, cut), a), p2 = fit(probs('r' + i + ',' + cut, s.comps, cut, null), b);
            var cost = -Math.log(Math.max(COST.floor, p1)) - Math.log(Math.max(COST.floor, p2));
            if (!best || cost < best.cost) best = { cost: cost, cut: cut, p1: p1, p2: p2 };
          });
          return best;
        },
      };
      // every order the alphabet may be written in; the cheapest reading says which it was
      var al = null;
      targets.forEach(function (tg) {
        var a = align(units, tg.split(''), scorer, !opts.target);
        if (!al || a.cost < al.cost) { al = a; target = tg.split(''); }
      });
      var glyphs = [], extras = [], found = 0, conf = 0;
      al.steps.forEach(function (st) {
        if (st.kind === 'extra') { for (var q = 0; q < (st.n || 1); q++) extras.push(segs[st.seg + q]); return; }
        if (st.kind === 'missing') { glyphs.push({ ch: st.ch, missing: true, issues: [{ code: 'missing', text: "Couldn't find it." }] }); return; }
        var comps = unitComps(st.seg, st.n || 1), row = segs[st.seg].row;
        if (st.kind === 'split') {
          glyphs.push(makeGlyph(st.ch, comps, row, null, st.cut, st.p, 'split', 'l' + st.seg + ',' + st.cut));
          glyphs.push(makeGlyph(st.ch2, comps, row, st.cut, null, st.p2, 'split', 'r' + st.seg + ',' + st.cut));
        } else glyphs.push(makeGlyph(st.ch, comps, row, null, null, st.p, st.kind, 'u' + st.seg + ',' + (st.n || 1)));
      });
      function makeGlyph(ch, comps, row, cx0, cx1, p, kind, key) {
        var r = rect(comps);
        if (cx0 != null) r.x0 = Math.max(r.x0, cx0);
        if (cx1 != null) r.x1 = Math.min(r.x1, cx1);
        found++; conf += p;
        return { ch: ch, key: key, comps: comps, row: row, cut0: cx0, cut1: cx1, rect: r, p: p, kind: kind, edge: comps.some(function (c) { return c.edge; }), issues: [] };
      }
      // what the classifier thinks each piece is, for "looks more like" notes
      glyphs.forEach(function (g) { if (!g.missing) g.probs = cache[g.key] || null; });
      // would these read better upside down? Sum of log best-guess over the biggest pieces, both ways up.
      var vote = 0, big = segs.filter(function (s2) { return !s2.tiny; }).sort(function (a, b) { return b.r.area - a.r.area; }).slice(0, 16);
      big.forEach(function (s2) {
        var u = unitMask(cc.labels, w, s2.comps);
        if (!u.box) return;
        var x = CL.normalize(u.mask, u.w, u.h, u.box, net.size, net.box), y = new Float32Array(x.length);
        for (var q = 0; q < x.length; q++) y[q] = x[x.length - 1 - q];
        var a = cache['u' + segs.indexOf(s2) + ',1'] || CL.classify(net, x), b = CL.classify(net, y), ma = 0, mb = 0;
        for (q = 0; q < a.length; q++) { if (a[q] > ma) ma = a[q]; if (b[q] > mb) mb = b[q]; }
        vote += Math.log(mb + 1e-6) - Math.log(ma + 1e-6);
      });
      return {
        score: found / target.length * (found ? conf / found : 0), flipVote: big.length >= 4 ? vote / big.length - 0.15 : 0,
        cost: al.cost, target: target, glyphs: glyphs, extras: extras, rows: rows.length,
        frame: fr, work: work, workF: small.f, bg: bg, labels: cc.labels, typH: typH, medW: medW,
        linesRemoved: lines.removed, dropped: dropped, threshold: t, groups: groups, net: net,
      };
    }
  }

  // Candidate columns to cut a too-wide piece in two: the thinnest columns in its middle.
  function splitCuts(labels, w, seg) {
    var ids = {}; seg.comps.forEach(function (c) { ids[c.id] = 1; });
    var r = seg.r, bw = r.x1 - r.x0, col = new Float64Array(bw);
    for (var y = r.y0; y < r.y1; y++) for (var x = r.x0; x < r.x1; x++) if (ids[labels[y * w + x]]) col[x - r.x0]++;
    var cands = [];
    for (x = Math.floor(bw * 0.25); x < Math.ceil(bw * 0.75); x++) {
      var l = col[Math.max(0, x - 1)], c = col[x], rr = col[Math.min(bw - 1, x + 1)];
      if (c <= l && c <= rr) cands.push({ x: x, v: c });
    }
    cands.sort(function (a, b) { return a.v - b.v; });
    var out = [];
    cands.forEach(function (cnd) {
      if (out.length < 3 && out.every(function (o) { return Math.abs(o - cnd.x - r.x0) > bw * 0.08; })) out.push(cnd.x + r.x0);
    });
    if (!out.length) out.push(r.x0 + Math.round(bw / 2));
    return out;
  }

  /* ---------- notes: which characters to rewrite ---------- */

  function review(an, opts) {
    opts = opts || {};
    var byCh = {}, net = an.net, minP = opts.minP || 0.06;
    an.glyphs.forEach(function (g) { byCh[g.ch] = g; });
    an.glyphs.forEach(function (g) {
      if (g.missing) return;
      g.issues = [];
      if (g.edge) g.issues.push({ code: 'cut-off', text: 'It runs off the edge of the photo.' });
      if (g.kind === 'split') g.issues.push({ code: 'touching', text: 'It touches the letter next to it.', soft: true });
      if (g.p < minP) {
        var best = 0, bi = -1;
        if (g.probs) for (var i = 0; i < g.probs.length; i++) if (g.probs[i] > best) { best = g.probs[i]; bi = i; }
        var other = bi >= 0 ? net.labels[bi] : null;
        var same = other && (an.groups[g.ch] || []).indexOf(bi) >= 0;
        if (other && !same && best > 0.6) g.issues.push({ code: 'looks-like', text: 'It looks a bit like "' + other + '", but it was kept.', other: other, soft: true });
        else g.issues.push({ code: 'unsure', text: 'Hard to read, but it was kept.', soft: true });
      }
    });
    var flagged = an.glyphs.filter(function (g) { return g.missing || g.issues.some(function (s) { return !s.soft; }); });
    return { flagged: flagged.map(function (g) { return g.ch; }) };
  }

  /*
   * Small letters as tall as their capitals make a font where c and C look the same. Rather
   * than ask for them again, they are resized: a too-tall small letter shrinks to the writer's
   * own small-letter height (from a, e, m, n, r, which look different from their capitals), and
   * a too-small capital grows to the usual capital height.
   *   list: [{ ch, tall }] where tall is the height above the baseline in capital heights
   *   returns { ch: { scale, code: 'resized', soft: true, text } }
   */
  function sizeFixes(list) {
    var by = {}, out = {};
    list.forEach(function (g) { by[g.ch] = g; });
    var xs = 'aemnr'.split('').filter(function (c) { return by[c] && by[c].tall > 0; }).map(function (c) { return by[c].tall; });
    var xh = xs.length ? median(xs) : 0.7;
    if (!(xh > 0.4 && xh < 0.85)) xh = 0.7; // small letters all as tall as capitals: use a usual height
    CASE_PAIRS.forEach(function (pair) {
      var lo = by[pair[0]], up = by[pair[1]];
      if (!lo || !up || !(up.tall > 0) || !(lo.tall > 0)) return;
      var upTall = up.tall;
      if (upTall < 0.85 && lo.tall > upTall * 0.9) {
        out[pair[1]] = { scale: 1 / upTall, code: 'resized', soft: true, text: 'It was about as small as "' + pair[0] + '", so it was made capital-sized.' };
        upTall = 1;
      }
      if (lo.tall > upTall * 0.9) {
        var want = Math.min(xh, upTall * 0.8);
        out[pair[0]] = { scale: want / lo.tall, code: 'resized', soft: true, text: 'It was as tall as "' + pair[1] + '", so it was made smaller to match your other small letters.' };
      }
    });
    return out;
  }

  /* ---------- cutting characters out of the full-size photo ---------- */

  // fit a straight baseline per row through the bottoms of letters that sit on the line
  function baselines(glyphs) {
    var rows = {};
    glyphs.forEach(function (g) { if (!g.missing && g.cut) (rows[g.row] = rows[g.row] || []).push(g); });
    Object.keys(rows).forEach(function (k) {
      var list = rows[k], pts = list.filter(function (g) { return DESCENDERS.indexOf(g.ch) < 0; }).map(function (g) { return [g.cut.cx, g.cut.bottom]; });
      var line = robustLine(pts);
      list.forEach(function (g) {
        if (line) g.cut.baseY = line.a + line.b * g.cut.cx;
        else g.cut.baseY = g.cut.bottom - (DESCENDERS.indexOf(g.ch) >= 0 ? 0.3 * (g.cut.bottom - g.cut.top) : 0);
        // a letter that should sit on the line but hangs well below it was probably written low: trust its own bottom
        if (DESCENDERS.indexOf(g.ch) < 0 && Math.abs(g.cut.bottom - g.cut.baseY) > 0.25 * (g.cut.bottom - g.cut.top)) g.cut.baseY = g.cut.bottom;
      });
    });
  }

  function robustLine(pts) {
    if (!pts.length) return null;
    if (pts.length < 3) return { a: median(pts.map(function (p) { return p[1]; })), b: 0 };
    var med = median(pts.map(function (p) { return p[1]; })), spread = median(pts.map(function (p) { return Math.abs(p[1] - med); })) * 3 + 2;
    var use = pts.filter(function (p) { return Math.abs(p[1] - med) <= spread; });
    var n = use.length, sx = 0, sy = 0, sxx = 0, sxy = 0;
    use.forEach(function (p) { sx += p[0]; sy += p[1]; sxx += p[0] * p[0]; sxy += p[0] * p[1]; });
    var den = n * sxx - sx * sx, b = Math.abs(den) > 1e-6 ? (n * sxy - sx * sy) / den : 0;
    b = Math.max(-0.08, Math.min(0.08, b));
    return { a: (sy - b * sx) / n, b: b };
  }

  /*
   * extract(an, opts): for every found glyph, g.cut = { mask, w, h, box, baseline } at full
   * resolution (or 2x when the writing is small), cleaned like the template's boxes were.
   *   opts: { threshold (0..1, how dark counts as ink), speck (0..1.5) }
   */
  function extract(an, opts) {
    opts = opts || {};
    var gray = an.gray, A = an.frame.A, f = an.workF, t = opts.threshold || an.threshold, speckK = opts.speck == null ? 1 : opts.speck;
    var heights = an.glyphs.filter(function (g) { return !g.missing; }).map(function (g) { return (g.rect.y1 - g.rect.y0) * f; });
    var up = median(heights) < 70 ? 2 : 1; // small writing: cut at twice the photo's resolution for smoother outlines
    var bgImg = { w: an.work.w, h: an.work.h, data: an.bg };
    an.glyphs.forEach(function (g) {
      if (g.missing) { g.cut = null; return; }
      var pad = Math.round(an.typH * 0.12) + 2, r = g.rect;
      var wx0 = r.x0 - pad, wy0 = r.y0 - pad, wx1 = r.x1 + pad, wy1 = r.y1 + pad; // work pixels
      var ow = Math.round((wx1 - wx0) * f * up), oh = Math.round((wy1 - wy0) * f * up);
      var px = new Float32Array(ow * oh), member = new Uint8Array(ow * oh);
      // work pixels next to one of this glyph's own components (and on its side of a split)
      var maxId = 0;
      g.comps.forEach(function (c) { if (c.id > maxId) maxId = c.id; });
      var ids = new Uint8Array(maxId + 1);
      g.comps.forEach(function (c) { ids[c.id] = 1; });
      var lab = an.labels, ww = an.work.w, wh = an.work.h, nw = wx1 - wx0, nh = wy1 - wy0, near = new Uint8Array(nw * nh);
      for (var ny = 0; ny < nh; ny++) for (var nx = 0; nx < nw; nx++) {
        var wxN = wx0 + nx, wyN = wy0 + ny;
        if ((g.cut0 != null && wxN < g.cut0) || (g.cut1 != null && wxN >= g.cut1)) continue;
        for (var dy = -1; dy <= 1; dy++) for (var dx = -1; dx <= 1; dx++) {
          var qx = wxN + dx, qy = wyN + dy, lq;
          if (qx >= 0 && qy >= 0 && qx < ww && qy < wh && (lq = lab[qy * ww + qx]) <= maxId && ids[lq]) { near[ny * nw + nx] = 1; dy = dx = 2; }
        }
      }
      for (var v = 0; v < oh; v++) {
        var Y = wy0 * f + (v + 0.5) / up, wyI = Math.floor(Y / f);
        for (var u = 0; u < ow; u++) {
          var X = wx0 * f + (u + 0.5) / up, i = v * ow + u;
          var bgv = bilinear(bgImg, X / f, Y / f, 255);
          var val = bilinear(gray, A[0] * X + A[1] * Y + A[2], A[3] * X + A[4] * Y + A[5], bgv);
          px[i] = val / Math.max(bgv, 1);
          var nxI = Math.floor(X / f) - wx0, nyI = wyI - wy0;
          member[i] = nxI >= 0 && nyI >= 0 && nxI < nw && nyI < nh ? near[nyI * nw + nxI] : 0;
        }
      }
      var soft = blur3(px, ow, oh), mask = new Uint8Array(ow * oh);
      for (i = 0; i < ow * oh; i++) mask[i] = member[i] && soft[i] < t ? 1 : 0;
      // clean: specks off, pinholes filled
      var scale = f * up, speck = Math.max(3, speckK * 0.004 * Math.pow(an.typH * scale, 2) * 0.5);
      var cc = components(mask, ow, oh), drop = {};
      cc.comps.forEach(function (c) { if (c.area < speck) drop[c.id] = 1; });
      for (i = 0; i < ow * oh; i++) if (mask[i] && drop[cc.labels[i]]) mask[i] = 0;
      var inv = new Uint8Array(ow * oh);
      for (i = 0; i < ow * oh; i++) inv[i] = mask[i] ? 0 : 1;
      var holes = components(inv, ow, oh), fillH = {};
      holes.comps.forEach(function (c) { if (!c.edge && c.area < Math.max(4, speck * 0.6)) fillH[c.id] = 1; });
      for (i = 0; i < ow * oh; i++) if (!mask[i] && fillH[holes.labels[i]]) mask[i] = 1;
      var box = null;
      for (v = 0; v < oh; v++) for (u = 0; u < ow; u++) if (mask[v * ow + u]) {
        if (!box) box = { x0: u, y0: v, x1: u + 1, y1: v + 1 };
        else { if (u < box.x0) box.x0 = u; if (u + 1 > box.x1) box.x1 = u + 1; box.y1 = v + 1; }
      }
      if (!box) { g.cut = null; return; }
      // positions in the straightened full-size frame, for the baseline fit
      var ox = wx0 * f * up, oy = wy0 * f * up;
      g.cut = { mask: mask, w: ow, h: oh, box: box, ox: ox, oy: oy, up: up, cx: ox + (box.x0 + box.x1) / 2, top: oy + box.y0, bottom: oy + box.y1 };
    });
    baselines(an.glyphs);
    an.glyphs.forEach(function (g) { if (g.cut) g.cut.baseline = g.cut.baseY - g.cut.oy; });
    an.capPx = capHeight(an.glyphs);
    return an;
  }

  // the writer's capital height in output pixels (from baseline to top), for sizing the font
  function capHeight(glyphs) {
    var caps = [], xs = [];
    glyphs.forEach(function (g) {
      if (!g.cut) return;
      var tall = g.cut.baseline - g.cut.box.y0;
      if (/[A-IK-PR-Z0-9]/.test(g.ch)) caps.push(tall);
      if (/[acemnorsuvwxz]/.test(g.ch)) xs.push(tall);
    });
    if (caps.length >= 2) return median(caps);
    if (xs.length >= 2) return median(xs) / 0.62;
    var all = glyphs.filter(function (g) { return g.cut; }).map(function (g) { return g.cut.baseline - g.cut.box.y0; });
    return all.length ? median(all) : null;
  }

  /*
   * How tall each character is compared with the capitals, from a photo that has them all;
   * used to size a photo of just a few rewritten letters to match.
   */
  function heightRatios(glyphs, capPx) {
    var out = {}, cls = { x: [], asc: [] };
    glyphs.forEach(function (g) {
      if (!g.cut || !capPx) return;
      var r = (g.cut.baseline - g.cut.box.y0) / capPx;
      out[g.ch] = r;
      if (/[acemnorsuvwxz]/.test(g.ch)) cls.x.push(r);
      if (/[bdfhklt]/.test(g.ch)) cls.asc.push(r);
    });
    out._x = median(cls.x) || 0.62;
    out._asc = median(cls.asc) || 1.0;
    return out;
  }

  function expectedRatio(ch, ratios) {
    if (ratios && ratios[ch] != null) return ratios[ch];
    var x = (ratios && ratios._x) || 0.62, asc = (ratios && ratios._asc) || 1;
    if (/[acemnorsuvwxzgpqy]/.test(ch)) return x;
    if (/[bdfhklt]/.test(ch)) return asc;
    if (ch === 'i' || ch === 'j') return (x + asc) / 2;
    return 1;
  }

  // capital height of a photo of a few letters, judged from how tall those letters were in the first photo
  function capHeightFrom(glyphs, ratios) {
    var est = [];
    glyphs.forEach(function (g) { if (g.cut) est.push((g.cut.baseline - g.cut.box.y0) / expectedRatio(g.ch, ratios)); });
    return est.length ? median(est) : null;
  }

  return {
    ORDER: ORDER, ORDERS: ORDERS, analyze: analyze, review: review, extract: extract, sizeFixes: sizeFixes,
    heightRatios: heightRatios, capHeightFrom: capHeightFrom,
    // exposed for tests
    _: { skewAngle: skewAngle, frame: frame, components: components, background: background, shrink: shrink, removeLines: removeLines, COST: COST },
  };
});
