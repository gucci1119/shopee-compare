#!/bin/bash
# push前の構文チェック。index.html と全 .gs をまとめて検査する。
# ★2026-08-19 全面改訂。以前は「最初に見つかった </script> まで」を切り出して検査しており、
#   JS文字列の中に </script> が現れると**そこから先を検査していなかった**。
#   実際 COMP_RATE の二重宣言（同じ関数スコープで const を2回）を見逃し、
#   デプロイ後にポータル全体が起動不能になった。→ 最後の </script> までを丸ごと検査する。
set -u
cd "$(dirname "$0")"
NG=0
python3 - << 'PY'
import io, re, subprocess, sys, glob, os
def check(name, code):
    # ★2026-08-23 全面改訂（2回目）。以前は initWithContentsOfFile（エンコーディング指定なし）で読んでおり、
    #   **3.4MB・日本語混じりの index.html では nil が返る**。すると new Function(undefined) が成功して
    #   **常に OK になっていた**＝index.html は一度も検査されていなかった。
    #   （実測：括弧不一致を仕込んでも OK と出た）
    #   → UTF-8 を明示して読み、**読めなかったら NG にする**。黙って通さない。
    p='/tmp/_chk_%s.js' % re.sub(r'\W','_',name)
    io.open(p,'w',encoding='utf-8').write(code)
    js = ('var e=$(); var a=$.NSString.stringWithContentsOfFileEncodingError("%s", 4, e);'
          ' var s=ObjC.unwrap(a);'
          ' if (s === undefined || s === null) { "NG ファイルを読めませんでした（検査していません）" }'
          ' else if (s.length < 10) { "NG 中身が空です（検査していません）" }'
          ' else { try { new Function(s); "OK" } catch (er) { "NG " + er } }') % p
    r=subprocess.run(['osascript','-l','JavaScript','-e',js],capture_output=True,text=True)
    out=(r.stdout or r.stderr).strip()
    if not out: out='NG 検査そのものが失敗しました'
    print('%-28s %s' % (name, out))
    return out.startswith('OK')
ok=True
s=io.open('index.html',encoding='utf-8').read()
i=s.find('<script>\n')                       # ★2026-12-04 05：先頭に1行だけの台本（国旗の字）が入ったので、改行で始まる本体を見る
if i>=0:
    j=s.rfind('</script>')                      # ★最後の閉じタグまで（途中で切らない）
    body=s[s.find('>',i)+1:j]
    ok &= check('index.html(js)', body)
    # 同じ名前を const で2回宣言していないか（スコープ違いは許すので、行頭インデントが同じものだけ見る）
    # ★インデントだけで見ると、**別の関数の中の同名**まで拾って毎回警告が出る（CCS/CAP）。
    #   毎回出る警告は読まれなくなり、本物の二重宣言を見逃す。**同じ関数の中**の時だけ言う。
    lines=body.split('\n')
    fn=[]; cur='(top)'
    for ln in lines:
        m2=re.match(r'^  (?:async\s+)?function\s+([A-Za-z0-9_$]+)', ln)
        if m2: cur=m2.group(1)
        fn.append(cur)
    d={}
    off=0; idx=[]
    for ln in lines:
        idx.append(off); off+=len(ln)+1
    import bisect
    for m in re.finditer(r'^(\s*)const\s+([A-Z][A-Z0-9_]{2,})\s*=', body, re.M):
        li=bisect.bisect_right(idx, m.start())-1
        d.setdefault(m.group(2), []).append((m.group(1), fn[li]))
    dupe=[k for k,v in d.items() if len(v)>1 and len(v)!=len(set(v))]
    if dupe:
        print('⚠ 同名の const が同じ深さで複数あります（二重宣言の疑い）: ' + ', '.join(dupe))
# ★秘密の直書きを止める。**このリポジトリは公開**なので、キーを書くとそのまま世に出る。
#   2026-08-10〜08-24 の14日間、Supabaseの service_role キーが inventory-stocktake-apply.gs に
#   直書きのまま公開されていた（本人の判断で再発行はしないが、これ以上増やさない）。
import base64
warn = []
def secret_scan():
    ng = []
    for f in sorted(glob.glob('*.gs') + glob.glob('*.user.js') + glob.glob('*.html')):
        t = io.open(f, encoding='utf-8', errors='ignore').read()
        for m in set(re.findall(r'eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}', t)):
            try:
                pl = m.split('.')[1]; pl += '=' * (-len(pl) % 4)
                role = json.loads(base64.urlsafe_b64decode(pl)).get('role', '?')
            except Exception:
                role = '?'
            ng.append((f, 'Supabaseキー(role=%s)' % role))
        for _ in set(re.findall(r'AKfycb[A-Za-z0-9_-]{30,}', t)):
            warn.append((f, 'GASのexec URL'))
    return ng
