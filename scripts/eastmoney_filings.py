#!/usr/bin/env python3
"""东方财富公告下载器：公告列表 API -> 正文/附件 API -> 落盘 PDF 或 TXT。

用法：
  python eastmoney_filings.py --ticker 00700 --workspace <ws> [--years 2023-2026] [--type pdf|txt|both]
输出：JSON 摘要到最后一行 stdout。
"""
import argparse, json, os, random, re, sys, time, urllib.parse, urllib.request

try:
    import pymupdf as _fitz  # PyMuPDF: reliable CJK extraction
except ImportError:
    try:
        import fitz as _fitz
    except ImportError:
        _fitz = None

LIST_API = 'https://np-anotice-stock.eastmoney.com/api/security/ann'
CONTENT_API = 'https://np-cnotice-stock.eastmoney.com/api/content/ann'
UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0 Safari/537.36'

# ---- 疲劳度控制：防止被东方财富拦截 ----
class _RateLimiter:
    """Minimum interval between requests + exponential backoff on failure.

    东方财富对突发请求会返回空列表 / 反爬挑战，故：
    - 任意两次 HTTP 请求之间至少间隔 MIN_INTERVAL 秒；
    - 失败（超时 / 非 2xx / 空数据）按 2^n 指数退避并叠加抖动，最长 MAX_BACKOFF 秒。
    """
    MIN_INTERVAL = 1.0
    BASE_BACKOFF = 2.0
    MAX_BACKOFF = 60.0

    def __init__(self):
        self._last = 0.0

    def wait(self):
        now = time.monotonic()
        gap = self.MIN_INTERVAL - (now - self._last)
        if gap > 0:
            time.sleep(gap)
        self._last = time.monotonic()

    def backoff(self, attempt):
        delay = min(self.BASE_BACKOFF ** attempt, self.MAX_BACKOFF)
        time.sleep(delay + random.random())


_RATE = _RateLimiter()


# 财报公告标题关键词（繁体/简体）
# 财报公告标题必须包含「业绩」字样（繁体/简体），其余公告（如减持、人事变动）一律过滤。
FIN_KEYWORDS = ['业绩', '業績']

def _get(url, referer='https://data.eastmoney.com/'):
    req = urllib.request.Request(url, headers={'User-Agent': UA, 'Referer': referer})
    last = None
    for attempt in range(4):
        _RATE.wait()
        try:
            body = urllib.request.urlopen(req, timeout=30).read()
            if not body:
                raise RuntimeError('empty response body (rate-limited?)')
            return body
        except Exception as e:
            last = e
            _RATE.backoff(attempt)
    raise last

def list_announcements(ticker, start_year, end_year, page_size=50):
    out = []
    page = 1
    while True:
        params = {'sr':'-1','page_size':str(page_size),'page_index':str(page),
                  'ann_type':'H,H_Fund','client_source':'web','stock_list':ticker,'f_node':'8'}
        url = LIST_API + '?' + urllib.parse.urlencode(params)
        data = json.loads(_get(url, 'https://data.eastmoney.com/notices/stock/%s.html' % ticker))
        rows = (data.get('data') or {}).get('list') or []
        if not rows: break
        for x in rows:
            date = str(x.get('notice_date',''))[:10]
            year = int(date[:4]) if date[:4].isdigit() else 0
            if year < start_year or year > end_year: continue
            title = str(x.get('title') or x.get('title_ch') or '')
            if not any(k in title for k in FIN_KEYWORDS): continue
            out.append({'art_code': x.get('art_code'), 'date': date, 'title': title})
        total = (data.get('data') or {}).get('total_hits', 0) or 0
        if page * page_size >= total or page > 20: break
        page += 1
    return out

def fetch_content(art_code):
    parts = []
    for page in range(1, 30):
        # cb + Windows UA avoids the HTTP/2 stream reset on the content API.
        params = {'cb':'jQueryCallback','art_code':art_code,'client_source':'web','page_index':str(page)}
        url = CONTENT_API + '?' + urllib.parse.urlencode(params)
        raw = _get(url).decode('utf-8', errors='replace')
        if raw.startswith('jQueryCallback('):
            raw = raw[len('jQueryCallback('):-1]
        data = json.loads(raw).get('data') or {}
        c = data.get('notice_content') or ''
        if not c: break
        parts.append(c)
        if page >= int(data.get('page_size') or 1): break
    return '\n'.join(parts)

