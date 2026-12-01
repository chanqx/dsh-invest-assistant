#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
从 iagent 纯 Python 引擎中拉取指定 ticker 的分部财务数据，落地为 JSON。
可选 `--excel` 一步产出 Excel（内部调用 generate_segment_excel 逻辑，不再二次起进程）。
`--excel` 需要额外安装 openpyxl；插件自身只消费 JSON，从不传这个开关。

流程：
  1. 加载 engine/ 下的纯 Python 提取引擎（支持 HTML + PDF）
  2. 通过 FinancialFileFilter 过滤候选财报文件
  3. 按文件扩展名分发给 HtmlFileSegmentParser / PdfFileSegmentParser
  4. 按策略模式（HtmlLayoutHandler / PdfLayoutHandler）+ 公司配置（config/extraction/<TICKER>.json）
     提取分部数据
  5. 打印/回写 JSON 路径，供下游消费；--excel 时直接生成 Excel 并打印 xlsx 路径

设计原则：
  - 编排层：本脚本，负责路径解析、CLI 参数、错误映射
  - 引擎层：engine/ 包（纯 Python），含 Html/Pdf 解析器、策略 handler、公司配置
  - 渲染层：generate_segment_excel.py（同目录，可选；仅在 --excel 时 import，需要 openpyxl）
  - 三层独立：换渲染只改 renderer；换公司只加 JSON 配置；换识别策略只碰引擎侧
