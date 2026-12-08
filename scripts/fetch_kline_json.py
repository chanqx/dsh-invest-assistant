#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Fetch historical K-line bars from Futu OpenD and dump JSON.

Bundled with dsh-invest-assistant so the trading-strategy domain reads bars
through the same OpenD sidecar channel as the statements.  Only the official
``futu`` SDK (futu-api) plus a running OpenD client are required; everything
else is standard library.

Usage:
    python fetch_kline_json.py <code> --start YYYY-MM-DD --end YYYY-MM-DD [options]
    python fetch_kline_json.py --check        # environment probe only

Options:
    --ktype K_DAY       K_1M/K_3M/K_5M/K_15M/K_30M/K_60M/K_DAY/K_WEEK/K_MON/K_QUARTER/K_YEAR
    --autype QFQ        QFQ / HFQ / NONE
    --max-count 1000    bars requested per page (OpenD caps history at 1000 per call)
    --page-delay 0.35   seconds between pages (OpenD quote rate limit)
    --output PATH       output JSON path

The final stdout line is always a single JSON object.  On success:
    {"status": "ok"|"partial"|"empty", "code": ..., "market": ..., "output":
     "<absolute path>", "bars": 250, "pages": 1, "errors": [...]}
On failure (exit code 2):
    {"error": "...", "errorCode": "FUTU_SDK_MISSING"|"FUTU_OPEND_UNREACHABLE"|
     "UNSUPPORTED_MARKET"|"INVALID_WINDOW"|"UNSUPPORTED_KTYPE"|...,
     "python": "3.11.5", "hint": "..."}

Environment:
    FUTU_OPEND_HOST   OpenD host (default 127.0.0.1)
    FUTU_OPEND_PORT   OpenD port (default 11111)
    INVEST_ASSISTANT_WORKSPACE  default output directory base
"""

import argparse
import contextlib
import json
import math
import os
import socket
import sys
import tempfile
import time
import traceback
from datetime import datetime

SUPPORTED_MARKETS = {"US", "HK", "SH", "SZ"}
KTYPE_NAMES = {
    "K_1M",
    "K_3M",
    "K_5M",
    "K_15M",
    "K_30M",
    "K_60M",
    "K_DAY",
    "K_WEEK",
    "K_MON",
    "K_QUARTER",
    "K_YEAR",
}
AUTYPE_NAMES = {"QFQ", "HFQ", "NONE"}
DEFAULT_PAGE_DELAY = 0.35
DEFAULT_MAX_PAGES = 500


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
    except ValueError:
        port = 11111
    return host, port


def _probe_opend(host, port, timeout=3.0):
    try:
        with socket.create_connection((host, port), timeout):
            return True
    except OSError:
        return False


def _ensure_home_writable():
    """The futu SDK writes logs to $HOME/.com.futunn.FutuOpenD/Log at import.

    A sandboxed or read-only HOME makes ``import futu`` die with PermissionError,
    so fall back to a private temp HOME instead of losing the whole fetch.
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


def _import_futu():
    """Import futu without exiting: the --check probe needs a soft failure.

    The SDK writes its own connection log to stdout while importing and while
    opening the quote context, which would push the JSON summary off the last
    stdout line. Import under a redirect so every SDK line lands on stderr; the
    context itself is opened under the same redirect by ``fetch`` (see main).
    """
    # Import-time side effect only: a read-only HOME is redirected to a temp one.
    _ensure_home_writable()
    try:
        with contextlib.redirect_stdout(sys.stderr):
            import futu  # noqa: F401  (imported for the caller)
    except ImportError as exc:
        return None, "FUTU_SDK_MISSING", "futu-api is not installed: %s" % exc
    except Exception as exc:  # noqa: BLE001 - a broken install must stay reportable
        return None, "FUTU_SDK_BROKEN", "futu import failed: %s" % exc
    return futu, None, None


def _parse_date(text, label):
    try:
        return datetime.strptime(str(text or "").strip(), "%Y-%m-%d").date()
    except ValueError:
        raise ValueError("%s must be YYYY-MM-DD, got %r" % (label, text))


def validate_window(start, end):
    """Return (start, end) as date objects; raise ValueError on an invalid window."""
    first = _parse_date(start, "start")
    last = _parse_date(end, "end")
    if first > last:
        raise ValueError("start %s is after end %s" % (start, end))
    return first, last


