#!/usr/bin/env python3
"""
class-karaoke.py - 實體課新卡的目的達拼音（karaoke 欄）產生器。

查找順序：
  1. 整句查庫：data.json 裡一字不差的泰文，用最常見的寫法
  2. 最長連續詞組查庫：newmm 斷詞後，從左邊找最長一串剛好是某張既有卡的泰文
  3. 詞級查庫：從既有卡逐詞對齊出來的寫法（音節數對得上的卡才拿來對齊）
  4. 拆兩個已知詞：newmm 把兩個查得到的詞黏在一起時（如 จ่ายตลาด）
  5. 最後才用 docs/pinyin-conversion 的規則引擎逐詞推算
另外處理 ม.／ป.（縮寫）、阿拉伯數字 1／4、少數外來語，以及 ๆ（重複前一音節）。

用法（在 repo 根目錄）：
  uv run --with pythainlp --with python-crfsuite python3 scripts/class-karaoke.py in.txt out.tsv
    in.txt 每行一個泰文；out.tsv：泰文 \t 拼音 \t 來源（sentence/word/special/engine）
    拼音空白的列是引擎也推不出來，要人工補。
  uv run --with pythainlp --with python-crfsuite python3 scripts/class-karaoke.py --control
    控制組：從既有課隨機抽 80 張，把那張卡自己從庫裡拿掉再推算，跟 Sheet 上的寫法比對。
"""
import collections
import json
import random
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'docs' / 'pinyin-conversion'))
from pythainlp.tokenize import subword_tokenize, word_tokenize  # noqa: E402
from run_resolve import resolve_word  # noqa: E402

data = json.load(open(ROOT / 'data.json'))
THAI = re.compile(r'[ก-๙]')

sent = collections.defaultdict(collections.Counter)
word = collections.defaultdict(collections.Counter)
card = collections.defaultdict(collections.Counter)


def syls(tok):
    return [s.strip() for s in subword_tokenize(tok, engine='dict') if s.strip()]


for les in data['lessons']:
    for c in les['cards']:
        t, k = c['thai'].strip(), c['karaoke'].strip()
        if not t or not k:
            continue
        sent[t][k] += 1
        if re.fullmatch(r'[ก-๙]+', t):
            card[t][k] += 1
        # 只用純泰文（含空白）的卡做詞對齊
        if not re.fullmatch(r'[ก-๙ ]+', t) or 'ๆ' in t:
            continue
        ks = k.split()
        ws = [w for w in word_tokenize(t.replace(' ', ''), engine='newmm') if w.strip()]
        sl = [syls(w) for w in ws]
        if sum(map(len, sl)) != len(ks):
            continue
        i = 0
        for w, s in zip(ws, sl):
            word[w][' '.join(ks[i:i + len(s)])] += 1
            i += len(s)


SPECIAL = {'ม.': 'mɔ̄', 'ป.': 'bɔ̄', '1': 'nɯngˇ', '4': 'sīˇ',
           'แคชเชียร์': 'kɛ̄tˋ chīa', 'อโศก': 'aˇ sōkˇ'}
SPECIAL_RE = re.compile('|'.join(re.escape(k) for k in sorted(SPECIAL, key=len, reverse=True)))


def kar(t):
    t = t.strip()
    if t in sent:
        return sent[t].most_common(1)[0][0], 'sentence'
    parts, src = [], 'word'
    for chunk in re.split('(' + SPECIAL_RE.pattern + ')', t):
        if not chunk:
            continue
        if chunk in SPECIAL:
            parts.append(SPECIAL[chunk]); src = 'special'
            continue
        k, s = kar_plain(chunk)
        if k is None:
            return None, s
        parts.append(k)
        if s == 'engine' and src == 'word':
            src = 'engine'
    return re.sub(r' {2,}', ' ', ' '.join(p for p in parts if p)).strip(), src


def lookup(w):
    for d in (card, word):
        if w in d:
            return d[w].most_common(1)[0][0]
    return None


def split_known(w):
    for k in range(len(w) - 1, 0, -1):
        a, b = lookup(w[:k]), lookup(w[k:])
        if a and b and len(w[:k]) > 1 and len(w[k:]) > 1:
            return a + ' ' + b
    return None


def kar_plain(t):
    parts, src = [], 'word'
    for chunk in re.findall(r'[ก-๙]+|[^ก-๙]+', t):
        if not THAI.search(chunk):
            parts.append(chunk.strip())
            continue
        toks = [w for w in word_tokenize(chunk, engine='newmm') if w.strip()]
        i = 0
        while i < len(toks):
            w = toks[i]
            if w == 'ๆ':
                parts.append(parts[-1].split()[-1]); i += 1
                continue
            hit = None
            for j in range(len(toks), i, -1):
                cand = ''.join(toks[i:j])
                if cand in card and 'ๆ' not in cand:
                    hit = (j, card[cand].most_common(1)[0][0]); break
            if hit:
                parts.append(hit[1]); i = hit[0]
                continue
            i += 1
            sp = split_known(w)
            if w in word:
                parts.append(word[w].most_common(1)[0][0])
            elif sp:
                parts.append(sp)
            else:
                r, _, err = resolve_word(w)
                if r is None:
                    return None, 'FAIL:' + (err or w)
                parts.append(r)
                src = 'engine'
    return ' '.join(p for p in parts if p), src


def control():
    random.seed(7)
    ok = bad = 0
    for title in ['中 1-5', '中 2-3']:
        cards = [c for les in data['lessons'] if les['title'] == title
                 for c in les['cards'] if c['karaoke'].strip()]
        for c in random.sample(cards, 40):
            t = c['thai'].strip()
            saved = sent.pop(t, None), card.pop(t, None)
            k, s = kar(t)
            if saved[0] is not None:
                sent[t] = saved[0]
            if saved[1] is not None:
                card[t] = saved[1]
            if k == c['karaoke'].strip():
                ok += 1
            else:
                bad += 1
                print(title, t, '| sheet:', c['karaoke'], '| mine:', k, s)
    print('ok', ok, 'bad', bad)


if __name__ == '__main__':
    if sys.argv[1:] == ['--control']:
        control()
        sys.exit()
    with open(sys.argv[2], 'w') as out:
        for line in open(sys.argv[1]):
            t = line.rstrip('\n')
            if t:
                k, s = kar(t)
                out.write(f'{t}\t{k or ""}\t{s}\n')