"""

from __future__ import annotations

import argparse
import glob
import json
import logging
import os
import sys
import time
import traceback
from datetime import datetime
from pathlib import Path
from typing import Any


# ---------------------------------------------------------------------------
# 路径推断
# ---------------------------------------------------------------------------

# 本脚本位于 workspace/skills/segment-financial-report/scripts/
SCRIPT_DIR = Path(__file__).resolve().parent
SKILL_DIR = SCRIPT_DIR.parent            # segment-financial-report/
WORKSPACE_DIR = SKILL_DIR.parent.parent  # workspace/

# 产物新鲜度：7天内的分部 Excel 直接复用，除非 --force
FRESH_TTL_SECONDS = 7 * 24 * 3600


def find_recent_segment_excel(excels_dir: Path, ticker: str,
                              ttl_seconds: int = FRESH_TTL_SECONDS) -> tuple[Path, float] | None:
    """在 excels_dir 下查找匹配 {ticker}_segments_*.xlsx 的最新文件。

    返回 (path, mtime) 或 None。仅返回 mtime 距今 <= ttl_seconds 的文件。
    """
    if not excels_dir.is_dir():
        return None
    pattern = str(excels_dir / f"{ticker}_segments_*.xlsx")
    candidates = glob.glob(pattern)
    if not candidates:
        return None
    now = time.time()
    best: tuple[Path, float] | None = None
    for p in candidates:
        try:
            mtime = os.path.getmtime(p)
        except OSError:
            continue
        if now - mtime > ttl_seconds:
            continue
        if best is None or mtime > best[1]:
            best = (Path(p), mtime)
    return best


# ---------------------------------------------------------------------------
# 噪声抑制：pdfminer 在处理港股嵌入字体（FlateDecode 损坏流）时会打大量
# "Error -5 while decompressing data: incomplete or truncated stream" 到 stderr。
# 这些流是中文字体子集，表格抽取不依赖字体渲染，因此对结果无影响。
# 把 pdfminer / pdfplumber / PIL 等模块的日志级别抬到 WARNING 以上，避免污染 stderr。
# ---------------------------------------------------------------------------
def _silence_pdf_noise() -> None:
    # 港股 PDF 的嵌入中文字体子集经常有损坏的 FlateDecode 流，
    # pdfminer/playa(camelot 后端) 会打 "Error -5 while decompressing data" 到 stderr。
    # 这些字体流不影响表格文本/数字提取，抬到 CRITICAL 以上屏蔽。
    for noisy in (
        "pdfminer", "pdfminer.psparser", "pdfminer.pdfparser",
        "pdfminer.pdfinterp", "pdfminer.converter", "pdfminer.cmapdb",
        "pdfplumber", "PIL", "camelot",
        "playa", "playa.document", "playa.page", "playa.ccitt",
        "playa.filter", "playa.pdftypes",
    ):
        logging.getLogger(noisy).setLevel(logging.CRITICAL + 1)


_silence_pdf_noise()


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------

def _validate_ticker(ticker: str) -> None:
    """基本的 ticker 格式校验，避免空值/含路径分隔符等低级错误。"""
    if not ticker or not ticker.strip():
        raise ValueError("ticker 不能为空")
    t = ticker.strip()
    if '/' in t or '\\' in t or '..' in t:
        raise ValueError(f"ticker 含非法字符: {ticker}（不要传路径）")
    # 允许纯代码（BABA/00700）或 market.code 形式（US.BABA/HK.00700）
    if len(t) > 16:
        raise ValueError(f"ticker 过长: {ticker}")


def run_python_engine(ticker: str,
                      workspace: Path,
                      output_json: Path,
                      flat: bool,
                      fiscal_year_start: str | None,
                      fiscal_year_end: str | None,
                      files: list[Path] | None = None,
                      config_dir: Path | None = None) -> Path:
    """纯 Python 引擎：HTML + PDF。

    默认使用 FinancialExtractionService.extractSegments() 批量提取
    （内部按文件扩展名自动路由到 HtmlFileSegmentParser / PdfFileSegmentParser）；
    传入 files 时改为 extractFromFiles()：文件由调用方显式指定（如 Java 侧
    FinancialReportService 下载到 workspace/financial_reports/ 的产物），
    跳过 portfolio/<TICKER>/filings/ 文件过滤器。
    """
    _validate_ticker(ticker)
    if not workspace.exists():
        raise FileNotFoundError(
            f"workspace 目录不存在: {workspace}。"
            f"请确认 workspace 路径正确；插件场景下财报在 financial_reports/{ticker}/，"
            f"用 --files 显式指定，或用 --workspace 指向包含 portfolio/{ticker}/filings/ 的目录。"
        )
    # Make sibling engine package importable.
    if str(SCRIPT_DIR) not in sys.path:
        sys.path.insert(0, str(SCRIPT_DIR))
    from engine.extraction_service import FinancialExtractionService  # type: ignore

    svc = FinancialExtractionService(companyCode=ticker, workspace=workspace, config_dir=config_dir)
    if files:
        all_segments = svc.extractFromFiles(files, ticker)
    else:
        all_segments = svc.extractSegments(ticker, fiscal_year_start, fiscal_year_end)

    if not all_segments:
        print(f"[extract] 未找到 {ticker} 的分部财务数据（workspace={workspace}）", file=sys.stderr)
        sys.exit(2)

    def _seg_to_dict(seg, parent_code=None):
        """Convert a Segment to a JSON-serializable dict (tree form)."""
        return {
            "segmentCode": seg.segmentCode,
            "segmentName": seg.segmentName,
            "level": seg.level,
            "sortOrder": getattr(seg, "sortOrder", 0),
            "metrics": [
                {
                    "metricCode": m.metricCode,
                    "metricName": m.metricName,
                    "value": m.value,
                    "period": m.period,
                    "currency": m.currency,
                    "unit": m.unit,
                    "sourceType": m.sourceType,
                    "sourceLocation": m.sourceLocation,
                    "confidenceScore": m.confidenceScore,
                }
                for m in seg.metrics
            ],
            "children": [_seg_to_dict(c, seg.segmentCode) for c in seg.children],
        }

    fy_end_month = 12
    if svc.companyConfig is not None:
        fy_end_month = int(getattr(svc.companyConfig, "fiscalYearEndMonth", 12) or 12)

    if flat:
        payload = []

        def _walk(seg, parent_code):
            for m in seg.metrics:
                payload.append({
                    "segmentCode": seg.segmentCode,
                    "segmentName": seg.segmentName,
                    "level": seg.level,
                    "parentSegmentCode": parent_code,
                    "metricCode": m.metricCode,
                    "metricName": m.metricName,
                    "value": m.value,
                    "period": m.period,
                    "currency": m.currency,
                    "unit": m.unit,
                    "sourceType": m.sourceType,
                    "sourceLocation": m.sourceLocation,
                    "confidenceScore": m.confidenceScore,
                })
            for c in seg.children:
                _walk(c, seg.segmentCode)
        for s in all_segments:
            _walk(s, None)
        # Attach metadata for the Excel renderer (fiscal year end month)
        if payload:
            payload.append({
                "__meta__": True,
                "fiscalYearEndMonth": fy_end_month,
                "ticker": ticker,
            })
    else:
        payload = [_seg_to_dict(s) for s in all_segments]

    output_json.parent.mkdir(parents=True, exist_ok=True)
    output_json.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2, default=str),
        encoding="utf-8",
    )
    return output_json


def generate_excel(ticker: str, workspace: Path, json_path: Path,
                   output_xlsx: Path | None = None) -> Path:
    """一步到位渲染 Excel：同进程 import generate_segment_excel 逻辑，不再起子进程。

    让 extract_segments.py --excel 成为单次 bash 调用即可拿到 .xlsx 路径，
    省去 Agent 两次 bash + xargs/PowerShell 管道的开销。
    """
    if str(SCRIPT_DIR) not in sys.path:
        sys.path.insert(0, str(SCRIPT_DIR))
    import generate_segment_excel as gx  # type: ignore

    # 读入 flat JSON（--excel 强制 flat 模式）
    segments = json.loads(json_path.read_text(encoding="utf-8"))
    if not segments:
        print(f"[extract] 分部数据为空，跳过 Excel 生成", file=sys.stderr)
        sys.exit(2)

    # Extract metadata record (last entry if __meta__)
    fy_end_month = 12
    data_segments = []
    for rec in segments:
        if rec.get("__meta__"):
            fy_end_month = int(rec.get("fiscalYearEndMonth", 12) or 12)
        else:
            data_segments.append(rec)
    segments = data_segments

    periods = gx.get_all_periods(segments)
    if not periods:
        periods = ["Latest"]

    excels_dir = workspace / "excels"
    logs_dir = excels_dir / "logs"
    for d in (excels_dir, logs_dir):
        d.mkdir(parents=True, exist_ok=True)

    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    if output_xlsx is None:
        output_xlsx = excels_dir / f"{ticker}_segments_{timestamp}.xlsx"
    log_file = logs_dir / f"segment_{ticker}_{timestamp}.log"
    logger = gx.setup_logging(str(log_file))
    gx.generate_excel_with_styling(segments, periods, str(output_xlsx), ticker, logger,
                                   fiscal_year_end_month=fy_end_month)
    print(f"[extract] Excel written to {output_xlsx}", file=sys.stderr)
    return output_xlsx


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="按 ticker 从 iagent 纯 Python 引擎提取分部财务数据到 JSON（可选直接生成 Excel）",
    )
    parser.add_argument("--ticker", required=True, help="股票代码，例如 BABA / 00700 / PDD")
    parser.add_argument(
        "--workspace",
        type=Path,
        default=WORKSPACE_DIR,
        help="workspace 根目录；不传 --files 时按 portfolio/<TICKER>/filings/ 查找财报",
    )
    parser.add_argument(
        "--config-dir",
        type=Path,
        default=None,
        help="公司配置目录（含 <TICKER>.json）；默认使用插件自带的 config/extraction/",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=None,
        help="输出 JSON 路径。默认写到 workspace/temp/<TICKER>_segments_<ts>.json",
    )
    parser.add_argument(
        "--flat",
        action="store_true",
        default=True,
        help="输出扁平 SegmentMetricDTO 列表（renderer 需要该格式）；默认开启",
    )
    parser.add_argument(
        "--no-flat",
        dest="flat",
        action="store_false",
        help="输出树状 Segment 结构（含子分部嵌套）",
    )
    parser.add_argument("--fiscal-year-start", default=None, help="起始财年，例如 2022")
    parser.add_argument("--fiscal-year-end", default=None, help="结束财年，例如 2025")
    parser.add_argument(
        "--files",
        nargs="*",
        default=None,
        help="显式指定待提取财报文件路径（PDF/HTML，可多个），跳过 portfolio 文件过滤器；"
             "用于直接解析 FinancialReportService 下载到 workspace/financial_reports/ 的产物",
    )
    parser.add_argument(
        "--excel",
        action="store_true",
        help="提取后直接生成 Excel（一步到位，无需再调用 generate_segment_excel.py）。"
             "输出 xlsx 路径到 stdout。需要额外安装 openpyxl（requirements.txt 里默认注释掉）。",
    )
    parser.add_argument(
        "--excel-output",
        type=Path,
        default=None,
        help="--excel 时自定义 xlsx 输出路径（默认 workspace/excels/<TICKER>_segments_<ts>.xlsx）",
    )
    parser.add_argument(
        "--print-preview",
        action="store_true",
        help="额外在 stderr 打印前 5 条 segment 便于快速核对",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="强制重新提取并生成 Excel，忽略 7 天内的已有产物（仅对 --excel 且未指定 --excel-output 时生效）",
    )
    return parser.parse_args()


def default_output(workspace: Path, ticker: str) -> Path:
    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    return workspace / "temp" / f"{ticker}_segments_{ts}.json"


def main() -> int:
    args = parse_args()
    workspace: Path = args.workspace.resolve()
    output = args.output or default_output(workspace, args.ticker)

    # --excel 强制 flat（generate_excel 需要扁平 DTO）
    flat = args.flat
    if args.excel:
        flat = True

    # 缓存复用：--excel 模式下，若未指定输出路径且存在 7 天内的产物，直接返回复用（除非 --force）
    if args.excel and args.excel_output is None and not args.force:
        excels_dir = workspace / "excels"
        cached = find_recent_segment_excel(excels_dir, args.ticker)
        if cached:
            cached_path, cached_mtime = cached
            age_days = (time.time() - cached_mtime) / 86400.0
            print(
                f"[extract] Cache hit: reusing {cached_path} (age={age_days:.1f}d); "
                f"pass --force to regenerate",
                file=sys.stderr,
            )
            print(str(cached_path))
            return 0

    explicit_files = [Path(f) for f in args.files] if args.files else None
    try:
        json_path = run_python_engine(
            ticker=args.ticker,
            workspace=workspace,
            output_json=output,
            flat=flat,
            fiscal_year_start=args.fiscal_year_start,
            fiscal_year_end=args.fiscal_year_end,
            files=explicit_files,
            config_dir=args.config_dir,
        )
    except SystemExit:
        raise  # let explicit sys.exit pass through
    except FileNotFoundError as e:
        print(f"[extract] 文件未找到: {e}", file=sys.stderr)
        print(f"提示: 请确认 workspace 路径 {workspace} 下有对应文件", file=sys.stderr)
        return 1
    except Exception as e:  # noqa: BLE001
        # 优先使用 ExtractionError 的 user_message（已含 hint）
        if hasattr(e, 'user_message'):
            print(f"[extract] 失败: {e.user_message()}", file=sys.stderr)
        else:
            print(f"[extract] 失败: {type(e).__name__}: {e}", file=sys.stderr)
        logger = logging.getLogger("extract_segments")
        if not logger.handlers:
            # setup a basic stderr logger so traceback is visible in logs/
            logging.basicConfig(level=logging.DEBUG, format="%(asctime)s %(levelname)s %(message)s")
        logger.debug("Detailed traceback:", exc_info=True)
        return 1

    if args.print_preview or args.excel:
        try:
            data: list[dict[str, Any]] = json.loads(json_path.read_text(encoding="utf-8"))
            if args.print_preview:
                preview = data[:5] if isinstance(data, list) else []
                print("[extract] preview:", file=sys.stderr)
                for row in preview:
                    print(
                        f"  {row.get('segmentName','?')}"
                        f" | {row.get('metricName','?')}"
                        f" | {row.get('period','?')}"
                        f" | {row.get('value','?')} {row.get('unit','')}",
                        file=sys.stderr,
                    )
                print(f"[extract] total records: {len(data) if isinstance(data, list) else '?'}",
                      file=sys.stderr)
        except Exception:  # noqa: BLE001
            pass

    if args.excel:
        try:
            xlsx_path = generate_excel(
                ticker=args.ticker,
                workspace=workspace,
                json_path=json_path,
                output_xlsx=args.excel_output,
            )
        except Exception as e:  # noqa: BLE001
            print(f"[extract] Excel 生成失败：{e.__class__.__name__}: {e}", file=sys.stderr)
            return 1
        # --excel 模式：stdout 输出 xlsx 路径（与原先 JSON 路径协议保持一致，只是后缀变了）
        print(str(xlsx_path))
    else:
        # 默认模式：stdout 输出 JSON 路径
        print(str(json_path))
    return 0


if __name__ == "__main__":
    sys.exit(main())
