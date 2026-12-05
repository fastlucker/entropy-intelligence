"""Read-only funding snapshot archive for Variational + Entropy (io: HIP-3).

GET  /api/funding_archive?ticker=IONQ&days=7 — public sampled history.
POST /api/funding_archive — requires Authorization: Bearer CRON_SECRET;
                              intended for external GitHub Actions schedule.
Requires UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN on Vercel.
Snapshots represent collected rates, NEVER confirmed settlements.
"""
import json
import os
import re
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError
import hmac

VAR_URL = 'https://omni-client-api.prod.ap-northeast-1.variational.io/metadata/v2/stats'
HL_URL = 'https://api.hyperliquid.xyz/info'
KEY = 'entropy:intelligence:v6_5:funding_snapshots'
MAX_RECORDS = 600  # 12.5 days at 30m; 7-day view and missed-run margin


def as_num(value):
    if value is None or value == '' or isinstance(value, bool):
        return None
    try:
        x = float(value)
        return x if x == x and abs(x) != float('inf') else None
    except (ValueError, TypeError, OverflowError):
        return None


def fetch_json(url, payload=None):
    raw = json.dumps(payload).encode('utf-8') if payload is not None else None
    request = Request(url, data=raw, method='POST' if raw else 'GET', headers={
        'Accept': 'application/json', 'Content-Type': 'application/json',
        'User-Agent': 'EntropyIntelligence-SampledFunding/6.5 (independent research)'})
    with urlopen(request, timeout=16) as response:
        return json.load(response)


def normalize_snapshot(variational, entropy, observed_at):
    if not isinstance(variational, dict) or not isinstance(variational.get('listings'), list):
        raise ValueError('Variational listings[] unavailable')
    if not (isinstance(entropy, list) and len(entropy) == 2
            and isinstance(entropy[0], dict) and isinstance(entropy[1], list)):
        raise ValueError('Entropy ctx response unavailable')
    vs = {}
    for market in variational['listings']:
        if market.get('contract_type') != 'perpetual':
            continue
        ticker = str(market.get('ticker') or '')
        if not re.fullmatch(r'[A-Za-z0-9._:-]{1,60}-PERP', ticker):
            continue
        fund = market.get('funding') or {}
        interval = as_num(fund.get('interval_seconds'))
        raw_rate = as_num((fund.get('last') or {}).get('interval_rate'))
        if not interval or interval <= 0 or raw_rate is None:
            continue
        # Decimal fraction / interval -> decimal fraction / hour.
        vs[ticker[:-5].upper()] = {
            'rate_h': raw_rate / (interval / 3600), 'raw_interval_rate': raw_rate,
            'interval_seconds': int(interval), 'next_settlement_at': fund.get('next_timestamp'),
            'kind': 'public_snapshot_not_confirmed_settlement'
        }
    hs = {}
    universe = entropy[0].get('universe') or []
    for item, ctx in zip(universe, entropy[1]):
        ticker = str(item.get('name') or '')
        if not ticker.startswith('io:') or item.get('isDelisted'):
            continue
        rate = as_num(ctx.get('funding'))
        if rate is not None:
            hs[ticker[3:].upper()] = {'rate_h': rate, 'kind': 'hip3_context_snapshot'}
    if not vs or not hs:
        raise ValueError('No valid markets from one or both upstream sources')
    common = sorted(set(vs) & set(hs))
    return {'observed_at': observed_at, 'source': 'Variational public stats + HL io metaAndAssetCtxs',
            'sample_type': 'unconfirmed_rate_snapshot',
            'markets': {ticker: {'variational': vs[ticker], 'entropy': hs[ticker]} for ticker in common}}