import json
_ng = secret_scan()
if _ng:
    print('')
    print('🔴 鍵がコードに直書きされています（このリポジトリは公開です）＝push しないこと')
    for f, k in _ng:
        print('   %-34s %s' % (f, k))
    print('   → スクリプト プロパティ／設定画面へ移す。**鍵はデータベース全体を触れるので必ず止める**')
    ok = False
if warn:
    print('')
    print('⚠ 公開したくないURLが直書きされています（鍵ではないので止めはしません）')
    for f, k in sorted(set(warn)):
        print('   %-34s %s' % (f, k))
    print('   → 書き込みはトークンで守られているが、URLを知られると勝手に叩かれて枠を食う')

# ★同じタグに style が2つあると、ブラウザは【先頭だけ】を使い、あとの指定を丸ごと捨てる。
#   2026-08-28：display:none を足すのに style を並べて書いてしまい、ボタンの見た目が壊れた。
import re as _re
# ★三項演算子で「どちらか一方だけ出る」書き方は誤検知なので除く（2026-08-30）
#   例: <tr${A ? ' style="..."' : (B ? ' style="..."' : '')} ...>
_html = io.open('index.html', encoding='utf-8').read()
_dup = [m for m in _re.findall(r'<[a-zA-Z][^>]*?\sstyle="[^"]*"[^>]*?\sstyle="', _html) if ' ? ' not in m]
if _dup:
    print('')
    print('⛔ 同じタグに style が2つあります（%d件）。先頭だけが効いて、あとの指定は捨てられます' % len(_dup))
    print('   → 既存の style の【中】に足す。属性を並べて書かない')
    ok = False

# ★同じ行が2回続いていないか（貼り替えスクリプトを2回走らせると起きる）。
#   2026-08-30：shopee-series-research.gs で `var learned = ...` が二重に入っていた。
#   varは再宣言できてしまうので構文チェックでは見つからない。
for _f in sorted(glob.glob('*.gs')) + ['index.html']:
    _ls = io.open(_f, encoding='utf-8').read().split('\n')
    _hit = []
    for _i in range(len(_ls) - 1):
        _t = _ls[_i].strip()
        if len(_t) < 25 or _t.startswith('//') or _t.startswith('*'):
            continue
        if _t == _ls[_i + 1].strip() and ('var ' in _t or 'const ' in _t or 'let ' in _t):
            _hit.append((_i + 1, _t[:60]))
    if _hit:
        print('')
        print('⛔ %s: 同じ宣言の行が2回続いています（貼り替えの二重適用の疑い）' % _f)
        for _n, _t in _hit[:5]:
            print('   %d行目  %s' % (_n, _t))
        ok = False

# ★HTMLを返す関数を esc() に通すと、タグがそのまま文字で画面に出る。
#   2026-08-30：重複警告のリンクが `<a class="lst-dupgo" ...>` と生で表示された。
_src = io.open('index.html', encoding='utf-8').read()
_bad2 = _re.findall(r'esc\(\s*(?:rich|html)\w*\s*\)', _src)
if _bad2:
    print('')
    print('⛔ HTMLを組み立てた変数を esc() に通しています（%d件）。タグが文字で表示されます' % len(_bad2))
    ok = False

# ★2026-08-30に実際にやらかした型を機械で止める。
_h = io.open('index.html', encoding='utf-8').read()

# ① JSONP(<script src>)に日本語をURLで載せる … 1文字9バイトで簡単に上限(8〜10KB)を超え【黙って失敗】する
if 'createElement(\'script\')' in _h or "createElement('script')" in _h:
    _js = _re.findall(r"\.src\s*=\s*([^;]{0,400});", _h)
    _risky = [x for x in _js if 'encodeURIComponent' in x and 'length >' not in _h[:0] ]
    _guard = 'src.length >' in _h or 'el.src.length' in _h
    if _risky and not _guard:
        print('')
        print('⛔ JSONPのURLに変数を載せているのに、長さの検査がありません（%d箇所）' % len(_risky))
        print('   → 日本語はURLエンコードで1文字9バイト。上限を超えると【黙って失敗】します（2026-08-30に65件が全滅）')
        ok = False

