#!/usr/bin/env python3
"""
Train the tiny letter classifier that Paper Hand runs in the browser.

It reads EMNIST "byclass" (62 classes: 0-9, A-Z, a-z; 814k handwritten characters,
https://www.nist.gov/itl/products-and-services/emnist-dataset) and writes
js/model-weights.js: a small CNN (about 75k weights, float16) that js/classify.js runs
without any library.

    python3 tools/train_classifier.py EMNIST_DIR [--epochs 6] [--out js/model-weights.js]

EMNIST_DIR holds the four emnist-byclass-*-idx?-ubyte.gz files from the "gzip.zip"
download. Needs numpy and PyTorch (the CPU build is fine: a few minutes per epoch).

Input format (shared with js/classify.js): a 28x28 image, ink = 1, paper = 0, the character
scaled so its longer side is 24 px, centred on its bounding box. That is how EMNIST itself
is laid out, so EMNIST is used as is, with augmentation that imitates a traced photo:
stroke thickness, slant, rotation, squash, and hard (binarised) edges.
"""
import argparse
import base64
import gzip
import json
import math
import os
import time

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LABELS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'


def read_idx(path):
    with gzip.open(path, 'rb') as f:
        data = f.read()
    magic = int.from_bytes(data[0:4], 'big')
    dims = [int.from_bytes(data[4 + 4 * i:8 + 4 * i], 'big') for i in range(magic & 0xff)]
    arr = np.frombuffer(data, dtype=np.uint8, offset=4 + 4 * len(dims))
    return arr.reshape(dims)


def load(dirname, split):
    x = read_idx(os.path.join(dirname, 'emnist-byclass-%s-images-idx3-ubyte.gz' % split))
    y = read_idx(os.path.join(dirname, 'emnist-byclass-%s-labels-idx1-ubyte.gz' % split))
    x = np.ascontiguousarray(x.transpose(0, 2, 1))  # EMNIST is stored transposed
    return x, y.astype(np.int64)


class Net(nn.Module):
    """conv-bn-relu blocks; js/classify.js mirrors this exactly (batch norm folded in)."""
    SPEC = [(1, 16), 'pool', (16, 32), (32, 32), 'pool', (32, 64), (64, 96)]

    def __init__(self, n=62):
        super().__init__()
        layers = []
        for s in self.SPEC:
            if s == 'pool':
                layers.append(nn.MaxPool2d(2))
            else:
                layers += [nn.Conv2d(s[0], s[1], 3, padding=1, bias=False), nn.BatchNorm2d(s[1]), nn.ReLU(inplace=True)]
        self.features = nn.Sequential(*layers)
        self.drop = nn.Dropout(0.2)
        self.fc = nn.Linear(self.SPEC[-1][1], n)

    def forward(self, x):
        x = self.features(x)
        x = x.mean(dim=(2, 3))
        return self.fc(self.drop(x))


def augment(x):
    """x: (B,1,28,28) in 0..1. Random affine, stroke weight and edge hardness."""
    B = x.shape[0]
    dev = x.device
    ang = (torch.rand(B, device=dev) - 0.5) * math.radians(20)
    shear = (torch.rand(B, device=dev) - 0.5) * 0.5
    sx = 1 + (torch.rand(B, device=dev) - 0.5) * 0.3
    sy = 1 + (torch.rand(B, device=dev) - 0.5) * 0.3
    tx = (torch.rand(B, device=dev) - 0.5) * 0.12
    ty = (torch.rand(B, device=dev) - 0.5) * 0.12
    c, s = torch.cos(ang), torch.sin(ang)
    theta = torch.zeros(B, 2, 3, device=dev)
    theta[:, 0, 0] = c / sx + shear * s
    theta[:, 0, 1] = -s / sx + shear * c
    theta[:, 1, 0] = s / sy
    theta[:, 1, 1] = c / sy
    theta[:, 0, 2] = tx
    theta[:, 1, 2] = ty
    grid = F.affine_grid(theta, x.shape, align_corners=False)
    x = F.grid_sample(x, grid, align_corners=False, padding_mode='zeros')
    # stroke weight: thicker (dilate) or thinner (erode) for some
    r = torch.rand(B, device=dev)
    dil = F.max_pool2d(x, 3, 1, 1)
    ero = -F.max_pool2d(-x, 3, 1, 1)
    w = torch.rand(B, 1, 1, 1, device=dev) * 0.7
    x = torch.where((r < 0.25).view(B, 1, 1, 1), x * (1 - w) + dil * w, x)
    x = torch.where((r > 0.85).view(B, 1, 1, 1), x * (1 - w) + ero * w, x)
    # edge hardness: a traced photo is a hard black and white mask, softened only by resizing
    hard = (torch.rand(B, device=dev) < 0.6).view(B, 1, 1, 1)
    t = 0.3 + torch.rand(B, 1, 1, 1, device=dev) * 0.3
    xh = torch.clamp((x - t) / 0.15 + 0.5, 0, 1)
    xh = F.avg_pool2d(F.pad(xh, (1, 1, 1, 1), mode='replicate'), 3, 1) * 0.5 + xh * 0.5
    x = torch.where(hard, xh, x)
    return x


