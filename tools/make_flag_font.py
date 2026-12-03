# -*- coding: utf-8 -*-
"""ポータル用の「国旗だけの字」SmdFlags を作る（2026-12-04 05-13）。

Windows の絵文字の字には国旗の形が無く、🇵🇭 が「PH」の2文字で出る。そこで 8か国（JP PH SG MY BR VN TH TW）の国旗を
単純な図形で描いた色付きの字（TrueType + COLRv0/CPAL + GSUB の合字）を自分で作る。外の素材は使わない（図形はこの台本の座標）。
使い方: python make_flag_font.py  → 標準出力に base64（index.html の @font-face に入れる）。-o で .ttf も書く。
"""
import base64, math, struct, sys

UPM = 1000
X0, X1, Y0, Y1 = 40, 1160, -90, 650      # 国旗の枠（およそ3:2）
W, H = X1 - X0, Y1 - Y0
ADV_FLAG, ADV_LETTER = 1200, 640
CX, CY = (X0 + X1) // 2, (Y0 + Y1) // 2

# ---- 図形（TrueType の外側は時計回り） ----
def rect(x0, y0, x1, y1):
    return [(x0, y0), (x0, y1), (x1, y1), (x1, y0)]

def circle(cx, cy, r, n=24):
    return [(cx + r * math.sin(2 * math.pi * i / n), cy + r * math.cos(2 * math.pi * i / n)) for i in range(n)]

def star(cx, cy, r, points=5, inner=0.40):
    out = []
    for i in range(points * 2):
        a = math.pi * i / points
        rr = r if i % 2 == 0 else r * inner
        out.append((cx + rr * math.sin(a), cy + rr * math.cos(a)))
    return out

def stripes(colors, weights):
    total = sum(weights); y = Y1; out = []
    for c, w in zip(colors, weights):
        y2 = y - H * w / total
        out.append((c, [rect(X0, round(y2), X1, round(y))])); y = y2
    return out

# ---- 国旗（下の層から順に (色, [輪郭…])） ----
WHITE, EDGE = '#ffffff', '#b9bec6'
def flag_layers(cc):
    L = [(EDGE, [rect(X0 - 24, Y0 - 24, X1 + 24, Y1 + 24)])]
    if cc == 'JP':
        L += [(WHITE, [rect(X0, Y0, X1, Y1)]), ('#bc002d', [circle(CX, CY, H * 0.30)])]
    elif cc == 'PH':
        L += [('#0038a8', [rect(X0, CY, X1, Y1)]), ('#ce1126', [rect(X0, Y0, X1, CY)]),
              (WHITE, [[(X0, Y0), (X0, Y1), (X0 + W * 0.46, CY)]]), ('#fcd116', [circle(X0 + W * 0.16, CY, H * 0.11)])]
    elif cc == 'SG':
        red = '#ef3340'; y = Y0 + H * 0.74
        L += [(red, [rect(X0, CY, X1, Y1)]), (WHITE, [rect(X0, Y0, X1, CY)]),
              (WHITE, [circle(X0 + W * 0.20, y, H * 0.18)]), (red, [circle(X0 + W * 0.25, y, H * 0.17)]),
              (WHITE, [star(X0 + W * 0.31 + H * 0.12 * math.sin(2 * math.pi * i / 5), y + H * 0.12 * math.cos(2 * math.pi * i / 5), H * 0.055) for i in range(5)])]
    elif cc == 'MY':
        blue = '#010066'; yellow = '#ffcc00'; s = H / 14
        L += [(WHITE, [rect(X0, Y0, X1, Y1)]),
              ('#cc0001', [rect(X0, round(Y1 - s * (i + 1)), X1, round(Y1 - s * i)) for i in range(0, 14, 2)]),
              (blue, [rect(X0, round(Y1 - s * 8), X0 + W * 0.52, Y1)])]
        y = Y1 - s * 4
        L += [(yellow, [circle(X0 + W * 0.19, y, H * 0.21)]), (blue, [circle(X0 + W * 0.23, y, H * 0.18)]),
              (yellow, [star(X0 + W * 0.36, y, H * 0.17, 14, 0.5)])]
    elif cc == 'BR':
        L += [('#009b3a', [rect(X0, Y0, X1, Y1)]),
              ('#fedf00', [[(X0 + W * 0.08, CY), (CX, Y1 - H * 0.09), (X1 - W * 0.08, CY), (CX, Y0 + H * 0.09)]]),
              ('#002776', [circle(CX, CY, H * 0.22)])]
    elif cc == 'VN':
        L += [('#da251d', [rect(X0, Y0, X1, Y1)]), ('#ffff00', [star(CX, CY - H * 0.02, H * 0.34)])]
    elif cc == 'TH':
        L += stripes(['#a51931', '#f4f5f8', '#2d2a4a', '#f4f5f8', '#a51931'], [1, 1, 2, 1, 1])
    elif cc == 'TW':
        blue = '#000095'
        L += [('#fe0000', [rect(X0, Y0, X1, Y1)]), (blue, [rect(X0, CY, CX, Y1)])]
        x, y = X0 + W * 0.25, Y0 + H * 0.75
        L += [(WHITE, [star(x, y, H * 0.20, 12, 0.55)]), (blue, [circle(x, y, H * 0.095)]), (WHITE, [circle(x, y, H * 0.072)])]
    return L