def _num(value, digits=6):
    """JSON-safe number: numpy/NaN/inf all collapse to None."""
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if math.isnan(number) or math.isinf(number):
        return None
    return round(number, digits)


def _bar(record):
    """Map one futu K-line record to the stored bar shape (camelCase)."""
    time_key = str(record.get("time_key") or "").strip()
    if not time_key:
        return None
    close = _num(record.get("close"))
    if close is None:
        return None
    return {
        "timeKey": time_key,
        "date": time_key.split(" ")[0],
        "open": _num(record.get("open")),
        "high": _num(record.get("high")),
        "low": _num(record.get("low")),
        "close": close,
        "volume": _num(record.get("volume")),
        "turnover": _num(record.get("turnover")),
        "changeRate": _num(record.get("change_rate"), 4),
        "lastClose": _num(record.get("last_close")),
    }


def _records(data):
    try:
        return data.to_dict("records")
    except AttributeError:
        return list(data or [])


def fetch_bars(ctx, futu, code, start, end, ktype, autype, max_count, page_delay, max_pages):
    """Page through request_history_kline until OpenD stops returning a page key."""
    kl_type = getattr(futu.KLType, ktype, None)
    if kl_type is None:
        raise ValueError("unsupported ktype %r" % ktype)
    au_type = getattr(futu.AuType, autype, None)
    if au_type is None:
        raise ValueError("unsupported autype %r" % autype)
    session = getattr(getattr(futu, "Session", None), "NONE", None)

    bars = []
    errors = []
    pages = 0
    page_key = None
    while True:
        pages += 1
        kwargs = {}
        if session is not None:
            kwargs["session"] = session
        ret, data, page_key = ctx.request_history_kline(
            code,
            start=start,
            end=end,
            ktype=kl_type,
            autype=au_type,
            max_count=max_count,
            page_req_key=page_key,
            extended_time=False,
            **kwargs,
        )
        if ret != 0:
            raise RuntimeError("request_history_kline failed: %s" % (data,))
        records = _records(data)
        for record in records:
            bar = _bar(record)
            if bar:
                bars.append(bar)
        if not records:
            errors.append("page %d returned no rows" % pages)
        if not page_key:
            break
        if pages >= max_pages:
            errors.append("stopped after %d pages (maxPages %d)" % (pages, max_pages))
            break
        if page_delay:
            time.sleep(page_delay)
    return bars, errors, pages


def _default_output_path(code, start, end):
    base = os.environ.get("INVEST_ASSISTANT_WORKSPACE")
    if not base:
        base = os.path.join(tempfile.gettempdir(), "dsh-invest-assistant")
    target_dir = os.path.join(base, "temp")
    try:
        os.makedirs(target_dir, exist_ok=True)
    except OSError:
        target_dir = tempfile.gettempdir()
    safe = code.replace(".", "_").replace("/", "_")
    return os.path.join(target_dir, "%s_kline_%s_%s_%d.json" % (safe, start, end, int(time.time())))


def run_check():
    host, port = _opend_target()
    futu, error_code, error = _import_futu()
    result = {
        "ok": True,
        "python": "%d.%d.%d" % sys.version_info[:3],
        "pythonExecutable": sys.executable,
        "futu": getattr(futu, "__version__", None),
        "opend": {"host": host, "port": port, "reachable": _probe_opend(host, port)},
    }
    if error_code:
        result["ok"] = False
        result["errorCode"] = error_code
        result["error"] = error
    if not result["opend"]["reachable"]:
        result["ok"] = False
        result["errorCode"] = result.get("errorCode") or "FUTU_OPEND_UNREACHABLE"
        result["hint"] = "Start the Futu OpenD desktop client and log in (host %s port %s)." % (host, port)
    _emit(result)
    return 0 if result["ok"] else 2


