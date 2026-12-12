#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Fetch a Futu option chain plus the contract quotes it carries, as JSON.

Companion to fetch_kline_json.py / fetch_snapshot_json.py and shares their
final-JSON-line protocol, so the Node gateway (lib/infra/futu/option.js) probes
and parses it the same way.  Only the official futu SDK plus a running OpenD
client are required; everything else is standard library.

Order of operations (each step is a separate OpenD call):
  1. get_option_expiration_date  -> every expiry the underlying offers
  2. pick the expiry             -> exact match, else per --expiry-policy
  3. get_option_chain            -> static contract rows for that expiry
  4. subscribe                   -> quote subscription for the selected contracts
  5. sleep                       -> let the snapshot stream settle
  6. get_option_quote            -> IV / greeks / volume / open interest per contract
  7. request_history_kline       -> optional per-contract daily bars (best effort)

Usage:
    python fetch_option_chain_json.py <code> [options]

    <code> is a data-source code, e.g. US.AAPL / HK.00700.

Options:
    --expiry DATE            target expiry (YYYY-MM-DD); auto-picked when omitted
    --expiry-policy POLICY   nearest_after (default) | nearest | exact
    --option-type TYPE       ALL (default) | CALL | PUT
    --expiry-window-days N   how far ahead to look for expiries (default 60)
    --max-contracts N        cap on contracts kept (default 40)
    --max-strikes-per-side N strikes kept per side around the spot (default 12)
    --delta-min F            chain-side delta filter (default 0.05)
    --delta-max F            chain-side delta filter (default 0.95)
    --min-volume N           drop contracts below this daily volume (default 0)
    --min-open-interest N    drop contracts below this open interest (default 0)
    --quote-days N           per-contract daily bars to request (default 0 = skip)
    --subscribe-delay MS     settle delay after subscribe (default 1200)
    --output PATH            output JSON path

Final stdout line is always a single JSON object.  On success:
    {"status": "ok"|"partial"|"empty", "code": "US.AAPL", "market": "US",
     "expiry": "2027-01-15", "output": "<absolute path>",
     "expiries": 12, "contracts": 40, "quotes": 40, "bars": 0, "errors": [...]}
On failure (exit code 2):
    {"error": "...", "errorCode": "FUTU_SDK_MISSING"|"FUTU_OPEND_UNREACHABLE"|
     "UNSUPPORTED_MARKET"|"OPTION_EXPIRY_EMPTY"|"OPTION_CHAIN_EMPTY"|
     "OPTION_QUOTE_EMPTY"|"OPTION_NO_PERMISSION"|..., "python": "...", "hint": "..."}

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
from datetime import date, datetime, timedelta

SUPPORTED_MARKETS = {"US", "HK", "SH", "SZ"}
EXPIRY_POLICIES = {"nearest_after", "nearest", "exact"}
OPTION_TYPES = {"ALL", "CALL", "PUT"}
DEFAULT_SUBSCRIBE_DELAY_MS = 1200

# get_option_quote returns enum objects for option_type; normalise to the two
# tokens the domain reasons about.
OPTION_TYPE_TOKENS = {"CALL": "CALL", "PUT": "PUT"}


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


def _num(value, digits=None):
    """Coerce a numpy/pandas scalar to float, folding NaN/inf/'N/A' to None."""
    if value is None or isinstance(value, bool):
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    if num != num or num in (float("inf"), float("-inf")):
        return None
    return round(num, digits) if digits is not None else num


def _records(data):
    try:
        return data.to_dict("records")
    except AttributeError:
        return list(data or [])


def _text(value):
    if value is None:
        return None
    text = str(value).strip()
    return None if text in ("", "N/A", "nan", "None") else text


def _option_type_token(value):
    text = (_text(value) or "").upper()
    return OPTION_TYPE_TOKENS.get(text, text or None)


def _expiry_list(ctx, futu, code):
    """Every expiry the underlying offers, as ISO dates."""
    ret, data = ctx.get_option_expiration_date(code=code)
    if ret != 0:
        message = str(data)
        if "permission" in message.lower() or "no right" in message.lower():
            _fail(
                "OPTION_NO_PERMISSION",
                "OpenD refused the option expiration request: %s" % message,
                hint="The OpenD account needs option quote permission for this market.",
                code=code,
            )
        _fail("OPTION_EXPIRY_FAILED", "get_option_expiration_date failed: %s" % message, code=code)
    expiries = []
    for row in _records(data):
        text = _text(row.get("strike_time"))
        if text:
            expiries.append(text[:10])
    return sorted(set(expiries))


