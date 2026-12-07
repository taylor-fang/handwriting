/*
 * Paper Hand engine: runs the freeform reader off the page's main thread when it can.
 *
 *   var engine = PaperHandEngine.create();
 *   engine.analyze(gray, { target, threshold, speck }, onProgress) -> Promise<result>
 *   engine.extract(id, { threshold, speck })                        -> Promise<result>
 *   engine.forget(id)
 *
 * In a Web Worker (js/worker.js) a phone stays responsive while a photo is read. Opened
 * straight from disk (file://) browsers refuse workers, so the same code then runs on the
 * page itself, a moment after the progress note is shown. The page loads the classifier and
 * its weights only then: with a worker they are downloaded by the worker alone.
 *
 * A result is plain data: { id, glyphs: [{ ch, missing, issues, p, kind, rect, row, guess,
 * cut: { mask, w, h, box, baseline } }], capPx, typH, rows, extras, work: { w, h, data } }.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./classify.js'), require('./freeform.js'), require('./model-weights.js'));
  else root.PaperHandEngine = factory(root.PaperHandClassify, root.PaperHandFreeform, root.PaperHandModel);
})(typeof self !== 'undefined' ? self : this, function (CL, FF, MODEL) {
  'use strict';

  var store = {}, net = null;

  function pack(an, withImage) {
    var transfer = [];
    var glyphs = an.glyphs.map(function (g) {
      var out = { ch: g.ch, missing: !!g.missing, issues: g.issues || [], p: g.p, kind: g.kind, row: g.row };
      if (g.rect) out.rect = { x0: g.rect.x0, y0: g.rect.y0, x1: g.rect.x1, y1: g.rect.y1 };
      if (g.probs) {
        var best = 0, bi = 0;
        for (var i = 0; i < g.probs.length; i++) if (g.probs[i] > best) { best = g.probs[i]; bi = i; }
        out.guess = { ch: an.net.labels[bi], p: best };
      }
      if (g.cut) {
        var m = g.cut.mask.slice();
        transfer.push(m.buffer);
        out.cut = { mask: m, w: g.cut.w, h: g.cut.h, box: g.cut.box, baseline: g.cut.baseline };
      }
      return out;
    });
    var res = {
      glyphs: glyphs, capPx: an.capPx, typH: an.typH, rows: an.rows,
      extras: an.extras.map(function (s) { return s.r; }), linesRemoved: an.linesRemoved,
    };
    if (withImage) {
      var img = new Uint8ClampedArray(an.work.w * an.work.h);
      for (var k = 0; k < img.length; k++) img[k] = an.work.data[k];
      transfer.push(img.buffer);
      res.work = { w: an.work.w, h: an.work.h, data: img };
    }
    return { res: res, transfer: transfer };
  }

  // one command; used by the worker and by the on-page fallback alike
  function handle(msg, progress) {
    // on the page these load only if the worker can't be used (see needScripts)
    CL = CL || self.PaperHandClassify; FF = FF || self.PaperHandFreeform; MODEL = MODEL || self.PaperHandModel;
    if (!net) net = CL.load(MODEL);
    if (msg.cmd === 'analyze') {
      var gray = { w: msg.w, h: msg.h, data: new Uint8ClampedArray(msg.buffer) };
      var an = FF.analyze(gray, net, { target: msg.target, threshold: msg.threshold, speck: msg.speck, onProgress: progress });
      FF.review(an);
      progress(0.85, 'Cutting out the letters');
      FF.extract(an, { threshold: msg.threshold, speck: msg.speck });
      store[msg.photo] = an;
      return pack(an, true);
    }
    if (msg.cmd === 'extract') {
      var a = store[msg.photo];
      if (!a) throw new Error('That photo is no longer loaded.');
      FF.extract(a, { threshold: msg.threshold, speck: msg.speck });
      return pack(a, false);
    }
    if (msg.cmd === 'forget') { delete store[msg.photo]; return { res: {}, transfer: [] }; }
    throw new Error('Unknown command ' + msg.cmd);
  }

  // The page itself needs the classifier and its weights only when there is no worker
  var loading = null;
  function needScripts() {
    if (loading) return loading;
    var want = [['PaperHandClassify', 'js/classify.js'], ['PaperHandFreeform', 'js/freeform.js'], ['PaperHandModel', 'js/model-weights.js']];
    loading = Promise.all(want.filter(function (x) { return !self[x[0]]; }).map(function (x) {
      return new Promise(function (resolve, reject) {
        var el = document.createElement('script');
        el.src = x[1]; el.async = false;
        el.onload = resolve;
        el.onerror = function () { loading = null; reject(new Error('Could not load ' + x[1])); };
        document.head.appendChild(el);
      });
    }));
    return loading;
  }

  function create() {
    var worker = null, pending = {}, seq = 0, inline = false;
    try {
      if (typeof Worker !== 'undefined' && !/^file:/.test(location.protocol)) {
        worker = new Worker('js/worker.js');
        worker.onmessage = function (e) {
          var m = e.data, p = pending[m.id];
          if (!p) return;
          if (m.progress != null) { if (p.onProgress) p.onProgress(m.progress, m.text); return; }
          delete pending[m.id];
          if (m.error) p.reject(new Error(m.error)); else { m.res.id = p.photo; p.resolve(m.res); }
        };
        worker.onerror = function (e) {
          // the worker could not start (or crashed): finish everything on the page instead
          e.preventDefault && e.preventDefault();
          worker = null; inline = true;
          Object.keys(pending).forEach(function (k) { var p = pending[k]; delete pending[k]; runInline(p.msg, p); });
        };
      } else inline = true;
    } catch (err) { worker = null; inline = true; }

    function runInline(msg, p) {
      needScripts().then(function () {
        setTimeout(function () {
          try {
            var out = handle(msg, function (f, t) { if (p.onProgress) p.onProgress(f, t); });
            out.res.id = p.photo; p.resolve(out.res);
          } catch (e) { p.reject(e); }
        }, 30);
      }, p.reject);
    }

    function send(msg, onProgress, transfer) {
      return new Promise(function (resolve, reject) {
        var id = ++seq, p = { resolve: resolve, reject: reject, onProgress: onProgress, msg: msg, photo: msg.photo };
        msg.id = id;
        if (worker && !inline) {
          pending[id] = p;
          // keep a copy of the pixels in case the worker fails and the page has to redo it
          worker.postMessage(msg, transfer || []);
        } else runInline(msg, p);
      });
    }

    var photos = 0;
    return {
      get inWorker() { return !!worker && !inline; },
      analyze: function (gray, opts, onProgress) {
        var photo = 'photo' + (++photos), data = new Uint8ClampedArray(gray.data);
        return send({ cmd: 'analyze', photo: photo, w: gray.w, h: gray.h, buffer: data.buffer, target: opts.target, threshold: opts.threshold, speck: opts.speck }, onProgress);
      },
      extract: function (photo, opts) {
        return send({ cmd: 'extract', photo: photo, threshold: opts.threshold, speck: opts.speck });
      },
      forget: function (photo) { return send({ cmd: 'forget', photo: photo }); },
    };
  }

  return { create: create, handle: handle };
});
