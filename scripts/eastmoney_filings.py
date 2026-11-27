#!/usr/bin/env python3
"""东方财富公告下载器：公告列表 API -> 正文/附件 API -> 落盘 PDF 或 TXT。

用法：
  python eastmoney_filings.py --ticker 00700 --workspace <ws> [--years 2023-2026] [--type pdf|txt|both]
输出：JSON 摘要到最后一行 stdout。
"""
import argparse, json, os, re, sys, time, urllib.parse, urllib.request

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

# 财报公告标题关键词（繁体/简体）
FIN_KEYWORDS = ['业绩公告','業績公告','业绩公布','業績公佈','年报','年報','年度报告','年度報告',
                '中期报告','中期報告','季度报告','季度報告','財報','财报']

def _get(url, referer='https://data.eastmoney.com/'):
    req = urllib.request.Request(url, headers={'User-Agent': UA, 'Referer': referer})
    last = None
    for attempt in range(3):
        try:
            return urllib.request.urlopen(req, timeout=30).read()
        except Exception as e:
            last = e
            time.sleep(1 + attempt)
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
        time.sleep(0.2)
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
        time.sleep(0.8)
    return '\n'.join(parts)

def fetch_pdf(art_code):
    """带反爬 cookie 拉原始 PDF。优先带时间戳参数（PDF 服务器要求完整查询串）。"""
    url = 'https://pdf.dfcfw.com/pdf/H2_%s_1.pdf' % art_code
    js = _get(url).decode('utf-8', errors='replace')
    if js.startswith('%PDF'):  # 无反爬
        return js.encode('utf-8', errors='ignore')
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
    return body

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
        time.sleep(1.5)  # be polite: content API rate-limits burst requests
    print(json.dumps({'ticker':args.ticker,'announcements':len(anns),'written':len(written),'errors':errors[:10]}, ensure_ascii=False))

if __name__ == '__main__':
    main()
