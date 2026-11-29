# -*- coding: utf-8 -*-
"""港股 / A 股 PDF 财报表格抽取 CLI。

直接复用分部数据提取里已经验证过的多引擎表格抽取能力
（`scripts/segments/extract_pdf_tables.py`），只把结果作为 JSON 输出，
供 keywordMetrics（股东回报 / 资本开支）按行标签 + 表头期间取值。

分部（Segment）代码不做任何修改：这里只是 import 它的模块。
"""
from __future__ import annotations

import argparse
import contextlib
import importlib.util
import io
import json
import sys
from pathlib import Path

_SCRIPTS_DIR = Path(__file__).resolve().parent
_EXTRACTOR = _SCRIPTS_DIR / "segments" / "extract_pdf_tables.py"


def _load_extractor():
    """Load segments/extract_pdf_tables.py without touching its source.

    模块导入期会 import camelot，缺 numpy 时往 stdout 打告警，
    必须吞掉，否则会污染 JSON 输出。
    """
    name = "_invest_extract_pdf_tables"
    if name in sys.modules:
        return sys.modules[name]
    if not _EXTRACTOR.exists():
        return None
    spec = importlib.util.spec_from_file_location(name, _EXTRACTOR)
    if spec is None or spec.loader is None:
        return None
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    try:
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            spec.loader.exec_module(module)
    except BaseException:
        sys.modules.pop(name, None)
        raise
    return module


def _emit(payload: dict, output: str | None) -> None:
    text = json.dumps(payload, ensure_ascii=False)
    if output:
        Path(output).write_text(text, encoding="utf-8")
        return
    sys.stdout.buffer.write(text.encode("utf-8", errors="replace"))
    sys.stdout.buffer.write(b"\n")
    sys.stdout.flush()


def _page_texts(path: Path, wanted: set[int]) -> dict[int, str]:
    """Full text of the pages a table came from.

    The extractor truncates its own snippet to 300 chars on a single line, which
    loses the caption block (year line + month/day line) that sits above the grid.
    That block is how a plaintext-rebuilt table recovers its column periods, so
    the whole page is read here instead.
    """
    if not wanted:
        return {}
    try:
        import pdfplumber
    except BaseException:  # noqa: BLE001
        return {}
    texts: dict[int, str] = {}
    try:
        with pdfplumber.open(str(path)) as doc:
            for page_no in wanted:
                if page_no < 1 or page_no > len(doc.pages):
                    continue
                try:
                    texts[page_no] = doc.pages[page_no - 1].extract_text() or ""
                except BaseException:  # noqa: BLE001
                    texts[page_no] = ""
    except BaseException:  # noqa: BLE001
        return {}
    return texts


def main() -> int:
    parser = argparse.ArgumentParser(description="Extract financial tables from a PDF filing")
    parser.add_argument("--file", required=True)
    parser.add_argument("--max-pages", type=int, default=100)
    parser.add_argument("--output", default="")
    args = parser.parse_args()

    path = Path(args.file)
    if not path.exists():
        _emit({"ok": False, "error": "PDF file not found: %s" % path}, args.output)
        return 1
    try:
        extractor = _load_extractor()
    except BaseException as exc:  # noqa: BLE001
        _emit({"ok": False, "error": "extract_pdf_tables unavailable: %s" % exc}, args.output)
        return 1
    if extractor is None:
        _emit({"ok": False, "error": "extract_pdf_tables missing: %s" % _EXTRACTOR}, args.output)
        return 1
    try:
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            result = extractor.extract_tables(str(path), max_pages=args.max_pages)
    except BaseException as exc:  # noqa: BLE001
        _emit({"ok": False, "error": "extract_tables failed: %s" % exc}, args.output)
        return 1
    tables = result.get("tables") or []
    # Attach the full page text so the JS layer can rebuild a lost header block.
    pages = {int(table.get("page") or 0) for table in tables}
    pages.discard(0)
    texts = _page_texts(path, pages)
    for table in tables:
        page_text = texts.get(int(table.get("page") or 0))
        if page_text:
            table["pageText"] = page_text
    _emit({"ok": True, "engines": result.get("engines") or [], "tables": tables}, args.output)
    return 0


if __name__ == "__main__":
    sys.exit(main())
