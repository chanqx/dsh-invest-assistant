#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Fetch one or more market snapshots (price / valuation / size) from Futu OpenD as JSON.

Companion to fetch_statements_json.py and fetch_corporate_actions_json.py; shares
their final-JSON-line protocol so the Node bootstrap (lib/infra/futu) probes and
parses it the same way. Only the official futu SDK plus a running OpenD client
are required; everything else is standard library.

Usage:
    python fetch_snapshot_json.py <code[,code...]> [--output PATH]

    Each code is a data-source code, e.g. HK.00700 / US.AAPL / SH.600519.
    Comma-separated codes use one SDK call and keep per-symbol failures in
    the output document under `snapshots`.

Final stdout line is always a single JSON object. On success:
    {"status": "ok"|"partial", "code": "HK.00700", "market": "HK",
     "currency": "HKD", "output": "<absolute path>", "lastPrice": 339.2,
     "errors": {}}
On failure (exit code 2):
    {"error": "...", "errorCode": "FUTU_SDK_MISSING"|"FUTU_OPEND_UNREACHABLE"|
     "UNSUPPORTED_MARKET"|"SNAPSHOT_EMPTY"|..., "python": "3.11.5", "hint": "..."}

Environment:
    FUTU_OPEND_HOST   OpenD host (default 127.0.0.1)
    FUTU_OPEND_PORT   OpenD port (default 11111)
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

SUPPORTED_MARKETS = {"US", "HK", "SH", "SZ"}
# The SDK reports values in the listing currency but never states it per market.
MARKET_CURRENCY = {"HK": "HKD", "US": "USD", "SH": "CNY", "SZ": "CNY"}

# Snapshot column -> output key. Only the quote / size / valuation fields are
# mapped: the derivative columns (warrant / option / index / future / trust) are
# irrelevant to a stock diagnosis and would only confuse the reader.
FIELD_MAP = {
    "name": "name",
    "update_time": "updateTime",
    "last_price": "lastPrice",
    "prev_close_price": "prevClose",
    "open_price": "openPrice",
    "high_price": "highPrice",
    "low_price": "lowPrice",
    "volume": "volume",
    "turnover": "turnover",
    "turnover_rate": "turnoverRate",
    "amplitude": "amplitude",
    "volume_ratio": "volumeRatio",
    "avg_price": "avgPrice",
    "highest52weeks_price": "high52w",
    "lowest52weeks_price": "low52w",
    "highest_history_price": "highHistory",
    "listing_date": "listingDate",
    "lot_size": "lotSize",
    "sec_status": "secStatus",
    "suspension": "suspension",
    "issued_shares": "issuedShares",
    "outstanding_shares": "outstandingShares",
    "total_market_val": "totalMarketVal",
    "circular_market_val": "circularMarketVal",
    "net_asset": "netAsset",
    "net_profit": "netProfit",
    "earning_per_share": "eps",
    "net_asset_per_share": "bps",
    "pe_ratio": "pe",
    "pe_ttm_ratio": "peTtm",
    "pb_ratio": "pb",
    "ey_ratio": "eyRatio",
    "dividend_ttm": "dividendTtm",
    "dividend_ratio_ttm": "dividendYieldTtm",
    "dividend_lfy": "dividendLfy",
    "dividend_lfy_ratio": "dividendYieldLfy",
}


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


def _ensure_home_writable():
    """The SDK writes $HOME/.com.futunn.FutuOpenD/Log; fall back when HOME is read-only."""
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


def _import_futu():
    home, note = _ensure_home_writable()
    install_hint = "Install the SDK in this interpreter: <python> -m pip install futu-api"
    try:
        with contextlib.redirect_stdout(sys.stderr):
            import futu  # noqa: PLC0415
    except ImportError as exc:
        _fail("FUTU_SDK_MISSING", "futu SDK is not installed: %s" % exc, hint=install_hint)
    except PermissionError as exc:
        _fail(
            "FUTU_HOME_UNWRITABLE",
            "futu SDK could not create its log directory: %s" % exc,
            hint="Make HOME writable (the SDK writes $HOME/.com.futunn.FutuOpenD/Log).",
        )
    except BaseException as exc:  # noqa: BLE001
        _fail("FUTU_SDK_BROKEN", "importing futu failed: %s" % exc)
    return futu, home, note


def _num(value):
    """Coerce a numpy/pandas scalar to float, folding NaN/inf/'N/A' to None."""
    if value is None:
        return None
    if isinstance(value, bool):
        return value
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    if num != num or num in (float("inf"), float("-inf")):
        return None
    return num


def _row_to_dict(data):
    """Turn the one-row snapshot DataFrame into a plain dict."""
    try:
        records = data.to_dict("records")
    except AttributeError:
        records = data if isinstance(data, list) else []
    row = records[0] if records else {}
    return row if isinstance(row, dict) else {}


def _rows_to_list(data):
    """Turn a multi-row snapshot DataFrame into a list of plain dicts."""
    try:
        records = data.to_dict("records")
    except AttributeError:
        records = data if isinstance(data, list) else []
    return [row for row in records if isinstance(row, dict)]


def normalize(row, code, market):
    """Map the SDK columns onto the documented output keys."""
    snapshot = {"code": code, "market": market, "currency": MARKET_CURRENCY.get(market)}
    for column, key in FIELD_MAP.items():
        if column not in row:
            continue
        value = row.get(column)
        if key in ("name", "updateTime", "listingDate", "secStatus"):
            snapshot[key] = None if value in (None, "", "N/A") else str(value)
        elif key == "suspension":
            snapshot[key] = bool(value) if value is not None else None
        elif key == "lotSize":
            num = _num(value)
            snapshot[key] = int(num) if num is not None else None
        else:
            snapshot[key] = _num(value)
    last = snapshot.get("lastPrice")
    prev = snapshot.get("prevClose")
    if last is not None and prev not in (None, 0):
        snapshot["changeVal"] = round(last - prev, 6)
        snapshot["changeRate"] = round((last - prev) / prev * 100, 4)
    return snapshot


