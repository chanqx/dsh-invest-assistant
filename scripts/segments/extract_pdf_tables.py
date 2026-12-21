#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
港股财报 PDF 分部数据提取（多引擎策略）

针对中文字体编码问题（港股PDF常见），不依赖中文文本识别，
而是基于**表格列结构**和**数值位置**来定位分部数据。

提取引擎优先级：
  1. pdfplumber lines    —— pdfplumber 内置 lines 策略
  2. pdfplumber text     —— pdfplumber 文本对齐策略（带 snap_tolerance 调参）
  3. pdfplumber plaintext —— 从页面文字兜底聚合表格行
  4. camelot-py          —— 仅当 pdfplumber 没有提取到有效分部表时，才回退尝试
                            lattice（有边框线）和 stream（无边框、靠空白对齐）

不同引擎对同一页可能各自提取出表格，本脚本会按 (page, columnCount, 前若干数字)
做去重，避免下游 DataExtractor 重复处理。

用法：
    python extract_pdf_tables.py <pdf_path> --output <json_path> [--max-pages N]

输出格式：
    {
        "tables": [
            {
                "page": 45,
                "tableId": "page45_lattice_t0",
                "engine": "camelot-lattice",
                "currency": "RMB",
                "unit": "million",
                "periodHint": "Q3" | "Q3_YTD" | "FY" | "H1" | ...,
                "year": 2024,
                "headerRows": [...],
                "dataRows": [...],
                "columnCount": 5
            }
        ],
        "engines": ["camelot-lattice", "pdfplumber-text"]
    }