def pick_expiry(expiries, target, policy):
    """Choose one expiry from `expiries` for the requested `target` date.

    exact          the target must be listed, otherwise no expiry is returned
    nearest_after  the earliest expiry on or after the target (portfolio default:
                   the option still carries time value at the target date)
    nearest        the expiry closest to the target in either direction
    """
    if not expiries:
        return None
    if policy == "exact":
        return target if target in expiries else None
    if policy == "nearest":
        return min(expiries, key=lambda item: abs(date.fromisoformat(item) - date.fromisoformat(target)))
    after = [item for item in expiries if item >= target]
    return after[0] if after else None


def fetch_chain(ctx, futu, code, expiry, args):
    """Contract rows for one expiry, already filtered to a usable strike window."""
    option_type = getattr(futu.OptionType, args.option_type, None)
    kwargs = {"start": expiry, "end": expiry}
    if option_type is not None:
        kwargs["option_type"] = option_type
    filt = getattr(futu, "OptionDataFilter", None)
    if filt is not None:
        data_filter = filt()
        # Server-side filtering keeps the download (and the rate-limit pressure)
        # down: only the delta band the ranking actually uses comes back.
        #
        # PUT deltas are NEGATIVE, so a band like 0.05..0.95 silently drops every
        # put and leaves a call-only ladder — which kills straddle / strangle /
        # iron condor / butterfly. The band is therefore mirrored per option type:
        #   ALL  -> [-deltaMax, +deltaMax]
        #   CALL -> [+deltaMin, +deltaMax]
        #   PUT  -> [-deltaMax, -deltaMin]
        low, high = float(args.delta_min), float(args.delta_max)
        if args.option_type == "CALL":
            data_filter.delta_min, data_filter.delta_max = low, high
        elif args.option_type == "PUT":
            data_filter.delta_min, data_filter.delta_max = -high, -low
        else:
            data_filter.delta_min, data_filter.delta_max = -high, high
        if args.min_volume > 0:
            data_filter.vol_min = float(args.min_volume)
        if args.min_open_interest > 0:
            data_filter.open_interest_min = float(args.min_open_interest)
        kwargs["data_filter"] = data_filter
    ret, data = ctx.get_option_chain(code=code, **kwargs)
    if ret != 0:
        message = str(data)
        if "permission" in message.lower() or "no right" in message.lower():
            _fail(
                "OPTION_NO_PERMISSION",
                "OpenD refused the option chain request: %s" % message,
                hint="The OpenD account needs option quote permission for this market.",
                code=code,
            )
        _fail("OPTION_CHAIN_FAILED", "get_option_chain failed: %s" % message, code=code, expiry=expiry)

    contracts = []
    for row in _records(data):
        contract = {
            "optionCode": _text(row.get("code")),
            "name": _text(row.get("name")),
            "optionType": _option_type_token(row.get("option_type")),
            "strikePrice": _num(row.get("strike_price"), 6),
            "strikeTime": (_text(row.get("strike_time")) or "")[:10] or None,
            "lotSize": _num(row.get("lot_size")),
            "expirationCycle": _text(row.get("expiration_cycle")),
            "suspension": bool(row.get("suspension")) if row.get("suspension") is not None else None,
            "stockOwner": _text(row.get("stock_owner")),
        }
        if not contract["optionCode"] or contract["strikePrice"] is None:
            continue
        if contract["suspension"]:
            continue
        contracts.append(contract)
    return contracts


