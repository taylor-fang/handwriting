/*
 * Paper Hand letter classifier: a tiny CNN, run in plain JavaScript.
 *
 *   load(model)          decode the weights from js/model-weights.js (window.PaperHandModel)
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

  function load(model) {
    var bytes = decodeBase64(model.weights), n = bytes.length >> 1, all = new Float32Array(n);
    for (var i = 0; i < n; i++) all[i] = halfToFloat(bytes[2 * i] | (bytes[2 * i + 1] << 8));
    var at = 0, layers = model.layers.map(function (L) {
      var out = { type: L.type, in: L.in, out: L.out };
      if (L.type === 'conv') {
        out.w = all.subarray(at, at += L.out * L.in * 9);
        out.b = all.subarray(at, at += L.out);
      } else if (L.type === 'dense') {
        out.w = all.subarray(at, at += L.out * L.in);
        out.b = all.subarray(at, at += L.out);
      }
      return out;
    });
    return { labels: model.labels, size: model.size, box: model.box, layers: layers, groups: model.groups || [] };
  }

  // 3x3 convolution, padding 1, then ReLU. x is [cin][s][s].
  function conv(x, s, L) {
    var cin = L.in, cout = L.out, P = s + 2, pad = new Float32Array(cin * P * P), y = new Float32Array(cout * s * s);
    for (var c = 0; c < cin; c++) for (var r = 0; r < s; r++) pad.set(x.subarray((c * s + r) * s, (c * s + r + 1) * s), (c * P + r + 1) * P + 1);
    var acc = new Float32Array(s * s);
    for (var o = 0; o < cout; o++) {
      acc.fill(L.b[o]);
      for (c = 0; c < cin; c++) {
        var wo = (o * cin + c) * 9, base = c * P * P;
        var w0 = L.w[wo], w1 = L.w[wo + 1], w2 = L.w[wo + 2], w3 = L.w[wo + 3], w4 = L.w[wo + 4];
        var w5 = L.w[wo + 5], w6 = L.w[wo + 6], w7 = L.w[wo + 7], w8 = L.w[wo + 8];
        for (r = 0; r < s; r++) {
          var a = base + r * P, b = a + P, d = b + P, k = r * s;
          for (var q = 0; q < s; q++) {
            acc[k + q] += w0 * pad[a + q] + w1 * pad[a + q + 1] + w2 * pad[a + q + 2]
              + w3 * pad[b + q] + w4 * pad[b + q + 1] + w5 * pad[b + q + 2]
              + w6 * pad[d + q] + w7 * pad[d + q + 1] + w8 * pad[d + q + 2];
          }
        }
      }
      var off = o * s * s;
      for (var i = 0; i < s * s; i++) y[off + i] = acc[i] > 0 ? acc[i] : 0;
    }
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