# ② productIds に項目を足したのに saveProductIds の「残す判定」に入れ忘れ
#    （2026-08-16に own/f、2026-08-30に noJan で同じ事故）
_m = _re.search(r'const has = m => !!\(m && \((.{0,400}?)\)\);', _h, _re.S)
if _m:
    _keep = _m.group(1)
    for _fld in ['jan', 'mpn', 'cond', 'own', 'noJan']:
        if _fld not in _keep:
            print('')
            print('⛔ saveProductIds の「残す判定」に %s が入っていません。保存の瞬間に捨てられます' % _fld)
            ok = False

# ③ 重複の判定で【状態(cond)】を見ていない（箱あり/箱なしは同じJANで正しい）
#    Codexの指摘・2026-08-30。pidDupMap は JAN＋状態で束ねているのに、掃除側だけ落としていた
if 'jan || \'\').trim(); if (!j) return;' in _h and 'cond' not in _h[_h.find('const bycat = new Map()'):_h.find('const bycat = new Map()') + 700]:
    print('')
    print('⛔ 重複の掃除が【状態(cond)】を見ていません。箱あり/箱なしの正しいJANを消します')
    ok = False

# ④ 1000行で黙って切れる読み（過去3回＋2026-09-20 に7か所）。PostgREST は limit=5000 と書いても1000行しか返さない。
#    ページ送りしない読み（sbSelect_ / sbGet( ）に 1001 以上の limit を書いていたら止める。全件は sbSelectAll_ / sbGetAll を使う
import re as _re
for _f in ['index.html'] + sorted(glob.glob('*.gs')):
    _t = io.open(_f, encoding='utf-8').read()
    for _i, _l in enumerate(_t.split('\n'), 1):
        if _l.lstrip().startswith('//') or _l.lstrip().startswith('*'): continue
        for _m in _re.finditer(r"\b(sbSelect_|sbGet)\(([^;]{0,400}?)limit=(\d{4,})", _l):
            if int(_m.group(3)) > 1000 and 'offset=' not in _l:
                print('')
                print('⛔ %s:%d  %s に limit=%s ＝1000行で黙って切れます。sbSelectAll_ / sbGetAll を使ってください' % (_f, _i, _m.group(1), _m.group(3)))
                ok = False

# ⑤ 属性名の食い違い（2026-09-19：ボタンは data-p・処理は dataset.sp を読んでいて、出品一覧の期間ボタンが効いていなかった）
#    dataset.xxx を読んでいるのに、data-xxx を書いている所がどこにも無ければ止める
_reads = set(_re.findall(r'\.dataset\.([A-Za-z0-9_]+)', _h))
_sb_button_attributes = set(_re.findall(r"""\bsb\(\s*['"][\w-]+['"]\s*,\s*'(data-[a-z0-9-]+)'\s*,""", _h))
def _kebab(c): return _re.sub(r'([A-Z])', lambda m: '-' + m.group(1).lower(), c)
_allow = {'noZoom'}
for _r in sorted(_reads - _allow):
    _k = 'data-' + _kebab(_r)
    if (_k + '=' not in _h) and (_k + '"' not in _h) and ('dataset.' + _r + ' =' not in _h) and ('dataset.' + _r + '=' not in _h) and ("setAttribute('" + _k not in _h) and (_k not in _sb_button_attributes):
        print('')
        print('⛔ dataset.%s を読んでいますが、%s を書いている所がありません（属性名の食い違い）' % (_r, _k))
        ok = False

for f in sorted(glob.glob('*.gs')):
    ok &= check(f, io.open(f,encoding='utf-8').read())
sys.exit(0 if ok else 1)
PY
[ $? -ne 0 ] && NG=1

