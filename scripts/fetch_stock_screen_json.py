#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""条件选股 V2 (get_stock_screen) OpenD 侧车：把规范化 DSL 转成 StockScreenRequest。

与 fetch_option_chain_json.py 同构：最后一行 stdout 输出单个 JSON 对象；结果文档写到
--output 指定的路径。侧车只负责「组装 builder → 调 SDK → 原样吐出 items」，业务归一化、
市场前缀回拼与落盘由 JS 域层负责。

用法：
    python fetch_stock_screen_json.py --request '<json>' [--page-from 0] [--page-count 50] [--output PATH]
    python fetch_stock_screen_json.py --request @request.json ...
    python fetch_stock_screen_json.py --list-catalog [--categories simple,financial,...]

环境变量：FUTU_OPEND_HOST / FUTU_OPEND_PORT（默认 127.0.0.1:11111）。
"""

import argparse
import contextlib
import enum
import inspect
import json
import os
import re
import socket
import sys
import tempfile
import traceback

# ---------- protobuf 7.x 兼容垫片 ----------
# futu-api 10.x 的 pbjson.py 使用 field.label / field.has_default_value（protobuf<6 的
# 纯 Python descriptor API）；protobuf 7.x 的 upb 实现移除了这两个属性，导致所有 proto
# 查询报 "'google._upb._message.FieldDescriptor' object has no attribute 'label'"。
# futu-api 的依赖声明是 protobuf>=3.20.0 无上限，重装 venv 时极易踩到。这里在导入 futu
# 之前按需补回属性，让侧车在 protobuf 5.x / 7.x 下都能工作。

def _patch_protobuf_compat():
    patched = []
    try:
        from google.protobuf.descriptor import FieldDescriptor as PyFD
        classes = [PyFD]
        try:
            from google._upb import _message
            classes.append(_message.FieldDescriptor)
        except ImportError:
            pass
        for cls in classes:
            if not hasattr(cls, "label"):
                # proto2 labels: 1=optional 2=required 3=repeated
                cls.label = property(
                    lambda self: 3 if self.is_repeated else (2 if self.is_required else 1)
                )
                patched.append(cls.__module__ + ".FieldDescriptor.label")
    except Exception as exc:  # noqa: BLE001 - 兼容垫片失败不应阻止后续明确报错
        patched.append("skipped: %s" % exc)
    return patched


_PATCH_NOTES = _patch_protobuf_compat()


def _emit(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _fail(error_code, message, hint=None, **extra):
    payload = {"error": message, "errorCode": error_code}
    if hint:
        payload["hint"] = hint
    payload["python"] = "%d.%d.%d" % sys.version_info[:3]
    payload.update(extra)
    _emit(payload)
    sys.exit(2)


def _opend_target():
    host = os.environ.get("FUTU_OPEND_HOST") or "127.0.0.1"
    try:
        port = int(os.environ.get("FUTU_OPEND_PORT") or 11111)
    except (TypeError, ValueError):
        port = 11111
    return host, port


def _probe_opend(host, port, timeout=3.0):
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def _probe_writable(path):
    try:
        os.makedirs(path, exist_ok=True)
        probe = os.path.join(path, ".dsh_write_probe")
        with open(probe, "w", encoding="utf-8") as fh:
            fh.write("ok")
        os.remove(probe)
        return True
    except Exception:  # noqa: BLE001
        return False


def _ensure_log_dirs_writable():
    """futu SDK 写日志到 %APPDATA%/com.futunn.FutuOpenD/Log 与 $HOME/.com.futunn.FutuOpenD/Log。

    沙箱下这些目录可能不可写；把环境变量改指向 temp 下的可写目录（同期权链侧车）。
    """
    notes = []
    fallback = os.path.join(tempfile.gettempdir(), "dsh-invest-futu-home")
    for name, sub in (
        ("APPDATA", os.path.join("com.futunn.FutuOpenD", "Log")),
        ("HOME", os.path.join(".com.futunn.FutuOpenD", "Log")),
    ):
        base = os.environ.get(name)
        if not base:
            continue
        if _probe_writable(os.path.join(base, sub)):
            continue
        target = os.path.join(fallback, name.lower(), sub)
        if not _probe_writable(target):
            _fail(
                "FUTU_HOME_UNWRITABLE",
                "%s log dir is not writable and no temp fallback could be created" % name,
                hint="Set %s to a writable directory." % name,
            )
        # APPDATA 的日志根就是 %APPDATA%\com.futunn.FutuOpenD\Log，所以只能替换 APPDATA 本身；
        # HOME 同理。把 fallback/<name.lower()> 作为新的根。
        new_root = os.path.join(fallback, name.lower())
        os.environ[name] = new_root
        notes.append("%s -> %s" % (name, new_root))
    if "USERPROFILE" in os.environ and not _probe_writable(
        os.path.join(os.environ["USERPROFILE"], ".com.futunn.FutuOpenD", "Log")
    ):
        os.environ["USERPROFILE"] = os.path.join(fallback, "userprofile")
    return notes


def _import_futu():
    notes = _ensure_log_dirs_writable()
    install_hint = "Install the SDK in this interpreter: <python> -m pip install 'futu-api' 'protobuf<6'"
    try:
        with contextlib.redirect_stdout(sys.stderr):
            import futu  # noqa: PLC0415
            from futu.quote import stock_screen_const as const  # noqa: PLC0415
            from futu.quote.quote_query import StockScreenRequest  # noqa: PLC0415
    except ImportError as exc:
        _fail("FUTU_SDK_MISSING", "futu SDK is not installed: %s" % exc, hint=install_hint)
    except PermissionError as exc:
        _fail(
            "FUTU_HOME_UNWRITABLE",
            "futu SDK could not create its log directory: %s" % exc,
            hint="Make the futu log directory writable.",
        )
    except BaseException as exc:  # noqa: BLE001
        _fail("FUTU_SDK_BROKEN", "importing futu failed: %s" % exc, hint=install_hint)
    return futu, const, StockScreenRequest, notes


# ---------- 枚举解析 ----------

def _enum_names(enum_cls):
    return [m.name for m in enum_cls]


def _resolve_enum(enum_cls, value, field_path):
    if value is None:
        return None
    if isinstance(value, bool):
        raise ValueError("%s: boolean is not a valid enum" % field_path)
    if isinstance(value, int):
        return int(value)
    text = str(value).strip()
    if not text:
        return None
    for member in enum_cls:
        if member.name == text:
            return int(member)
    try:
        return int(text, 10)
    except ValueError:
        pass
    raise ValueError(
        "%s: unknown enum %r for %s; candidates: %s"
        % (field_path, value, enum_cls.__name__, ", ".join(_enum_names(enum_cls))[:400])
    )


FILTER_ENUMS = {
    "simpleField": "SimpleField",
    "simple": "SimpleProperty",
    "cumulative": "CumulativeProperty",
    "financial": "FinancialProperty",
    "indicatorPositional": "Indicator",
    "indicatorPattern": "Pattern",
    "featured": "FeaturedProperty",
    "broker": "BrokerProperty",
    "klineShape": "KlineShapeProperty",
    "option": "OptionProperty",
}

RETRIEVE_ENUMS = {
    "basic": "BasicProperty",
    "simple": "SimpleProperty",
    "cumulative": "CumulativeProperty",
    "financial": "FinancialProperty",
    "indicator": "Indicator",
    "featured": "FeaturedProperty",
    "broker": "BrokerProperty",
    "option": "OptionProperty",
    "klineShape": "KlineShapeProperty",
}

SORT_TYPE_TO_ENUM = {
    "basic": "BasicProperty",
    "simple": "SimpleProperty",
    "cumulative": "CumulativeProperty",
    "financial": "FinancialProperty",
    "indicator": "Indicator",
    "featured": "FeaturedProperty",
    "broker": "BrokerProperty",
    "option": "OptionProperty",
    "kline_shape": "KlineShapeProperty",
    "klineShape": "KlineShapeProperty",
}


def _enum_by_name(const, name, field_path):
    cls = getattr(const, name, None)
    if cls is None or not isinstance(cls, type) or not issubclass(cls, enum.IntEnum):
        raise ValueError("%s: unknown enum category %r" % (field_path, name))
    return cls


def _number(value, path):
    if value is None:
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        raise ValueError("%s: expected number, got %r" % (path, value))


def _integer(value, path):
    if value is None:
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        raise ValueError("%s: expected integer, got %r" % (field_path(path), value))


def field_path(path):
    return path


def _intervals(value, path):
    """把 DSL intervals 规范成 proto Interval 的 dict 列表。"""
    if value is None:
        return None
    if not isinstance(value, list):
        raise ValueError("%s must be an array" % path)
    out = []
    for i, raw in enumerate(value):
        if not isinstance(raw, dict):
            raise ValueError("%s[%d]: interval must be an object" % (path, i))
        item = {}
        # 支持 SDK 原生 filterMin/filterMax 或简化 lower/upper + inclusive
        for src_min, src_max in (("filterMin", "filterMax"), ("lower", "upper")):
            if src_min in raw or src_max in raw:
                inc_min = raw.get("minIncluded", raw.get("lowerIncluded", raw.get("includes", True)))
                inc_max = raw.get("maxIncluded", raw.get("upperIncluded", raw.get("includes", True)))
                if src_min in raw and raw[src_min] is not None:
                    item["filterMin"] = {"value": _number(raw[src_min], "%s[%d].%s" % (path, i, src_min)),
                                         "includes": bool(inc_min)}
                if src_max in raw and raw[src_max] is not None:
                    item["filterMax"] = {"value": _number(raw[src_max], "%s[%d].%s" % (path, i, src_max)),
                                         "includes": bool(inc_max)}
                break
        if "filterMin" in raw and isinstance(raw["filterMin"], dict):
            item["filterMin"] = {"value": _number(raw["filterMin"].get("value"), "%s[%d].filterMin" % (path, i)),
                                 "includes": bool(raw["filterMin"].get("includes", True))}
        if "filterMax" in raw and isinstance(raw["filterMax"], dict):
            item["filterMax"] = {"value": _number(raw["filterMax"].get("value"), "%s[%d].filterMax" % (path, i)),
                                 "includes": bool(raw["filterMax"].get("includes", True))}
        if "unit" in raw:
            item["unit"] = _integer(raw["unit"], "%s[%d].unit" % (path, i))
        if not item:
            raise ValueError("%s[%d]: empty interval" % (path, i))
        out.append(item)
    return out


def _value_set(value, const_name, path):
    if value is None:
        return None
    if not isinstance(value, list):
        raise ValueError("%s must be an array" % path)
    enum_cls = getattr(const_global, const_name, None) if False else None
    return [_integer(v, "%s[%d]" % (path, i)) for i, v in enumerate(value)]


# ---------- 请求组装 ----------

def build_request(request, const, StockScreenRequest, page_from, page_count):
    req = StockScreenRequest()
    req.page_from = int(page_from)
    req.page_count = int(page_count)

    filters = request.get("filters") or []
    if not isinstance(filters, list):
        raise ValueError("filters must be an array")
    for i, flt in enumerate(filters):
        path = "filters[%d]" % i
        if not isinstance(flt, dict):
            raise ValueError("%s must be an object" % path)
        kind = flt.get("kind")
        if kind not in FILTER_ENUMS:
            raise ValueError("%s.kind: unknown %r; valid: %s" % (path, kind, ", ".join(FILTER_ENUMS)))

        if kind == "simpleField":
            field = _resolve_enum(const.SimpleField, flt.get("field"), path + ".field")
            values = flt.get("values")
            if not isinstance(values, list) or not values:
                raise ValueError("%s.values must be a non-empty array" % path)
            if field == int(const.SimpleField.MARKET):
                values = [_resolve_enum(const.ScrMarket, v, path + ".values") for v in values]
            else:
                values = [_integer(v, path + ".values") for v in values]
            req.add_simple_field(field=field, values=values)

        elif kind == "plate":
            ids = flt.get("plateIds")
            if not isinstance(ids, list) or not ids:
                raise ValueError("%s.plateIds must be a non-empty array" % path)
            req.add_plate(plate_ids=[str(x) for x in ids], parent_plate_id=flt.get("parentPlateId"))

        elif kind in ("simple", "cumulative", "financial"):
            enum_cls = _enum_by_name(const, FILTER_ENUMS[kind], path + ".name")
            name = _resolve_enum(enum_cls, flt.get("name"), path + ".name")
            lower = _number(flt.get("lower"), path + ".lower")
            upper = _number(flt.get("upper"), path + ".upper")
            common = dict(
                lower=lower, upper=upper,
                lower_included=bool(flt.get("lowerIncluded", True)),
                upper_included=bool(flt.get("upperIncluded", True)),
            )
            if kind == "simple":
                if flt.get("unit") is not None:
                    common["unit"] = _integer(flt["unit"], path + ".unit")
                req.add_simple_property(name=name, **common)
            elif kind == "cumulative":
                common["days"] = _integer(flt.get("days", 1), path + ".days")
                if flt.get("continuousPeriod") is not None:
                    common["continuous_period"] = _integer(flt["continuousPeriod"], path + ".continuousPeriod")
                if flt.get("unit") is not None:
                    common["unit"] = _integer(flt["unit"], path + ".unit")
                req.add_cumulative_property(name=name, **common)
            else:
                for key, dest in (("term", "term"), ("year", "year"), ("duration", "duration"),
                                  ("periodAverage", "period_average"),
                                  ("futureDuration", "future_duration")):
                    if flt.get(key) is not None:
                        common[dest] = _integer(flt[key], path + "." + key)
                if flt.get("continuousPeriod") is not None:
                    common["continuous_period"] = _integer(flt["continuousPeriod"], path + ".continuousPeriod")
                if flt.get("unit") is not None:
                    common["unit"] = _integer(flt["unit"], path + ".unit")
                if common.get("term") is not None:
                    common["term"] = _resolve_enum(const.Term, common["term"], path + ".term")
                req.add_financial_property(name=name, **common)

        elif kind == "indicatorPositional":
            first = _resolve_enum(const.Indicator, flt.get("firstIndicatorName"), path + ".firstIndicatorName")
            period = _resolve_enum(const.Period, flt.get("periodType", flt.get("period")), path + ".periodType")
            position = _resolve_enum(const.Position, flt.get("position"), path + ".position")
            kwargs = dict(first_indicator_name=first, period_type=period, position=position)
            if flt.get("secondIndicator") is not None:
                kwargs["second_indicator"] = _resolve_enum(const.Indicator, flt["secondIndicator"], path + ".secondIndicator")
            if flt.get("continuousPeriod") is not None:
                kwargs["continuous_period"] = _integer(flt["continuousPeriod"], path + ".continuousPeriod")
            for key, dest in (("firstIndicatorParams", "first_indicator_params"),
                              ("secondIndicatorParams", "second_indicator_params")):
                if flt.get(key) is not None:
                    kwargs[dest] = [_integer(v, "%s.%s" % (path, key)) for v in flt[key]]
            if flt.get("intervals") is not None:
                kwargs["intervals"] = _intervals(flt["intervals"], path + ".intervals")
            req.add_indicator_positional(**kwargs)
            # SDK 的 add_indicator_positional 把 second_value 写成标量 int，但 proto 的
            # secondValue 是 repeated int32；pack_req→_dict_to_pb 会对标量 int 调用
            # .extend(int) 而报错。这里手动把它改成列表再打包。
            second = flt.get("value", flt.get("secondValue"))
            if second is not None:
                req._queries[-1][1]["secondValue"] = [_integer(second, path + ".value")]

        elif kind == "indicatorPattern":
            name = _resolve_enum(const.Pattern, flt.get("name"), path + ".name")
            period = _resolve_enum(const.Period, flt.get("periodType", flt.get("period")), path + ".periodType")
            kwargs = dict(name=name, period_type=period)
            if flt.get("continuousPeriod") is not None:
                kwargs["continuous_period"] = _integer(flt["continuousPeriod"], path + ".continuousPeriod")
            if flt.get("isMatching") is not None:
                kwargs["is_matching"] = bool(flt["isMatching"])
            if flt.get("subPatterns") is not None:
                kwargs["sub_patterns"] = [_integer(v, path + ".subPatterns") for v in flt["subPatterns"]]
            req.add_indicator_pattern(**kwargs)

        elif kind == "featured":
            name = _resolve_enum(const.FeaturedProperty, flt.get("name"), path + ".name")
            kwargs = dict(name=name)
            if flt.get("intervals") is not None:
                kwargs["intervals"] = _intervals(flt["intervals"], path + ".intervals")
            if flt.get("valueSet") is not None:
                kwargs["value_set"] = [_integer(v, path + ".valueSet") for v in flt["valueSet"]]
            for key, dest in (("period", "period"), ("rangePeriod", "range_period"),
                              ("firstCustomParam", "first_custom_param")):
                if flt.get(key) is not None:
                    kwargs[dest] = _integer(flt[key], path + "." + key)
            req.add_featured_property(**kwargs)

        elif kind == "broker":
            name = _resolve_enum(const.BrokerProperty, flt.get("name"), path + ".name")
            kwargs = dict(name=name)
            if flt.get("days") is not None:
                kwargs["days"] = _integer(flt["days"], path + ".days")
            if flt.get("param") is not None:
                kwargs["param"] = str(flt["param"])
            if flt.get("intervals") is not None:
                kwargs["intervals"] = _intervals(flt["intervals"], path + ".intervals")
            req.add_broker_holdings(**kwargs)

        elif kind == "klineShape":
            name = _resolve_enum(const.KlineShapeProperty, flt.get("name"), path + ".name")
            kwargs = dict(name=name)
            if flt.get("period") is not None:
                kwargs["period"] = _resolve_enum(const.Period, flt["period"], path + ".period")
            if flt.get("valueSet") is not None:
                kwargs["value_set"] = [_resolve_enum(const.KlineShapeType, v, path + ".valueSet") for v in flt["valueSet"]]
            req.add_kline_shape(**kwargs)

        elif kind == "option":
            name = _resolve_enum(const.OptionProperty, flt.get("name"), path + ".name")
            kwargs = dict(name=name)
            if flt.get("intervals") is not None:
                kwargs["intervals"] = _intervals(flt["intervals"], path + ".intervals")
            if flt.get("param") is not None:
                kwargs["param"] = flt["param"]
            if flt.get("period") is not None:
                kwargs["period"] = _resolve_enum(const.OptionHVPeriod, flt["period"], path + ".period")
            req.add_option(**kwargs)

    # ---- 取回属性 ----
    retrieve = request.get("retrieve") or []
    if not isinstance(retrieve, list):
        raise ValueError("retrieve must be an array")
    retrieve_map = {
        "basic": (const.BasicProperty, req.add_retrieve_basic),
        "simple": (const.SimpleProperty, req.add_retrieve_simple),
        "cumulative": (const.CumulativeProperty, req.add_retrieve_cumulative),
        "financial": (const.FinancialProperty, req.add_retrieve_financial),
        "indicator": (const.Indicator, req.add_retrieve_indicator),
        "featured": (const.FeaturedProperty, req.add_retrieve_featured),
        "broker": (const.BrokerProperty, req.add_retrieve_broker),
        "option": (const.OptionProperty, req.add_retrieve_option),
        "klineShape": (const.KlineShapeProperty, req.add_retrieve_kline_shape),
    }
    for i, item in enumerate(retrieve):
        path = "retrieve[%d]" % i
        if isinstance(item, str):
            item = {"type": item.split(".")[0], "name": item.split(".", 1)[1] if "." in item else item}
        if not isinstance(item, dict):
            raise ValueError("%s must be a string or object" % path)
        rtype = item.get("type")
        if rtype not in retrieve_map:
            raise ValueError("%s.type: unknown %r; valid: %s" % (path, rtype, ", ".join(retrieve_map)))
        enum_cls, add = retrieve_map[rtype]
        name = _resolve_enum(enum_cls, item.get("name"), path + ".name")
        kwargs = {}
        if rtype == "cumulative":
            if item.get("days") is not None:
                kwargs["days"] = _integer(item["days"], path + ".days")
            if item.get("periodAverage") is not None:
                kwargs["period_average"] = _integer(item["periodAverage"], path + ".periodAverage")
        elif rtype == "financial":
            for key, dest in (("term", "term"), ("year", "year"), ("duration", "duration"),
                              ("periodAverage", "period_average"), ("futureDuration", "future_duration")):
                if item.get(key) is not None:
                    kwargs[dest] = _integer(item[key], path + "." + key)
            if kwargs.get("term") is not None:
                kwargs["term"] = _resolve_enum(const.Term, kwargs["term"], path + ".term")
        elif rtype == "indicator":
            if item.get("period") is not None:
                kwargs["period"] = _resolve_enum(const.Period, item["period"], path + ".period")
            if item.get("indicatorParams") is not None:
                kwargs["indicator_params"] = [_integer(v, path + ".indicatorParams") for v in item["indicatorParams"]]
        elif rtype == "featured":
            for key, dest in (("period", "period"), ("rangePeriod", "range_period"),
                              ("firstCustomParam", "first_custom_param")):
                if item.get(key) is not None:
                    kwargs[dest] = _integer(item[key], path + "." + key)
        elif rtype == "broker":
            if item.get("days") is not None:
                kwargs["days"] = _integer(item["days"], path + ".days")
            if item.get("param") is not None:
                kwargs["param"] = str(item["param"])
        elif rtype == "option":
            if item.get("param") is not None:
                kwargs["param"] = item["param"]
            if item.get("period") is not None:
                kwargs["period"] = _resolve_enum(const.OptionHVPeriod, item["period"], path + ".period")
        elif rtype == "klineShape":
            if item.get("period") is not None:
                kwargs["period"] = _resolve_enum(const.Period, item["period"], path + ".period")
        add(name=name, **kwargs)

    # ---- 排序 ----
    sort = request.get("sort") or []
    if not isinstance(sort, list):
        raise ValueError("sort must be an array")
    if len(sort) == 1:
        entry = sort[0]
        direction = _resolve_enum(const.ScrSortDir, entry.get("direction", "ASC"), "sort[0].direction")
        ptype = entry.get("type")
        if ptype not in SORT_TYPE_TO_ENUM:
            raise ValueError("sort[0].type: unknown %r" % ptype)
        enum_cls = _enum_by_name(const, SORT_TYPE_TO_ENUM[ptype], "sort[0].type")
        params = dict(entry.get("params") or {})
        params["name"] = _resolve_enum(enum_cls, params.get("name"), "sort[0].params.name")
        req.set_sort(direction=direction, property_type=ptype if ptype != "klineShape" else "kline_shape",
                     property_params=params)
    elif len(sort) > 1:
        for i, entry in enumerate(sort):
            path = "sort[%d]" % i
            direction = _resolve_enum(const.ScrSortDir, entry.get("direction", "ASC"), path + ".direction")
            ptype = entry.get("type")
            if ptype not in SORT_TYPE_TO_ENUM:
                raise ValueError("%s.type: unknown %r" % (path, ptype))
            enum_cls = _enum_by_name(const, SORT_TYPE_TO_ENUM[ptype], path + ".type")
            params = dict(entry.get("params") or {})
            params["name"] = _resolve_enum(enum_cls, params.get("name"), path + ".params.name")
            req.add_sort(direction=direction, property_type=ptype if ptype != "klineShape" else "kline_shape",
                         property_params=params)
    return req


# ---------- 目录 ----------

CATALOG_CLASSES = [
    "ScrMarket", "ScrSortDir", "Period", "Position", "Term", "RangePeriod",
    "RecentDuration", "FutureDuration", "CashFlowPeriod", "OptionHVPeriod",
    "SimpleField", "BasicProperty", "SimpleProperty", "CumulativeProperty",
    "FinancialProperty", "Indicator", "Pattern", "FeaturedProperty",
    "BrokerProperty", "KlineShapeProperty", "KlineShapeType", "OptionProperty",
]


def build_catalog(const, categories=None):
    wanted = categories or CATALOG_CLASSES
    source = inspect.getsource(const)
    comments = {}
    for match in re.finditer(r"^\s{4}([A-Z][A-Z0-9_]*)\s*=\s*\d+\s*(?:#\s*(.*))?$", source, re.M):
        comments[match.group(1)] = (match.group(2) or "").strip()
    out = {}
    for name in wanted:
        cls = getattr(const, name, None)
        if cls is None or not isinstance(cls, type) or not issubclass(cls, enum.IntEnum):
            raise ValueError("unknown catalog category %r" % name)
        out[name] = [
            {"name": member.name, "value": int(member), "comment": comments.get(member.name, "")}
            for member in cls
        ]
    return out


# ---------- 主流程 ----------

def _load_request(raw):
    if raw.startswith("@"):
        with open(os.path.abspath(os.path.expanduser(raw[1:])), "r", encoding="utf-8-sig") as fh:
            return json.load(fh)
    return json.loads(raw)


def main():
    parser = argparse.ArgumentParser(description="Futu stock screen V2 -> JSON")
    parser.add_argument("--request", help="JSON DSL or @path")
    parser.add_argument("--page-from", type=int, default=0)
    parser.add_argument("--page-count", type=int, default=50)
    parser.add_argument("--output", help="output JSON path")
    parser.add_argument("--list-catalog", action="store_true")
    parser.add_argument("--categories", help="comma-separated catalog classes")
    parser.add_argument("--sdk-min", default=os.environ.get("FUTU_SDK_MIN", ""))
    args = parser.parse_args()

    futu, const, StockScreenRequest, log_notes = _import_futu()
    sdk_version = getattr(futu, "__version__", None) or "unknown"
    catalog = None
    if args.list_catalog:
        cats = [c.strip() for c in args.categories.split(",") if c.strip()] if args.categories else None
        try:
            catalog = build_catalog(const, cats)
        except ValueError as exc:
            _fail("CATALOG_ERROR", str(exc))
        _emit({
            "status": "ok",
            "catalog": catalog,
            "sdkVersion": sdk_version,
            "categories": list(catalog),
            "notes": _PATCH_NOTES + log_notes,
        })
        return 0

    if not args.request:
        _fail("REQUEST_REQUIRED", "--request is required (or use --list-catalog)")
    try:
        request = _load_request(args.request)
    except (OSError, ValueError) as exc:
        _fail("REQUEST_INVALID", "cannot parse --request: %s" % exc)
    if not isinstance(request, dict):
        _fail("REQUEST_INVALID", "--request must decode to an object")

    host, port = _opend_target()
    if not _probe_opend(host, port):
        _fail(
            "FUTU_OPEND_UNREACHABLE",
            "OpenD %s:%d is not reachable" % (host, port),
            hint="Start and log in to Futu OpenD, then retry (invest_env_check for diagnosis).",
            host=host,
            port=port,
        )

    try:
        req = build_request(request, const, StockScreenRequest, args.page_from, args.page_count)
    except ValueError as exc:
        _fail("REQUEST_INVALID", str(exc))

    context = None
    try:
        with contextlib.redirect_stdout(sys.stderr):
            context = futu.OpenQuoteContext(host=host, port=port)
            ret, data = context.get_stock_screen(req)
    except Exception as exc:  # noqa: BLE001
        _fail("FUTU_SCREEN_FAILED", "get_stock_screen raised: %s" % exc)
    finally:
        if context is not None:
            try:
                context.close()
            except Exception:  # noqa: BLE001
                pass

    if ret != futu.RET_OK:
        _fail("FUTU_SCREEN_FAILED", "get_stock_screen failed: %s" % data)

    last_page, all_count, items = data
    doc = {
        "request": request,
        "pageFrom": args.page_from,
        "pageCount": args.page_count,
        "lastPage": bool(last_page),
        "allCount": int(all_count),
        "items": items,
        "errors": [],
    }
    output = os.path.abspath(os.path.expanduser(args.output or os.path.join(tempfile.gettempdir(), "stock-screen.json")))
    try:
        os.makedirs(os.path.dirname(output) or ".", exist_ok=True)
        with open(output, "w", encoding="utf-8") as fh:
            json.dump(doc, fh, ensure_ascii=False, indent=2)
    except OSError as exc:
        _fail("OUTPUT_UNWRITABLE", "cannot write %s: %s" % (output, exc))

    _emit({
        "status": "ok",
        "output": output,
        "pageFrom": args.page_from,
        "pageCount": args.page_count,
        "lastPage": bool(last_page),
        "allCount": int(all_count),
        "count": len(items),
        "sdkVersion": sdk_version,
        "notes": _PATCH_NOTES + log_notes,
    })
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except BaseException as exc:  # noqa: BLE001
        traceback.print_exc(file=sys.stderr)
        _emit({
            "error": "unhandled error: %s" % exc,
            "errorCode": "FUTU_UNKNOWN",
            "python": "%d.%d.%d" % sys.version_info[:3],
        })
        sys.exit(2)