def limit_strikes(contracts, spot, max_strikes_per_side, max_contracts):
    """Keep the strikes closest to the spot, `maxStrikesPerSide` per side.

    The chain can carry a hundred strikes an expiry; subscribing to all of them
    burns the OpenD quote budget for contracts that can never win the ranking.
    Ordering is by distance from spot, so the retained set is the tradable middle.
    """
    if not contracts:
        return []
    if spot is None or spot <= 0:
        return contracts[:max_contracts] if max_contracts > 0 else contracts
    below, above = [], []
    for contract in contracts:
        (above if contract["strikePrice"] >= spot else below).append(contract)
    # Closest strike to spot first, on each side independently.
    below.sort(key=lambda item: spot - item["strikePrice"])
    above.sort(key=lambda item: item["strikePrice"] - spot)
    kept = below[:max_strikes_per_side] + above[:max_strikes_per_side]
    kept.sort(key=lambda item: (item["strikeTime"] or "", item["strikePrice"], item["optionType"] or ""))
    return kept[:max_contracts] if max_contracts > 0 else kept


def _snapshot_chunks(codes, size):
    """Split codes into batches; OpenD rejects very large snapshot requests."""
    if size <= 0:
        return [codes]
    return [codes[i:i + size] for i in range(0, len(codes), size)]


def fetch_quotes(ctx, futu, contracts, subscribe_delay_ms, chunk_size=50):
    """Read one market snapshot per contract.

    `get_option_quote` is deliberately NOT used: it takes a list of
    OptionStrategyLeg objects (not bare codes) and answers with ONE aggregated
    row for the whole leg set, so it cannot carry per-contract prices. The
    market snapshot returns the same option fields (`option_*`) per code and,
    unlike a QUOTE subscription, does not consume the OpenD subscription quota.
    `subscribe_delay_ms` is therefore reused as the inter-chunk pause.
    """
    codes = [item["optionCode"] for item in contracts]
    if not codes:
        return {}, []
    errors = []
    quotes = {}
    for index, chunk in enumerate(_snapshot_chunks(codes, chunk_size)):
        if index and subscribe_delay_ms > 0:
            time.sleep(subscribe_delay_ms / 1000.0)
        ret, data = ctx.get_market_snapshot(chunk)
        if ret != 0:
            message = str(data)
            if "permission" in message.lower() or "no right" in message.lower():
                _fail(
                    "OPTION_NO_PERMISSION",
                    "OpenD refused the option snapshot: %s" % message,
                    hint="The OpenD account needs option quote permission for this market.",
                )
            errors.append("get_market_snapshot failed: %s" % message)
            continue
        for row in _records(data):
            code = _text(row.get("code"))
            if not code:
                continue
            quotes[code] = {
                "optionCode": code,
                "lastPrice": _num(row.get("last_price"), 6),
                "prevClose": _num(row.get("prev_close_price"), 6),
                "bid": _num(row.get("bid_price"), 6),
                "ask": _num(row.get("ask_price"), 6),
                "volume": _num(row.get("volume")),
                "openInterest": _num(row.get("option_open_interest")),
                "impliedVolatility": _num(row.get("option_implied_volatility"), 6),
                "delta": _num(row.get("option_delta"), 6),
                "gamma": _num(row.get("option_gamma"), 6),
                "vega": _num(row.get("option_vega"), 6),
                "theta": _num(row.get("option_theta"), 6),
                "rho": _num(row.get("option_rho"), 6),
                "daysToExpiry": _num(row.get("option_expiry_date_distance")),
                "strikePrice": _num(row.get("option_strike_price"), 6),
                "optionType": _option_type_token(row.get("option_type")),
                "strikeTime": (_text(row.get("strike_time")) or "")[:10] or None,
                "suspension": bool(row.get("suspension")) if row.get("suspension") is not None else None,
                "updateTime": _text(row.get("update_time")),
            }
    return quotes, errors


