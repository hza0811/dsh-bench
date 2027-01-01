#!/usr/bin/env python3
"""Offline byte-cipher solver for UTF-8 Chinese cipher tasks (mod 256).

Usage:
    python solver.py <base64-file-or-base64-string>

Covers, in fast-to-slow order:
  * Affine mod 256 (all 32768 keys)
  * Rail Fence (all rail counts)
  * Columnar transposition (all widths 2..8, all permutations, ragged rows)
  * Vigenere mod 256 with key length multiple of 3 (common-Chinese voting)

The script is deterministic and normally finishes in a few seconds.  It prints
the best plaintext for every attack; the agent should read the readable Chinese
plaintext and answer the question from it.
"""
import sys, base64, itertools, collections, time

COMMON = "的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经十三之进着等部度家电力里如水化高自二理起小物现实加量都两体制机当使点从业本去把性好应开它合还因由其些然前外天政四日那社义事平形相全表间样与关各重新线内数正心反你明看原又么利比或但质气第向道命此变条只没结解问意建月公无系军很情者最立代想已通并提直题党程展五果料象员革位入常文总次品式活设及管特件长求老头基资边流路级少图山统接知较将组见计别她手角期根论运农指几九区强放决西被干做必战先回则任取据处队南给色光门即保治北造百规热领七海口东导器压世金增争济阶油思术极交受联什认六共权收证改清己美再采转更单风切打白教速花带安场身车例真务具万每目至达走积示议声报斗完类八离华名确才科张信马节话米整空元况今集温传土许步群广石记需段研界拉林律叫且究观越织装影算低持音众书布复容儿须际商非验连断深难近矿千周委素技备半办青省列习响约支般史感劳便团往酸历市克何除消构府称太准精值号率族维划选标写存候毛亲快效斯院查江型眼王按格养易置派层片始却专状育厂京识适属圆包火住调满县局照参红细引听该铁价严，。！？：；、“”（）《》"
COMMON_SET = set(COMMON)
C_ENC = [ch.encode('utf-8') for ch in COMMON if len(ch.encode('utf-8')) == 3]


def score_bytes(b):
    """Semantic score of a candidate plaintext (strict UTF-8; invalid -> very low)."""
    if not b:
        return -10**9, ''
    try:
        t = b.decode('utf-8')
    except Exception:
        return -10**9, ''
    s = 0
    for ch in t:
        if ch in COMMON_SET:
            s += 5
        elif '\u4e00' <= ch <= '\u9fff':
            s -= 2
        elif ch in '\n\r\t':
            s += 0
        elif 32 <= ord(ch) < 127:
            s += 1
        else:
            s -= 3
    return s, t


def strip_pkcs7(b):
    if 1 <= b[-1] <= 16 and b[-b[-1]:] == bytes([b[-1]]) * b[-1]:
        return b[:-b[-1]]
    return b


def report(title, cands):
    """cands: list of (score, plaintext_bytes, detail). Print top unique candidates."""
    cands.sort(key=lambda z: -z[0])
    seen = set()
    print('\n== %s ==' % title)
    shown = 0
    for sc, p, detail in cands:
        if p in seen:
            continue
        seen.add(p)
        try:
            t = p.decode('utf-8', 'replace')
        except Exception:
            t = repr(p[:80])
        print('score=%s %s :: %s' % (sc, detail, t[:220].replace('\n', ' ')))
        shown += 1
        if shown >= 3:
            break
    if not shown:
        print('(no valid candidate)')


def solve_affine(c):
    out = []
    for a in range(1, 256, 2):
        inv = pow(a, -1, 256)
        # p = inv*(c-b) = inv*c - inv*b
        for b in range(256):
            p = bytes(((inv * (x - b)) & 255) for x in c)
            p2 = strip_pkcs7(p)
            sc, _ = score_bytes(p2)
            if sc > 0:
                out.append((sc, p2, 'a=%d b=%d' % (a, b)))
                if len(out) > 60:
                    out = sorted(out, key=lambda z: -z[0])[:30]
    report('Affine', out)


def rail_decrypt(c, rails):
    n = len(c)
    if rails < 2 or rails > n:
        return None
    pattern = []
    r, d = 0, 1
    for _ in range(n):
        pattern.append(r)
        r += d
        if r == rails - 1 or r == 0:
            d = -d
    out = bytearray(n)
    pos = 0
    for row in range(rails):
        for i, x in enumerate(pattern):
            if x == row:
                out[i] = c[pos]
                pos += 1
    return bytes(out)


