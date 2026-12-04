/*
 * Paper Hand worker: reads photos off the page's main thread (see engine.js).
 */
/* global importScripts, PaperHandEngine */
importScripts('classify.js', 'freeform.js', 'model-weights.js', 'engine.js');
self.onmessage = function (e) {
  var msg = e.data;
  try {
    var out = PaperHandEngine.handle(msg, function (f, t) { self.postMessage({ id: msg.id, progress: f, text: t }); });
    self.postMessage({ id: msg.id, res: out.res }, out.transfer);
  } catch (err) {
    self.postMessage({ id: msg.id, error: err && err.message ? err.message : String(err) });
  }
};
