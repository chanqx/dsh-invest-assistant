#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Fetch income / balance / cash-flow statements from Futu OpenD and dump JSON.

Bundled with dsh-invest-assistant so the plugin no longer depends on an external
skills tree.  Only the official ``futu`` SDK (futu-api) plus a running OpenD
client are required; everything else is standard library.

Usage:
    python fetch_statements_json.py <code> [--num N] [--output PATH]
    python fetch_statements_json.py --check        # environment probe only

The final stdout line is always a single JSON object.  On success:
    {"status": "ok"|"partial", "code": ..., "market": ..., "currency": ...,
     "output": "<absolute path>", "periods": {...}, "errors": {...}}
On failure (exit code 2):
    {"error": "...", "errorCode": "FUTU_SDK_MISSING"|"FUTU_OPEND_UNREACHABLE"|
     "FUTU_HOME_UNWRITABLE"|"FUTU_SDK_BROKEN"|"UNSUPPORTED_MARKET"|...,
     "python": "3.11.5", "hint": "..."}

Environment:
    FUTU_OPEND_HOST   OpenD host (default 127.0.0.1)
    FUTU_OPEND_PORT   OpenD port (default 11111)
    FUTU_SDK_MIN      minimum acceptable futu SDK version (default 10.4.6408)
    INVEST_ASSISTANT_WORKSPACE  default output directory base