def fetch_contract_bars(ctx, futu, codes, start, end, page_delay):
    """Best-effort daily bars per contract; a rejection only drops that contract."""
    kl_type = getattr(getattr(futu, "KLType", None), "K_DAY", None)
    au_type = getattr(getattr(futu, "AuType", None), "QFQ", None)
    session = getattr(getattr(futu, "Session", None), "NONE", None)
    bars = {}
    errors = []
    for code in codes:
        kwargs = {}
        if session is not None:
            kwargs["session"] = session
        try:
            ret, data, _page = ctx.request_history_kline(
                code,
                start=start,
                end=end,
                ktype=kl_type,
                autype=au_type,
                max_count=1000,
                extended_time=False,
                **kwargs
            )
        except Exception as exc:  # noqa: BLE001 - history is optional
            errors.append("%s: %s" % (code, exc))
            continue
        if ret != 0:
            errors.append("%s: %s" % (code, data))
            continue
        rows = []
        for row in _records(data):
            time_key = _text(row.get("time_key"))
            close = _num(row.get("close"), 6)
            if not time_key or close is None:
                continue
            rows.append(
                {
                    "timeKey": time_key,
                    "date": time_key.split(" ")[0],
                    "open": _num(row.get("open"), 6),
                    "high": _num(row.get("high"), 6),
                    "low": _num(row.get("low"), 6),
                    "close": close,
                    "volume": _num(row.get("volume")),
                    "turnover": _num(row.get("turnover")),
                }
            )
        if rows:
            bars[code] = rows
        if page_delay > 0:
            time.sleep(page_delay)
    return bars, errors


def default_output_path(code, expiry):
    base = os.environ.get("INVEST_ASSISTANT_WORKSPACE")
    if not base:
        base = os.path.join(tempfile.gettempdir(), "dsh-invest-assistant")
    target_dir = os.path.join(base, "temp")
    try:
        os.makedirs(target_dir, exist_ok=True)
    except OSError:
        target_dir = tempfile.gettempdir()
    safe = code.replace(".", "_").replace("/", "_")
    stamp = (expiry or "none").replace("-", "")
    return os.path.join(target_dir, "%s_option_%s_%d.json" % (safe, stamp, int(time.time())))