# 合字にならない時（片方だけ・知らない組）に出す字：5×7 の点
PIX = {
    'B': ['11110', '10001', '10001', '11110', '10001', '10001', '11110'], 'G': ['01110', '10001', '10000', '10111', '10001', '10001', '01110'],
    'H': ['10001', '10001', '10001', '11111', '10001', '10001', '10001'], 'J': ['00111', '00010', '00010', '00010', '00010', '10010', '01100'],
    'M': ['10001', '11011', '10101', '10101', '10001', '10001', '10001'], 'N': ['10001', '11001', '10101', '10101', '10011', '10001', '10001'],
    'P': ['11110', '10001', '10001', '11110', '10000', '10000', '10000'], 'R': ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
    'S': ['01111', '10000', '10000', '01110', '00001', '00001', '11110'], 'T': ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
    'V': ['10001', '10001', '10001', '10001', '10001', '01010', '00100'], 'W': ['10001', '10001', '10001', '10101', '10101', '10101', '01010'],
    'Y': ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
    'A': ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
    'C': ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
    'D': ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
    'E': ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
    'F': ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
    'I': ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
    'K': ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
    'L': ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
    'O': ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
    'Q': ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
    'U': ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
    'X': ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
    'Z': ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
}
LETTERS = sorted(PIX)   # 地域の字は26字ぜんぶ（8か国以外の旗は2字のまま読める）
FLAGS = ['JP', 'PH', 'SG', 'MY', 'BR', 'VN', 'TH', 'TW']

def letter_contours(ch):
    c = 100; out = []
    for r, row in enumerate(PIX[ch]):
        for i, v in enumerate(row):
            if v == '1':
                x = 70 + i * c; y = 700 - (r + 1) * c
                out.append(rect(x, y, x + c, y + c))
    return out

# ---- グリフを並べる ----
glyphs = [([], ADV_LETTER)]                      # 0 = .notdef
gid_letter = {}
for ch in LETTERS:
    gid_letter[ch] = len(glyphs); glyphs.append((letter_contours(ch), ADV_LETTER))
gid_flag = {}
for cc in FLAGS:
    gid_flag[cc] = len(glyphs); glyphs.append(([rect(X0 - 24, Y0 - 24, X1 + 24, Y1 + 24)], ADV_FLAG))
palette = []
def pal(c):
    if c not in palette:
        palette.append(c)
    return palette.index(c)
colr = {}
for cc in FLAGS:
    layers = []
    for color, contours in flag_layers(cc):
        gid = len(glyphs); glyphs.append((contours, ADV_FLAG)); layers.append((gid, pal(color)))
    colr[gid_flag[cc]] = layers

