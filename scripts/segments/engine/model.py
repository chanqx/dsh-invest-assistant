# -*- coding: utf-8 -*-
"""提取引擎的数据模型。

字段统一使用 camelCase 以保持 JSON 配置和输出格式一致。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
from typing import Dict, List, Optional


# ---------------------------------------------------------------------------
# TableCell
# ---------------------------------------------------------------------------
class TableCell:
    __slots__ = ("text", "numericValue", "isNegative", "isParentheses", "unit")

    def __init__(self, text: Optional[str] = None):
        self.text: Optional[str] = None
        self.numericValue: Optional[float] = None
        self.isNegative: bool = False
        self.isParentheses: bool = False
        self.unit: Optional[str] = None
        if text is not None:
            self.setText(text)

    def setText(self, text: Optional[str]):
        self.text = text
        self._parse()

    def getText(self) -> Optional[str]:
        return self.text

    def getNumericValue(self) -> Optional[float]:
        return self.numericValue

    def isNumeric(self) -> bool:
        return self.numericValue is not None

    def _parse(self):
        """解析单元格数值、符号、括号表示的负数。"""
        if self.text is None or not self.text.strip():
            self.numericValue = None
            return
        clean = self.text.strip()
        neg = False
        parens = False
        if clean.startswith("(") and clean.endswith(")"):
            parens = True
            neg = True
            clean = clean[1:-1]
        if clean.startswith("-"):
            neg = True
            clean = clean[1:]
        for token in ("$", "¥", "RMB", "US$", ",", "%"):
            clean = clean.replace(token, "")
        clean = clean.strip()
        self.isParentheses = parens
        self.isNegative = neg
        try:
            v = float(clean)
            self.numericValue = -v if neg else v
        except ValueError:
            self.numericValue = None


# ---------------------------------------------------------------------------
# TableRow
# ---------------------------------------------------------------------------
class TableRow:
    __slots__ = ("label", "cells", "indentLevel", "isTotalRow", "isSubtotalRow", "isBold")

    def __init__(self):
        self.label: Optional[str] = None
        self.cells: List[TableCell] = []
        self.indentLevel: int = 0
        self.isTotalRow: bool = False
        self.isSubtotalRow: bool = False
        self.isBold: bool = False

    def addCell(self, cell: TableCell):
        self.cells.append(cell)

    def getLabel(self) -> Optional[str]:
        return self.label

    def getCells(self) -> List[TableCell]:
        return self.cells


# ---------------------------------------------------------------------------
# FinancialTable
# ---------------------------------------------------------------------------
class FinancialTable:
    def __init__(self):
        self.tableId: Optional[str] = None
        self.title: Optional[str] = None
        self.headers: List[str] = []
        self.rows: List[TableRow] = []
        self.footnotes: List[str] = []
        self.currency: Optional[str] = None
        self.unit: Optional[str] = None
        self.period: Optional[str] = None
        # 来源财报类型（10-K/10-Q/8-K/6-K/20-F/ANNUAL/INTERIM/QUARTERLY），由文件级解析器
        # 按文件名 FilingContext 盖标；年报（10-K/ANNUAL/20-F）中无任何季度信号的裸年份表
        # 应按全年(FY)而非某一季处理。
        self.reportType: Optional[str] = None

    def getTitle(self):
        return self.title

    def getReportType(self):
        return self.reportType

    def getHeaders(self):
        return self.headers

    def getRows(self):
        return self.rows

    def getUnit(self):
        return self.unit

    def getCurrency(self):
        return self.currency

    def getTableId(self):
        return self.tableId


# ---------------------------------------------------------------------------
# SegmentMetric
# ---------------------------------------------------------------------------
class SegmentMetric:
    def __init__(self):
        self.metricCode: Optional[str] = None
        self.metricName: Optional[str] = None
        self.value: Optional[float] = None
        self.yoyGrowth: Optional[float] = None
        self.confidenceScore: Optional[int] = 80
        self.sourceType: Optional[str] = None
        self.sourceLocation: Optional[str] = None
        self.currency: Optional[str] = None
        self.unit: Optional[str] = None
        self.period: Optional[str] = None
        self.segment: Optional["Segment"] = None

    def getMetricCode(self): return self.metricCode
    def getPeriod(self): return self.period
    def getValue(self): return self.value
    def getMetricName(self): return self.metricName
    def getCurrency(self): return self.currency
    def getUnit(self): return self.unit


# ---------------------------------------------------------------------------
# Segment
# ---------------------------------------------------------------------------
class Segment:
    def __init__(self, segmentName: Optional[str] = None, level: int = 1):
        self.segmentId: Optional[str] = None
        self.segmentName: Optional[str] = segmentName
        self.segmentCode: Optional[str] = None
        self.level: int = level
        self.sortOrder: int = 0
        self.parent: Optional["Segment"] = None
        self.children: List["Segment"] = []
        self.metrics: List[SegmentMetric] = []

    def addChild(self, child: "Segment"):
        child.parent = self
        self.children.append(child)

    def addMetric(self, metric: SegmentMetric):
        metric.segment = self
        self.metrics.append(metric)

    def getSegmentCode(self):
        return self.segmentCode

    def getSegmentName(self):
        return self.segmentName

    def getLevel(self):
        return self.level

    def getMetrics(self):
        return self.metrics

    def getChildren(self):
        return self.children

    def setMetrics(self, metrics: List[SegmentMetric]):
        self.metrics = metrics

    def getMetric(self, metricCode: str, period: Optional[str] = None) -> Optional[SegmentMetric]:
        """按 metricCode + period 查找指标。"""
        if metricCode is None:
            return None
        for m in self.metrics:
            if m.metricCode is not None and m.metricCode.lower() == metricCode.lower():
                if period is None or period == "" or period == m.period:
                    return m
        return None


# ---------------------------------------------------------------------------
# MetricDict
# ---------------------------------------------------------------------------
@dataclass
class MetricDict:
    metricCode: Optional[str] = None
    metricName: Optional[str] = None
    metricCategory: Optional[str] = None
    synonyms: List[str] = field(default_factory=list)
    formula: Optional[str] = None
    isStandard: bool = True

    def matches(self, text: Optional[str]) -> bool:
        if text is None:
            return False
        lower = text.lower().strip()
        if self.metricName and lower.find(self.metricName.lower()) >= 0:
            return True
        if self.metricCode and lower.find(self.metricCode.lower()) >= 0:
            return True
        for s in self.synonyms:
            if lower.find(s.lower()) >= 0:
                return True
        return False


# ---------------------------------------------------------------------------
# PDF column mapping
# ---------------------------------------------------------------------------
class Layout(Enum):
    SEGMENTS_AS_COLUMNS = "SEGMENTS_AS_COLUMNS"
    SEGMENTS_AS_ROWS = "SEGMENTS_AS_ROWS"
    SUBSEGMENT_MATRIX = "SUBSEGMENT_MATRIX"
    METRIC_BLOCKS = "METRIC_BLOCKS"
    # 行=分部、列=期间，但分部靠**行标签**（配置里的 segmentName/code/aliases）归属，
    # 不依赖行序。港股 MD&A 的「按業務線劃分的收入 / 收入成本」表属于这一类：
    # 同一张表里混着合计行、明细行（遊戲運營 / 網絡遊戲）与分部行，只能按标签挑。
    SEGMENTS_BY_LABEL = "SEGMENTS_BY_LABEL"


@dataclass
class MetricBlock:
    """多指标同表模式下，一个指标区块的头行关键字 → 标准指标码。"""
    keywords: List[str] = field(default_factory=list)
    metricCode: Optional[str] = None
    # 该区块数值在原始报表里以正数列示、需要取负（如部分报表成本行为正数）。默认不改符号。
    negate: bool = False


@dataclass
class RowDescriptor:
    """PDF 表格中一行的指标/分部映射描述。"""
    metricCode: Optional[str] = None
    subSegmentCode: Optional[str] = None
    abs: bool = False
    # 按列（L1 分部 code → 该列子分部 code）覆盖 subSegmentCode：用于同一行在不同一级分部下列示
    # 同名但需独立编码的二级分部（如美团 配送服務 在核心本地商業=DELIVERY、在新業務=NEW_DELIVERY）。
    # 为空或列未命中时回退 subSegmentCode。
    subSegmentCodes: Dict[str, str] = field(default_factory=dict)
    # Optional per-column period overrides for this row (same length as mapping columns).
    # Needed when P&L columns are current/prior half but balance-sheet columns are
    # current half / prior fiscal year-end.
    periodCodesByColumn: List[str] = field(default_factory=list)


@dataclass
class PdfColumnMapping:
    """PDF 表格列映射配置（layout + 行列描述符）。"""
    layout: Layout = Layout.SEGMENTS_AS_COLUMNS
    columnCount: int = 0
    segmentCodes: List[str] = field(default_factory=list)
    metricCodesByRow: List[str] = field(default_factory=list)
    # SEGMENTS_AS_ROWS 可选：同一行分部表里每列对应的指标（与 periodCodesByColumn 对齐）。
    metricCodesByColumn: List[str] = field(default_factory=list)
    periodCodesByColumn: List[str] = field(default_factory=list)
    metricCode: Optional[str] = None
    rowCount: int = 0
    filingPeriods: List[str] = field(default_factory=list)
    discardValues: bool = False
    rowDescriptors: List[RowDescriptor] = field(default_factory=list)
    periodCode: Optional[str] = None
    # SEGMENTS_BY_LABEL 专用：合计行的标签（如 總收入 / 總計）。命中后既用来校验
    # 各分部之和等于合计，也用于把同页形状相同的其它表（如"按總額/淨額確認的收入"）
    # 挡在映射之外——那些表没有合计行，或合计行名称不同。
    totalLabelAliases: List[str] = field(default_factory=list)


# ---------------------------------------------------------------------------
# CompanyConfig
# ---------------------------------------------------------------------------
@dataclass
class SegmentConfig:
    segmentCode: Optional[str] = None
    segmentName: Optional[str] = None
    aliases: List[str] = field(default_factory=list)
    level: int = 1
    parentCode: Optional[str] = None
    # Optional per-segment overrides (all additive; default behavior unchanged):
    #   matchExact: require the label to equal a name/alias instead of substring matching.
    #   metricCodes: None = infer all metrics, [] = extract none, list = whitelist.
    matchExact: bool = False
    metricCodes: Optional[List[str]] = None

    def matches(self, text: Optional[str]) -> bool:
        """判断文本是否命中该 segment（名称 / code / 别名）。"""
        if text is None:
            return False
        lower = text.lower().strip()
        if self.matchExact:
            names = [n.lower() for n in ([self.segmentName] + list(self.aliases)) if n]
            return lower in names
        if self.segmentName and lower.find(self.segmentName.lower()) >= 0:
            return True
        if self.segmentCode and lower.find(self.segmentCode.lower()) >= 0:
            return True
        for alias in self.aliases:
            if lower.find(alias.lower()) >= 0:
                return True
        return False


@dataclass
class MetricMappingRule:
    standardMetricCode: Optional[str] = None
    rawMetricNames: List[str] = field(default_factory=list)
    formula: Optional[str] = None


@dataclass
class CompanyConfig:
    companyCode: Optional[str] = None
    companyName: Optional[str] = None
    market: Optional[str] = None
    defaultCurrency: Optional[str] = None
    defaultUnit: Optional[str] = None
    # 按来源财报类型覆盖单位/币种，例如 TSM 6-K 平台表为「新台币千元」、
    # 20-F 为「新台币百万元」，裸 $ 会被通用解析器误判为 USD。
    unitByReportType: Dict[str, str] = field(default_factory=dict)
    currencyByReportType: Dict[str, str] = field(default_factory=dict)
    # True 时跳过「行标签必须命中指标名」的门槛：部分平台表把指标名写在
    # 表头/单元格而非行标签（TSM 6-K 的 "Platform / Net Revenue" 表）。
    skipMetricRowGate: bool = False
    # True 时不使用 GenericHtmlLayoutHandler 兜底。丰田的合并利润表 / 地区收入表里
    # 也有与分部同名的行（"Financial services"），通用兜底会把它们误当分部数据；
    # 这类公司的分部表由专用/自识别 handler 覆盖，不需要通用兜底。
    disableGenericFallback: bool = False
    includePeriodTypes: List[str] = field(default_factory=list)
    htmlLayout: Optional[str] = None
    # SINGLE_METRIC：一张表只承载一个指标（历史默认）。
    # MULTI_METRIC：一张表按区块头切换多个指标，区块内按行顺序归属分部。
    tableMode: str = "SINGLE_METRIC"
    fiscalYearEndMonth: int = 12
    """Fiscal year end month (1-12). Default 12 = December (calendar year).
       June FY-end companies (e.g. MSFT) use 6; March FY-end (e.g. BABA) use 3.
       This shifts month→quarter mapping so that the first month of the fiscal year maps to Q1."""
    segments: List[SegmentConfig] = field(default_factory=list)
    metricMappingRules: List[MetricMappingRule] = field(default_factory=list)
    pdfColumnMappings: List[PdfColumnMapping] = field(default_factory=list)
    metricBlocks: List[MetricBlock] = field(default_factory=list)
    segmentCodesByRow: List[str] = field(default_factory=list)
