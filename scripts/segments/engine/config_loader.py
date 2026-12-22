# -*- coding: utf-8 -*-
"""公司配置加载器：从 config/segment/extraction/<TICKER>.json 读取 CompanyConfig。"""
from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Optional

from .model import (
    CompanyConfig,
    Layout,
    MetricBlock,
    MetricMappingRule,
    PdfColumnMapping,
    RowDescriptor,
    SegmentConfig,
)

logger = logging.getLogger(__name__)


DEFAULT_CONFIG_DIR = (
    Path(__file__).resolve().parents[3] / "config" / "segment" / "extraction"
)


class CompanyConfigLoader:
    def __init__(self, config_dir: Optional[Path] = None):
        self.config_dir: Path = Path(config_dir) if config_dir else DEFAULT_CONFIG_DIR

    def loadConfig(self, companyCode: str) -> Optional[CompanyConfig]:
        logger.info("Loading config for company: %s", companyCode)
        for candidate in (companyCode, companyCode.lower(), companyCode.upper()):
            fpath = self.config_dir / f"{candidate}.json"
            if fpath.exists():
                with fpath.open("r", encoding="utf-8") as f:
                    data = json.load(f)
                return self._from_dict(data)
        logger.warning("Config file not found for company: %s", companyCode)
        return None

    def loadFromFile(self, config_file: Path) -> Optional[CompanyConfig]:
        with Path(config_file).open("r", encoding="utf-8") as f:
            return self._from_dict(json.load(f))

    def _from_dict(self, data: dict) -> CompanyConfig:
        cfg = CompanyConfig(
            companyCode=data.get("companyCode"),
            companyName=data.get("companyName"),
            market=data.get("market"),
            defaultCurrency=data.get("defaultCurrency"),
            defaultUnit=data.get("defaultUnit"),
            unitByReportType=dict(data.get("unitByReportType") or {}),
            currencyByReportType=dict(data.get("currencyByReportType") or {}),
            skipMetricRowGate=bool(data.get("skipMetricRowGate", False)),
            disableGenericFallback=bool(data.get("disableGenericFallback", False)),
            includePeriodTypes=list(data.get("includePeriodTypes") or []),
            htmlLayout=data.get("htmlLayout"),
            tableMode=str(data.get("tableMode") or "SINGLE_METRIC").upper(),
            fiscalYearEndMonth=int(data.get("fiscalYearEndMonth") or 12),
        )
        for sc in data.get("segments") or []:
            cfg.segments.append(SegmentConfig(
                segmentCode=sc.get("segmentCode"),
                segmentName=sc.get("segmentName"),
                aliases=list(sc.get("aliases") or []),
                level=int(sc.get("level") or 1),
                parentCode=sc.get("parentCode"),
                matchExact=bool(sc.get("matchExact", False)),
                metricCodes=list(sc["metricCodes"]) if "metricCodes" in sc else None,
            ))
        for rule in data.get("metricMappingRules") or []:
            cfg.metricMappingRules.append(MetricMappingRule(
                standardMetricCode=rule.get("standardMetricCode"),
                rawMetricNames=list(rule.get("rawMetricNames") or []),
                formula=rule.get("formula"),
            ))
        for m in data.get("pdfColumnMappings") or []:
            cfg.pdfColumnMappings.append(self._pdf_mapping_from_dict(m))
        for b in data.get("metricBlocks") or []:
            cfg.metricBlocks.append(MetricBlock(
                keywords=[str(k) for k in (b.get("keywords") or []) if k],
                metricCode=b.get("metricCode"),
                negate=bool(b.get("negate", False)),
            ))
        cfg.segmentCodesByRow = [str(c) for c in (data.get("segmentCodesByRow") or []) if c]
        return cfg

    @staticmethod
    def _pdf_mapping_from_dict(m: dict) -> PdfColumnMapping:
        layout_str = m.get("layout", "SEGMENTS_AS_COLUMNS")
        try:
            layout = Layout(layout_str)
        except ValueError:
            layout = Layout.SEGMENTS_AS_COLUMNS
        row_descs = []
        for rd in m.get("rowDescriptors") or []:
            sub_by_col = rd.get("subSegmentCodes")
            row_descs.append(RowDescriptor(
                metricCode=rd.get("metricCode"),
                subSegmentCode=rd.get("subSegmentCode"),
                abs=bool(rd.get("abs", False)),
                subSegmentCodes=dict(sub_by_col) if isinstance(sub_by_col, dict) else {},
                periodCodesByColumn=[str(c) for c in (rd.get("periodCodesByColumn") or [])],
            ))
        return PdfColumnMapping(
            layout=layout,
            columnCount=int(m.get("columnCount") or 0),
            segmentCodes=list(m.get("segmentCodes") or []),
            metricCodesByRow=list(m.get("metricCodesByRow") or []),
            metricCodesByColumn=list(m.get("metricCodesByColumn") or []),
            periodCodesByColumn=list(m.get("periodCodesByColumn") or []),
            metricCode=m.get("metricCode"),
            rowCount=int(m.get("rowCount") or 0),
            filingPeriods=list(m.get("filingPeriods") or []),
            discardValues=bool(m.get("discardValues", False)),
            rowDescriptors=row_descs,
            periodCode=m.get("periodCode"),
            totalLabelAliases=[str(a) for a in (m.get("totalLabelAliases") or []) if a],
        )
