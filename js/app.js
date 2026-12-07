/*
 * Paper Hand page: photo of handwritten letters -> checked letters -> font.
 * State is on window.PaperHand.state, which also makes it easy to poke at from the console.
 */
(function () {
  'use strict';
  var FF = window.PaperHandFreeform, TR = window.PaperHandTrace, FB = window.PaperHandFont;
  // headings switch to the owner's handwriting only once fonts/hand.woff has loaded (see index.html)
  if (document.fonts && document.fonts.load) {
    document.fonts.load('20px "Owner Hand"').then(function (f) { if (f.length) document.documentElement.classList.add('hand'); }, function () {});
  }
  var ORDER = FF.ORDER.split('');
  var MAX_SIDE = 3200; // photos are scaled down to this before anything else
  // the font builder is only needed once there are letters, so it loads after the first photo is chosen
  var OPENTYPE = { src: 'https://cdn.jsdelivr.net/npm/opentype.js@1.3.4/dist/opentype.min.js', integrity: 'sha384-3TaxGqyHrMuRIWY5Z5WHNIzgNRqGIUJE+mk6tm+g1wkm9Ux2kUyOLfy9AsNWXA6u' };
  var opentypeLoad = null;
  function loadOpentype() {
    if (window.opentype) return Promise.resolve(window.opentype);
    if (opentypeLoad) return opentypeLoad;
    opentypeLoad = new Promise(function (resolve, reject) {
      var el = document.createElement('script');
      el.src = OPENTYPE.src; el.integrity = OPENTYPE.integrity; el.crossOrigin = 'anonymous';
      el.onload = function () { resolve(window.opentype); };
      el.onerror = function () { opentypeLoad = null; reject(new Error('opentype.js did not load')); };
      document.head.appendChild(el);
    });
    return opentypeLoad;
  }
  var NAMES = {
    '0': 'zero', '1': 'one', '2': 'two', '3': 'three', '4': 'four',
    '5': 'five', '6': 'six', '7': 'seven', '8': 'eight', '9': 'nine',
  };

  var state = {
    engine: window.PaperHandEngine.create(),
    main: null, // the first photo's result: every character
    fixes: [], // photos of rewritten letters
    override: {}, // ch -> { g, photo } from a rewrite photo
    kept: {}, // ch -> true: the writer is happy with it despite a note
    redoAnyway: {}, // ch -> true: the writer wants to rewrite it
    shown: null, // the photo drawn in "See what was found"
    sel: null,
    busy: false,
    threshold: 0.62, speck: 1, spacing: 45, name: 'Paper Hand',
    built: null, otf: null, woff: null, css: null, face: null, seq: 0, want: 0, ready: false,
  };

  function $(id) { return document.getElementById(id); }
  function note(id, text, kind) { var el = $(id); el.textContent = text || ''; el.className = 'note' + (kind ? ' ' + kind : ''); }
  function unlock(id) { $(id).classList.remove('waiting'); }
  function debounce(fn, ms) { var t; return function () { clearTimeout(t); t = setTimeout(fn, ms); }; }

  /* ---------- reading a photo ---------- */

  function loadViaImg(file) {
    return new Promise(function (resolve, reject) {
      var img = new Image(), url = URL.createObjectURL(file);
      img.onload = function () { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('This file could not be opened as an image.')); };
      img.src = url;
    });
  }

  async function fileToGray(file) {
    var src;
    try { src = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
    catch (e) { src = await loadViaImg(file); }
    var w = src.naturalWidth || src.width, h = src.naturalHeight || src.height;
    var s = Math.min(1, MAX_SIDE / Math.max(w, h));
    var c = document.createElement('canvas');
    c.width = Math.round(w * s); c.height = Math.round(h * s);
    var ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(src, 0, 0, c.width, c.height);
    var d = ctx.getImageData(0, 0, c.width, c.height).data, n = c.width * c.height, out = new Uint8ClampedArray(n);
    for (var i = 0, j = 0; i < n; i++, j += 4) out[i] = (d[j] * 77 + d[j + 1] * 150 + d[j + 2] * 29) >> 8;
    return { w: c.width, h: c.height, data: out };
  }

  function showProgress(n, f, text) {
    var suffix = n === 2 ? '2' : '';
    $('progress' + suffix).classList.toggle('on', f != null);
    if (f == null) return;
    $('progressFill' + suffix).style.width = Math.round(f * 100) + '%';
    $('progressLabel' + suffix).textContent = text || '';
  }

  // the first photo: the whole alphabet
  async function readMain(file) {
    if (!file || state.busy) return;
    state.busy = true;
    loadOpentype().catch(function () {}); // fetch it while the photo is read
    note('photoNote', '');
    showProgress(1, 0.02, 'Opening the photo');
    try {
      var gray = await fileToGray(file);
      var res = await state.engine.analyze(gray, { threshold: state.threshold, speck: state.speck }, function (f, t) { showProgress(1, f, t); });
      if (state.main) state.engine.forget(state.main.id);
      state.fixes.forEach(function (p) { state.engine.forget(p.id); });
      prepare(res);
      state.main = res; state.fixes = []; state.override = {}; state.kept = {}; state.redoAnyway = {}; state.sel = null;
      state.shown = res;
      var found = res.glyphs.filter(function (g) { return g.cut; }).length;
      if (found < 8) {
        note('photoNote', "I couldn't find the alphabet in this photo. Check that the writing is dark and sharp, and that all of it is in the picture, then try again.", 'warn');
      } else note('photoNote', '');
      unlock('step3');
      render();
      rebuildSoon();
      if (found >= 8) $('step3').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (e) {
      note('photoNote', 'Something went wrong reading the photo: ' + e.message, 'warn');
    } finally {
      showProgress(1, null);
      state.busy = false;
      $('camera').value = ''; $('pick').value = '';
    }
  }

  // a photo of just the letters that needed rewriting
  async function readFix(file) {
    if (!file || state.busy || !state.main) return;
    var target = redoList();
    if (!target.length) return;
    state.busy = true;
    note('redoNote', '');
    showProgress(2, 0.02, 'Opening the photo');
    try {
      var gray = await fileToGray(file);
      var res = await state.engine.analyze(gray, { target: target.join(''), threshold: state.threshold, speck: state.speck }, function (f, t) { showProgress(2, f, t); });
      prepare(res);
      var got = [], still = [];
      res.glyphs.forEach(function (g) {
        if (g.cut) { state.override[g.ch] = { g: g, photo: res }; delete state.redoAnyway[g.ch]; delete state.kept[g.ch]; got.push(g.ch); }
        else still.push(g.ch);
      });
      sizeFix(res);
      state.fixes.push(res);
      state.shown = res;
      if (!got.length) note('redoNote', "I couldn't find those letters in the photo. Write them in the order shown, with a dark pen, and try again.", 'warn');
      else if (still.length) note('redoNote', 'Got ' + got.join(' ') + '. Still missing: ' + still.join(' ') + '.', 'warn');
      else note('redoNote', 'Got ' + got.join(' ') + '.', 'ok');
      render();
      rebuildSoon();
    } catch (e) {
      note('redoNote', 'Something went wrong reading the photo: ' + e.message, 'warn');
    } finally {
      showProgress(2, null);
      state.busy = false;
      $('camera2').value = ''; $('pick2').value = '';
    }
  }

  function prepare(res) {
    res.byCh = {};
    res.glyphs.forEach(function (g) { res.byCh[g.ch] = g; g.photo = res; });
    res.scale = 1;
    res.capAdj = res.capPx;
  }

  // a rewrite photo was taken closer or further away: size its letters to match the first photo,
  // judging its capital height by how tall the same kinds of letters were in the first photo
  function sizeFix(res) {
    var main = state.main, mainGlyphs = main.glyphs.filter(function (g) { return g.cut; });
    var ratios = FF.heightRatios(mainGlyphs, main.capPx);
    var cap = FF.capHeightFrom(res.glyphs.filter(function (g) { return g.cut; }), ratios);
    res.capAdj = cap || res.capPx;
    res.scale = res.capAdj && main.capPx ? main.capPx / res.capAdj : 1;
  }

  /* ---------- which letters to rewrite ---------- */

  function active(ch) {
    if (state.override[ch]) return state.override[ch].g;
    return state.main && state.main.byCh[ch];
  }

  function capOf(g) { return g.photo.capAdj || g.photo.capPx; }

  function notesFor(ch) {
    var g = active(ch), out = [];
    if (!g || !g.cut) return [{ code: 'missing', text: g && g.missing ? "Couldn't find it." : "Couldn't cut it out cleanly." }];
    g.issues.forEach(function (s) { out.push(s); });
    var size = state.sizeNotes && state.sizeNotes[ch];
    if (size) out.push(size);
    return out;
  }

  function computeSizeNotes() {
    var list = [];
    ORDER.forEach(function (ch) {
      var g = active(ch);
      if (g && g.cut && capOf(g)) list.push({ ch: ch, tall: (g.cut.baseline - g.cut.box.y0) / capOf(g) });
    });
    state.sizeNotes = FF.sizeNotes(list);
  }

  function needsRedo(ch) {
    if (state.kept[ch]) return false;
    if (state.redoAnyway[ch]) return true;
    return notesFor(ch).some(function (s) { return !s.soft; });
  }

  function redoList() { return ORDER.filter(needsRedo); }

  /* ---------- drawing ---------- */

  var tileEls = {};
  var glyphCanvas = new WeakMap();

  function maskCanvas(g) {
    var c = glyphCanvas.get(g.cut);
    if (c) return c;
    c = document.createElement('canvas');
    c.width = g.cut.w; c.height = g.cut.h;
    var ctx = c.getContext('2d'), img = ctx.createImageData(g.cut.w, g.cut.h), d = img.data, m = g.cut.mask;
    for (var i = 0; i < m.length; i++) { d[i * 4] = 20; d[i * 4 + 1] = 18; d[i * 4 + 2] = 15; d[i * 4 + 3] = m[i] ? 255 : 0; }
    ctx.putImageData(img, 0, 0);
    glyphCanvas.set(g.cut, c);
    return c;
  }

  // one letter in a box, at its true size relative to the capitals, standing on a baseline
  function drawGlyph(canvas, g) {
    var ctx = canvas.getContext('2d'), W = canvas.width, H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    var base = H * 0.72;
    ctx.fillStyle = 'rgba(140,102,64,.35)';
    ctx.fillRect(0, Math.round(base), W, Math.max(1, Math.round(H / 100)));
    if (!g || !g.cut) return;
    var cap = capOf(g) || (g.cut.box.y1 - g.cut.box.y0), k = H * 0.5 / cap, b = g.cut.box;
    var gw = (b.x1 - b.x0) * k, gh = (b.y1 - b.y0) * k;
    if (gw > W * 0.92) { k *= W * 0.92 / gw; gw = W * 0.92; gh = (b.y1 - b.y0) * k; }
    var x = (W - gw) / 2, y = base - (g.cut.baseline - b.y0) * k;
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(maskCanvas(g), b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0, x, y, gw, gh);
  }

  function render() {
    if (!state.main) return;
    computeSizeNotes();
    var box = $('tiles');
    if (!box.children.length) {
      ORDER.forEach(function (ch) {
        var b = document.createElement('button'), cv = document.createElement('canvas'), sp = document.createElement('span');
        b.type = 'button'; b.className = 'tile';
        cv.width = 104; cv.height = 130;
        sp.textContent = ch;
        b.appendChild(cv); b.appendChild(sp); box.appendChild(b);
        b.addEventListener('click', function () { select(state.sel === ch ? null : ch); });
        tileEls[ch] = { el: b, canvas: cv, label: sp };
      });
    }
    var found = 0;
    ORDER.forEach(function (ch) {
      var g = active(ch), t = tileEls[ch], redo = needsRedo(ch), hasNotes = notesFor(ch).some(function (s) { return !s.soft; });
      if (g && g.cut) found++;
      drawGlyph(t.canvas, g);
      t.el.classList.toggle('missing', !(g && g.cut));
      t.el.classList.toggle('flag', redo);
      t.el.classList.toggle('kept', !!state.kept[ch] && hasNotes);
      t.el.classList.toggle('new', !!state.override[ch]);
      t.el.classList.toggle('sel', state.sel === ch);
      t.el.setAttribute('aria-label', ch + (g && g.cut ? '' : ', missing') + (redo ? ', rewrite' : ''));
    });
    var redo = redoList();
    $('summary').textContent = 'Found ' + found + ' of ' + ORDER.length + ' letters and numbers.' + (redo.length ? ' ' + redo.length + ' to rewrite.' : '');
    $('redo').hidden = !redo.length;
    $('alldone').hidden = !!redo.length || found < ORDER.length;
    if (redo.length) {
      $('redoChars').textContent = redo.join(' ');
      // one line per kind of problem, so a long list stays short on a phone
      var groups = [], byCode = {};
      var label = {
        missing: "Couldn't find", 'cut-off': 'Cut off by the edge of the photo',
        'same-size': 'As tall as their capitals (write them smaller)', manual: 'You chose to rewrite',
      };
      redo.forEach(function (ch) {
        var notes = notesFor(ch).filter(function (x) { return !x.soft; });
        if (!notes.length) notes = [{ code: 'manual' }];
        notes.forEach(function (x) {
          if (!byCode[x.code]) { byCode[x.code] = { code: x.code, chars: [] }; groups.push(byCode[x.code]); }
          if (byCode[x.code].chars.indexOf(ch) < 0) byCode[x.code].chars.push(ch);
        });
      });
      var ul = $('redoWhy');
      ul.innerHTML = '';
      groups.forEach(function (gr) {
        var li = document.createElement('li');
        if (gr.text) li.textContent = gr.text;
        else {
          var b = document.createElement('b');
          b.textContent = (label[gr.code] || gr.code) + ': ';
          li.appendChild(b);
          li.appendChild(document.createTextNode(gr.chars.join(' ')));
        }
        ul.appendChild(li);
      });
    }
    renderDetail();
    drawSeen();
  }

  function select(ch) {
    state.sel = ch;
    ORDER.forEach(function (c) { tileEls[c].el.classList.toggle('sel', c === ch); });
    renderDetail();
    drawSeen();
  }

  function renderDetail() {
    var ch = state.sel, el = $('detail');
    el.classList.toggle('on', !!ch);
    if (!ch) return;
    var g = active(ch), notes = notesFor(ch);
    drawGlyph($('detailCanvas'), g);
    $('detailCh').textContent = '"' + ch + '"' + (state.override[ch] ? ' (rewritten)' : '');
    var ul = $('detailWhy');
    ul.innerHTML = '';
    if (!notes.length) { var li0 = document.createElement('li'); li0.textContent = 'Looks good.'; ul.appendChild(li0); }
    notes.forEach(function (s) { var li = document.createElement('li'); li.textContent = s.text; ul.appendChild(li); });
    if (!(g && g.cut)) { var li2 = document.createElement('li'); li2.textContent = 'It will be left out of the font unless you rewrite it.'; ul.appendChild(li2); }
    var redo = needsRedo(ch);
    $('detailRedo').textContent = redo ? "Don't rewrite" : 'Rewrite';
    $('detailKeep').hidden = !(g && g.cut) || !notes.some(function (s) { return !s.soft; }) || !!state.kept[ch];
  }

  $('detailRedo').addEventListener('click', function () {
    var ch = state.sel;
    if (!ch) return;
    if (needsRedo(ch)) { delete state.redoAnyway[ch]; state.kept[ch] = true; }
    else { state.redoAnyway[ch] = true; delete state.kept[ch]; }
    render();
  });
  $('detailKeep').addEventListener('click', function () {
    var ch = state.sel;
    if (!ch) return;
    state.kept[ch] = true; delete state.redoAnyway[ch];
    render();
  });

  // the straightened photo with a box round every piece of writing
  function drawSeen() {
    var p = state.shown, c = $('seen');
    if (!p || !p.work || !$('seenBox').open) return;
    var maxW = 1400, k = Math.min(1, maxW / p.work.w);
    var W = Math.round(p.work.w * k), H = Math.round(p.work.h * k);
    if (c.width !== W || c.height !== H || c._photo !== p) {
      c.width = W; c.height = H; c._photo = p;
      var off = document.createElement('canvas');
      off.width = p.work.w; off.height = p.work.h;
      var octx = off.getContext('2d'), img = octx.createImageData(p.work.w, p.work.h), d = img.data;
      for (var i = 0; i < p.work.data.length; i++) { var v = p.work.data[i]; d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = v; d[i * 4 + 3] = 255; }
      octx.putImageData(img, 0, 0);
      c._bg = off;
    }
    var ctx = c.getContext('2d');
    ctx.drawImage(c._bg, 0, 0, W, H);
    ctx.lineWidth = Math.max(1.5, W / 500);
    ctx.font = '600 ' + Math.max(12, Math.round(p.typH * k * 0.45)) + 'px Inter, sans-serif';
    p.extras.forEach(function (r) {
      ctx.strokeStyle = 'rgba(120,120,120,.8)';
      ctx.strokeRect(r.x0 * k, r.y0 * k, (r.x1 - r.x0) * k, (r.y1 - r.y0) * k);
    });
    p.glyphs.forEach(function (g) {
      if (!g.rect) return;
      var current = active(g.ch) === g, bad = current ? needsRedo(g.ch) : g.issues.some(function (s) { return !s.soft; });
      var col = !current ? 'rgba(120,120,120,.8)' : bad ? '#d0661e' : '#2f8a3a';
      ctx.strokeStyle = col; ctx.fillStyle = col;
      var x = g.rect.x0 * k, y = g.rect.y0 * k, w = (g.rect.x1 - g.rect.x0) * k, h = (g.rect.y1 - g.rect.y0) * k;
      ctx.lineWidth = state.sel === g.ch ? Math.max(3, W / 250) : Math.max(1.5, W / 500);
      ctx.strokeRect(x, y, w, h);
      ctx.fillText(g.ch, x, Math.max(12, y - 3));
    });
  }

  $('seenBox').addEventListener('toggle', drawSeen);
  $('seen').addEventListener('click', function (e) {
    var p = state.shown, c = $('seen');
    if (!p) return;
    var r = c.getBoundingClientRect(), x = (e.clientX - r.left) / r.width * p.work.w, y = (e.clientY - r.top) / r.height * p.work.h;
    var hit = null, pad = p.typH * 0.15;
    p.glyphs.forEach(function (g) {
      if (g.rect && x >= g.rect.x0 - pad && x <= g.rect.x1 + pad && y >= g.rect.y0 - pad && y <= g.rect.y1 + pad) hit = g;
    });
    if (hit) { select(hit.ch); tileEls[hit.ch].el.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }
  });

  /* ---------- the ink sliders: cut the letters out again ---------- */

  var recutSoon = debounce(async function () {
    if (!state.main || state.busy) return;
    var photos = [state.main].concat(state.fixes);
    try {
      for (var i = 0; i < photos.length; i++) {
        var p = photos[i], res = await state.engine.extract(p.id, { threshold: state.threshold, speck: state.speck });
        res.glyphs.forEach(function (ng) {
          var g = p.byCh[ng.ch];
          if (g) g.cut = ng.cut;
        });
        p.capPx = res.capPx;
        if (p === state.main) p.capAdj = res.capPx;
      }
      state.fixes.forEach(sizeFix);
      render();
      rebuildSoon();
    } catch (e) { note('photoNote', e.message, 'warn'); }
  }, 250);

  /* ---------- the font ---------- */

  var buildSoon = debounce(function () { build(); }, 200);
  function rebuildSoon() { state.ready = false; state.want++; buildSoon(); }

  function glyphInputs() {
    var out = [];
    ORDER.forEach(function (ch) {
      var g = active(ch);
      if (!g || !g.cut) return;
      out.push({
        ch: ch, name: NAMES[ch] || ch,
        contours: TR.trace(g.cut.mask, g.cut.w, g.cut.h),
        box: g.cut.box, baseline: g.cut.baseline,
        scale: g.photo === state.main ? 1 : g.photo.scale,
      });
    });
    return out;
  }

  async function build() {
    if (!state.main) return;
    try { await loadOpentype(); } catch (e) { unlock('step4'); note('fontNote', 'The font builder (opentype.js) did not load. Check your internet connection and try again.', 'warn'); return; }
    var seq = ++state.seq, want = state.want;
    state.ready = false;
    setDownloads(false);
    var built, otf, woff;
    try {
      var inputs = glyphInputs();
      if (inputs.length < 3 || !state.main.capPx) throw new Error('Not enough letters found yet.');
      built = FB.build(window.opentype, inputs, { familyName: state.name, spacing: state.spacing, unitsPerPixel: 700 / state.main.capPx });
      otf = built.font.toArrayBuffer();
      woff = await FB.sfntToWoff(otf);
    } catch (e) {
      unlock('step4');
      note('fontNote', 'Could not build the font: ' + e.message, 'warn');
      return;
    }
    if (seq !== state.seq) return; // a newer build has started
    var family = 'Paper Hand Preview ' + seq, face = new FontFace(family, woff);
    try { await face.load(); }
    catch (e) { note('fontNote', 'The browser could not read the new font: ' + e.message, 'warn'); return; }
    if (seq !== state.seq) return;
    document.fonts.add(face);
    if (state.face) document.fonts.delete(state.face);
    state.face = face;
    state.built = built; state.otf = otf; state.woff = woff; state.css = FB.css(woff, 'Paper Hand');
    var stack = '"' + family + '", Inter, sans-serif';
    $('try').style.fontFamily = stack;
    fitTextarea();
    document.querySelector('.paperbar').style.setProperty('--hand', stack);
    unlock('step4');
    setDownloads(true);
    var n = built.font.glyphs.length - 2, missing = ORDER.length - n;
    note('fontNote', 'Font ready: ' + n + ' characters' + (missing > 0 ? ' (' + missing + ' still missing, they will show in a fallback font)' : '') + '. PaperHand.css is ' + Math.round(state.css.length / 1024) + ' KB.', missing > 0 ? 'warn' : 'ok');
    state.ready = want === state.want; // false if more changes came in meanwhile
    document.dispatchEvent(new CustomEvent('paperhand:built'));
  }

  function fitTextarea() {
    var t = $('try');
    t.style.height = 'auto';
    t.style.height = (t.scrollHeight + 4) + 'px';
  }

  function setDownloads(on) { ['getCss', 'getWoff', 'getOtf'].forEach(function (id) { $(id).disabled = !on; }); }

  function slug(name) {
    return (name || 'Paper Hand').trim().replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'PaperHand';
  }

  function save(filename, data, type) {
    var url = URL.createObjectURL(new Blob([data], { type: type }));
    var a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
  }

  /* ---------- wiring ---------- */

  ['camera', 'pick'].forEach(function (id) { $(id).addEventListener('change', function (e) { readMain(e.target.files[0]); }); });
  ['camera2', 'pick2'].forEach(function (id) { $(id).addEventListener('change', function (e) { readFix(e.target.files[0]); }); });
  // a photo dropped anywhere on the page (desktop)
  document.addEventListener('dragover', function (e) { e.preventDefault(); });
  document.addEventListener('drop', function (e) {
    e.preventDefault();
    var f = e.dataTransfer && e.dataTransfer.files[0];
    if (!f) return;
    if (state.main && redoList().length && e.target.closest && e.target.closest('#redo')) readFix(f); else readMain(f);
  });
  $('restart').addEventListener('click', function () { $('step2').scrollIntoView({ behavior: 'smooth' }); $('pick').click(); });

  $('threshold').addEventListener('input', function (e) {
    state.threshold = +e.target.value;
    $('thresholdOut').textContent = Math.round(state.threshold * 100) + '%';
    recutSoon();
  });
  $('speck').addEventListener('input', function (e) {
    state.speck = +e.target.value;
    $('speckOut').textContent = state.speck.toFixed(1);
    recutSoon();
  });
  $('spacing').addEventListener('input', function (e) {
    state.spacing = +e.target.value;
    $('spacingOut').textContent = state.spacing;
    rebuildSoon();
  });
  $('try').addEventListener('input', fitTextarea);
  window.addEventListener('resize', debounce(fitTextarea, 100));
  $('name').addEventListener('input', function (e) { state.name = e.target.value; rebuildSoon(); });

  $('getCss').addEventListener('click', function () { if (state.css) save('PaperHand.css', state.css, 'text/css'); });
  $('getWoff').addEventListener('click', function () { if (state.woff) save(slug(state.name) + '.woff', state.woff, 'font/woff'); });
  $('getOtf').addEventListener('click', function () { if (state.otf) save(slug(state.name) + '.otf', state.otf, 'font/otf'); });

  window.PaperHand = { state: state, readMain: readMain, readFix: readFix, redoList: redoList, build: build };
})();
