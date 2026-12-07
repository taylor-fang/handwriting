# Paper Hand

Turn a photo of your handwriting into a font.

Paper Hand is a single web page, made for phones. Write the alphabet on any piece of paper, take a photo, and the page makes a font from it. No template, boxes or printer: lined, squared or blank paper all work. It was made for [Paper](https://github.com/taylor-fang/Paper), the writing app, whose side bar labels are written in a handwriting font called Paper Hand. With this page you can swap that font for your own handwriting. The font works anywhere else too: on a website, or installed on your computer.

Everything happens inside your browser, including the small model that reads the letters. Your photo is never uploaded anywhere.

## Make your font

Open the page (`index.html`, or wherever it is published) on your phone and follow the four steps. The page itself is a hand-drawn sheet of lined paper: steps 1 and 2 are the owner's own drawing of it, and the drawn *camera* and *choose a photo* boxes are the buttons.

1. **Write the alphabet.** On any paper, write `A` to `Z`, then `a` to `z`, then `0` to `9`, left to right, on as many lines as you like. Small letters first works too: the page tries both orders. A title line above the alphabet, or a note below it, is skipped. Leave a little gap between letters.
2. **Take a photo.** Tap *camera* (or *choose a photo* for one you already have). The page finds the writing, straightens it, splits it into letters and matches them to the alphabet.
3. **Check the letters.** You see every letter at its real size. The page lists any it wants you to **rewrite**, and says why: it couldn't find one, or one runs off the edge of the photo. A small letter written as tall as its capital (so `c` and `C` would look the same) is shrunk to match your other small letters, and a capital written as small as its small letter is enlarged; tap it to see the note. A letter that is merely hard to read, or looks a bit like another one, is kept: its place in the alphabet already says what it is, so it only gets a note when you tap it. Write the listed letters, in the order shown, on any paper, and take a photo of them: they replace the old ones, sized to match. Happy with a letter anyway? Tap it and choose *Keep it*. Don't like how one came out? Tap it and choose *Rewrite*.
4. **Try it, then download.** Type anything to see it in your handwriting, give your font a name, and download:
   - **PaperHand.css**, ready to drop into Paper (see below),
   - **a .woff file**, for websites,
   - **an .otf file**, to install on your computer.

Letters keep their real size and position: capitals stay taller than small letters, and descenders stay below the line, because each row's baseline is found from the letters that sit on it.

## Tips for a good photo

- **Use a dark pen.** A black felt tip or gel pen is best. Pencil and light blue ink are too faint.
- **Don't let letters touch.** Touching letters can usually be pulled apart, but a gap is safer.
- **Keep small letters small.** The font copies your sizes. (c, o, s, u, v, w, x and z written as tall as their capitals are resized, but your own sizes look most like you.)
- **Even light, no shadows.** Daylight near a window is ideal. Shadows are mostly fine, but a hard shadow edge across the writing is not.
- **Straight from above.** A little tilt is fine; so is a sideways or upside-down photo.
- **Get all the writing in, and close enough.** Fill the picture with the writing rather than the whole table.

Have a printed Paper Hand template from an earlier version? It still works: open `template.html`.

## Use your font in Paper

Paper keeps its handwriting font in one file: `app/assets/PaperHand.css`.

1. Download **PaperHand.css** from step 5.
2. Replace `app/assets/PaperHand.css` in your copy of Paper with it. Keep the file name exactly the same.
3. Reload Paper. The side bar labels are now in your handwriting.

The downloaded file has the same shape as Paper's own: one `@font-face` rule that names the font "Paper Hand" and contains the whole font inline, so nothing else needs to change. The name you type in step 5 goes inside the font files; the CSS always says "Paper Hand" so that Paper finds it.

Paper shows its side bar labels in capitals, so your capital letters matter most there.

## Use your font anywhere else

On a website, put the .woff next to your page and add:

```css
@font-face {
  font-family: "My Hand";
  src: url("My-Hand.woff") format("woff");
}
body { font-family: "My Hand", serif; }
```

To use it in other apps, open the .otf file and install it (on a Mac, double-click it and choose Install Font).

## Run it yourself

There is nothing to install and no build step. Any of these work:

- **Open `index.html`** straight from your computer in a browser. (Browsers don't allow background workers for files opened this way, so the page loads the classifier itself and reads photos on the page; it works the same, but the page pauses for a moment.)
- **GitHub Pages:** in this repository's settings on GitHub, under Pages, publish from the main branch. The page is then online for anyone.
- **Any static web host**, or `python3 -m http.server` in this folder.

The page needs an internet connection once, to load [opentype.js](https://opentype.js.org) (version 1.3.4, from jsDelivr), which writes the font file. It loads only after a photo is chosen.

**Small and fast.** The page's own scripts are about 95 KB. The classifier and its weights (about 130 KB) are downloaded by the background worker while you write, so the page itself never waits for them. Reading a photo takes about 1 second on a laptop; expect 2 to 4 on a phone. Text uses the system font, so nothing else is fetched. The scripts aren't minified: there is no build step, and a web host's gzip gets most of the way there.

**The page's look.** Steps 1 and 2 are a photo of the owner's hand-drawn sketch of the page, flattened using the notepad's printed lines, cleaned of those lines and traced to SVG (about 9 KB gzipped). The printed lines are redrawn in CSS at the same spacing, so steps 3 and 4 continue on the same sheet at any screen size, in the owner's handwriting font (`fonts/hand.woff`, the Paper Hand font from Paper, inlined into the page).

## How it works

The page relies on one thing only: the order the characters were written in. That turns a hard job (reading handwriting) into an easy one (checking that each piece of ink fits the character expected there).

- **Finding the ink.** Each pixel is compared with the paper around it (a local average that leaves the ink out), so shadows, coloured paper and light ruled or squared lines don't count. The dark table round the sheet is left out because it touches the edge of the photo.
- **Taking out printed lines.** Ruling, a grid or a margin as dark as the pen are found as long straight runs at any slope within 6 degrees of level or upright, and erased where they are thin. Strokes that cross a line, or are clearly darker than it, stay, so letters written on a line keep their bottoms.
- **Straightening.** The photo is turned so its longest straight things run across (lines first), then so the rows of letter-sized pieces line up; rows are found by fitting a line through each row's centres, so a slight slope or a sheet photographed at an angle is fine. Upside down is caught by asking the classifier whether the biggest letters read better turned round.
- **Pieces to characters.** Within a row, pieces that sit over each other (an `i` and its dot, a broken stroke) are joined. The rest are matched to the expected order by dynamic programming: each piece, pair or three of neighbouring pieces can be one character, a too-wide piece can be cut in two at its thinnest column (touching letters), a stray mark can be skipped, and a character can be missing. Each choice costs `-log p` from the classifier, so the cheapest path is the most likely reading.
- **The classifier.** A tiny CNN (5 convolutions, about 94,000 weights, stored as int8 with a scale per channel: 124 KB inside `js/model-weights.js`) trained on [EMNIST](https://www.nist.gov/itl/products-and-services/emnist-dataset) byclass, 700,000 handwritten letters and digits. It runs in plain JavaScript (`js/classify.js`), a few milliseconds per letter. Shapes that are the same letter in two sizes (`c`/`C`, `o`/`O`/`0`, `l`/`I`/`1` and others) are scored together, since the order says which is which. See `tools/train_classifier.py`.
- **Notes.** A character is listed to rewrite when it is missing or touches the edge of the photo. A small letter more than 90% as tall as its capital is scaled to the median height of the writer's a, e, m, n and r (and a capital under 85% of capital height is scaled up). When the classifier gives it less than a 6% chance (or is confident it is something else), or it touches a neighbour, it only gets a soft note: it is kept.
- **Cutting out and tracing.** Each character is cut from the full-size photo (at twice its resolution when the writing is small), thresholded against the local paper again, cleaned of specks and pinholes, and traced into smooth outlines (`js/trace.js`), as before.
- **Sizing.** One scale for the whole font: the median capital becomes 700 units tall. A rewrite photo is scaled to match by comparing its letters with how tall the same kinds of letters were in the first photo.
- **Building the font.** As before: opentype.js writes the font, and the page wraps it as WOFF. Vertical metrics match Paper's own font (ascender 900, descender -300).

The files:

| File | What it is |
|---|---|
| `index.html` | The page |
| `js/app.js` | The page's steps, letter tiles and rewrite flow |
| `js/freeform.js` | Finding, straightening and splitting the writing, and matching it to the alphabet |
| `js/classify.js` | The letter classifier (a small CNN in plain JavaScript) |
| `js/model-weights.js` | Its weights, made by `tools/train_classifier.py` |
| `js/engine.js`, `js/worker.js` | Runs the reading in a Web Worker, so a phone stays responsive |
| `js/trace.js` | Ink to smooth outlines |
| `js/font.js` | Outlines to a font, WOFF and CSS |
| `fonts/hand.woff` | The site owner's handwriting font (inlined into `index.html`) |
| `template.html`, `js/template-app.js`, `js/layout.js`, `js/imaging.js`, `template/` | The older printed-template page |
| `tools/train_classifier.py` | Trains the classifier on EMNIST |
| `tools/build-template.js` | Rebuilds `template/` from `js/layout.js` |
| `test/` | Synthetic photo makers and end-to-end tests |

## Development

The freeform page has three tests. `make_freeform.py` writes the alphabet with a handwriting-style font (any .ttf, for example from Google Fonts) on lined, squared, dotted or plain paper, and photographs it in perspective with uneven light, a shadow, blur, noise and JPEG. `freeform-check.js` runs the reader on such a photo in Node and scores it against where the letters really are. `freeform-e2e.js` opens the page on a phone-sized screen in headless Chromium, uploads the photo, writes the letters the page asks for into a second photo, uploads that, and checks the font and the CSS download. They need Python with Pillow and numpy, and Node with Playwright:

```sh
python3 test/make_freeform.py test/out/f1 --font IndieFlower-Regular.ttf --paper lined --skip kQ7
node test/freeform-check.js test/out/f1
node test/freeform-e2e.js test/out/f1 test/out/run --font IndieFlower-Regular.ttf
node test/freeform-e2e.js test/out/f1 test/out/run-file --font IndieFlower-Regular.ttf --file
```

`make_freeform.py` also takes `--rotate`, `--touch N` (letters written touching), `--dark-lines`, `--same-size` (small letters as tall as capitals), `--size` and `--chars`.

To retrain the classifier, download EMNIST's `gzip.zip`, unzip the four `emnist-byclass-*` files into a folder, and run (needs numpy and PyTorch; about 30 minutes on a laptop CPU):

```sh
python3 tools/train_classifier.py EMNIST_DIR --epochs 8
```

The template page keeps its own test, `test/e2e.js` with `test/make_sample.py` (see the comments at the top of each). Changing the template layout? Edit `js/layout.js`, then rebuild the template files with `node tools/build-template.js`.

## Limitations

- **Order matters.** The page matches what it finds to A to Z, a to z, 0 to 9 (or a to z first) in reading order. Whole rows before or after the alphabet are skipped, but a page full of other writing, drawings or a busy background still confuses it: photograph just the alphabet. Letters written out of order, in columns, or with extra words in between will be matched wrongly. Since hard-to-read letters are kept rather than flagged, a mix-up like this can now slip through: check the tiles.
- **Print, not joined-up writing.** Each character has to be a separate piece of ink, or close to it. Two touching letters can be cut apart; a whole word of cursive cannot.
- **Tested on synthetic photos.** The tests use nine handwriting-style fonts and real EMNIST handwriting, laid out and photographed by a script, not real handwriting on a real phone. On 53 such photos (lined, squared, dotted and plain paper, dark ruling, tilted, sideways, upside down, touching letters, too-close crops), 99.7% of characters were placed correctly, and 48 of the 53 needed nothing rewritten. One real photo so far (lined notepad, ballpoint pen): all 62 placed correctly. Real photos will turn up cases these don't.
- **The classifier learned from American writers.** EMNIST comes from US census forms and students. Letter shapes far from those (a continental 1 or 7, a crossed z) can get "hard to read" notes. They are kept anyway, so this only matters if one was matched to the wrong place.
- **One shape per character,** and no kerning, as before.
- **Characters:** a to z, A to Z and 0 to 9. The punctuation marks from the template page are not read from free writing yet.
- **Ink, not pressure.** Strokes are traced as solid shapes. Very light or very thin pens may need the Ink slider moved right.

## License

MIT, see [LICENSE](LICENSE). Made for [Paper](https://github.com/taylor-fang/Paper). Fonts are built with [opentype.js](https://opentype.js.org) (MIT). The classifier is trained on [EMNIST](https://www.nist.gov/itl/products-and-services/emnist-dataset) (Cohen, Afshar, Tapson and van Schaik, 2017).