# ⑥ I18N_PAT（正規表現の対）に文字列の対が混ざっていないか（2026-09-23：4件混ざって英語表示のたびに re.test で落ちていた）
echo "===== I18N_PAT の型 ====="
BADPAT=$(awk '/const I18N_PAT = \[/{f=1;next} f&&/^\s*\];/{f=0} f&&/^\s*\[\x27/{print NR": "substr($0,1,80)}' index.html)
if [ -n "$BADPAT" ]; then echo "NG  I18N_PAT に正規表現でない対がある（[/^…$/, …] の形にする）"; echo "$BADPAT"; NG=1; else echo "OK  I18N_PAT はすべて正規表現の対"; fi

# ⑦ 再発よけ（2026-09-25 Chrome落ち後の巻き返しで見つけた型・[[audit-by-failure-type]]）
echo "===== 再発よけ（2026-09-25） ====="
G=shopee-openapi-sync.gs
# 7-1 題名を slice(0,120) で切る入口を作らない（台湾は60字＝ error_title_len_no_pass）。shopNameFit_ を通す
B1=$(grep -nE "item_name: String\([^;]*slice\(0, 120\)|payload\.item_name = String\([^;]*slice\(0, 120\)" $G)
if [ -n "$B1" ]; then echo "NG  題名を120字固定で切っている（店の上限に合わせる shopNameFit_ を使う）"; echo "$B1"; NG=1; else echo "OK  題名は全部 shopNameFit_ 経由"; fi
# 7-2 GAS を変えたら SRC_VER を上げる（3台の版ズレ検知の印。上げ忘れるとポータルが「そろっている」と誤認する）
# ★2026-12-04 05：index.html を変えたら版の印（APP_BUILD）も上げる。11/26〜12/4 の14回で印が同じまま＝開いている窓が自分を古いと気づけず、直しが届かなかった
if git rev-parse --verify --quiet origin/main >/dev/null && ! git diff --quiet origin/main -- index.html 2>/dev/null; then
  OLDA=$(git show origin/main:index.html 2>/dev/null | grep -m1 "const APP_BUILD = " | sed "s/.*'\(.*\)'.*/\1/")
  NEWA=$(grep -m1 "const APP_BUILD = " index.html | sed "s/.*'\(.*\)'.*/\1/")
  if [ -n "$NEWA" ] && [ "$NEWA" \> "$OLDA" ]; then echo "OK  版の印 APP_BUILD $OLDA → $NEWA"; else echo "NG  index.html が変わったのに版の印 APP_BUILD が上がっていない（$OLDA）"; NG=1; fi
fi
if ! git diff --quiet HEAD -- $G 2>/dev/null; then
  OLDV=$(git show HEAD:$G 2>/dev/null | grep -m1 "^var SRC_VER" | sed "s/.*'\(.*\)'.*/\1/")
  NEWV=$(grep -m1 "^var SRC_VER" $G | sed "s/.*'\(.*\)'.*/\1/")
  if [ "$OLDV" = "$NEWV" ]; then echo "NG  $G を変えたのに SRC_VER が $NEWV のまま（上げる）"; NG=1; else echo "OK  SRC_VER $OLDV → $NEWV"; fi