"""

import sys
import json
import argparse
import logging
import re
from pathlib import Path

# ---- 噪声抑制 ----------------------------------------------------------------
# pdfminer/playa 在处理港股嵌入字体（FlateDecode 损坏流）时会打大量
# "Error -5 while decompressing data: incomplete or truncated stream" 到 stderr。
# 这些是中文字体子集损坏，不影响表格文本/数字提取，把相关 logger 抬到 CRITICAL 以上。
for _noisy in ("pdfminer", "pdfminer.psparser", "pdfminer.pdfparser",
               "pdfminer.pdfinterp", "pdfminer.converter", "pdfminer.cmapdb",
               "pdfplumber", "PIL", "camelot", "playa", "playa.document",
               "playa.page", "playa.ccitt", "playa.filter", "playa.pdftypes"):
    logging.getLogger(_noisy).setLevel(logging.CRITICAL + 1)

# ---- 可选依赖 ----------------------------------------------------------------
# 任一引擎可用即可工作，全部缺失才会报错退出。
_HAS_CAMELOT = False
_HAS_PDFPLUMBER = False
_IMPORT_ERRORS = []

try:
    import camelot  # type: ignore
    from pypdf import PdfReader
    _HAS_CAMELOT = True
except Exception as e:  # ImportError or runtime backend missing (ghostscript)
    _IMPORT_ERRORS.append(f"camelot unavailable: {e}")

try:
    import pdfplumber  # type: ignore
    _HAS_PDFPLUMBER = True
except Exception as e:
    _IMPORT_ERRORS.append(f"pdfplumber unavailable: {e}")


# ---- 通用工具 ----------------------------------------------------------------

# 把所有"代表零或缺失"的占位符统一成空串，避免误判为非数字
_DASH_LIKE = {"-", "–", "—", "−", "–", "—", "*"}


def _clean_cell(text):
    """统一清洗单元格文本：换行→空格、去边空白"""
    if text is None:
        return ""
    s = str(text)
    s = s.replace("\r", " ").replace("\n", " ")
    s = re.sub(r"\s+", " ", s).strip()
    if s in _DASH_LIKE:
        return ""
    return s


def is_numeric_cell(text):
    """判断是否数字单元格（含千分位、负号、括号负数、占位符）"""
    if text is None:
        return False
    t = _clean_cell(text)
    if not t:
        return False
    # 括号负数
    if t.startswith("(") and t.endswith(")"):
        t = t[1:-1]
    # 去千分位、空格、负号、百分号
    t = t.replace(",", "").replace(" ", "").lstrip("-").rstrip("%")
    # 仅小数点的去掉
    t = t.replace(".", "", 1)
    return t.isdigit() and len(t) > 0


def parse_number(text):
    """解析数字单元格"""
    if text is None:
        return None
    t = _clean_cell(text)
    if not t:
        return None
    is_negative = False
    if t.startswith("(") and t.endswith(")"):
        is_negative = True
        t = t[1:-1]
    t = t.replace(",", "").replace(" ", "")
    if t.startswith("-"):
        is_negative = True
        t = t[1:]
    t = t.rstrip("%")
    try:
        v = float(t)
        return -v if is_negative else v
    except (ValueError, TypeError):
        return None


def detect_period_hint(page_text):
    """从页面文本推测周期类型（基于英文关键词或日期数字）"""
    if not page_text:
        return ""
    text = page_text.lower()

    has_three_months = "three months" in text or "three-month" in text
    has_six_months = "six months" in text or "six-month" in text
    has_nine_months = "nine months" in text or "nine-month" in text
    has_year_ended = "year ended" in text or "twelve months" in text
    has_first_half = "first half" in text or "半年度" in text or "中期" in text
    has_annual = "annual" in text or "年度" in text

    month = ""
    if "march 31" in text or "march31" in text or "31 march" in text or "三月" in text or "3月31" in text:
        month = "Q1_END"
    elif "june 30" in text or "june30" in text or "30 june" in text or "六月" in text or "6月30" in text:
        month = "Q2_END"
    elif "september 30" in text or "30 september" in text or "九月" in text or "9月30" in text:
        month = "Q3_END"
    elif "december 31" in text or "31 december" in text or "十二月" in text or "12月31" in text:
        month = "Q4_END"

    if has_nine_months and month == "Q3_END":
        return "Q3_YTD"
    if has_six_months and month == "Q2_END":
        return "H1"
    if has_three_months:
        if month == "Q1_END":
            return "Q1"
        elif month == "Q2_END":
            return "Q2"
        elif month == "Q3_END":
            return "Q3"
        elif month == "Q4_END":
            return "Q4"
    if has_year_ended or has_annual:
        return "FY"
    if has_first_half or has_six_months:
        return "H1"
    return ""


def extract_year(text):
    """从文本中提取年份（2020-2030）"""
    m = re.search(r"\b(20[12]\d)\b", text or "")
    return int(m.group(1)) if m else 0


def looks_like_segment_table(table_data):
    """判断是否疑似分部财务数据表

    特征：
      - 至少3行、4-20列（含披露抵销/合并列或按列区分期间的宽矩阵）
      - 至少 5 个百万级数字（>100，避免误抓"年份/页码"小表）
    """
    if not table_data or len(table_data) < 3:
        return False
    cols = len(table_data[0]) if table_data[0] else 0
    if cols < 4 or cols > 20:
        return False
    large_numbers = 0
    total_numeric = 0
    for row in table_data:
        for cell in row:
            if cell and is_numeric_cell(cell):
                v = parse_number(cell)
                if v is not None:
                    total_numeric += 1
                    if abs(v) >= 100:
                        large_numbers += 1
    return large_numbers >= 5 and total_numeric >= 5


def get_table_context(page_text):
    """提取表格的上下文（周期、年份、币种、单位）"""
    period_hint = detect_period_hint(page_text)
    year = extract_year(page_text)

    currency = "RMB"
    text = page_text or ""
    lower = text.lower()
    # 读不到单位关键字时（港股 PDF 中文字体常乱码，整页为 (cid:xxx)）返回 None，
    # 由调用方（pdf_parser）按报告类型兜底，不能在这里武断默认 million
    unit = _detect_unit(text)

    if "hkd" in lower or "hk$" in lower or "港元" in text:
        currency = "HKD"
    if "us$" in lower or "usd" in lower:
        currency = "USD"

    return {
        "periodHint": period_hint,
        "year": year,
        "currency": currency,
        "unit": unit,
    }


def _detect_unit(text):
    """从一段文字里识别金额单位；识别不到返回 None。

    显式的「单位：元」优先；其余从大到小 —— billion > million > thousand。
    港股 PDF 常见形式：（人民幣百萬元） / （人民幣千元） / (in millions) / (in thousands)。
    **必须作用在表格的表头上，而不是整页文字**：港股 MD&A 表头写「人民幣千元」，
    而同一页的叙述文字写「人民幣1,509.2百萬元」，整页识别会把千元表误放大 1000 倍。
    """
    if not text:
        return None
    if _DECLARED_YUAN_UNIT_RE.search(text):
        return "yuan"
    lower = text.lower()
    if "billion" in lower or "十亿" in text or "十億" in text:
        return "billion"
    if "百萬" in text or "百万" in text or "million" in lower:
        return "million"
    if "千元" in text or "千港元" in text or "千人民幣" in text or "千美元" in text \
            or "in thousands" in lower or "thousand" in lower:
        return "thousand"
    return None


_DECLARED_YUAN_UNIT_RE = re.compile(
    r"单位\s*[:：]?\s*(?:人民币|人民幣|RMB|CNY)?\s*元(?=$|[\s）)，,；;])", re.IGNORECASE
)


_UNIT_LINE_NUM_RE = re.compile(r"(?:^|\s)[\(\-]?\d[\d,]*(?:\.\d+)?%?")


def _detect_unit_in_table_lines(page_text):
    """只在"看起来是表格行"（含多个数字 token）的文字里找单位标记。

    plaintext 兜底抽出的表没有独立的表头行，单位标记与首个数据行同处一行
    （``（未經審核） （人民幣千元，百分比除外） 遊戲 2,317,903 70.0 …``）；
    而同页的叙述段落只含 1 个数字，不会被误用。
    """
    for line in (page_text or "").split("\n"):
        if len(_UNIT_LINE_NUM_RE.findall(line)) < 2:
            continue
        unit = _detect_unit(line)
        if unit:
            return unit
    return None


def _split_header_data(clean_rows):
    """将清理后的行拆为表头/数据：含数字的视为数据行，否则视为表头"""
    header_rows = []
    data_rows = []
    for row in clean_rows:
        has_number = any(c and is_numeric_cell(c) for c in row)
        if has_number:
            data_rows.append(row)
        else:
            header_rows.append(row)
    return header_rows, data_rows


def _cleanup_rows(table_data):
    """统一清洗：去掉全空行、清洗每个 cell"""
    cleaned = []
    for row in table_data:
        if not row:
            continue
        cleaned_row = [_clean_cell(c) for c in row]
        if any(c for c in cleaned_row):
            cleaned.append(cleaned_row)
    return cleaned


def _table_fingerprint(page_num, clean_rows):
    """生成一个表格指纹用于去重：(page, columnCount, rowCount, 每行第一个 >=100 的数值)。
    加入 rowCount 是为了让"同一页上不同引擎抽出的、行数不同的分部表"能被同时保留 ——
    比如美团 Q3 报的 page 2 有 camelot-stream 的截断 5 行版和 plaintext 完整 7 行版；
    加入"每行首个大数值"是为了让"同一页上不同表（如收入 vs 毛利，第一行的数字不同）"
    在行数相同时也能被识别为不同表 —— 否则 GP 映射可能命中一张 REVENUE 内容的重复表。"""
    per_row_nums = []
    for row in clean_rows:
        first = None
        for c in row:
            if c and is_numeric_cell(c):
                v = parse_number(c)
                if v is not None and abs(v) >= 100:
                    first = round(v, 2)
                    break
        per_row_nums.append(first)
    cols = len(clean_rows[0]) if clean_rows and clean_rows[0] else 0
    rows = len(clean_rows)
    return (page_num, cols, rows, tuple(per_row_nums))


# ---- 引擎实现 ----------------------------------------------------------------

def _extract_with_camelot(pdf_path, max_pages):
    """用 camelot 抽取，先 lattice 后 stream。返回 [(engine, page_num, raw_rows)]"""
    results = []
    # camelot 1.0.9 不会把超过总页数的 pages 范围自动截断。显式请求 "1-100"
    # 但 PDF 只有 50 页时，它处理完前 50 页才在第 51 页抛 IndexError。
    # 因此回退到 camelot 前先按实际页数夹紧范围，避免再次空耗整份文档。
    if max_pages <= 0:
        page_arg = "all"
    else:
        total_pages = len(PdfReader(pdf_path, strict=False).pages)
        page_arg = f"1-{min(max_pages, total_pages)}"

    for flavor in ("lattice", "stream"):
        try:
            tables = camelot.read_pdf(
                pdf_path,
                pages=page_arg,
                flavor=flavor,
                # lattice: line_scale 影响线条识别；stream: edge_tol 影响列分界容差
                **({"line_scale": 40} if flavor == "lattice" else {"edge_tol": 50}),
                suppress_stdout=True,
            )
        except Exception as e:
            # 兼容不同 pypdf 版本的越界报错文本；仍失败则放弃当前 flavor。
            if ("list index out of range" in str(e) or "sequence index out of range" in str(e)) \
                    and page_arg != "all":
                try:
                    tables = camelot.read_pdf(
                        pdf_path,
                        pages="all",
                        flavor=flavor,
                        **({"line_scale": 40} if flavor == "lattice" else {"edge_tol": 50}),
                        suppress_stdout=True,
                    )
                except Exception as e2:
                    print(f"[camelot-{flavor}] failed after all-fallback: {e2}", file=sys.stderr)
                    continue
            else:
                print(f"[camelot-{flavor}] failed: {e}", file=sys.stderr)
                continue

        for t in tables:
            try:
                df = t.df
                raw_rows = df.values.tolist()
                page_num = int(t.page)
                results.append((f"camelot-{flavor}", page_num, raw_rows))
            except Exception as e:
                print(f"[camelot-{flavor}] table parse error: {e}", file=sys.stderr)
                continue

    return results


def _extract_with_pdfplumber(pdf_path, max_pages):
    """用 pdfplumber 抽取，尝试 lines 和 text 两种策略。返回 [(engine, page_num, raw_rows, page_text)]"""
    return _extract_with_pdfplumber_pages(pdf_path, max_pages)


def _extract_with_pdfplumber_pages(pdf_path, max_pages, page_numbers=None):
    """Run table extraction on all pages, or on a pre-ranked candidate page list."""
    results = []
    page_texts = {}

    # 两套不同的 table_settings：
    #   lines：识别 PDF 自带的 ruling lines（最准确，前提是 PDF 有线）
    #   text：靠文字对齐推断列边界（适合无边框表格，需调 tolerance）
    settings_lines = {
        "vertical_strategy": "lines",
        "horizontal_strategy": "lines",
        "snap_tolerance": 3,
        "join_tolerance": 3,
    }
    settings_text = {
        "vertical_strategy": "text",
        "horizontal_strategy": "text",
        "snap_tolerance": 4,
        "join_tolerance": 4,
        "text_x_tolerance": 3,
        "text_y_tolerance": 3,
        "intersection_x_tolerance": 6,
        "intersection_y_tolerance": 6,
    }

    with pdfplumber.open(pdf_path) as pdf:
        total_pages = len(pdf.pages)
        end_page = min(max_pages, total_pages) if max_pages > 0 else total_pages
        if page_numbers is None:
            indices = range(end_page)
        else:
            indices = [page - 1 for page in page_numbers if 1 <= page <= end_page]

        for page_idx in indices:
            page = pdf.pages[page_idx]
            page_num = page_idx + 1
            page_text = page.extract_text() or ""
            page_texts[page_num] = page_text

            for engine, settings in (("pdfplumber-lines", settings_lines),
                                     ("pdfplumber-text", settings_text)):
                try:
                    tables = page.extract_tables(table_settings=settings)
                except Exception as e:
                    print(f"[{engine}] page {page_num} failed: {e}", file=sys.stderr)
                    continue
                if not tables:
                    continue
                for raw_rows in tables:
                    results.append((engine, page_num, raw_rows))

            # 引擎 5：plaintext 兜底 —— 直接从页面文字里 regex 找"标签 + 数字*"的行，
            # 用于 PDF 里表格是"内联文字"（没有 ruling line、字符间距紧凑）的情况，
            # 例如腾讯年报正文里"分部收入构成"是段落里嵌入的一段固定格式文字：
            #     增值服务 69,079 45% 70,417 49%
            #     网络广告 29,794 19% 24,660 17%
            # camelot/pdfplumber 的 line/text 策略都识别不到列边界，只能靠这条兜底。
            for raw_rows in _extract_plaintext_rows(page_text):
                results.append(("pdfplumber-plaintext", page_num, raw_rows))

    return results, page_texts


# Dense numeric rows are the layout-independent fingerprint of a segment matrix.
# Ranking with pypdf avoids paying pdfplumber's full table-extraction cost on
# hundreds of narrative pages; any failure falls back to scanning every page.
_DENSE_ROW_NUMBERS = 4
_CANDIDATE_PAGE_LIMIT = 15
_PAGE_NUMERIC_TOKEN = re.compile(r'(?<![\d.,])\(?\d[\d,]*(?:\.\d+)?\)?(?![\d.,])')


def select_table_candidate_pages(pdf_path, limit=_CANDIDATE_PAGE_LIMIT):
    """Return 1-based pages with the densest numeric tables, or None on failure."""
    try:
        from pypdf import PdfReader as _TextReader  # type: ignore
        reader = _TextReader(str(pdf_path))
        scored = []
        for page_idx, page in enumerate(reader.pages):
            text = page.extract_text() or ''
            counts = [len(_PAGE_NUMERIC_TOKEN.findall(line)) for line in text.splitlines()]
            dense_rows = sum(1 for count in counts if count >= _DENSE_ROW_NUMBERS)
            score = dense_rows * 3 + sum(counts)
            if score > 0:
                scored.append((score, page_idx + 1))
        if not scored:
            return None
        scored.sort(key=lambda item: (-item[0], item[1]))
        return sorted(page for _, page in scored[:limit])
    except Exception as e:  # noqa: BLE001
        print(f"[pdfplumber] candidate page scan failed, using all pages: {e}", file=sys.stderr)
        return None


# 数字 token：正负号 + 千分位 + 小数 + 可选百分号 + 括号负数
_NUM_TOKEN = re.compile(r"^[\(\-]?[\d]{1,3}(?:,\d{3})*(?:\.\d+)?[\%\)]?[\*\)]?$")

# "空占位符" token：常见破折号，也覆盖港股 PDF 字体乱码后的替换字符（如 "�C"、"�cC"）。
# 港股财报 PDF 常把中文 em-dash 编码成一堆 U+FFFD/单字母 fallback，
# 这些位置在原表里是"—"（空），需要当空 cell 处理，否则我们会把带空占位的分部表整个漏掉。
_PLACEHOLDER_TOKEN = re.compile(r"^[\-–—−�－ーCcｰ]{1,4}$")


# "无数字语义" token：占据列位但不可 parseNumber 的标记（同比为 NM / N/A 时最常见）。
# 若不按空占位处理，该行会少 1 列，令整张分部表列数不齐而被
# SegmentsAsRowsHandler 整体丢弃（00700 Q3 及 2026Q1 毛利表「其他」行同比即 NM）。
# 破折号类已在 _PLACEHOLDER_TOKEN 覆盖，此处只列文字型标记。
_NON_APPLICABLE_TOKEN = {
    "NM", "N/M", "N/A", "NA", "n.m.", "不適用", "不适用",
}


def _repair_glitched_numbers(line):
    """粘合 PDF 字符间距异常导致的数字碎片（港股年报常见，括号负数行尤为多发）。

    pdfplumber extract_text 偶发在数字内部插入空格，实测形态：
      - "(31,911,64 2)"、"14,062,71 8"  —— 数字在最后一组千分位前断开（",XX" + 空格 + 1~2 位数字）
      - "(74,880,316 )"                 —— 右括号前多了空格，拆成 "(74,880,316" + ")"
      - "( 907,900)"                    —— 左括号后多了空格（右对齐负数常见），拆成 "(" + "907,900)"
    真实数字不可能以",XX"（两位）结尾，孤立的 ")" / "(" 也都只可能来自括号负数，故这些粘合都是安全的。
    """
    # 数字内部断裂：...,XX<空格>YY[)]  → ...,XXYY[)]（YY 为 1~2 位数字碎片）
    line = re.sub(r"(\d{1,3}(?:,\d{3})+,\d{2})\s+(\d{1,2})(\)?)(?![\d,])",
                  r"\1\2\3", line)
    # 右括号前的空格："(74,880,316 )" → "(74,880,316)"
    line = re.sub(r"(\d{1,3}(?:,\d{3})*)\s+\)", r"\1)", line)
    # 左括号后的空格："( 907,900)" → "(907,900)"（右对齐负数，pdfplumber 逐列切词时插入）
    line = re.sub(r"\(\s+(?=[\d])", "(", line)
    # 千分位逗号前的空格："1 ,509,184" → "1,509,184"
    # 港股年报合计行（如 02400 收入成本表「總 計」行）常被拆成
    # "1" + ",509,184"，不粘合则 _tokenize_line_for_table 返回 None，整张表少一行。
    line = re.sub(r"(\d)\s+(?=,\d{3}(?!\d))", r"\1", line)
    # 小数内部断裂："2 6.2" → "26.2"（整数部分个位与小数部分被空格切开）
    line = re.sub(r"(?<![\d,.])(\d)\s+(\d+\.\d)(?![\d])", r"\1\2", line)
    return line


def _tokenize_line_for_table(line):
    """把一行文字切成 [label, num, num, ...] 的候选 token 列表。
    切分规则：从右往左识别"数字/占位符"末尾 token，剩下前缀作为 label。
    占位符（em-dash 及其乱码变体）会转成空串保留在数据 token 里；
    NM / N/A 这类"有列位无数字"的标记同样转成空串，避免该行少一列。
    返回 None 表示这行不像"标签 + 数字*"结构。"""
    line = _repair_glitched_numbers(line)
    tokens = re.split(r"\s+", line.strip())
    if len(tokens) < 3:
        return None
    # 尾部连续 数字 / 占位符
    numeric_tail = []
    while tokens:
        last = tokens[-1]
        if _NUM_TOKEN.match(last):
            numeric_tail.insert(0, tokens.pop())
        elif _PLACEHOLDER_TOKEN.match(last):
            numeric_tail.insert(0, "")
            tokens.pop()
        elif last in _NON_APPLICABLE_TOKEN:
            numeric_tail.insert(0, "")
            tokens.pop()
        else:
            break
    if len(numeric_tail) < 2 or len(numeric_tail) > 8:
        return None
    # 尾部至少 2 个真数字（不含纯占位符）
    real_numeric = sum(1 for t in numeric_tail if t and _NUM_TOKEN.match(t))
    if real_numeric < 2:
        return None
    if not tokens:  # 全是数字，没标签
        return None
    label = " ".join(tokens).strip()
    if not label:
        return None
    # 剔除明显是"数字-开头"的伪标签（如页码/年份）
    if re.fullmatch(r"[\d\s\-\.,]+", label):
        return None
    # label 至少含一个非数字字符，通常是中文/英文
    return [label] + numeric_tail


def _extract_plaintext_rows(page_text):
    """从页面文本按行扫描，聚合连续 3+ 行"标签+数字*"结构的行段成候选表格。
    列数按段内多数派对齐；不匹配的行按空 token 填充。

    ── 2 行标签补丁 ──
    港股财报常把长中文标签（如"金融科技及企業服務"）在 PDF 里排版成两行：
        金融科技及
        企業服務  60,818 56,125 8% 31% 33%
    单看第 1 行没有数字，会打断"连续行段"聚合，导致该分部行漏掉、整张表少 1 行。
    这里在遇到"无数字文本行 + 紧跟'非空标签+数字'行"时，把两行标签合并再解析。
    """
    if not page_text:
        return []
    lines = page_text.split("\n")

    # 预处理：把"续行标签"合并进下一行
    merged_lines = []
    i = 0
    while i < len(lines):
        raw = lines[i]
        row = _tokenize_line_for_table(raw)
        if row is None and i + 1 < len(lines):
            stripped = raw.strip()
            # 只对"看起来是纯文字（无数字、有非空白字符、长度 <= 30）"的行做续行合并
            if stripped and len(stripped) <= 30 and not any(ch.isdigit() for ch in stripped):
                next_row = _tokenize_line_for_table(lines[i + 1])
                if next_row is not None:
                    # 把上一行的文本前缀拼到 next_row 的 label 前面
                    merged_label = stripped + " " + next_row[0]
                    merged_lines.append([merged_label] + next_row[1:])
                    i += 2
                    continue
        merged_lines.append(row if row is not None else raw)
        i += 1

    groups = []
    current = []
    for item in merged_lines:
        if isinstance(item, list):  # 已经是解析后的 row
            current.append(item)
            continue
        # 原始 str：再尝试一次（含 label 续行合并后的漏网）
        row = _tokenize_line_for_table(item)
        if row is not None:
            current.append(row)
        else:
            if len(current) >= 3:
                groups.append(current)
            current = []
    if len(current) >= 3:
        groups.append(current)

    output = []
    for group in groups:
        # 目标列数：取组内数字列数的众数
        col_counts = [len(r) for r in group]
        target = max(set(col_counts), key=col_counts.count)
        norm = []
        for r in group:
            if len(r) == target:
                norm.append(r)
            elif len(r) < target:
                # 补空以对齐 —— 但只当差距 <= 1 时才收，避免把无关行拉进来
                if target - len(r) <= 1:
                    norm.append(r + [""] * (target - len(r)))
            # 长于 target：丢弃（可能是标题混入）
        if len(norm) >= 3:
            output.append(norm)
    return output


# ---- 主流程 ------------------------------------------------------------------

def _finalize_tables(candidates, page_texts):
    """Filter, de-duplicate and enrich raw table candidates from one backend."""
    seen_fingerprints = set()
    seen_engine_table_ids = {}  # page -> per-engine table counter
    result_tables = []

    for engine, page_num, raw_rows in candidates:
        clean_rows = _cleanup_rows(raw_rows)
        if not looks_like_segment_table(clean_rows):
            continue

        page_text = page_texts.get(page_num, "")
        context = get_table_context(page_text)
        header_rows, data_rows = _split_header_data(clean_rows)
        if not data_rows:
            continue
        # 单位以"本表"为准：表头单元格（如「人民幣千元，百分比除外」）优先，其次
        # 同页的表格行文字，最后才回落到整页推断。整页推断会把千元表放大 1000 倍，
        # 因为 MD&A 正文常以「人民幣1,509.2百萬元」复述同一个数。
        table_unit = _detect_unit(
            " ".join(c for row in (header_rows + data_rows) for c in row if c)
        ) or _detect_unit_in_table_lines(page_text)
        if table_unit:
            context["unit"] = table_unit

        # 指纹用"数据行"计算，避开不同引擎在表头识别上的差异
        fp = _table_fingerprint(page_num, data_rows)
        if fp in seen_fingerprints:
            continue
        seen_fingerprints.add(fp)

        # tableId 形如 page45_camelot-lattice_t0
        key = (page_num, engine)
        idx = seen_engine_table_ids.get(key, 0)
        seen_engine_table_ids[key] = idx + 1

        result_tables.append({
            "page": page_num,
            "tableId": f"page{page_num}_{engine}_t{idx}",
            "engine": engine,
            "columnCount": len(clean_rows[0]),
            "periodHint": context["periodHint"],
            "year": context["year"],
            "currency": context["currency"],
            "unit": context["unit"],
            "headerRows": header_rows,
            "dataRows": data_rows,
            "pageTextSnippet": page_text[:300].replace("\n", " "),
        })

    # 按页码排序方便阅读
    result_tables.sort(key=lambda t: (t["page"], t["tableId"]))
    return result_tables


def extract_tables(pdf_path, max_pages=0, page_numbers=None):
    """从PDF提取疑似分部财务数据表；优先 pdfplumber，无有效表时才回退 camelot。"""
    if not _HAS_CAMELOT and not _HAS_PDFPLUMBER:
        raise RuntimeError("No PDF extraction backend available. "
                           "Install at least one of: pdfplumber, camelot-py[base]. "
                           f"Import errors: {_IMPORT_ERRORS}")

    page_texts = {}
    pp_candidates = []  # [(engine, page_num, raw_rows)]

    # 引擎 1-3：pdfplumber（lines / text / plaintext）。默认唯一需要执行的引擎。
    if _HAS_PDFPLUMBER:
        try:
            if page_numbers is None:
                pp_results, pp_page_texts = _extract_with_pdfplumber(pdf_path, max_pages)
            else:
                pp_results, pp_page_texts = _extract_with_pdfplumber_pages(pdf_path, max_pages, page_numbers)
            page_texts.update(pp_page_texts)
            pp_candidates.extend(pp_results)
        except Exception as e:
            print(f"[pdfplumber] backend error, skipping: {e}", file=sys.stderr)

    # pdfplumber 文本抽取异常时单独补取页面文字，供表格上下文和回退分支使用。
    if _HAS_PDFPLUMBER and not page_texts:
        try:
            with pdfplumber.open(pdf_path) as pdf:
                total_pages = len(pdf.pages)
                end_page = min(max_pages, total_pages) if max_pages > 0 else total_pages
                if page_numbers is None:
                    indices = range(end_page)
                else:
                    indices = [page - 1 for page in page_numbers if 1 <= page <= end_page]
                for page_idx in indices:
                    page_texts[page_idx + 1] = pdf.pages[page_idx].extract_text() or ""
        except Exception as e:
            print(f"[pdfplumber] page text fetch failed: {e}", file=sys.stderr)

    result_tables = _finalize_tables(pp_candidates, page_texts)

    # 只有 pdfplumber 没有产出任何有效分部表时才回退到 camelot（lattice / stream）。
    if not result_tables and _HAS_CAMELOT:
        try:
            cam_results = _extract_with_camelot(pdf_path, max_pages)
            result_tables = _finalize_tables(cam_results, page_texts)
        except Exception as e:
            print(f"[camelot] backend error, skipping: {e}", file=sys.stderr)

    return {
        "tables": result_tables,
        "engines": sorted({t["engine"] for t in result_tables}),
    }


def main():
    parser = argparse.ArgumentParser(description="Extract segment tables from HK PDF reports")
    parser.add_argument("pdf_path", help="Path to PDF file")
    parser.add_argument("--max-pages", type=int, default=0,
                        help="Max pages to process (0 = all)")
    parser.add_argument("--output", "-o", default=None,
                        help="Output JSON file path")
    args = parser.parse_args()

    if not Path(args.pdf_path).exists():
        print(json.dumps({"error": f"PDF not found: {args.pdf_path}"}), file=sys.stderr)
        return 1

    # 启动时打印一下激活的引擎，方便排查
    active = []
    if _HAS_CAMELOT:
        active.append("camelot")
    if _HAS_PDFPLUMBER:
        active.append("pdfplumber")
    print(f"[extract_pdf_tables] active backends: {active}", file=sys.stderr)
    if _IMPORT_ERRORS:
        for msg in _IMPORT_ERRORS:
            print(f"[extract_pdf_tables] note: {msg}", file=sys.stderr)

    try:
        result = extract_tables(args.pdf_path, args.max_pages)
        output_json = json.dumps(result, ensure_ascii=False, indent=2)

        if args.output:
            Path(args.output).write_text(output_json, encoding="utf-8")
            print(f"Wrote {len(result['tables'])} segment tables to {args.output} "
                  f"(engines: {result['engines']})", file=sys.stderr)
        else:
            try:
                sys.stdout.reconfigure(encoding="utf-8")
            except Exception:
                pass
            print(output_json)
        return 0
    except Exception as e:
        import traceback
        print(json.dumps({"error": str(e), "trace": traceback.format_exc()}),
              file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