def _assert_sound_pdf(body, origin):
    """PDF 字节流完整性校验：必须是 %PDF 开头，且不能有大量 U+FFFD 替换字符。

    历史缺陷：旧的 fetch_pdf 把 PDF 二进制 decode('utf-8', errors='replace') 再
    encode 回去，凡是非 UTF-8 的字节全部变成 EF BF BD（U+FFFD）。文件大小看着
    正常，但解析器读出 0 页 —— 下游只会看到 "No tables returned from PDF
    extractor"，无法定位到下载环节。这里直接拒绝落盘这种东西。
    """
    if not body:
        raise RuntimeError('%s: empty response body' % origin)
    if not body.startswith(b'%PDF'):
        raise RuntimeError('%s: not a PDF (prefix %s)' % (origin, body[:8].hex()))
    replacements = body.count(b'\xef\xbf\xbd')
    # 正常 PDF 的二进制流里 EF BF BD 极少；上千次基本只可能是文本解码污染。
    if replacements > 16:
        raise RuntimeError('%s: PDF corrupted by text decoding '
                           '(%d x U+FFFD replacement bytes, likely decoded as UTF-8)'
                           % (origin, replacements))
    return body


def fetch_pdf(art_code):
    """带反爬 cookie 拉原始 PDF。优先带时间戳参数（PDF 服务器要求完整查询串）。

    PDF 是二进制：全程按 bytes 处理，只有识别反爬挑战时才解码成文本。
    """
    url = 'https://pdf.dfcfw.com/pdf/H2_%s_1.pdf' % art_code
    raw = _get(url)
    if raw.startswith(b'%PDF'):  # 无反爬，直接就是 PDF
        return _assert_sound_pdf(raw, 'eastmoney:' + art_code)
    # 反爬挑战页是 HTML/JS，这里才允许解码成文本解析 Cookie 参数。
    js = raw.decode('utf-8', errors='replace')
    m1 = re.search(r'WTKkN:(\d+),bOYDu:(\d+)', js)
    m2 = re.search(r'wyeCN:(\d+)', js)
    m3 = re.search(r'\(t,(\d+)\)', js)
    if not (m1 and m2 and m3):
        raise RuntimeError('unknown anti-bot challenge')
    tst = int(m1.group(1)) + int(m1.group(2)) + int(m2.group(1))
    ssid = int(m3.group(1))
    req = urllib.request.Request(url, headers={'User-Agent': UA,
        'Cookie': '__tst_status=%d#; EO_Bot_Ssid=%d' % (tst, ssid)})
    body = urllib.request.urlopen(req, timeout=30).read()
    if not body.startswith(b'%PDF'):
        raise RuntimeError('PDF challenge not solved')
    return _assert_sound_pdf(body, 'eastmoney:' + art_code)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--ticker', required=True)
    ap.add_argument('--workspace', required=True)
    ap.add_argument('--years', default=None, help='2023-2026')
    ap.add_argument('--type', default='both', choices=['pdf','txt','both'])
    args = ap.parse_args()
    if args.years and '-' in args.years:
        sy, ey = [int(x) for x in args.years.split('-')]
    else:
        sy, ey = 2020, 2030
    out_dir = os.path.join(args.workspace, 'financial_reports', args.ticker)
    os.makedirs(out_dir, exist_ok=True)
    anns = list_announcements(args.ticker, sy, ey)
    written = []
    errors = []
    for a in anns:
        code = a['art_code']; date = a['date']
        if not code: continue
        base = os.path.join(out_dir, 'EM_%s_%s' % (date.replace('-',''), code))
        try:
            text = ''
            if args.type in ('txt','both'):
                text = fetch_content(code)
                if text:
                    open(base + '.txt','w',encoding='utf-8').write(text)
                    written.append(base + '.txt')
            if args.type in ('pdf','both'):
                pdf = fetch_pdf(code)
                if pdf:
                    open(base + '.pdf','wb').write(pdf)
                    written.append(base + '.pdf')
                    # If no TXT was written from the content API yet, try PDF text.
                    # HKEX PDFs often lack ToUnicode maps, so this is best-effort.
                    if not text and _fitz is not None:
                        try:
                            doc = _fitz.open(stream=pdf, filetype='pdf')
                            text = '\n'.join(page.get_text() for page in doc)
                            if text.strip():
                                open(base + '.txt','w',encoding='utf-8').write(text)
                                written.append(base + '.txt')
                        except Exception:
                            pass  # TXT sidecar is best-effort
        except Exception as e:
            errors.append({'art_code':code, 'error':str(e)[:150]})
        # 疲劳度控制已由 _RateLimiter 统一执行（每次请求前强制最小间隔）
    print(json.dumps({'ticker':args.ticker,'announcements':len(anns),'written':len(written),'errors':errors[:10]}, ensure_ascii=False))

if __name__ == '__main__':
    main()
