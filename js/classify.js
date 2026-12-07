/*
 * Paper Hand letter classifier: a tiny CNN, run in plain JavaScript.
 *
 *   load(model)          decode the int8 weights from js/model-weights.js (window.PaperHandModel)
 *   normalize(mask, w, h, box)  a cut-out character -> the 28x28 input the network expects
 *   classify(net, input) probabilities for the 62 characters (net.labels says which is which)
 *
 * The network and its input format are made by tools/train_classifier.py from EMNIST.
 * About 95k weights and 6 million multiply-adds per character: a few milliseconds on a phone.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PaperHandClassify = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function halfToFloat(h) {
    var s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 0x1f, f = h & 0x3ff;
    if (e === 0) return s * f * Math.pow(2, -24);
    if (e === 31) return f ? NaN : s * Infinity;
    return s * (1 + f / 1024) * Math.pow(2, e - 15);
  }

  function decodeBase64(b64) {
    if (typeof atob === 'function') {
      var bin = atob(b64), out = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }

  // int8 weights with a float16 scale per output channel, then float16 biases (tools/train_classifier.py)
  function load(model) {
    var bytes = decodeBase64(model.weights), at = 0;
    function half(n) {
      var out = new Float32Array(n);
      for (var i = 0; i < n; i++, at += 2) out[i] = halfToFloat(bytes[at] | (bytes[at + 1] << 8));
      return out;
    }
    var layers = model.layers.map(function (L) {
      var out = { type: L.type, in: L.in, out: L.out };
      if (L.type === 'pool') return out;
      var per = L.in * (L.type === 'conv' ? 9 : 1), scale = half(L.out);
      out.b = half(L.out);
      out.w = new Float32Array(L.out * per);
      for (var o = 0; o < L.out; o++) for (var k = 0; k < per; k++, at++) out.w[o * per + k] = ((bytes[at] << 24) >> 24) * scale[o];
      return out;
    });
    return { labels: model.labels, size: model.size, box: model.box, layers: layers, groups: model.groups || [] };
  }

  // 3x3 convolution, padding 1, then ReLU. x is [cin][s][s].
  // Four output channels at a time, so each input pixel is read once for all four.
  function conv(x, s, L) {
    var cin = L.in, cout = L.out, P = s + 2, PP = P * P, ss = s * s, W = L.w;
    var pad = new Float32Array(cin * PP), y = new Float32Array(cout * ss);
    for (var c = 0; c < cin; c++) for (var r = 0; r < s; r++) pad.set(x.subarray((c * s + r) * s, (c * s + r + 1) * s), c * PP + (r + 1) * P + 1);
    for (var o = 0, n = 1; o < cout; o += n) {
      n = cout - o >= 4 ? 4 : 1;
      var o0 = o * ss, o1 = o0 + ss, o2 = o1 + ss, o3 = o2 + ss;
      var b0 = L.b[o], b1 = n > 1 ? L.b[o + 1] : 0, b2 = n > 2 ? L.b[o + 2] : 0, b3 = n > 3 ? L.b[o + 3] : 0;
      for (var i = 0; i < ss; i++) { y[o0 + i] = b0; if (n === 4) { y[o1 + i] = b1; y[o2 + i] = b2; y[o3 + i] = b3; } }
      for (c = 0; c < cin; c++) {
        var base = c * PP, wa = (o * cin + c) * 9, step = cin * 9;
        var wb = n === 4 ? wa + step : -1, wc = n === 4 ? wa + 2 * step : -1, wd = n === 4 ? wa + 3 * step : -1;
        var a0 = W[wa], a1 = W[wa + 1], a2 = W[wa + 2], a3 = W[wa + 3], a4 = W[wa + 4], a5 = W[wa + 5], a6 = W[wa + 6], a7 = W[wa + 7], a8 = W[wa + 8];
        var e0 = 0, e1 = 0, e2 = 0, e3 = 0, e4 = 0, e5 = 0, e6 = 0, e7 = 0, e8 = 0;
        var f0 = 0, f1 = 0, f2 = 0, f3 = 0, f4 = 0, f5 = 0, f6 = 0, f7 = 0, f8 = 0;
        var g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0, g8 = 0;
        if (wb >= 0) { e0 = W[wb]; e1 = W[wb + 1]; e2 = W[wb + 2]; e3 = W[wb + 3]; e4 = W[wb + 4]; e5 = W[wb + 5]; e6 = W[wb + 6]; e7 = W[wb + 7]; e8 = W[wb + 8]; }
        if (wc >= 0) { f0 = W[wc]; f1 = W[wc + 1]; f2 = W[wc + 2]; f3 = W[wc + 3]; f4 = W[wc + 4]; f5 = W[wc + 5]; f6 = W[wc + 6]; f7 = W[wc + 7]; f8 = W[wc + 8]; }
        if (wd >= 0) { g0 = W[wd]; g1 = W[wd + 1]; g2 = W[wd + 2]; g3 = W[wd + 3]; g4 = W[wd + 4]; g5 = W[wd + 5]; g6 = W[wd + 6]; g7 = W[wd + 7]; g8 = W[wd + 8]; }
        for (r = 0; r < s; r++) {
          var p = base + r * P, k = r * s;
          for (var q = 0; q < s; q++, p++, k++) {
            var v0 = pad[p], v1 = pad[p + 1], v2 = pad[p + 2], v3 = pad[p + P], v4 = pad[p + P + 1], v5 = pad[p + P + 2];
            var v6 = pad[p + 2 * P], v7 = pad[p + 2 * P + 1], v8 = pad[p + 2 * P + 2];
            y[o0 + k] += a0 * v0 + a1 * v1 + a2 * v2 + a3 * v3 + a4 * v4 + a5 * v5 + a6 * v6 + a7 * v7 + a8 * v8;
            if (n === 4) {
              y[o1 + k] += e0 * v0 + e1 * v1 + e2 * v2 + e3 * v3 + e4 * v4 + e5 * v5 + e6 * v6 + e7 * v7 + e8 * v8;
              y[o2 + k] += f0 * v0 + f1 * v1 + f2 * v2 + f3 * v3 + f4 * v4 + f5 * v5 + f6 * v6 + f7 * v7 + f8 * v8;
              y[o3 + k] += g0 * v0 + g1 * v1 + g2 * v2 + g3 * v3 + g4 * v4 + g5 * v5 + g6 * v6 + g7 * v7 + g8 * v8;
            }
          }
        }
      }
    }
    for (i = 0; i < y.length; i++) if (y[i] < 0) y[i] = 0;
    return y;
  }

  function pool(x, c, s) {
    var t = s >> 1, y = new Float32Array(c * t * t);
    for (var k = 0; k < c; k++) for (var r = 0; r < t; r++) for (var q = 0; q < t; q++) {
      var i = (k * s + 2 * r) * s + 2 * q;
      y[(k * t + r) * t + q] = Math.max(x[i], x[i + 1], x[i + s], x[i + s + 1]);
    }
    return y;
  }

  function classify(net, input) {
    var x = input, s = net.size, c = 1;
    for (var li = 0; li < net.layers.length; li++) {
      var L = net.layers[li];
      if (L.type === 'conv') { x = conv(x, s, L); c = L.out; }
      else if (L.type === 'pool') { x = pool(x, c, s); s >>= 1; }
      else {
        var feat = new Float32Array(c), n = s * s;
        for (var k = 0; k < c; k++) { var sum = 0; for (var i = 0; i < n; i++) sum += x[k * n + i]; feat[k] = sum / n; }
        var logits = new Float32Array(L.out), max = -Infinity;
        for (var o = 0; o < L.out; o++) {
          var z = L.b[o];
          for (k = 0; k < c; k++) z += L.w[o * c + k] * feat[k];
          logits[o] = z; if (z > max) max = z;
        }
        var tot = 0;
        for (o = 0; o < L.out; o++) { logits[o] = Math.exp(logits[o] - max); tot += logits[o]; }
        for (o = 0; o < L.out; o++) logits[o] /= tot;
        return logits;
      }
    }
    return x;
  }

  /*
   * mask: Uint8Array w*h (non-zero = ink); box: {x0,y0,x1,y1} (x1, y1 exclusive).
   * The character is scaled so its longer side is net.box (24) pixels and centred on its box
   * in a net.size (28) square, the way EMNIST is laid out. Edges are anti-aliased by
   * supersampling, then softened a touch, like the training images.
   */
  function normalize(mask, w, h, box, size, inner) {
    size = size || 28; inner = inner || 24;
    var bw = box.x1 - box.x0, bh = box.y1 - box.y0, scale = inner / Math.max(bw, bh);
    var cx = (box.x0 + box.x1) / 2, cy = (box.y0 + box.y1) / 2, out = new Float32Array(size * size);
    var n = Math.max(3, Math.min(8, Math.ceil(1 / scale) + 1)), inv = 1 / (n * n);
    for (var v = 0; v < size; v++) for (var u = 0; u < size; u++) {
      var hit = 0;
      for (var j = 0; j < n; j++) {
        var sy = Math.floor(cy + (v + (j + 0.5) / n - size / 2) / scale);
        if (sy < box.y0 || sy >= box.y1) continue;
        for (var i = 0; i < n; i++) {
          var sx = Math.floor(cx + (u + (i + 0.5) / n - size / 2) / scale);
          if (sx >= box.x0 && sx < box.x1 && mask[sy * w + sx]) hit++;
        }
      }
      out[v * size + u] = hit * inv;
    }
    // half-strength 3x3 blur
    var soft = new Float32Array(size * size);
    for (v = 0; v < size; v++) for (u = 0; u < size; u++) {
      var s = 0, m = 0;
      for (var dy = -1; dy <= 1; dy++) for (var dx = -1; dx <= 1; dx++) {
        var yy = Math.min(size - 1, Math.max(0, v + dy)), xx = Math.min(size - 1, Math.max(0, u + dx));
        s += out[yy * size + xx]; m++;
      }
      soft[v * size + u] = 0.5 * out[v * size + u] + 0.5 * s / m;
    }
    return soft;
  }

  return { load: load, classify: classify, normalize: normalize };
});