def main():
    argv = sys.argv[1:]
    if "--check" in argv:
        return run_check()

    parser = argparse.ArgumentParser(description="Fetch Futu historical K-line bars as JSON")
    parser.add_argument("code", help="data-source code, e.g. US.AAPL / HK.00700 / SH.600519")
    parser.add_argument("--start", required=True, help="window start, YYYY-MM-DD")
    parser.add_argument("--end", required=True, help="window end, YYYY-MM-DD")
    parser.add_argument("--ktype", default="K_DAY")
    parser.add_argument("--autype", default="QFQ")
    parser.add_argument("--max-count", type=int, default=1000)
    parser.add_argument("--page-delay", type=float, default=DEFAULT_PAGE_DELAY)
    parser.add_argument("--max-pages", type=int, default=DEFAULT_MAX_PAGES)
    parser.add_argument("--output", default=None)
    args = parser.parse_args(argv)

    code = (args.code or "").strip().upper()
    market = code.split(".")[0] if "." in code else ""
    if market not in SUPPORTED_MARKETS:
        _fail(
            "UNSUPPORTED_MARKET",
            "unsupported market %r (code must look like US.AAPL / HK.00700 / SH.600519)" % market,
            hint="futu only covers US / HK / SH / SZ markets.",
            code=code,
        )
    if args.ktype not in KTYPE_NAMES:
        _fail("UNSUPPORTED_KTYPE", "unsupported ktype %r" % args.ktype, code=code)
    if args.autype not in AUTYPE_NAMES:
        _fail("UNSUPPORTED_AUTYPE", "unsupported autype %r" % args.autype, code=code)
    try:
        start, end = validate_window(args.start, args.end)
    except ValueError as exc:
        _fail("INVALID_WINDOW", str(exc), code=code)
    start_text, end_text = start.isoformat(), end.isoformat()

    host, port = _opend_target()
    if not _probe_opend(host, port):
        _fail(
            "FUTU_OPEND_UNREACHABLE",
            "cannot connect to Futu OpenD at %s:%s" % (host, port),
            hint=(
                "Start the Futu OpenD client, log in, and make sure it listens on "
                "%s:%s (override with FUTU_OPEND_HOST / FUTU_OPEND_PORT)." % (host, port)
            ),
            code=code,
        )
    futu, error_code, error = _import_futu()
    if error_code:
        _fail(error_code, error, hint="Run invest_env_check with install: true, then start OpenD.", code=code)

    try:
        # OpenQuoteContext logs its handshake to stdout; keep stdout JSON-only.
        with contextlib.redirect_stdout(sys.stderr):
            ctx = futu.OpenQuoteContext(host=host, port=port)
    except Exception as exc:  # noqa: BLE001
        _fail("FUTU_OPEND_UNREACHABLE", "OpenQuoteContext failed: %s" % exc, code=code)

    failure = None
    bars, errors, pages = [], [], 0
    try:
        with contextlib.redirect_stdout(sys.stderr):
            try:
                bars, errors, pages = fetch_bars(
                    ctx,
                    futu,
                    code,
                    start_text,
                    end_text,
                    args.ktype,
                    args.autype,
                    max(1, int(args.max_count or 1000)),
                    max(0.0, float(args.page_delay or 0.0)),
                    max(1, int(args.max_pages or DEFAULT_MAX_PAGES)),
                )
            finally:
                try:
                    ctx.close()
                except Exception:  # noqa: BLE001 - closing must never mask real errors
                    pass
    except ValueError as exc:
        failure = ("UNSUPPORTED_PARAM", str(exc))
    except Exception as exc:  # noqa: BLE001
        failure = ("KLINE_FETCH_FAILED", str(exc))
    if failure:
        _fail(failure[0], failure[1], code=code)

    doc = {
        "ticker": code.split(".")[1] if "." in code else code,
        "code": code,
        "market": market,
        "ktype": args.ktype,
        "autype": args.autype,
        "start": start_text,
        "end": end_text,
        "unit": "raw",
        "bars": bars,
        "errors": errors,
        "pages": pages,
    }
    output = args.output or _default_output_path(code, start_text, end_text)
    output = os.path.abspath(os.path.expanduser(output))
    try:
        os.makedirs(os.path.dirname(output) or ".", exist_ok=True)
        with open(output, "w", encoding="utf-8") as fh:
            json.dump(doc, fh, ensure_ascii=False, indent=2)
    except OSError as exc:
        _fail("OUTPUT_UNWRITABLE", "cannot write %s: %s" % (output, exc), code=code)

    status = "ok" if bars and not errors else ("partial" if bars else "empty")
    _emit(
        {
            "status": status,
            "code": code,
            "market": market,
            "ktype": args.ktype,
            "autype": args.autype,
            "start": start_text,
            "end": end_text,
            "output": output,
            "bars": len(bars),
            "pages": pages,
            "errors": errors,
        }
    )
    return 0 if status == "ok" else 1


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