"""

import argparse
import contextlib
import json
import os
import socket
import sys
import tempfile
import time
import traceback

STATEMENT_TYPES = {"income": 1, "balance": 2, "cashflow": 3}

# market -> (main_financial_type, cumulative, extra_single_quarter_type)
MARKET_PROFILES = {
    "US": (10, False, None),
    "HK": (11, True, 9),
    "SH": (11, True, 9),
    "SZ": (11, True, 9),
}

UNIT_DIVISOR = 1_000_000

# futu returns financial_type as a STRING (F10Type.to_string2); the plugin
# mapper needs the numeric F10 type it was built for.
FTYPE_NUMERIC = {
    "Q1": 1,
    "Q2": 2,
    "Q3": 3,
    "Q4": 4,
    "Q6": 5,
    "Q9": 6,
    "ANNUAL": 7,
    "QUARTERLY": 9,
    "QUARTERLY_ANNUAL": 10,
    "MUL_QUARTERLY": 11,
}

DEFAULT_SDK_MIN = "10.4.6408"


def _emit(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _failure(error_code, message, hint=None, **extra):
    """Build the machine-readable failure payload (shared by _fail and --check)."""
    payload = {"error": message, "errorCode": error_code}
    if hint:
        payload["hint"] = hint
    payload["python"] = "%d.%d.%d" % sys.version_info[:3]
    payload.update(extra)
    return payload


def _fail(error_code, message, hint=None, **extra):
    _emit(_failure(error_code, message, hint, **extra))
    sys.exit(2)


def _version_tuple(text):
    parts = []
    for chunk in str(text or "").strip().split("."):
        digits = "".join(ch for ch in chunk if ch.isdigit())
        parts.append(int(digits) if digits else 0)
    return tuple(parts)


def _ensure_home_writable():
    """The futu SDK writes logs to $HOME/.com.futunn.FutuOpenD/Log at import.

    A sandboxed or read-only HOME makes ``import futu`` die with PermissionError,
    so fall back to a private temp HOME and report it.
    """
    home = os.environ.get("HOME") or os.path.expanduser("~")
    probe_dir = os.path.join(home, ".com.futunn.FutuOpenD", "Log")
    try:
        os.makedirs(probe_dir, exist_ok=True)
        probe = os.path.join(probe_dir, ".dsh_write_probe")
        with open(probe, "w", encoding="utf-8") as fh:
            fh.write("ok")
        os.remove(probe)
        return home, None
    except Exception as exc:  # noqa: BLE001 - any OS error means "not writable"
        fallback = os.path.join(tempfile.gettempdir(), "dsh-invest-futu-home")
        try:
            os.makedirs(fallback, exist_ok=True)
        except Exception as exc2:  # noqa: BLE001
            _fail(
                "FUTU_HOME_UNWRITABLE",
                "HOME is not writable and no temporary fallback could be created: %s / %s" % (exc, exc2),
                hint="Set HOME to a writable directory, or run the plugin with a writable HOME.",
            )
        os.environ["HOME"] = fallback
        os.environ["USERPROFILE"] = fallback
        note = "HOME %r was not writable (%s); using %r for futu logs" % (home, exc, fallback)
        return fallback, note


def _import_futu(soft=False):
    """Import the futu SDK, converting its hard exits into readable errors.

    With soft=True it returns (None, home, note, failure_payload) instead of
    exiting, so --check can report the whole environment in one pass.
    """
    home, note = _ensure_home_writable()
    install_hint = "Install the SDK in this interpreter: <python> -m pip install futu-api"
    try:
        with contextlib.redirect_stdout(sys.stderr):
            import futu  # noqa: PLC0415 - imported lazily on purpose
    except SystemExit:
        payload = _failure(
            "FUTU_SDK_MISSING",
            "futu SDK could not be imported (a required dependency is missing).",
            hint=install_hint,
        )
    except PermissionError as exc:
        payload = _failure(
            "FUTU_HOME_UNWRITABLE",
            "futu SDK could not create its log directory: %s" % exc,
            hint="Make HOME writable (the SDK writes $HOME/.com.futunn.FutuOpenD/Log).",
        )
    except ImportError as exc:
        payload = _failure("FUTU_SDK_MISSING", "futu SDK is not installed: %s" % exc, hint=install_hint)
    except BaseException as exc:  # noqa: BLE001 - the SDK raises many things at import
        payload = _failure("FUTU_SDK_BROKEN", "importing futu failed: %s" % exc)
    else:
        return futu, home, note, None
    if soft:
        return None, home, note, payload
    _emit(payload)
    sys.exit(2)


def _opend_target():
    host = os.environ.get("FUTU_OPEND_HOST") or "127.0.0.1"
    raw_port = os.environ.get("FUTU_OPEND_PORT") or "11111"
    try:
        port = int(raw_port)
    except (TypeError, ValueError):
        port = 11111
    return host, port


def _probe_opend(host, port, timeout=2.0):
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def _f10_numeric(value):
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    text = str(value).strip().upper()
    if not text or text in ("NONE", "NULL", "-1"):
        return None
    if text.isdigit():
        return int(text)
    return FTYPE_NUMERIC.get(text)


def _safe_float(value):
    if value is None:
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _round(value, digits):
    number = _safe_float(value)
    return None if number is None else round(number, digits)


def _scale_items(reports):
    """Convert raw currency units to millions."""
    for report in reports:
        for item in report.get("items") or []:
            item["value"] = _round(item.get("value"), 6)
            if item["value"] is not None:
                item["value"] = round(item["value"] / UNIT_DIVISOR, 6)
    return reports


def fetch_statement(ctx, code, statement_key, financial_type, num):
    """Page through get_financials_statements until ``num`` reports are collected."""
    reports = []
    fields = []
    seen_fields = set()
    next_key = None
    while len(reports) < num:
        page_num = min(50, num - len(reports))
        ret, data = ctx.get_financials_statements(
            code,
            statement_type=STATEMENT_TYPES[statement_key],
            financial_type=financial_type,
            currency_code=None,
            next_key=next_key,
            num=page_num,
        )
        if ret != 0 or not isinstance(data, dict):
            raise RuntimeError("get_financials_statements failed: %s" % (data,))

        for entry in data.get("structure_list") or []:
            fid = entry.get("field_id")
            if fid is None or fid in seen_fields:
                continue
            seen_fields.add(fid)
            fields.append({"fieldId": fid, "name": entry.get("display_name") or ("field%s" % fid)})

        page_reports = data.get("report_list") or []
        for report in page_reports:
            items = []
            for item in report.get("item_list") or []:
                items.append(
                    {
                        "fieldId": item.get("field_id"),
                        "value": _round(item.get("data"), 6),
                        "yoy": _round(item.get("yoy"), 4),
                        "qoq": _round(item.get("qoq"), 4),
                    }
                )
            reports.append(
                {
                    "period": report.get("period_text"),
                    "periodEnd": report.get("date_time_str"),
                    "fiscalYear": report.get("fiscal_year"),
                    "ftype": _f10_numeric(report.get("financial_type")),
                    "currency": report.get("currency_code"),
                    "items": items,
                }
            )

        next_key = data.get("next_key")
        if not next_key or str(next_key) == "-1" or not page_reports:
            break
        time.sleep(1.0)  # OpenD rate limit: 30 requests / 30 s

    return {"fields": fields, "reports": reports}


def merge_statements(base, extra):
    if not base:
        return extra or {"fields": [], "reports": []}
    if not extra:
        return base
    known = set(f["fieldId"] for f in base.get("fields") or [])
    for field in extra.get("fields") or []:
        if field["fieldId"] not in known:
            known.add(field["fieldId"])
            base["fields"].append(field)
    index = {}
    for report in base.get("reports") or []:
        index[(report.get("periodEnd"), report.get("ftype"))] = report
    for report in extra.get("reports") or []:
        key = (report.get("periodEnd"), report.get("ftype"))
        if key not in index:
            index[key] = report
            base["reports"].append(report)
    base["reports"].sort(key=lambda r: str(r.get("periodEnd") or ""))
    return base


def default_output_path(code):
    base = os.environ.get("INVEST_ASSISTANT_WORKSPACE")
    if not base:
        base = os.path.join(tempfile.gettempdir(), "dsh-invest-assistant")
    target_dir = os.path.join(base, "temp")
    try:
        os.makedirs(target_dir, exist_ok=True)
    except OSError:
        target_dir = tempfile.gettempdir()
    safe = code.replace(".", "_").replace("/", "_")
    return os.path.join(target_dir, "%s_statements_%d.json" % (safe, int(time.time())))


def run_check():
    """Environment probe used by the Node bootstrap (no financial fetch)."""
    host, port = _opend_target()
    futu, home, note, failure = _import_futu(soft=True)
    result = {
        "ok": True,
        "python": "%d.%d.%d" % sys.version_info[:3],
        "pythonExecutable": sys.executable,
        "futu": getattr(futu, "__version__", None),
        "sdkMin": os.environ.get("FUTU_SDK_MIN") or DEFAULT_SDK_MIN,
        "home": home,
        "opend": {"host": host, "port": port, "reachable": _probe_opend(host, port)},
    }
    if note:
        result["notes"] = [note]
    if failure:
        # Report the SDK problem *and* the OpenD state in one payload.
        result["ok"] = False
        result["errorCode"] = failure.get("errorCode")
        result["error"] = failure.get("error")
        if failure.get("hint"):
            result["hint"] = failure["hint"]
    else:
        sdk_version = _version_tuple(result["futu"])
        min_version = _version_tuple(result["sdkMin"])
        if sdk_version and min_version and sdk_version < min_version:
            result["ok"] = False
            result["errorCode"] = "FUTU_SDK_OUTDATED"
            result["error"] = "futu SDK %s is older than %s" % (result["futu"], result["sdkMin"])
    if not result["opend"]["reachable"]:
        result["ok"] = False
        result["errorCode"] = result.get("errorCode") or "FUTU_OPEND_UNREACHABLE"
        result["hint"] = result.get("hint") or (
            "Start the Futu OpenD desktop client and log in (host %s port %s)." % (host, port)
        )
    _emit(result)
    return 0 if result["ok"] else 2


def main():
    argv = sys.argv[1:]
    if "--check" in argv:
        return run_check()

    parser = argparse.ArgumentParser(description="Fetch Futu financial statements as JSON")
    parser.add_argument("code", help="data-source code, e.g. US.AAPL / HK.00700 / SH.600519")
    parser.add_argument("--num", type=int, default=16, help="reports per statement (default 16)")
    parser.add_argument("--output", default=None, help="output JSON path")
    args = parser.parse_args(argv)

    code = (args.code or "").strip().upper()
    num = max(1, int(args.num or 16))
    market = code.split(".")[0] if "." in code else ""
    if market not in MARKET_PROFILES:
        _fail(
            "UNSUPPORTED_MARKET",
            "unsupported market %r (code must look like US.AAPL / HK.00700 / SH.600519)" % market,
            hint="futu only covers US / HK / SH / SZ markets.",
            code=code,
        )

    financial_type, cumulative, extra_type = MARKET_PROFILES[market]
    host, port = _opend_target()
    if not _probe_opend(host, port, timeout=3.0):
        _fail(
            "FUTU_OPEND_UNREACHABLE",
            "cannot connect to Futu OpenD at %s:%s" % (host, port),
            hint=(
                "Start the Futu OpenD client, log in, and make sure it listens on "
                "%s:%s (override with FUTU_OPEND_HOST / FUTU_OPEND_PORT)." % (host, port)
            ),
            code=code,
        )

    futu, home, note, _ = _import_futu()
    try:
        ctx = futu.OpenQuoteContext(host=host, port=port)
    except Exception as exc:  # noqa: BLE001
        _fail("FUTU_OPEND_UNREACHABLE", "OpenQuoteContext failed: %s" % exc, code=code)

    statements = {}
    errors = {}
    try:
        for key in ("income", "balance", "cashflow"):
            try:
                part = fetch_statement(ctx, code, key, financial_type, num)
                _scale_items(part["reports"])
                if cumulative and extra_type is not None:
                    try:
                        extra = fetch_statement(ctx, code, key, extra_type, num)
                        _scale_items(extra["reports"])
                        part = merge_statements(part, extra)
                    except Exception as exc:  # noqa: BLE001
                        errors[key + "_single"] = str(exc)
                statements[key] = part
            except Exception as exc:  # noqa: BLE001
                errors[key] = str(exc)
                statements[key] = {"fields": [], "reports": []}
    finally:
        try:
            ctx.close()
        except Exception:  # noqa: BLE001 - closing must never mask real errors
            pass

    currency = None
    for key in ("income", "balance", "cashflow"):
        for report in statements[key]["reports"]:
            if report.get("currency"):
                currency = report["currency"]
                break
        if currency:
            break

    doc = {
        "ticker": code.split(".")[1] if "." in code else code,
        "code": code,
        "market": market,
        "currency": currency,
        "unit": "million",
        "financialType": financial_type,
        "cumulative": cumulative,
        "statements": statements,
        "errors": errors,
    }
    if note:
        doc["notes"] = [note]

    output = args.output or default_output_path(code)
    output = os.path.abspath(os.path.expanduser(output))
    try:
        os.makedirs(os.path.dirname(output) or ".", exist_ok=True)
        with open(output, "w", encoding="utf-8") as fh:
            json.dump(doc, fh, ensure_ascii=False, indent=2)
    except OSError as exc:
        _fail("OUTPUT_UNWRITABLE", "cannot write %s: %s" % (output, exc), code=code)

    _emit(
        {
            "status": "ok" if not errors else "partial",
            "code": code,
            "market": market,
            "currency": currency,
            "output": output,
            "periods": {k: len(v["reports"]) for k, v in statements.items()},
            "errors": errors,
        }
    )
    return 0 if not errors else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except BaseException as exc:  # noqa: BLE001 - keep stdout JSON-clean
        traceback.print_exc(file=sys.stderr)
        _emit(
            {
                "error": "unhandled error: %s" % exc,
                "errorCode": "FUTU_UNKNOWN",
                "python": "%d.%d.%d" % sys.version_info[:3],
            }
        )
        sys.exit(2)