def redis_request(command_or_pipeline, pipeline=False):
    base = os.environ.get('UPSTASH_REDIS_REST_URL', '').rstrip('/')
    token = os.environ.get('UPSTASH_REDIS_REST_TOKEN', '')
    if not base.startswith('https://') or not token:
        raise RuntimeError('Archive storage not configured')
    request = Request(base + ('/pipeline' if pipeline else ''),
                      data=json.dumps(command_or_pipeline).encode('utf-8'), method='POST',
                      headers={'Authorization': 'Bearer ' + token,
                               'Content-Type': 'application/json'})
    with urlopen(request, timeout=15) as response:
        value = json.load(response)
    if pipeline:
        if not isinstance(value, list) or any(entry.get('error') for entry in value):
            raise RuntimeError('Redis archive write failed')
    elif not isinstance(value, dict) or value.get('error'):
        raise RuntimeError('Redis archive read failed')
    return value


def collect():
    collected_at = datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')
    v = fetch_json(VAR_URL)
    h = fetch_json(HL_URL, {'type': 'metaAndAssetCtxs', 'dex': 'io'})
    sample = normalize_snapshot(v, h, collected_at)
    if len(sample['markets']) < 1:
        raise ValueError('No common Entropy/Variational markets')
    result = redis_request([
        ['LPUSH', KEY, json.dumps(sample, separators=(',', ':'))],
        ['LTRIM', KEY, 0, MAX_RECORDS - 1]
    ], pipeline=True)
    return {'status': 'stored', 'at': collected_at, 'paired_markets': len(sample['markets'])}


def read_history(ticker, days):
    # Most recent first. Each sample covers all matching tickers; no arbitrary zeros inserted.
    raw = redis_request(['LRANGE', KEY, 0, MAX_RECORDS - 1])['result'] or []
    cutoff = time.time() - days * 86400
    rows = []
    for blob in raw:
        try:
            s = json.loads(blob) if isinstance(blob, str) else blob
            ts = datetime.fromisoformat(s['observed_at'].replace('Z', '+00:00')).timestamp()
            if ts < cutoff:
                continue
            item = s.get('markets', {}).get(ticker)
            if item:
                rows.append({'observed_at': s['observed_at'], 'entropy': item['entropy'],
                             'variational': item['variational']})
        except (ValueError, TypeError, KeyError, AttributeError):
            continue
    rows.sort(key=lambda r: r['observed_at'])
    return {'ticker': ticker, 'days': days, 'samples': rows,
            'sampling': 'observed public API snapshots; NOT settled funding payment history',
            'storage': 'persistent_redis', 'collector_enabled': True,
            'note': 'Zero rates during non-continuous settlement windows are observed zeros, not proof of zero eventual funding.'}


class handler(BaseHTTPRequestHandler):
    def respond(self, code, payload):
        body = json.dumps(payload, allow_nan=False).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        query = parse_qs(urlparse(self.path).query)
        ticker = str(query.get('ticker', ['IONQ'])[0]).upper()
        if not re.fullmatch(r'[A-Z0-9._:-]{1,40}', ticker):
            return self.respond(400, {'error': 'Invalid ticker'})
        try:
            days = int(query.get('days', ['3'])[0])
            if days not in (1, 3, 7):
                return self.respond(400, {'error': 'days must be 1, 3, or 7'})
            result = read_history(ticker, days)
            self.respond(200, result)
        except (ValueError, TypeError):
            self.respond(400, {'error': 'Invalid request'})
        except RuntimeError as err:
            self.respond(503, {'error': str(err)})
        except (HTTPError, URLError, TimeoutError, OSError):
            self.respond(503, {'error': 'Archive storage unavailable'})

    def do_POST(self):
        secret = os.environ.get('CRON_SECRET')
        token = self.headers.get('Authorization', '')
        if not secret or not hmac.compare_digest(token, 'Bearer ' + secret):
            return self.respond(401, {'error': 'Unauthorized'})
        try:
            self.respond(200, collect())
        except (ValueError, RuntimeError) as err:
            self.respond(503, {'error': str(err)})
        except (HTTPError, URLError, TimeoutError, OSError):
            self.respond(503, {'error': 'Upstream collection failed'})

    def log_message(self, *_):
        pass