else echo "OK  $G は HEAD と同じ（SRC_VER 据え置き）"; fi
# 7-3 「分が一致したら起動」を書かない（裏タブでは setInterval が1分単位にまとまり、分を跳ばす）
B3=$(grep -nE "\.at\.indexOf\(m\)|getMinutes\(\)[^;]*indexOf\(" index.html)
if [ -n "$B3" ]; then echo "NG  分の一致で起動する書き方がある（前回からの経過時間で決める）"; echo "$B3"; NG=1; else echo "OK  分の一致で起動する所は無い"; fi
# 7-4 Shopee への書き込み直後の空 catch（失敗が消えて次の回で二重に作る）
B4=$(grep -nE "callShop_\([^;]*'post'[^;]*\); \} catch \([A-Za-z0-9_]*\) \{\}" $G)
if [ -n "$B4" ]; then echo "NG  Shopee 書き込みの失敗を握りつぶしている（baLog_ に残す）"; echo "$B4"; NG=1; else echo "OK  Shopee 書き込みの空 catch は無い"; fi
# 7-5 失敗ログを100字未満で切らない（「This produ」で真因が読めなかった）
B5=$(grep -nE "baLog_\([^;]*(失敗|できません|作れません)[^;]*slice\(0, [0-9]{2}\)" $G)
if [ -n "$B5" ]; then echo "NG  失敗ログを100字未満で切っている（160字に）"; echo "$B5"; NG=1; else echo "OK  失敗ログは100字以上残す"; fi
# 7-6 カタログを作る経路（cloneItem_ / seedShopCatalog_ の呼び出し）は12行以内に控え（baCatalogMadeRec_/baFamMadeRec_）が要る
B6=$(awk -v G=$G '
  /^function (cloneItem_|seedShopCatalog_|baCatalogMadeRec_|baFamMadeRec_)\(/ {skip=1}
  /^function / && !/^function (cloneItem_|seedShopCatalog_|baCatalogMadeRec_|baFamMadeRec_)\(/ {skip=0}
  { line[NR]=$0 }
  !skip && /(cloneItem_|seedShopCatalog_)\(/ && !/^\s*\/\// && !/^function / { calls[NR]=1 }
  END { for (n in calls) { n0=n+0; ok=0; for (i=n0; i<=n0+12; i++) if (line[i] ~ /baCatalogMadeRec_|baFamMadeRec_/) ok=1; if (!ok) print n": "substr(line[n],1,100) } }' $G)
if [ -n "$B6" ]; then echo "NG  カタログを作った後に控え（baCatalogMadeRec_）が無い"; echo "$B6"; NG=1; else echo "OK  カタログ作成は全経路で控えている"; fi
# 7-7 自動の読み直し（setTimeout / online）は作業中（appBusy）を見る。見ないと写真集めや取り込みが途中で消える（2026-09-25 21:28）
B7=$(awk '{ l[NR]=$0 } END { for (i=1;i<=NR;i++) if (l[i] ~ /setTimeout\(\(\) => location\.reload|addEventListener\(.online.[^;]*location\.reload/) { ok=0; for (j=i-4;j<=i;j++) if (l[j] ~ /appBusy/) ok=1; if (!ok) print i": "substr(l[i],1,100) } }' index.html)
if [ -n "$B7" ]; then echo "NG  自動の読み直しが作業中（appBusy）を見ていない"; echo "$B7"; NG=1; else echo "OK  自動の読み直しは作業中を待つ"; fi
# 7-8 ★2026-10-12 Supabase を繰り返し落とした（10/10・10/12 3回）。定期処理に「大物の app_kv を丸ごと書く／先読みに足す」コードが【新しく増えていたら】止める。
#     ★2026-10-20 何MB×何回の根拠を同じ行の B8_OK のコメントに書いた行だけは通す（減らす変更が止まらないように）
#     大物＝product_ids（約4.5MB）・boshu_auto_pre*（約6MB）・titles_*・sg_*・listings・cond_photo_index。直前のコミットと比べて増えた行だけ見る
B8=$(git diff -U0 HEAD -- shopee-openapi-sync.gs index.html 2>/dev/null | grep '^+' | grep -v '^+++' | grep -v 'B8_OK' | grep -E "baKvSet_\(['\"](product_ids|boshu_auto_pre|titles_|sg_|cond_photo_index)|baWriteJan_\(|baKvPrefetch_\(\[[^]]*(product_ids|boshu_auto_pre)|sbUpsert\(['\"]app_kv['\"][^)]*(product_ids|boshu_auto_pre|titles_)" | head -5)
if [ -n "$B8" ]; then echo "NG  大物（product_ids・写真の控え・駿河屋/母数の控え等）の書き込み／先読みが増えています。何MBを何分ごと・何台かを書き出して、本当に要るか決めてから（スキル supabase-read-guard）"; echo "$B8"; NG=1; else echo "OK  大物の書き込み・先読みは増えていない"; fi
# 7-9 ★2026-10-24 📣営業の画面が PAGE_KEYS に無く、押しても真っ白だった。page-◯◯ の画面は全部 PAGE_KEYS に入れる
PK=$(grep -m1 "const PAGE_KEYS = \[" index.html | sed "s/.*\[\(.*\)\].*/\1/" | tr -d "' ")
B9=""; for k in $(grep -o 'id="page-[a-z0-9]*"' index.html | sed 's/id="page-//;s/"//' | sort -u); do case ",$PK," in *",$k,"*) ;; *) B9="$B9 $k";; esac; done
if [ -n "$B9" ]; then echo "NG  PAGE_KEYS に無い画面がある（押しても出ない）:$B9"; NG=1; else echo "OK  画面は全部 PAGE_KEYS にある"; fi
# 7-11 ★2026-11-07 1段目の明細の写真の有無（「全部に写真あり／全部なし」）。仮の明細 test（写真なし）だけのカタログに写真付きの明細を足すと必ず断られる（10/22・10/23・11/6 の3回）。
#      明細を足す口は全部 addVariationsBulk_ を通り、その入口で avFillPlaceholder_（test を1件目に書き換える）を呼ぶこと。addVariationsBulk0_ を外から直に呼ばないこと
if ! grep -q '^function avFillPlaceholder_' shopee-openapi-sync.gs || ! awk '/^function addVariationsBulk_\(/,/^}/' shopee-openapi-sync.gs | grep -q 'avFillPlaceholder_(' || ! awk '/^function addVariation_\(/,/^}/' shopee-openapi-sync.gs | grep -q 'avFillPlaceholder_('; then echo "NG  明細を足す入口（addVariationsBulk_）が仮の明細 test の書き換え（avFillPlaceholder_）を通っていない"; NG=1;
elif [ "$(grep -c 'addVariationsBulk0_(' shopee-openapi-sync.gs)" -gt 3 ] || [ "$(grep -c 'addVariationsBulkP_(' shopee-openapi-sync.gs)" -gt 3 ]; then echo "NG  addVariationsBulk0_／addVariationsBulkP_ を入口の外から呼んでいる（test の書き換えを飛ばす）"; NG=1;
else echo "OK  明細を足す口は全部、仮の明細 test の書き換えを通る（1段目の写真の有無）"; fi
# 7-10 ★2026-10-25 🕹 アーケードの種類の表は GAS とポータルの2か所にある。中身がずれると、片方だけ新しい種類を知っている＝カタログを作るのに画面に出ない等になる
A1=$(awk '/\/\*ARC_KINDS_BEGIN\*\//,/\/\*ARC_KINDS_END\*\//' shopee-openapi-sync.gs | sed 's/^ *//; s/.*ARC_KINDS_BEGIN/BEGIN/; s/ARC_KINDS_END.*/END/')
A2=$(awk '/\/\*ARC_KINDS_BEGIN\*\//,/\/\*ARC_KINDS_END\*\//' index.html | sed 's/^ *//; s/.*ARC_KINDS_BEGIN/BEGIN/; s/ARC_KINDS_END.*/END/')
if [ -z "$A1" ] || [ "$A1" != "$A2" ]; then echo "NG  アーケードの種類の表（ARCADE_KINDS）が GAS とポータルで違う／見つからない"; NG=1; else echo "OK  アーケードの種類の表は GAS とポータルで同じ（$(printf '%s\n' "$A1" | grep -c "hw: '") 種類）"; fi
# 7-11 ★2026-10-29 行末のコメント「/* …」を閉じ忘れると、次の行からのコードが黙って動かなくなる（10/12 19:11〜10/29：🃏の使った写真の印・tcg_sets の保存・候補0件で抜ける処理の3行が17日間死んでいた）
B11=$(python3 tools/chk_opencmt.py shopee-openapi-sync.gs index.html)
if [ -n "$B11" ]; then echo "NG  行末のコメントが閉じていない（次の行のコードが動かない）"; echo "$B11"; NG=1; else echo "OK  行末のコメントは全部閉じている"; fi
# 7-12 ★2026-11-05 本人「毎回、なんでズレるん？」：メルカリの追跡番号のずれは 8/23・9/27（別の取引の画面を読んだ）・10/11・11/5（番号が後から変わった）の4回。
#     守り①取引画面を読む3か所は「取引ID が本文に出るまで読まない」 ②取込GAS の追跡はヤマトの「変更後送り状番号」を拾い、付け替えの控え trk_replaced で古い番号を戻す ③ポータルの🔔が同じ番号・付け替えを出す
U1=../mercari-purchase-info.user.js; U2=../mercari-purchase-info-supabase.user.js; G2=../_gas_private/mercari-purchase-sync.gs
B12=""
[ -f "$U1" ] && { grep -q "text.indexOf(_wantId) < 0" "$U1" || B12="$B12 購入一覧(fetchOne)の取引IDの確かめ"; grep -q "text.indexOf(itemId) < 0" "$U1" || B12="$B12 購入一覧(fetchTransactionDetail)の取引IDの確かめ"; }
[ -f "$U2" ] && { grep -q "text.indexOf(id) < 0" "$U2" || B12="$B12 連携スクリプトの取引IDの確かめ"; }
[ -f "$G2" ] && { grep -q "変更後送り状番号" "$G2" || B12="$B12 取込GASの変更後送り状番号"; grep -q "trkRepLoad_()" "$G2" || B12="$B12 取込GASの付け替えの控え"; }
grep -q "kind: 'trkdup'" index.html || B12="$B12 ポータルの同じ追跡番号の🔔"
grep -q "kind: 'trkchg'" index.html || B12="$B12 ポータルの付け替えの🔔"
if [ -n "$B12" ]; then echo "NG  追跡番号のずれの守りが消えている:$B12"; NG=1; else echo "OK  追跡番号のずれの守り（取引IDの確かめ3か所・変更後送り状番号・付け替えの控え・🔔2つ）"; fi
# 7-13 ★2026-11-12 一括の置き換え（pcQuote.dryOnly→DRY）が宣言の行まで巻き込み「const DRY = !!DRY;」になった＝構文チェックは通るのに、呼ぶたびに実行時エラーで Request page に足す処理が全部9分止まった。
#     宣言の右側で同じ名前をそのまま読む形（const/let X = X ・ = !X ・ = !!X ・ const a = 1, X = !!X ・ const X = f(X)）を止める。GAS の var x = x || … は正しいので見ない（11/13 事業本部のレビュー14）
B13=$(python3 -c 'import re,sys
rx=re.compile(r"\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*!*\1\b")
rx2=re.compile(r"\b(?:const|let)\s+[^;=]+=[^;]*?,\s*([A-Za-z_$][\w$]*)\s*=\s*!*\1\b")
rx3=re.compile(r"\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*[A-Za-z_$][\w$.]*\(\s*\1\s*[,)]")
for f in sys.argv[1:]:
    for i,l in enumerate(open(f,encoding="utf-8"),1):
        if rx.search(l) or rx2.search(l) or rx3.search(l): print(f+":"+str(i)+": "+l.strip()[:120])' index.html shopee-openapi-sync.gs | head -5)
if [ -n "$B13" ]; then echo "NG  宣言の右側で同じ名前を読んでいる（実行時に Cannot access … before initialization で止まる）"; echo "$B13"; NG=1; else echo "OK  宣言の右側で同じ名前を読む形は無い"; fi
# 7-14 ★2026-11-20 05（00・本人「出たり入ったり何してんの？」）：取込GAS の注文メッセージの再確認の回数 rc を減らす行が戻ったら止める。
#     9/19 v27 から「期限切れ・札を返された時に rc を1つ戻す」作りで、unknown が20分ごとに際限なく渡り直し、同じ会話を約40分ごとに開き直していた（v111 で外した）。
#     見るのは _gas_private の一番新しい取込GAS 本体（注文メッセージの口は 11/13 から本体）。コメントを除いたコードに rc を減らす形があれば NG。
#     4台目窓口の控え（使っていない口）にも同じ行が残っている＝口を4台目へ戻す時は先に直す。
B14=$(python3 - $(ls -t ../_gas_private/取込GAS_本体_本番_*.gs 2>/dev/null | head -1) <<'PY'
import re,sys
rx=re.compile(r"\brc--|--\s*[\w.]*\brc\b|\brc\s*-=\s*1|\.rc\s*-\s*1\b")
for f in sys.argv[1:]:
    for n,l in enumerate(open(f,encoding="utf-8"),1):
        code=re.sub(r"/\*.*?\*/","",l); code=re.sub(r"(^|[^:])//.*$",r"\1",code)
        if rx.search(code): print(f.split("/")[-1]+":"+str(n)+": "+code.strip()[:100])
PY
)
if [ -n "$B14" ]; then echo "NG  取込GAS が注文メッセージの再確認の回数 rc を減らしている（際限なく渡し直す元・11/19）:"; echo "$B14" | head -3; NG=1; else echo "OK  取込GAS 本体は rc を減らしていない（注文メッセージの渡し直しは72時間に2回まで）"; fi
exit $NG