def glyph_bytes(contours):
    if not contours:
        return b''
    pts = [(int(round(x)), int(round(y))) for c in contours for x, y in c]
    ends = []; n = -1
    for c in contours:
        n += len(c); ends.append(n)
    xs = [p[0] for p in pts]; ys = [p[1] for p in pts]
    b = struct.pack('>hhhhh', len(contours), min(xs), min(ys), max(xs), max(ys))
    b += b''.join(struct.pack('>H', e) for e in ends) + struct.pack('>H', 0)
    b += bytes([1] * len(pts))                    # 全部 on-curve・座標は int16 の差分
    px = 0
    for x, _ in pts:
        b += struct.pack('>h', x - px); px = x
    py = 0
    for _, y in pts:
        b += struct.pack('>h', y - py); py = y
    if len(b) % 2:
        b += b'\0'
    return b

glyf = b''; loca = [0]; hmtx = b''; bbox = [0, 0, 0, 0]; maxp_pts = 0; maxp_ctr = 0
for contours, adv in glyphs:
    gb = glyph_bytes(contours); glyf += gb; loca.append(len(glyf))
    lsb = 0
    if contours:
        xs = [x for c in contours for x, _ in c]; ys = [y for c in contours for _, y in c]
        lsb = int(round(min(xs)))
        bbox = [min(bbox[0], lsb), min(bbox[1], int(round(min(ys)))), max(bbox[2], int(round(max(xs)))), max(bbox[3], int(round(max(ys))))]
        maxp_pts = max(maxp_pts, sum(len(c) for c in contours)); maxp_ctr = max(maxp_ctr, len(contours))
    hmtx += struct.pack('>Hh', adv, lsb)
nG = len(glyphs)
loca_b = b''.join(struct.pack('>I', o) for o in loca)

# ---- cmap（format 12：地域の字／format 4 は終わりの区切りだけ） ----
cps = sorted((0x1F1E6 + ord(ch) - ord('A'), gid_letter[ch]) for ch in LETTERS)
fmt4 = struct.pack('>HHHHHHH', 4, 24, 0, 2, 2, 0, 0) + struct.pack('>HHHhH', 0xFFFF, 0, 0xFFFF, 1, 0)
groups = b''.join(struct.pack('>III', cp, cp, g) for cp, g in cps)
fmt12 = struct.pack('>HHIII', 12, 0, 16 + len(groups), 0, len(cps)) + groups
off4 = 4 + 8 * 2
cmap = struct.pack('>HH', 0, 2) + struct.pack('>HHI', 3, 1, off4) + struct.pack('>HHI', 3, 10, off4 + len(fmt4)) + fmt4 + fmt12

# ---- GSUB：2つの地域の字 → 国旗（ccmp） ----
def coverage(gids):
    return struct.pack('>HH', 1, len(gids)) + b''.join(struct.pack('>H', g) for g in gids)
firsts = {}
for cc in FLAGS:
    firsts.setdefault(gid_letter[cc[0]], []).append((gid_letter[cc[1]], gid_flag[cc]))
keys = sorted(firsts)
sets = []
for k in keys:
    ligs = [struct.pack('>HHH', flag, 2, second) for second, flag in firsts[k]]
    head = 2 + 2 * len(ligs); offs = []; p = head
    for l in ligs:
        offs.append(p); p += len(l)
    sets.append(struct.pack('>H', len(ligs)) + b''.join(struct.pack('>H', o) for o in offs) + b''.join(ligs))
sub_head = 6 + 2 * len(keys); set_offs = []; p = sub_head
for s in sets:
    set_offs.append(p); p += len(s)
cov = coverage(keys)
subtable = struct.pack('>HHH', 1, p, len(keys)) + b''.join(struct.pack('>H', o) for o in set_offs) + b''.join(sets) + cov
lookup = struct.pack('>HHHH', 4, 0, 1, 8) + subtable
lookup_list = struct.pack('>HH', 1, 4) + lookup
feature = struct.pack('>HHH', 0, 1, 0)
feature_list = struct.pack('>H', 1) + b'ccmp' + struct.pack('>H', 8) + feature
langsys = struct.pack('>HHHH', 0, 0xFFFF, 1, 0)
script = struct.pack('>HH', 4, 0) + langsys
script_list = struct.pack('>H', 1) + b'DFLT' + struct.pack('>H', 8) + script
s_off = 10; f_off = s_off + len(script_list); l_off = f_off + len(feature_list)
gsub = struct.pack('>HHHHH', 1, 0, s_off, f_off, l_off) + script_list + feature_list + lookup_list