def default_output_path(code, batch=False):
    base = os.environ.get("INVEST_ASSISTANT_WORKSPACE")
    if not base:
        base = os.path.join(tempfile.gettempdir(), "dsh-invest-assistant")
    target_dir = os.path.join(base, "temp")
    try:
        os.makedirs(target_dir, exist_ok=True)
    except OSError:
        target_dir = tempfile.gettempdir()
    safe = code.replace(".", "_").replace("/", "_")
    suffix = "_batch" if batch else ""
    return os.path.join(target_dir, "%s_snapshot%s_%d.json" % (safe, suffix, int(time.time())))


def main():
    parser = argparse.ArgumentParser(description="Fetch one or more Futu market snapshots as JSON")
    parser.add_argument("code", help="data-source code, e.g. HK.00700 / US.AAPL / SH.600519")
    parser.add_argument("--output", default=None, help="output JSON path")
    args = parser.parse_args()

    codes = [part.strip().upper() for part in (args.code or "").split(",") if part.strip()]
    codes = list(dict.fromkeys(codes))
    if not codes:
        _fail("INVALID_CODE", "at least one data-source code is required")
    for code in codes:
        market = code.split(".")[0] if "." in code else ""
        if market not in SUPPORTED_MARKETS:
            _fail(
                "UNSUPPORTED_MARKET",
                "unsupported market %r (code must look like HK.00700 / US.AAPL / SH.600519)" % market,
                hint="futu only covers US / HK / SH / SZ markets.",
                code=code,
            )

    host, port = _opend_target()
    if not _probe_opend(host, port):
        _fail(
            "FUTU_OPEND_UNREACHABLE",
            "cannot connect to Futu OpenD at %s:%s" % (host, port),
            hint="Start the Futu OpenD client, log in, and make sure it listens on %s:%s "
                 "(override with FUTU_OPEND_HOST / FUTU_OPEND_PORT)." % (host, port),
            code=codes[0],
        )

    futu, _home, note = _import_futu()
    with contextlib.redirect_stdout(sys.stderr):
        quote = futu.OpenQuoteContext(host=host, port=port)
    try:
        ret, data = quote.get_market_snapshot(codes)
    finally:
        try:
            quote.close()
        except Exception:  # noqa: BLE001
            pass
    if ret != 0:
        _fail("SNAPSHOT_FAILED", "get_market_snapshot failed: %s" % (data,), code=codes[0])
    rows = _rows_to_list(data)
    by_code = {}
    for row in rows:
        row_code = str(row.get("code") or "").strip().upper()
        if row_code and row_code not in by_code:
            by_code[row_code] = row
    # Older SDK payloads may omit the code column for a single-symbol request.
    if len(codes) == 1 and not by_code and rows:
        by_code[codes[0]] = rows[0]

    entries = []
    for code in codes:
        market = code.split(".")[0]
        row = by_code.get(code)
        if not row:
            entries.append({
                "code": code,
                "market": market,
                "currency": MARKET_CURRENCY.get(market),
                "snapshot": None,
                "error": {
                    "errorCode": "SNAPSHOT_EMPTY",
                    "message": "no snapshot row returned for %s" % code,
                },
            })
            continue
        snapshot = normalize(row, code, market)
        entries.append({
            "code": code,
            "market": market,
            "currency": snapshot.get("currency"),
            "snapshot": snapshot,
        })
    if not any(entry.get("snapshot") for entry in entries):
        _fail(
            "SNAPSHOT_EMPTY",
            "no snapshot row returned for %s" % ",".join(codes),
            hint="Check that the tickers are listed and that the OpenD account has quote permission.",
            code=codes[0],
        )
    first = next(entry for entry in entries if entry.get("snapshot"))
    single = len(codes) == 1
    doc = {"snapshots": entries}
    if single:
        doc.update({
            "code": first["code"],
            "market": first["market"],
            "currency": first["currency"],
            "snapshot": first["snapshot"],
        })
    if note:
        doc["notes"] = [note]

    output = os.path.abspath(os.path.expanduser(args.output or default_output_path(first["code"], not single)))
    try:
        os.makedirs(os.path.dirname(output) or ".", exist_ok=True)
        with open(output, "w", encoding="utf-8") as fh:
            json.dump(doc, fh, ensure_ascii=False, indent=2)
    except OSError as exc:
        _fail("OUTPUT_UNWRITABLE", "cannot write %s: %s" % (output, exc), code=codes[0])

    errors = {entry["code"]: entry["error"] for entry in entries if entry.get("error")}
    summary = {
        "status": "partial" if errors else "ok",
        "code": first["code"],
        "market": first["market"],
        "currency": first["currency"],
        "output": output,
        "lastPrice": first["snapshot"].get("lastPrice"),
        "totalMarketVal": first["snapshot"].get("totalMarketVal"),
        "batchSize": len(codes),
        "errors": errors,
        "snapshots": entries,
    }
    _emit(summary)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except BaseException as exc:  # noqa: BLE001
        traceback.print_exc(file=sys.stderr)
        _emit({"error": "unhandled error: %s" % exc, "errorCode": "FUTU_UNKNOWN", "python": "%d.%d.%d" % sys.version_info[:3]})
        sys.exit(2)