def fold(conv, bn):
    w = conv.weight.detach().double()
    g = bn.weight.detach().double() / torch.sqrt(bn.running_var.double() + bn.eps)
    w = w * g.view(-1, 1, 1, 1)
    b = bn.bias.detach().double() - bn.running_mean.double() * g
    return w.float().numpy(), b.float().numpy()


def export(model, path, stats):
    model.eval()
    mods = list(model.features)
    layers, blobs = [], []
    i = 0
    while i < len(mods):
        m = mods[i]
        if isinstance(m, nn.MaxPool2d):
            layers.append({'type': 'pool'})
            i += 1
            continue
        w, b = fold(m, mods[i + 1])
        layers.append({'type': 'conv', 'in': int(w.shape[1]), 'out': int(w.shape[0])})
        blobs += [w.ravel(), b.ravel()]
        i += 3
    fw = model.fc.weight.detach().numpy()
    fb = model.fc.bias.detach().numpy()
    layers.append({'type': 'dense', 'in': int(fw.shape[1]), 'out': int(fw.shape[0])})
    blobs += [fw.ravel(), fb.ravel()]
    write_weights(path, layers, blobs, stats)


def write_weights(path, layers, blobs, stats):
    """blobs: weights, bias, weights, bias... (float). Written as int8 weights with one
    float16 scale per output channel, and float16 biases: about 1 byte per weight."""
    parts, count, k = [], 0, 0
    for L in layers:
        if L['type'] == 'pool':
            continue
        w = np.asarray(blobs[k], dtype=np.float32).reshape(L['out'], -1)
        b = np.asarray(blobs[k + 1], dtype=np.float32)
        k += 2
        scale = np.maximum(np.abs(w).max(axis=1), 1e-8) / 127
        q = np.clip(np.round(w / scale[:, None]), -127, 127).astype(np.int8)
        parts += [scale.astype('<f2').tobytes(), b.astype('<f2').tobytes(), q.tobytes()]
        count += w.size + b.size
    data = b''.join(parts)
    b64 = base64.b64encode(data).decode('ascii')
    meta = {'labels': LABELS, 'size': 28, 'box': 24, 'layers': layers, 'format': 'int8', 'count': count}
    meta.update(stats)
    with open(path, 'w') as f:
        f.write('/*\n * Paper Hand letter classifier weights, made by tools/train_classifier.py from EMNIST byclass.\n')
        f.write(' * %d weights, int8 with a scale per channel. Test accuracy: %.1f%% exact, %.1f%% ignoring look-alike case pairs.\n */\n'
                % (count, stats['test_acc'] * 100, stats['test_group_acc'] * 100))
        f.write('(function (root) {\n  var M = ' + json.dumps(meta) + ';\n')
        f.write('  M.weights = "' + b64 + '";\n')
        f.write("  if (typeof module === 'object' && module.exports) module.exports = M; else root.PaperHandModel = M;\n")
        f.write("})(typeof self !== 'undefined' ? self : this);\n")
    print('wrote %s (%d KB)' % (path, os.path.getsize(path) // 1024))


# characters that EMNIST itself cannot tell apart by shape alone (case pairs, and o/O/0, l/I/1)
GROUPS = ['cC', 'kK', 'mM', 'oO0', 'pP', 'sS', 'uU', 'vV', 'wW', 'xX', 'yY', 'zZ', 'lI1', 'jJ']


def group_ids():
    g = list(range(62))
    for grp in GROUPS:
        ids = [LABELS.index(ch) for ch in grp]
        for k in ids:
            g[k] = ids[0]
    return torch.tensor(g)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('emnist')
    ap.add_argument('--epochs', type=int, default=6)
    ap.add_argument('--batch', type=int, default=512)
    ap.add_argument('--out', default=os.path.join(ROOT, 'js', 'model-weights.js'))
    ap.add_argument('--save', default='', help='also save the PyTorch weights here')
    ap.add_argument('--limit', type=int, default=0, help='use only this many training images (for a quick try)')
    args = ap.parse_args()
    torch.manual_seed(0)
    np.random.seed(0)
    torch.set_num_threads(os.cpu_count() or 4)

    xtr, ytr = load(args.emnist, 'train')
    xte, yte = load(args.emnist, 'test')
    if args.limit:
        xtr, ytr = xtr[:args.limit], ytr[:args.limit]
    print('train', xtr.shape, 'test', xte.shape)
    # balance a little: EMNIST has ~35k "0" but ~2k "j"; weight rare classes up (square root of inverse frequency)
    counts = np.bincount(ytr, minlength=62).astype(np.float64)
    cw = torch.tensor((counts.max() / np.maximum(counts, 1)) ** 0.5, dtype=torch.float32)
    cw = cw / cw.mean()

    Xtr = torch.from_numpy(xtr).unsqueeze(1)
    Ytr = torch.from_numpy(ytr)
    Xte = torch.from_numpy(xte).unsqueeze(1).float() / 255
    Yte = torch.from_numpy(yte)

    model = Net()
    print('params', sum(p.numel() for p in model.parameters()))
    opt = torch.optim.AdamW(model.parameters(), lr=3e-3, weight_decay=1e-4)
    steps = args.epochs * math.ceil(len(Xtr) / args.batch)
    sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=3e-3, total_steps=steps, pct_start=0.15)
    G = group_ids()

    def evaluate(n=None):
        model.eval()
        correct = gcorrect = 0
        X, Y = (Xte, Yte) if n is None else (Xte[:n], Yte[:n])
        with torch.no_grad():
            for i in range(0, len(X), 2048):
                p = model(X[i:i + 2048]).argmax(1)
                y = Y[i:i + 2048]
                correct += (p == y).sum().item()
                gcorrect += (G[p] == G[y]).sum().item()
        model.train()
        return correct / len(X), gcorrect / len(X)

    for ep in range(args.epochs):
        t0 = time.time()
        perm = torch.randperm(len(Xtr))
        tot = 0.0
        for k, i in enumerate(range(0, len(Xtr), args.batch)):
            idx = perm[i:i + args.batch]
            x = augment(Xtr[idx].float() / 255)
            y = Ytr[idx]
            loss = F.cross_entropy(model(x), y, weight=cw, label_smoothing=0.05)
            opt.zero_grad()
            loss.backward()
            opt.step()
            sched.step()
            tot += loss.item()
            if k % 200 == 0:
                print('  ep %d step %d loss %.3f (%.0fs)' % (ep, k, loss.item(), time.time() - t0), flush=True)
        acc, gacc = evaluate(20000)
        print('epoch %d loss %.3f test(20k) %.4f group %.4f  %.0fs' % (ep, tot / (k + 1), acc, gacc, time.time() - t0), flush=True)

    acc, gacc = evaluate()
    print('final test acc %.4f group acc %.4f' % (acc, gacc))
    if args.save:
        torch.save(model.state_dict(), args.save)
    export(model, args.out, {'test_acc': acc, 'test_group_acc': gacc, 'groups': GROUPS})


if __name__ == '__main__':
    main()