# ---- COLR v0 / CPAL v0 ----
base = sorted(colr); recs = b''; layers_b = b''; idx = 0
for g in base:
    recs += struct.pack('>HHH', g, idx, len(colr[g]))
    for gid, p_ in colr[g]:
        layers_b += struct.pack('>HH', gid, p_)
    idx += len(colr[g])
colr_b = struct.pack('>HHIIH', 0, len(base), 14, 14 + len(recs), idx) + recs + layers_b
def bgra(c):
    return bytes([int(c[5:7], 16), int(c[3:5], 16), int(c[1:3], 16), 255])
cpal = struct.pack('>HHHHIH', 0, len(palette), 1, len(palette), 14, 0) + b''.join(bgra(c) for c in palette)

# ---- そのほかの表 ----
head = struct.pack('>IIIIHHqqhhhhHHhhh', 0x00010000, 0x00010000, 0, 0x5F0F3CF5, 0x000B, UPM, 0, 0, bbox[0], bbox[1], bbox[2], bbox[3], 0, 8, 2, 1, 0)
hhea = struct.pack('>IhhhHhhhhhhhhhhhH', 0x00010000, 900, -200, 0, ADV_FLAG, 0, 0, bbox[2], 1, 0, 0, 0, 0, 0, 0, 0, nG)
maxp = struct.pack('>IHHHHHHHHHHHHHH', 0x00010000, nG, maxp_pts, maxp_ctr, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0)
os2 = struct.pack('>HhHHHhhhhhhhhhhh10sIIII4sHHHhhhHHIIhhHHH',
                  4, 800, 400, 5, 0, 650, 600, 0, 75, 650, 600, 0, 350, 50, 250, 0, b'\0' * 10,
                  0, 0x02000000, 0, 0, b'SMD ', 0x40, 0xFFFF, 0xFFFF, 900, -200, 0, 900, 200,
                  0, 0, 500, 700, 0, 32, 2)
names = [(1, 'SmdFlags'), (2, 'Regular'), (4, 'SmdFlags'), (6, 'SmdFlags-Regular')]
strs = b''; nrec = b''
for nid, s in names:
    e = s.encode('utf-16-be'); nrec += struct.pack('>HHHHHH', 3, 1, 0x409, nid, len(e), len(strs)); strs += e
name = struct.pack('>HHH', 0, len(names), 6 + len(nrec)) + nrec + strs
post = struct.pack('>IIhhIIIII', 0x00030000, 0, -100, 50, 0, 0, 0, 0, 0)

tables = {b'COLR': colr_b, b'CPAL': cpal, b'GSUB': gsub, b'OS/2': os2, b'cmap': cmap, b'glyf': glyf, b'head': head,
          b'hhea': hhea, b'hmtx': hmtx, b'loca': loca_b, b'maxp': maxp, b'name': name, b'post': post}

def checksum(b):
    b = b + b'\0' * (-len(b) % 4)
    return sum(struct.unpack('>%dI' % (len(b) // 4), b)) & 0xFFFFFFFF

head = head[:50] + struct.pack('>h', 1) + head[52:]          # indexToLocFormat = long
tables[b'head'] = head
n = len(tables); es = int(math.log2(n)); sr = (2 ** es) * 16
off = 12 + 16 * n; directory = b''; body = b''
for tag in sorted(tables):
    t = tables[tag]
    directory += struct.pack('>4sIII', tag, checksum(t), off + len(body), len(t))
    body += t + b'\0' * (-len(t) % 4)
font = struct.pack('>IHHHH', 0x00010000, n, sr, es, n * 16 - sr) + directory + body
adj = (0xB1B0AFBA - checksum(font)) & 0xFFFFFFFF
hoff = struct.unpack('>I', directory[sorted(tables).index(b'head') * 16 + 8:sorted(tables).index(b'head') * 16 + 12])[0]
font = font[:hoff + 8] + struct.pack('>I', adj) + font[hoff + 12:]

if len(sys.argv) > 2 and sys.argv[1] == '-o':
    open(sys.argv[2], 'wb').write(font)
    sys.stderr.write('bytes=%d glyphs=%d colors=%d\n' % (len(font), nG, len(palette)))
sys.stdout.write(base64.b64encode(font).decode('ascii'))