def main():
    parser = argparse.ArgumentParser(description="Fetch a Futu option chain and its contract quotes as JSON")
    parser.add_argument("code", help="data-source code, e.g. US.AAPL / HK.00700")
    parser.add_argument("--expiry", default=None, help="target expiry YYYY-MM-DD (auto when omitted)")
    parser.add_argument("--expiry-policy", default="nearest_after", choices=sorted(EXPIRY_POLICIES))
    parser.add_argument("--option-type", default="ALL", choices=sorted(OPTION_TYPES))
    parser.add_argument("--expiry-window-days", type=int, default=60)
    parser.add_argument("--max-contracts", type=int, default=40)
    parser.add_argument("--max-strikes-per-side", type=int, default=12)
    parser.add_argument("--delta-min", type=float, default=0.05)
    parser.add_argument("--delta-max", type=float, default=0.95)
    parser.add_argument("--min-volume", type=float, default=0.0)
    parser.add_argument("--min-open-interest", type=float, default=0.0)
    parser.add_argument("--quote-days", type=int, default=0)
    parser.add_argument("--subscribe-delay", type=int, default=DEFAULT_SUBSCRIBE_DELAY_MS)
    parser.add_argument("--page-delay", type=float, default=0.35)
    parser.add_argument("--output", default=None)
    args = parser.parse_args()

    code = (args.code or "").strip().upper()
    market = code.split(".")[0] if "." in code else ""
    if market not in SUPPORTED_MARKETS:
        _fail(
            "UNSUPPORTED_MARKET",
            "unsupported market %r (code must look like US.AAPL / HK.00700 / SH.600519)" % market,
            hint="futu only covers US / HK / SH / SZ markets.",
            code=code,
        )
    if args.expiry:
        try:
            date.fromisoformat(args.expiry)
        except ValueError:
            _fail("INVALID_EXPIRY", "--expiry must be YYYY-MM-DD, got %r" % args.expiry, code=code)

    host, port = _opend_target()
    if not _probe_opend(host, port):
        _fail(
            "FUTU_OPEND_UNREACHABLE",
            "cannot connect to Futu OpenD at %s:%s" % (host, port),
            hint="Start the Futu OpenD client, log in, and make sure it listens on %s:%s "
                 "(override with FUTU_OPEND_HOST / FUTU_OPEND_PORT)." % (host, port),
            code=code,
        )
    futu, _home, note = _import_futu()
    with contextlib.redirect_stdout(sys.stderr):
        ctx = futu.OpenQuoteContext(host=host, port=port)

    errors = []
    if note:
        errors.append(note)
    try:
        expiries = _expiry_list(ctx, futu, code)
        if not expiries:
            _fail(
                "OPTION_EXPIRY_EMPTY",
                "OpenD listed no option expiries for %s" % code,
                hint="Check that the underlying offers listed options in this market.",
                code=code,
            )
        target = args.expiry or (date.today() + timedelta(days=30)).isoformat()
        expiry = pick_expiry(expiries, target, args.expiry_policy)
        if not expiry:
            _fail(
                "OPTION_EXPIRY_EMPTY",
                "no expiry matched %s under policy %r (available: %s)"
                % (target, args.expiry_policy, ", ".join(expiries[:12])),
                hint="Relax --expiry-policy (nearest_after accepts the next listed expiry).",
                code=code,
                target=target,
            )

        contracts = fetch_chain(ctx, futu, code, expiry, args)
        if not contracts:
            _fail(
                "OPTION_CHAIN_EMPTY",
                "get_option_chain returned no contracts for %s @ %s" % (code, expiry),
                hint="The delta/volume filters may be too tight, or the expiry is not tradable yet.",
                code=code,
                expiry=expiry,
            )

        # Centre the strike window on the underlying's last price when available.
        spot = None
        try:
            ret, data = ctx.get_market_snapshot([code])
            if ret == 0:
                rows = _records(data)
                spot = _num(rows[0].get("last_price"), 6) if rows else None
        except Exception as exc:  # noqa: BLE001 - spot only improves the window
            errors.append("spot unavailable: %s" % exc)

        selected = limit_strikes(contracts, spot, args.max_strikes_per_side, args.max_contracts)
        quotes, quote_errors = fetch_quotes(ctx, futu, selected, args.subscribe_delay)
        errors.extend(quote_errors)
        if not quotes:
            _fail(
                "OPTION_QUOTE_EMPTY",
                "no option quotes returned for %s @ %s" % (code, expiry),
                hint="Check the OpenD option quote permission and the quote count limit.",
                code=code,
                expiry=expiry,
            )

        bars = {}
        if args.quote_days > 0:
            end = date.today()
            start = end - timedelta(days=max(7, args.quote_days * 2))
            bars, bar_errors = fetch_contract_bars(
                ctx,
                futu,
                [item["optionCode"] for item in selected],
                start.isoformat(),
                end.isoformat(),
                args.page_delay,
            )
            # A missing option history permission is expected on many accounts:
            # record it once instead of once per contract.
            if bar_errors:
                errors.append(
                    "option history K-line unavailable for %d/%d contracts (first: %s)"
                    % (len(bar_errors), len(selected), bar_errors[0])
                )
    finally:
        try:
            ctx.close()
        except Exception:  # noqa: BLE001
            pass

    today = date.today().isoformat()
    doc = {
        "code": code,
        "market": market,
        "expiry": expiry,
        "expiries": expiries,
        "tradeDate": today,
        "spot": spot,
        "target": target,
        "expiryPolicy": args.expiry_policy,
        "contracts": selected,
        "quotes": list(quotes.values()),
        "bars": bars,
        "errors": errors,
    }
    output = os.path.abspath(os.path.expanduser(args.output or default_output_path(code, expiry)))
    try:
        os.makedirs(os.path.dirname(output) or ".", exist_ok=True)
        with open(output, "w", encoding="utf-8") as fh:
            json.dump(doc, fh, ensure_ascii=False, indent=2)
    except OSError as exc:
        _fail("OUTPUT_UNWRITABLE", "cannot write %s: %s" % (output, exc), code=code)

    total_bars = sum(len(rows) for rows in bars.values())
    status = "ok" if not errors else "partial"
    _emit(
        {
            "status": status,
            "code": code,
            "market": market,
            "expiry": expiry,
            "target": target,
            "tradeDate": today,
            "spot": spot,
            "output": output,
            "expiries": len(expiries),
            "contracts": len(selected),
            "quotes": len(quotes),
            "bars": total_bars,
            "errors": errors,
        }
    )
    return 0 if status == "ok" else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except BaseException as exc:  # noqa: BLE001
        traceback.print_exc(file=sys.stderr)
        _emit(
            {
                "error": "unhandled error: %s" % exc,
                "errorCode": "FUTU_UNKNOWN",
                "python": "%d.%d.%d" % sys.version_info[:3],
            }
        )
        sys.exit(2)