def solve_rail(c):
    out = []
    for r in range(2, min(len(c), 200) + 1):
        p = strip_pkcs7(rail_decrypt(c, r))
        sc, _ = score_bytes(p)
        if sc > 0:
            out.append((sc, p, 'rails=%d' % r))
    report('Rail Fence', out)


def solve_columnar(c):
    """All column widths 2..8, all column read orders, ragged final row."""
    n = len(c)
    out = []
    for w in range(2, min(8, n) + 1):
        base, rem = divmod(n, w)
        best_w = []
        # perm[k] = plaintext column index of ciphertext segment k
        for perm in itertools.permutations(range(w)):
            lengths = [base + (1 if j < rem else 0) for j in perm]
            # quick consistency
            if sum(lengths) != n:
                continue
            plain = bytearray(n)
            pos = 0
            ok = True
            for k, j in enumerate(perm):
                L = lengths[k]
                seg = c[pos:pos + L]
                pos += L
                # column j occupies plaintext positions j, j+w, ...
                plain[j::w] = seg
            p = strip_pkcs7(bytes(plain))
            sc, _ = score_bytes(p)
            if sc > 0:
                best_w.append((sc, p, 'width=%d perm=%s' % (w, perm)))
                if len(best_w) > 40:
                    best_w = sorted(best_w, key=lambda z: -z[0])[:20]
        if best_w:
            best_w.sort(key=lambda z: -z[0])
            print('  columnar width %d best score %s' % (w, best_w[0][0]))
            out += best_w[:3]
    report('Columnar', out)


def vig_solve_L(c, L):
    if L % 3:
        return None
    n = len(c)
    if n % 3:
        return None
    M = L // 3
    blocks = [c[i:i + 3] for i in range(0, n, 3)]
    key = [0] * L
    out = bytearray(n)
    total = 0
    for m in range(M):
        cls = [blocks[i] for i in range(m, len(blocks), M)]
        if not cls:
            continue
        cnt = collections.Counter(cls)
        cands = set()
        for Cblk, _ in cnt.most_common(4):
            for P in C_ENC:
                cands.add(((Cblk[0] - P[0]) & 255,
                           (Cblk[1] - P[1]) & 255,
                           (Cblk[2] - P[2]) & 255))
        best = (-10**9, None)
        for k in cands:
            s = 0
            for Cblk in cls:
                p = bytes(((Cblk[j] - k[j]) & 255) for j in range(3))
                # score one char
                try:
                    chs = p.decode('utf-8')
                except Exception:
                    s -= 8
                    continue
                for ch in chs:
                    if ch in COMMON_SET:
                        s += 5
                    elif '\u4e00' <= ch <= '\u9fff':
                        s -= 2
                    elif 32 <= ord(ch) < 127:
                        s += 1
                    else:
                        s -= 3
            if s > best[0]:
                best = (s, k)
        if best[1] is None:
            best = (0, (0, 0, 0))
        k = best[1]
        key[3 * m:3 * m + 3] = k
        total += best[0]
        for i in range(m, len(blocks), M):
            out[i * 3:i * 3 + 3] = bytes(((c[i * 3 + j] - k[j]) & 255) for j in range(3))
    b = strip_pkcs7(bytes(out))
    sc, txt = score_bytes(b)
    return total, sc, key, b, txt


def solve_vigenere(c):
    out = []
    for L in range(3, min(48, len(c)) + 1, 3):
        r = vig_solve_L(c, L)
        if not r:
            continue
        total, sc, key, b, txt = r
        if txt:
            out.append((sc, b, 'L=%d key=%s' % (L, bytes(key).hex())))
    report('Vigenere (key length multiple of 3)', out)


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return
    arg = sys.argv[1]
    if arg.lower().endswith(('.b64', '.txt')) and len(arg) < 500:
        data = ''.join(open(arg, encoding='utf-8').read().split())
    else:
        data = ''.join(arg.split())
    c = base64.b64decode(data)
    print('ciphertext bytes:', len(c))
    t0 = time.time()
    solve_affine(c)
    solve_rail(c)
    solve_vigenere(c)
    solve_columnar(c)
    print('\nfinished in %.2fs' % (time.time() - t0))


if __name__ == '__main__':
    main()