#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Fetch corporate actions (dividends / buybacks) and issued shares from Futu OpenD.

Companion to fetch_statements_json.py; shares its --check / final-JSON-line
protocol so the Node bootstrap (lib/infra/futu) can probe and parse it the same
way.  Only the official futu SDK plus a running OpenD client are required.

Usage:
    python fetch_corporate_actions_json.py <code> [--years N] [--output PATH]
    python fetch_corporate_actions_json.py --check

Final stdout line is always a single JSON object.
"""

import argparse
import contextlib
import json
import math
import os
import re
import socket
import sys
import tempfile
import time
import traceback

DEFAULT_SDK_MIN = "10.4.6408"


def _emit(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _failure(error_code, message, hint=None, **extra):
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
    home = os.environ.get("HOME") or os.path.expanduser("~")
    probe_dir = os.path.join(home, ".com.futunn.FutuOpenD", "Log")
    try:
        os.makedirs(probe_dir, exist_ok=True)
        probe = os.path.join(probe_dir, ".dsh_write_probe")
        with open(probe, "w", encoding="utf-8") as fh:
            fh.write("ok")
        os.remove(probe)
        return home, None
    except Exception as exc:  # noqa: BLE001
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
    home, note = _ensure_home_writable()
    install_hint = "Install the SDK in this interpreter: <python> -m pip install futu-api"
    try:
        with contextlib.redirect_stdout(sys.stderr):
            import futu  # noqa: PLC0415
    except SystemExit:
        payload = _failure("FUTU_SDK_MISSING", "futu SDK could not be imported (a required dependency is missing).", hint=install_hint)
    except PermissionError as exc:
        payload = _failure("FUTU_HOME_UNWRITABLE", "futu SDK could not create its log directory: %s" % exc, hint="Make HOME writable (the SDK writes $HOME/.com.futunn.FutuOpenD/Log).")
    except ImportError as exc:
        payload = _failure("FUTU_SDK_MISSING", "futu SDK is not installed: %s" % exc, hint=install_hint)
    except BaseException as exc:  # noqa: BLE001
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


def _plain(value):
    """Recursively convert numpy/pandas values to JSON-safe Python scalars."""
    if value is None or isinstance(value, (bool, str)):
        return value
    if isinstance(value, int):
        return int(value)
    if isinstance(value, float):
        # Futu emits NaN for absent dates / floors. NaN is not valid JSON, so a
        # single missing pay_date would otherwise make the whole document
        # unreadable to the Node side. Map non-finite numbers to null.
        if math.isnan(value) or math.isinf(value):
            return None
        return float(value)
    if hasattr(value, "item"):  # numpy scalar
        try:
            return _plain(value.item())
        except Exception:  # noqa: BLE001
            pass
    if isinstance(value, dict):
        return {str(k): _plain(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_plain(v) for v in value]
    try:
        import pandas as pd  # noqa: PLC0415
        if isinstance(value, pd.DataFrame):
            return _plain(value.to_dict("records"))
        if isinstance(value, pd.Series):
            return _plain(value.to_dict())
    except Exception:  # noqa: BLE001
        pass
    return str(value)


def _date_year(value):
    m = re.search(r"(\d{4})", str(value or ""))
    return int(m.group(1)) if m else None


def fetch_issued_shares(ctx, code):
    ret, data = ctx.get_market_snapshot([code])
    if ret != 0:
        raise RuntimeError("get_market_snapshot failed: %s" % (data,))
    recs = _plain(data)
    row = recs[0] if isinstance(recs, list) and recs else recs
    if not isinstance(row, dict):
        return None, {}
    shares = row.get("issued_shares")
    if shares is not None:
        try:
            shares = int(float(shares))
        except (TypeError, ValueError):
            shares = None
    extra = {k: row.get(k) for k in ("dividend_ttm", "dividend_lfy", "currency") if row.get(k) is not None}
    return shares, extra


def fetch_dividends(ctx, code, start_year):
    ret, data = ctx.get_corporate_actions_dividends(code)
    if ret != 0 or not isinstance(data, dict):
        raise RuntimeError("get_corporate_actions_dividends failed: %s" % (data,))
    out = []
    for item in data.get("dividend_list") or []:
        row = _plain(item)
        year = _date_year(row.get("pub_date"))
        if start_year and year and year < start_year:
            continue
        out.append(row)
    return out


def fetch_buybacks(ctx, code, start_year):
    out = []
    next_key = None
    while True:
        ret, data = ctx.get_corporate_actions_buybacks(code, next_key=next_key)
        if ret != 0 or not isinstance(data, dict):
            raise RuntimeError("get_corporate_actions_buybacks failed: %s" % (data,))
        # get_corporate_actions_buybacks returns DataFrames: a bare `or []`
        # would raise "truth value of a DataFrame is ambiguous". _plain()
        # converts them to a list of records first.
        for item in _plain(data.get("hk_buy_back_list")) or []:
            row = _plain(item)
            year = _date_year(row.get("publ_date_str") or row.get("pub_date"))
            if start_year and year and year < start_year:
                continue
            out.append(row)
        for item in _plain(data.get("a_buy_back_list")) or []:
            row = _plain(item)
            year = _date_year(row.get("publ_date_str") or row.get("pub_date"))
            if start_year and year and year < start_year:
                continue
            out.append(row)
        next_key = data.get("next_key")
        if not next_key or str(next_key) == "-1":
            break
        time.sleep(1.0)  # OpenD rate limit: 30 requests / 30 s
    return out


def fetch_splits(ctx, code):
    """Stock splits / reverse splits. Not year-filtered: every split after an
    old dividend's date still changes the current share count relative to the
    shares that dividend was paid on."""
    out = []
    next_key = None
    while True:
        ret, data = ctx.get_corporate_actions_stock_splits(code, next_key=next_key)
        if ret != 0 or not isinstance(data, dict):
            raise RuntimeError("get_corporate_actions_stock_splits failed: %s" % (data,))
        for item in _plain(data.get("split_list")) or []:
            out.append(_plain(item))
        next_key = data.get("next_key")
        if not next_key or str(next_key) == "-1":
            break
        time.sleep(1.0)  # OpenD rate limit: 30 requests / 30 s
    return out


def run_check():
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
        result["hint"] = result.get("hint") or ("Start the Futu OpenD desktop client and log in (host %s port %s)." % (host, port))
    _emit(result)
    return 0 if result["ok"] else 2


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
    return os.path.join(target_dir, "%s_corporate_actions_%d.json" % (safe, int(time.time())))


def main():
    argv = sys.argv[1:]
    if "--check" in argv:
        return run_check()

    parser = argparse.ArgumentParser(description="Fetch Futu corporate actions as JSON")
    parser.add_argument("code", help="data-source code, e.g. US.AAPL / HK.00700 / SH.600519")
    parser.add_argument("--years", type=int, default=8, help="history window in years (default 8)")
    parser.add_argument("--output", default=None, help="output JSON path")
    args = parser.parse_args(argv)

    code = (args.code or "").strip().upper()
    market = code.split(".")[0] if "." in code else ""
    if market not in ("US", "HK", "SH", "SZ"):
        _fail("UNSUPPORTED_MARKET", "unsupported market %r (code must look like US.AAPL / HK.00700 / SH.600519)" % market, hint="futu only covers US / HK / SH / SZ markets.", code=code)

    host, port = _opend_target()
    if not _probe_opend(host, port, timeout=3.0):
        _fail("FUTU_OPEND_UNREACHABLE", "cannot connect to Futu OpenD at %s:%s" % (host, port), hint="Start the Futu OpenD client, log in, and make sure it listens on %s:%s (override with FUTU_OPEND_HOST / FUTU_OPEND_PORT)." % (host, port), code=code)

    futu, home, note, _ = _import_futu()
    try:
        ctx = futu.OpenQuoteContext(host=host, port=port)
    except Exception as exc:  # noqa: BLE001
        _fail("FUTU_OPEND_UNREACHABLE", "OpenQuoteContext failed: %s" % exc, code=code)

    years = max(1, int(args.years or 8))
    start_year = time.localtime().tm_year - years + 1

    errors = {}
    issued_shares = None
    snapshot = {}
    dividends = []
    buybacks = []
    splits = []

    try:
        issued_shares, snapshot = fetch_issued_shares(ctx, code)
    except Exception as exc:  # noqa: BLE001
        errors["snapshot"] = str(exc)

    try:
        dividends = fetch_dividends(ctx, code, start_year)
    except Exception as exc:  # noqa: BLE001
        errors["dividends"] = str(exc)

    try:
        buybacks = fetch_buybacks(ctx, code, start_year)
    except Exception as exc:  # noqa: BLE001
        errors["buybacks"] = str(exc)

    try:
        splits = fetch_splits(ctx, code)
    except Exception as exc:  # noqa: BLE001
        errors["splits"] = str(exc)

    try:
        ctx.close()
    except Exception:  # noqa: BLE001
        pass

    doc = {
        "code": code,
        "market": market,
        "issuedShares": issued_shares,
        "snapshot": snapshot,
        "dividends": dividends,
        "buybacks": buybacks,
        "splits": splits,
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

    _emit({
        "status": "ok" if not errors else "partial",
        "code": code,
        "market": market,
        "output": output,
        "issuedShares": issued_shares,
        "dividends": len(dividends),
        "buybacks": len(buybacks),
        "splits": len(splits),
        "errors": errors,
    })
    return 0 if not errors else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except BaseException as exc:  # noqa: BLE001
        traceback.print_exc(file=sys.stderr)
        _emit({"error": "unhandled error: %s" % exc, "errorCode": "FUTU_UNKNOWN", "python": "%d.%d.%d" % sys.version_info[:3]})
        sys.exit(2)
