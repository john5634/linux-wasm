import fs from "node:fs";
import path from "node:path";

const outIdx = process.argv.indexOf("--out");
const ROOT =
  outIdx >= 0 && process.argv[outIdx + 1]
    ? path.resolve(process.argv[outIdx + 1])
    : path.resolve(process.env.PY_DEMO_OUT || path.join(import.meta.dirname, "python-demo"));

fs.rmSync(ROOT, { recursive: true, force: true });

function put(rel, content) {
  const full = path.join(ROOT, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content.replace(/\r\n/g, "\n"), "utf8");
}

put("py_analyzer/__init__.py", `"""Enterprise Python 3 Complex Regex & Log Analytics Suite."""\n__version__ = "1.0.0"\n`);

put("py_analyzer/models.py", String.raw`from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from decimal import Decimal
from enum import Enum
import re
from typing import Any


class Severity(Enum):
    TRACE = (0, "TRC", "[TRACE]")
    DEBUG = (1, "DBG", "[DEBUG]")
    INFO = (2, "INF", "[INFO ]")
    WARN = (3, "WRN", "[WARN ]")
    ERROR = (4, "ERR", "[ERROR]")
    CRITICAL = (5, "CRT", "[CRIT!]")

    def __init__(self, weight: int, short_code: str, badge: str) -> None:
        self.weight = weight
        self.short_code = short_code
        self.badge = badge

    def is_at_least(self, threshold: "Severity") -> bool:
        return self.weight >= threshold.weight

    @classmethod
    def from_token(cls, raw: str | None) -> "Severity":
        if not raw or not raw.strip():
            return cls.INFO
        tok = raw.strip().upper()
        mapping = {
            "TRACE": cls.TRACE, "FINEST": cls.TRACE, "TRC": cls.TRACE,
            "DEBUG": cls.DEBUG, "FINE": cls.DEBUG, "DBG": cls.DEBUG,
            "INFO": cls.INFO, "NOTICE": cls.INFO, "INF": cls.INFO,
            "WARN": cls.WARN, "WARNING": cls.WARN, "WRN": cls.WARN,
            "ERROR": cls.ERROR, "ERR": cls.ERROR, "SEVERE": cls.ERROR,
            "FATAL": cls.CRITICAL, "CRIT": cls.CRITICAL, "CRITICAL": cls.CRITICAL,
            "ALERT": cls.CRITICAL, "EMERG": cls.CRITICAL, "CRT": cls.CRITICAL,
        }
        return mapping.get(tok, cls.INFO)

    @classmethod
    def from_http_status(cls, status: int) -> "Severity":
        if status >= 500:
            return cls.ERROR
        if status >= 400:
            return cls.WARN
        return cls.INFO


_UUID_SEG = re.compile(r"/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?=/|$)")
_NUM_SEG = re.compile(r"/\d+(?=/|$)")
_HEX_SEG = re.compile(r"/[0-9a-fA-F]{16,}(?=/|$)")


def normalize_endpoint_path(raw_path: str | None) -> str:
    if not raw_path:
        return "/"
    q_idx = raw_path.find("?")
    clean = raw_path[:q_idx] if q_idx >= 0 else raw_path
    clean = _UUID_SEG.sub("/{uuid}", clean)
    clean = _NUM_SEG.sub("/{id}", clean)
    clean = _HEX_SEG.sub("/{hex}", clean)
    return clean or "/"


@dataclass(frozen=True, slots=True)
class LogEntry:
    line_number: int
    timestamp: datetime
    severity: Severity
    service: str
    client_ip: str
    method: str
    path: str
    status_code: int
    latency_ms: float
    bytes_sent: int
    trace_id: str
    user_agent: str
    message: str
    attributes: dict[str, str] = field(default_factory=dict)

    @property
    def is_http_event(self) -> bool:
        return self.status_code > 0 and self.method != "NONE"

    @property
    def is_server_error(self) -> bool:
        return self.status_code >= 500

    @property
    def is_auth_failure(self) -> bool:
        return self.status_code in (401, 403)

    def is_slow(self, threshold_ms: float) -> bool:
        return self.latency_ms >= threshold_ms

    def endpoint_key(self) -> str:
        if not self.is_http_event:
            return f"{self.service}::internal"
        return f"{self.method} {normalize_endpoint_path(self.path)}"


@dataclass(frozen=True, slots=True)
class SecurityFinding:
    rule_id: str
    category: str
    severity: Severity
    detected_at: datetime
    source_ip: str
    risk_score: int
    summary: str
    line_number: int = 0


@dataclass(frozen=True, slots=True)
class EndpointMetrics:
    request_count: int
    error_count: int
    mean_ms: float
    p95_ms: float
    p99_ms: float
    max_ms: float
    sla_breached: bool


@dataclass(frozen=True, slots=True)
class AuditReport:
    application_name: str
    python_version: str
    total_lines_processed: int
    parsed_entries: int
    malformed_lines: int
    redacted_items: int
    total_findings: int
    max_risk_score: int
    avg_latency_ms: Decimal
    p50_latency_ms: Decimal
    p95_latency_ms: Decimal
    p99_latency_ms: Decimal
    severity_distribution: dict[str, int]
    findings_by_rule: dict[str, int]
    endpoint_metrics: dict[str, EndpointMetrics]
    sample_findings: list[dict[str, Any]]
    sha256_digest: str
`);

put("py_analyzer/patterns.py", String.raw`from __future__ import annotations

import re

# Complex compiled Python regular expressions: named groups (?P<...>),
# negative lookaheads (?!...), backreferences (?P=...), and re.VERBOSE patterns.

NGINX_ACCESS = re.compile(
    r"""
    ^(?P<ip>(?:\d{1,3}\.){3}\d{1,3}|[0-9a-fA-F:]+)\s+
    \[(?P<ts>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z)\]\s+
    svc=(?P<svc>[a-zA-Z0-9._-]+)\s+
    "(?P<method>GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(?P<path>\S+)\s+HTTP/(?P<httpver>\d\.\d)"\s+
    (?P<status>\d{3})\s+(?P<bytes>\d+)\s+
    rt=(?P<latency>\d+(?:\.\d+)?)ms\s+
    trace=(?P<trace>[0-9a-fA-F-]{8,36})\s+
    ua="(?P<ua>[^"]*)"(?:\s+(?P<extra>.*))?$
    """,
    re.VERBOSE,
)

SPRING_BOOT_LOG = re.compile(
    r"""
    ^(?P<ts>\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z?)\s+
    (?P<level>TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|CRITICAL)\s+
    (?P<pid>\d+)\s+---\s+\[(?P<thread>[^\]]+)\]\s+
    (?P<logger>[a-zA-Z0-9_.$]+)\s*:\s*
    (?:\[svc=(?P<svc>[a-zA-Z0-9._-]+)\]\s*)?
    (?:\[ip=(?P<ip>[^\]]+)\]\s*)?
    (?:\[trace=(?P<trace>[0-9a-fA-F-]{8,36})\]\s*)?
    (?P<msg>.*)$
    """,
    re.VERBOSE,
)

# Backreference-based quoted string or bare value matcher for logfmt
LOGFMT_PAIR = re.compile(
    r"""(?P<key>[a-zA-Z_][a-zA-Z0-9_.-]*)=(?:(?P<q>["'])(?P<qval>(?:\\.|(?!(?P=q)).)*)(?P=q)|(?P<val>\S+))"""
)

# Backreference HTML/XSS paired-tag detector + inline event handler detector
XSS_PAYLOAD = re.compile(
    r"""(?i)(?:<(?P<tag>script|iframe|svg|object|embed)\b[^>]*>(?:.*?</(?P=tag)>|[^>]*onload)|javascript\s*:|on(?:error|load|click|mouseover|focus)\s*=)"""
)

JAVA_STACK_FRAME = re.compile(
    r"^\s*at\s+(?P<cls>[a-zA-Z0-9_.$]+)\.(?P<method>[a-zA-Z0-9_$<>]+)\((?P<file>[^:)]+)(?::(?P<line>\d+))?\)$"
)

PY_STACK_FRAME = re.compile(
    r'^\s*File\s+"(?P<file>[^"]+)",\s+line\s+(?P<line>\d+),\s+in\s+(?P<func>[a-zA-Z0-9_<>]+)$'
)

QUERY_PARAM = re.compile(r"(?:^|[?&])(?P<k>[a-zA-Z0-9_.%+-]+)=(?P<v>[^&#]*)")

SEMVER = re.compile(
    r"\bv?(?P<major>0|[1-9]\d*)\.(?P<minor>0|[1-9]\d*)\.(?P<patch>0|[1-9]\d*)"
    r"(?:-(?P<pre>(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?"
    r"(?:\+(?P<build>[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?\b"
)

IPV4 = re.compile(
    r"\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b"
)

UUID_V4 = re.compile(
    r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}\b"
)

EMAIL = re.compile(
    r"\b(?P<local>[a-zA-Z0-9._%+-]{1,64})@(?P<domain>(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,24})\b"
)

JWT_TOKEN = re.compile(
    r"\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{12,}\b"
)

CREDIT_CARD = re.compile(
    r"\b(?P<cc>(?:4\d{3}|5[1-5]\d{2}|3[47]\d{2}|6011)[ -]?\d{4}[ -]?\d{4}[ -]?\d{3,4})\b"
)

US_SSN = re.compile(r"\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b")

API_SECRET_KEY = re.compile(
    r"\b(?:tok_live_|key_live_|AKIA|pat_live_|glpat-)[A-Za-z0-9_]{12,64}\b"
)

PASSWORD_KV = re.compile(
    r"""(?i)(?P<prefix>(?:password|passwd|pwd|secret|token|api_key)\s*[=:]\s*)(?P<secret>[^\s,&;"']{4,})"""
)

SQL_INJECTION = re.compile(
    r"""(?i)(?:(?:'|%27|")\s*(?:or|and)\s+(?:'?\d+'?\s*=\s*'?\d+'?|true)|"""
    r"""\bunion\s+(?:all\s+)?select\b|"""
    r""";\s*(?:drop|delete|truncate|alter|insert|update)\s+(?:table|from|into)\b|"""
    r"""\b(?:sleep|pg_sleep|benchmark|waitfor\s+delay)\s*\(|"""
    r"""--\s*$|/\*.*?\*/)"""
)

PATH_TRAVERSAL = re.compile(
    r"(?i)(?:\.\./|\.\.\\|%2e%2e%2f|%2e%2e/|%252e%252e%252f|/etc/passwd|/etc/shadow|/proc/self/environ|win\.ini)"
)

COMMAND_INJECTION = re.compile(
    r"(?:[;&|]\s*(?:cat|wget|curl|sh|bash|nc|python|perl)\b|\$\([^)]+\))"
)

SQL_STATEMENT = re.compile(
    r"(?i)\b(?P<verb>SELECT|INSERT|UPDATE|DELETE)\b\s+(?P<clause>.{1,120}?)(?:\s+FROM\s+(?P<table>[a-zA-Z0-9_.]+))?"
)

DURATION_HINT = re.compile(
    r"(?i)(?:took|elapsed|duration|latency)[=:\s]+(?P<val>\d+(?:\.\d+)?)\s*(?P<unit>ms|s|us)\b"
)

HTTP_URL = re.compile(
    r'\b(?P<scheme>https?)://(?P<host>[a-zA-Z0-9.-]+)(?::(?P<port>\d{1,5}))?(?P<uri>/[^\s"<>]*)?'
)

# Backreference duplicate-word / anomaly detector
DUPLICATE_WORD = re.compile(r"\b(?P<w>[a-zA-Z]{3,16})\s+(?P=w)\b", re.IGNORECASE)


def all_named_patterns() -> dict[str, re.Pattern[str]]:
    return {
        "NGINX_ACCESS": NGINX_ACCESS,
        "SPRING_BOOT_LOG": SPRING_BOOT_LOG,
        "LOGFMT_PAIR": LOGFMT_PAIR,
        "JAVA_STACK_FRAME": JAVA_STACK_FRAME,
        "PY_STACK_FRAME": PY_STACK_FRAME,
        "QUERY_PARAM": QUERY_PARAM,
        "SEMVER": SEMVER,
        "IPV4": IPV4,
        "UUID_V4": UUID_V4,
        "EMAIL": EMAIL,
        "JWT_TOKEN": JWT_TOKEN,
        "CREDIT_CARD": CREDIT_CARD,
        "US_SSN": US_SSN,
        "API_SECRET_KEY": API_SECRET_KEY,
        "PASSWORD_KV": PASSWORD_KV,
        "SQL_INJECTION": SQL_INJECTION,
        "PATH_TRAVERSAL": PATH_TRAVERSAL,
        "XSS_PAYLOAD": XSS_PAYLOAD,
        "COMMAND_INJECTION": COMMAND_INJECTION,
        "SQL_STATEMENT": SQL_STATEMENT,
        "DURATION_HINT": DURATION_HINT,
        "HTTP_URL": HTTP_URL,
        "DUPLICATE_WORD": DUPLICATE_WORD,
    }
`);

put("py_analyzer/redactor.py", String.raw`from __future__ import annotations

from dataclasses import dataclass
import hashlib
import re

from . import patterns


@dataclass(frozen=True, slots=True)
class RedactedMatch:
    category: str
    token: str


@dataclass(frozen=True, slots=True)
class RedactionResult:
    redacted_text: str
    redactions: list[RedactedMatch]


def is_valid_luhn(raw: str) -> bool:
    digits = [ord(c) - 48 for c in raw if "0" <= c <= "9"]
    if len(digits) < 13 or len(digits) > 19:
        return False
    total = 0
    alt = False
    for d in reversed(digits):
        if alt:
            d *= 2
            if d > 9:
                d -= 9
        total += d
        alt = not alt
    return total % 10 == 0


def short_hash(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:8]


class PiiRedactor:
    def __init__(self, preserve_domain: bool = True) -> None:
        self.preserve_domain = preserve_domain

    def redact(self, text: str) -> RedactionResult:
        if not text:
            return RedactionResult("", [])
        matches: list[RedactedMatch] = []

        def repl_jwt(m: re.Match[str]) -> str:
            tok = f"[REDACTED_JWT:{short_hash(m.group(0))}]"
            matches.append(RedactedMatch("JWT", tok))
            return tok

        def repl_api(m: re.Match[str]) -> str:
            tok = f"[REDACTED_KEY:{short_hash(m.group(0))}]"
            matches.append(RedactedMatch("API_KEY", tok))
            return tok

        def repl_pwd(m: re.Match[str]) -> str:
            tok = f"[REDACTED_SECRET:{short_hash(m.group('secret'))}]"
            matches.append(RedactedMatch("PASSWORD", tok))
            return m.group("prefix") + tok

        def repl_ssn(m: re.Match[str]) -> str:
            tok = f"[REDACTED_SSN:{short_hash(m.group(0))}]"
            matches.append(RedactedMatch("SSN", tok))
            return tok

        def repl_cc(m: re.Match[str]) -> str:
            raw = m.group("cc")
            if not is_valid_luhn(raw):
                return raw
            tok = f"[REDACTED_CC:{short_hash(raw)}]"
            matches.append(RedactedMatch("CREDIT_CARD", tok))
            return tok

        def repl_email(m: re.Match[str]) -> str:
            h = short_hash(m.group(0))
            tok = f"[EMAIL:{h}]@{m.group('domain')}" if self.preserve_domain else f"[REDACTED_EMAIL:{h}]"
            matches.append(RedactedMatch("EMAIL", tok))
            return tok

        out = patterns.JWT_TOKEN.sub(repl_jwt, text)
        out = patterns.API_SECRET_KEY.sub(repl_api, out)
        out = patterns.PASSWORD_KV.sub(repl_pwd, out)
        out = patterns.US_SSN.sub(repl_ssn, out)
        out = patterns.CREDIT_CARD.sub(repl_cc, out)
        out = patterns.EMAIL.sub(repl_email, out)
        return RedactionResult(out, matches)
`);

put("py_analyzer/parser.py", String.raw`from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from urllib.parse import unquote_plus

from . import patterns
from .models import LogEntry, Severity
from .redactor import PiiRedactor


@dataclass(frozen=True, slots=True)
class ParsedLine:
    entry: LogEntry
    redaction_count: int


@dataclass(frozen=True, slots=True)
class ParseBatchResult:
    entries: list[LogEntry]
    malformed_lines: list[str]
    total_redactions: int


def parse_iso_timestamp(raw: str | None) -> datetime:
    if not raw:
        return datetime(1970, 1, 1, tzinfo=timezone.utc)
    s = raw.strip().replace(" ", "T")
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    elif "+" not in s[10:] and "-" not in s[10:]:
        s = s + "+00:00"
    try:
        return datetime.fromisoformat(s).astimezone(timezone.utc)
    except ValueError:
        return datetime(1970, 1, 1, tzinfo=timezone.utc)


def extract_duration_ms(text: str) -> float:
    m = patterns.DURATION_HINT.search(text)
    if not m:
        return 0.0
    val = float(m.group("val"))
    unit = m.group("unit").lower()
    if unit == "s":
        return val * 1000.0
    if unit == "us":
        return val / 1000.0
    return val


class LogLineParser:
    def __init__(self, redactor: PiiRedactor) -> None:
        self.redactor = redactor

    def parse_all(self, raw_lines: list[str]) -> ParseBatchResult:
        entries: list[LogEntry] = []
        malformed: list[str] = []
        total_red = 0
        for idx, raw in enumerate(raw_lines, start=1):
            if not raw or not raw.strip():
                continue
            parsed = self.parse_single(idx, raw)
            if parsed is None:
                malformed.append(raw)
            else:
                entries.append(parsed.entry)
                total_red += parsed.redaction_count
        return ParseBatchResult(entries, malformed, total_red)

    def parse_single(self, line_number: int, raw_line: str) -> ParsedLine | None:
        red = self.redactor.redact(raw_line)
        line = red.redacted_text
        red_cnt = len(red.redactions)

        # 1. Nginx / Envoy extended access log
        m = patterns.NGINX_ACCESS.match(line)
        if m:
            attrs: dict[str, str] = {"http_version": m.group("httpver")}
            extra = m.group("extra") or ""
            if extra:
                for kv in patterns.LOGFMT_PAIR.finditer(extra):
                    attrs[kv.group("key")] = kv.group("qval") if kv.group("qval") is not None else (kv.group("val") or "")
            path = m.group("path")
            q_idx = path.find("?")
            if q_idx >= 0:
                qs = path[q_idx + 1:]
                for qm in patterns.QUERY_PARAM.finditer(qs):
                    attrs["q_" + qm.group("k")] = unquote_plus(qm.group("v"))
            status = int(m.group("status"))
            entry = LogEntry(
                line_number=line_number,
                timestamp=parse_iso_timestamp(m.group("ts")),
                severity=Severity.from_http_status(status),
                service=m.group("svc"),
                client_ip=m.group("ip"),
                method=m.group("method"),
                path=path,
                status_code=status,
                latency_ms=float(m.group("latency")),
                bytes_sent=int(m.group("bytes")),
                trace_id=m.group("trace"),
                user_agent=m.group("ua"),
                message=extra,
                attributes=attrs,
            )
            return ParsedLine(entry, red_cnt)

        # 2. Spring Boot / Logback structured log
        m = patterns.SPRING_BOOT_LOG.match(line)
        if m:
            msg = m.group("msg") or ""
            attrs = {"pid": m.group("pid"), "thread": m.group("thread"), "logger": m.group("logger")}
            for kv in patterns.LOGFMT_PAIR.finditer(msg):
                attrs[kv.group("key")] = kv.group("qval") if kv.group("qval") is not None else (kv.group("val") or "")
            svc = m.group("svc") or "app-core"
            ip = m.group("ip") or "127.0.0.1"
            trace = m.group("trace") or ""
            lat = extract_duration_ms(msg)
            entry = LogEntry(
                line_number=line_number,
                timestamp=parse_iso_timestamp(m.group("ts")),
                severity=Severity.from_token(m.group("level")),
                service=svc,
                client_ip=ip,
                method="NONE",
                path="/internal/" + svc,
                status_code=0,
                latency_ms=lat,
                bytes_sent=len(raw_line),
                trace_id=trace,
                user_agent="",
                message=msg,
                attributes=attrs,
            )
            return ParsedLine(entry, red_cnt)

        # 3. Logfmt audit trail
        kv_map: dict[str, str] = {}
        for kv in patterns.LOGFMT_PAIR.finditer(line):
            kv_map[kv.group("key")] = kv.group("qval") if kv.group("qval") is not None else (kv.group("val") or "")
        if "ts" in kv_map and "svc" in kv_map:
            status = int(kv_map.get("status", "0") or 0)
            lat = float(kv_map.get("latency_ms", "0") or 0.0)
            entry = LogEntry(
                line_number=line_number,
                timestamp=parse_iso_timestamp(kv_map["ts"]),
                severity=Severity.from_token(kv_map.get("level", "INFO")),
                service=kv_map["svc"],
                client_ip=kv_map.get("ip", "0.0.0.0"),
                method=kv_map.get("method", "NONE"),
                path=kv_map.get("path", "/"),
                status_code=status,
                latency_ms=lat,
                bytes_sent=int(kv_map.get("bytes", "0") or 0),
                trace_id=kv_map.get("trace", ""),
                user_agent=kv_map.get("ua", ""),
                message=kv_map.get("msg", ""),
                attributes=kv_map,
            )
            return ParsedLine(entry, red_cnt)

        return None
`);

put("py_analyzer/analytics.py", String.raw`from __future__ import annotations

from collections import deque
from dataclasses import dataclass
from datetime import datetime, timedelta
from decimal import Decimal, ROUND_HALF_UP
import math
from urllib.parse import unquote_plus

from . import patterns
from .models import EndpointMetrics, LogEntry, SecurityFinding, Severity


def round2_dec(val: float) -> Decimal:
    return Decimal(str(val)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


def percentile(sorted_vals: list[float], p: float) -> float:
    n = len(sorted_vals)
    if n == 0:
        return 0.0
    if n == 1:
        return sorted_vals[0]
    rank = (p / 100.0) * (n - 1)
    lo = int(math.floor(rank))
    hi = min(n - 1, lo + 1)
    frac = rank - lo
    return sorted_vals[lo] + frac * (sorted_vals[hi] - sorted_vals[lo])


class ThreatEngine:
    def __init__(self, brute_force_threshold: int = 5, window_seconds: int = 60) -> None:
        self.brute_force_threshold = brute_force_threshold
        self.window_seconds = window_seconds

    def evaluate(self, entries: list[LogEntry], raw_lines: list[str]) -> list[SecurityFinding]:
        findings: list[SecurityFinding] = []
        auth_windows: dict[str, deque[datetime]] = {}
        flagged_brute: set[str] = set()

        for e in entries:
            decoded_path = unquote_plus(e.path)
            target = decoded_path + " " + e.message

            sm = patterns.SQL_INJECTION.search(target)
            if sm:
                findings.append(SecurityFinding(
                    rule_id="OWASP-SQLI-001",
                    category="SQL_INJECTION",
                    severity=Severity.CRITICAL,
                    detected_at=e.timestamp,
                    source_ip=e.client_ip,
                    risk_score=95,
                    summary=f"SQLi [{sm.group(0)[:48]}] on {e.endpoint_key()} at line {e.line_number}",
                    line_number=e.line_number,
                ))

            tm = patterns.PATH_TRAVERSAL.search(target)
            if tm:
                findings.append(SecurityFinding(
                    rule_id="OWASP-TRAV-002",
                    category="PATH_TRAVERSAL",
                    severity=Severity.ERROR,
                    detected_at=e.timestamp,
                    source_ip=e.client_ip,
                    risk_score=88,
                    summary=f"Path traversal [{tm.group(0)}] at line {e.line_number}",
                    line_number=e.line_number,
                ))

            xm = patterns.XSS_PAYLOAD.search(target)
            if xm:
                findings.append(SecurityFinding(
                    rule_id="OWASP-XSS-003",
                    category="XSS_PAYLOAD",
                    severity=Severity.ERROR,
                    detected_at=e.timestamp,
                    source_ip=e.client_ip,
                    risk_score=82,
                    summary=f"XSS payload [{xm.group(0)[:48]}] at line {e.line_number}",
                    line_number=e.line_number,
                ))

            cm = patterns.COMMAND_INJECTION.search(target)
            if cm:
                findings.append(SecurityFinding(
                    rule_id="OWASP-CMDI-004",
                    category="CMD_INJECTION",
                    severity=Severity.CRITICAL,
                    detected_at=e.timestamp,
                    source_ip=e.client_ip,
                    risk_score=92,
                    summary=f"Command injection [{cm.group(0)[:40]}] at line {e.line_number}",
                    line_number=e.line_number,
                ))

            if "[REDACTED_" in e.message or "[EMAIL:" in e.message:
                findings.append(SecurityFinding(
                    rule_id="DLP-PII-005",
                    category="PII_LEAK",
                    severity=Severity.WARN,
                    detected_at=e.timestamp,
                    source_ip=e.client_ip,
                    risk_score=65,
                    summary=f"Sensitive PII redacted in {e.service} at line {e.line_number}",
                    line_number=e.line_number,
                ))

            if e.is_auth_failure:
                dq = auth_windows.setdefault(e.client_ip, deque())
                dq.append(e.timestamp)
                cutoff = e.timestamp - timedelta(seconds=self.window_seconds)
                while dq and dq[0] < cutoff:
                    dq.popleft()
                if len(dq) >= self.brute_force_threshold and e.client_ip not in flagged_brute:
                    flagged_brute.add(e.client_ip)
                    findings.append(SecurityFinding(
                        rule_id="AUTH-BRUTE-006",
                        category="BRUTE_FORCE",
                        severity=Severity.CRITICAL,
                        detected_at=e.timestamp,
                        source_ip=e.client_ip,
                        risk_score=90,
                        summary=f"Brute-force burst ({len(dq)} auth failures in {self.window_seconds}s) from {e.client_ip}",
                        line_number=e.line_number,
                    ))

        return findings

    @staticmethod
    def summarize_by_rule(findings: list[SecurityFinding]) -> dict[str, int]:
        counts: dict[str, int] = {}
        for f in findings:
            counts[f.rule_id] = counts.get(f.rule_id, 0) + 1
        return dict(sorted(counts.items(), key=lambda kv: (-kv[1], kv[0])))


@dataclass(frozen=True, slots=True)
class LatencySummary:
    avg_ms: Decimal
    p50_ms: Decimal
    p95_ms: Decimal
    p99_ms: Decimal
    endpoint_metrics: dict[str, EndpointMetrics]
    spike_findings: list[SecurityFinding]


class LatencyAnalyzer:
    def __init__(self, p95_sla_ms: float = 250.0, p99_sla_ms: float = 600.0) -> None:
        self.p95_sla_ms = p95_sla_ms
        self.p99_sla_ms = p99_sla_ms

    def analyze(self, entries: list[LogEntry]) -> LatencySummary:
        all_vals = sorted(e.latency_ms for e in entries if e.latency_ms > 0.0)
        if not all_vals:
            z = Decimal("0.00")
            return LatencySummary(z, z, z, z, {}, [])
        avg_v = sum(all_vals) / len(all_vals)
        avg = round2_dec(avg_v)
        p50 = round2_dec(percentile(all_vals, 50.0))
        p95 = round2_dec(percentile(all_vals, 95.0))
        p99 = round2_dec(percentile(all_vals, 99.0))

        by_ep: dict[str, list[LogEntry]] = {}
        for e in entries:
            if e.latency_ms > 0.0:
                by_ep.setdefault(e.endpoint_key(), []).append(e)

        ep_map: dict[str, EndpointMetrics] = {}
        spikes: list[SecurityFinding] = []
        for ep, ep_entries in sorted(by_ep.items(), key=lambda kv: (-len(kv[1]), kv[0])):
            vals = sorted(e.latency_ms for e in ep_entries)
            ep_mean = sum(vals) / len(vals)
            ep_std = math.sqrt(sum((v - ep_mean) ** 2 for v in vals) / len(vals)) if len(vals) >= 2 else 0.0
            ep_p95 = percentile(vals, 95.0)
            ep_p99 = percentile(vals, 99.0)
            ep_max = vals[-1]
            errs = sum(1 for e in ep_entries if e.is_server_error)
            breached = ep_p95 > self.p95_sla_ms or ep_p99 > self.p99_sla_ms
            ep_map[ep] = EndpointMetrics(
                request_count=len(vals),
                error_count=errs,
                mean_ms=round(ep_mean, 2),
                p95_ms=round(ep_p95, 2),
                p99_ms=round(ep_p99, 2),
                max_ms=round(ep_max, 2),
                sla_breached=breached,
            )
            if ep_std > 1.0 and len(vals) >= 10:
                for e in ep_entries:
                    z = (e.latency_ms - ep_mean) / ep_std
                    if z >= 3.5 and e.latency_ms >= self.p99_sla_ms:
                        spikes.append(SecurityFinding(
                            rule_id="PERF-SLA-007",
                            category="LATENCY_SPIKE",
                            severity=Severity.ERROR if z >= 5.0 else Severity.WARN,
                            detected_at=e.timestamp,
                            source_ip=e.client_ip,
                            risk_score=72 if z >= 5.0 else 54,
                            summary=f"Latency spike {e.latency_ms:.1f}ms (z={z:.2f}) on {ep}",
                            line_number=e.line_number,
                        ))
        return LatencySummary(avg, p50, p95, p99, ep_map, spikes)

    @staticmethod
    def compute_histogram_buckets(entries: list[LogEntry]) -> dict[str, int]:
        buckets = {
            "0-10ms": 0, "10-25ms": 0, "25-50ms": 0, "50-100ms": 0,
            "100-250ms": 0, "250-500ms": 0, "500-1000ms": 0, "1000ms+": 0,
        }
        for e in entries:
            ms = e.latency_ms
            if ms <= 0.0:
                continue
            if ms < 10: buckets["0-10ms"] += 1
            elif ms < 25: buckets["10-25ms"] += 1
            elif ms < 50: buckets["25-50ms"] += 1
            elif ms < 100: buckets["50-100ms"] += 1
            elif ms < 250: buckets["100-250ms"] += 1
            elif ms < 500: buckets["250-500ms"] += 1
            elif ms < 1000: buckets["500-1000ms"] += 1
            else: buckets["1000ms+"] += 1
        return buckets


@dataclass(frozen=True, slots=True)
class MinuteBucket:
    minute: datetime
    event_count: int
    error_count: int
    avg_latency_ms: float


@dataclass(frozen=True, slots=True)
class ServiceHealth:
    service_name: str
    total_events: int
    error_events: int
    auth_failures: int
    p95_latency_ms: float
    health_grade: str


class TimeSeriesRollup:
    def rollup_by_minute(self, entries: list[LogEntry]) -> list[MinuteBucket]:
        grouped: dict[datetime, list[LogEntry]] = {}
        for e in entries:
            key = e.timestamp.replace(second=0, microsecond=0)
            grouped.setdefault(key, []).append(e)
        out: list[MinuteBucket] = []
        for minute in sorted(grouped.keys()):
            ev = grouped[minute]
            errs = sum(1 for x in ev if x.is_server_error or x.severity.is_at_least(Severity.ERROR))
            lats = [x.latency_ms for x in ev if x.latency_ms > 0.0]
            avg = (sum(lats) / len(lats)) if lats else 0.0
            out.append(MinuteBucket(minute, len(ev), errs, round(avg, 2)))
        return out

    def compute_service_health(self, entries: list[LogEntry]) -> dict[str, ServiceHealth]:
        by_svc: dict[str, list[LogEntry]] = {}
        for e in entries:
            by_svc.setdefault(e.service, []).append(e)
        out: dict[str, ServiceHealth] = {}
        for svc in sorted(by_svc.keys()):
            ev = by_svc[svc]
            errs = sum(1 for x in ev if x.is_server_error or x.severity.is_at_least(Severity.ERROR))
            auth_f = sum(1 for x in ev if x.is_auth_failure)
            lats = sorted(x.latency_ms for x in ev if x.latency_ms > 0.0)
            p95 = percentile(lats, 95.0)
            err_rate = errs / max(1, len(ev))
            if err_rate > 0.05 or p95 > 400.0: grade = "D"
            elif err_rate > 0.02 or auth_f > 8 or p95 > 200.0: grade = "C"
            elif errs > 0 or p95 > 120.0: grade = "B"
            else: grade = "A"
            out[svc] = ServiceHealth(svc, len(ev), errs, auth_f, round(p95, 1), grade)
        return out
`);

put("py_analyzer/pipeline.py", String.raw`from __future__ import annotations

from dataclasses import dataclass
import hashlib
import re

from .models import LogEntry

SELECT_STAR = re.compile(r"(?i)\bSELECT\s+\*\s+FROM\s+(?P<tbl>[a-zA-Z0-9_.]+)")
MISSING_WHERE = re.compile(r"(?i)\b(?:UPDATE|DELETE)\s+(?:FROM\s+)?(?P<tbl>[a-zA-Z0-9_.]+)(?!.*\bWHERE\b)")
NUMERIC_PRED = re.compile(r"(?i)\bWHERE\s+(?P<col>[a-zA-Z0-9_.]+)\s*=\s*(?P<val>\d+)")
HEX_ENC = re.compile(r"(?:0x[0-9a-fA-F]{6,}|%[0-9a-fA-F]{2}(?:%[0-9a-fA-F]{2}){3,})")
TABLE_REF = re.compile(r"(?i)\b(?:FROM|INTO|UPDATE)\s+(?P<tbl>[a-zA-Z0-9_.]+)")
VERB_RE = re.compile(r"(?i)\b(SELECT|INSERT|UPDATE|DELETE)\b")

NUM_LIT = re.compile(r"\b\d+(?:\.\d+)?\b")
HEX_LIT = re.compile(r"\b0x[0-9a-fA-F]+\b")
QUOTED_LIT = re.compile(r"'[^']{1,64}'")
WS_RE = re.compile(r"\s+")


@dataclass(frozen=True, slots=True)
class InspectionResult:
    table_access_counts: dict[str, int]
    sql_verb_counts: dict[str, int]
    advisories: list[str]
    select_star_count: int
    unsafe_mutation_count: int
    numeric_predicate_count: int
    hex_encoded_path_count: int


class QueryPlanInspector:
    def inspect(self, entries: list[LogEntry]) -> InspectionResult:
        tables: dict[str, int] = {}
        verbs: dict[str, int] = {}
        advisories: list[str] = []
        sel_star = 0
        unsafe_mut = 0
        num_pred = 0
        hex_paths = 0

        for e in entries:
            msg = e.message
            if msg:
                vm = VERB_RE.search(msg)
                if vm:
                    v = vm.group(1).upper()
                    verbs[v] = verbs.get(v, 0) + 1
                for tm in TABLE_REF.finditer(msg):
                    t = tm.group("tbl").lower()
                    tables[t] = tables.get(t, 0) + 1
                if SELECT_STAR.search(msg):
                    sel_star += 1
                mm = MISSING_WHERE.search(msg)
                if mm:
                    unsafe_mut += 1
                    if len(advisories) < 20:
                        advisories.append(f"line {e.line_number}: mutation without WHERE on {mm.group('tbl')}")
                if NUMERIC_PRED.search(msg):
                    num_pred += 1
            if HEX_ENC.search(e.path):
                hex_paths += 1

        return InspectionResult(tables, verbs, advisories, sel_star, unsafe_mut, num_pred, hex_paths)


@dataclass(frozen=True, slots=True)
class TemplateCluster:
    fingerprint: str
    template: str
    count: int
    sample_service: str


class FingerprintEngine:
    @staticmethod
    def sha256_hex(text: str) -> str:
        return hashlib.sha256(text.encode("utf-8")).hexdigest()

    @staticmethod
    def normalize_template(entry: LogEntry) -> str:
        base = f"{entry.service}|{entry.severity.name}|{entry.endpoint_key()}|{entry.message[:96]}"
        s = HEX_LIT.sub("<HEX>", base)
        s = QUOTED_LIT.sub("'<STR>'", s)
        s = NUM_LIT.sub("<NUM>", s)
        return WS_RE.sub(" ", s).strip()

    def cluster(self, entries: list[LogEntry], top_n: int = 8) -> list[TemplateCluster]:
        buckets: dict[str, tuple[str, int, str]] = {}
        for e in entries:
            tmpl = self.normalize_template(e)
            fp = self.sha256_hex(tmpl)[:12]
            if fp in buckets:
                t, c, svc = buckets[fp]
                buckets[fp] = (t, c + 1, svc)
            else:
                buckets[fp] = (tmpl, 1, e.service)
        ranked = sorted(buckets.items(), key=lambda kv: (-kv[1][1], kv[0]))[:top_n]
        return [TemplateCluster(fp, t, c, svc) for fp, (t, c, svc) in ranked]
`);

put("py_analyzer/compliance.py", String.raw`from __future__ import annotations

from dataclasses import dataclass
from enum import Enum
import re

from . import patterns
from .models import EndpointMetrics, LogEntry, SecurityFinding

ADMIN_PATH = re.compile(r"^/(?:admin|internal|actuator|metrics|debug|graphql)(?:/.*)?$")
LEGACY_UA = re.compile(r"(?i)(?:curl/7\.[0-5]\d|MSIE\s+[6-9]|Python-urllib/1\.|Java/1\.[6-8])")
PRIVATE_IP = re.compile(r"^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[0-1])\.)")


class ControlStatus(Enum):
    PASS = "PASS"
    WARN_REDACTED = "WARN_REDACTED"
    ALERT = "ALERT"


@dataclass(frozen=True, slots=True)
class ControlResult:
    control_id: str
    title: str
    status: ControlStatus
    evidence: str


@dataclass(frozen=True, slots=True)
class ComplianceSummary:
    controls: list[ControlResult]
    passed_count: int
    warning_count: int
    alert_count: int


class ComplianceEvaluator:
    def evaluate(
        self,
        entries: list[LogEntry],
        findings: list[SecurityFinding],
        endpoint_metrics: dict[str, EndpointMetrics],
    ) -> ComplianceSummary:
        controls: list[ControlResult] = []
        pii_cnt = sum(1 for f in findings if f.category == "PII_LEAK")
        inj_cnt = sum(1 for f in findings if f.category in ("SQL_INJECTION", "CMD_INJECTION"))
        brute_cnt = sum(1 for f in findings if f.category == "BRUTE_FORCE")

        controls.append(ControlResult(
            "PCI-DSS-3.4", "PII Redaction",
            ControlStatus.WARN_REDACTED if pii_cnt else ControlStatus.PASS,
            f"{pii_cnt} sensitive items detected and automatically tokenized",
        ))
        controls.append(ControlResult(
            "OWASP-ASVS-5.3", "Injection Defense",
            ControlStatus.ALERT if inj_cnt else ControlStatus.PASS,
            f"{inj_cnt} active injection probes flagged across HTTP & SQL streams",
        ))
        controls.append(ControlResult(
            "OWASP-ASVS-2.2", "Brute-Force Protection",
            ControlStatus.ALERT if brute_cnt else ControlStatus.PASS,
            f"{brute_cnt} distinct client IPs exceeded sliding-window auth failure limit",
        ))

        ext_admin = sum(
            1 for e in entries
            if e.is_http_event and ADMIN_PATH.match(e.path) and not PRIVATE_IP.match(e.client_ip)
        )
        controls.append(ControlResult(
            "SOC2-CC6.6", "Admin Perimeter",
            ControlStatus.ALERT if ext_admin else ControlStatus.PASS,
            f"{ext_admin} external requests targeted administrative/actuator URIs",
        ))

        legacy_cnt = sum(1 for e in entries if e.user_agent and LEGACY_UA.search(e.user_agent))
        controls.append(ControlResult(
            "SOC2-CC6.7", "Modern TLS Clients",
            ControlStatus.WARN_REDACTED if legacy_cnt else ControlStatus.PASS,
            f"{legacy_cnt} requests originated from legacy client runtimes",
        ))

        http_ev = [e for e in entries if e.is_http_event]
        traced = sum(1 for e in http_ev if patterns.UUID_V4.search(e.trace_id))
        pct = (100.0 * traced / max(1, len(http_ev)))
        controls.append(ControlResult(
            "SRE-OBS-1.1", "Distributed Tracing",
            ControlStatus.PASS if pct >= 95.0 else ControlStatus.WARN_REDACTED,
            f"{pct:.1f}% ({traced}/{len(http_ev)}) HTTP requests carried valid correlation IDs",
        ))

        breached = sum(1 for m in endpoint_metrics.values() if m.sla_breached)
        controls.append(ControlResult(
            "SRE-SLA-2.0", "Latency SLA",
            ControlStatus.WARN_REDACTED if breached else ControlStatus.PASS,
            f"{breached} of {len(endpoint_metrics)} endpoints breached latency SLA",
        ))

        semvers: set[str] = set()
        for e in entries:
            for m in patterns.SEMVER.finditer(e.user_agent + " " + e.message):
                semvers.add(f"{m.group('major')}.{m.group('minor')}.{m.group('patch')}")
        controls.append(ControlResult(
            "API-GOV-3.1", "SemVer Governance",
            ControlStatus.PASS if len(semvers) <= 12 else ControlStatus.WARN_REDACTED,
            f"{len(semvers)} distinct client SemVer versions observed",
        ))

        passed = sum(1 for c in controls if c.status == ControlStatus.PASS)
        warns = sum(1 for c in controls if c.status == ControlStatus.WARN_REDACTED)
        alerts = sum(1 for c in controls if c.status == ControlStatus.ALERT)
        return ComplianceSummary(controls, passed, warns, alerts)

    @staticmethod
    def extract_stack_frames(raw_lines: list[str]) -> list[str]:
        frames: list[str] = []
        for line in raw_lines:
            jm = patterns.JAVA_STACK_FRAME.match(line)
            if jm:
                frames.append(f"{jm.group('cls')}.{jm.group('method')}:{jm.group('line') or '0'}")
                continue
            pm = patterns.PY_STACK_FRAME.match(line)
            if pm:
                frames.append(f"{pm.group('file')}:{pm.group('func')}:{pm.group('line')}")
        return frames
`);

// Generate 6 domain rule suites (matching the 6 Java rule suites — ~160 lines each!)
put("py_analyzer/rules/__init__.py", `"""Domain-specific enterprise regex audit rule engines."""\n`);

const ruleDomains = [
  { mod: "auth_rules", cls: "AuthAuditRules", domain: "auth", ops: ["login", "token_refresh", "mfa_challenge", "session_revoke", "oauth_callback", "key_rotate"] },
  { mod: "payment_rules", cls: "PaymentAuditRules", domain: "payment", ops: ["authorize", "capture", "refund", "chargeback", "settle", "tokenize"] },
  { mod: "inventory_rules", cls: "InventoryAuditRules", domain: "inventory", ops: ["reserve", "release", "reconcile", "restock", "transfer", "adjust"] },
  { mod: "gateway_rules", cls: "GatewayRoutingRules", domain: "gateway", ops: ["route_match", "rate_limit", "circuit_open", "circuit_close", "retry", "failover"] },
  { mod: "storage_rules", cls: "StorageAuditRules", domain: "storage", ops: ["read_block", "write_extent", "compact", "snapshot", "checksum", "evict"] },
  { mod: "search_rules", cls: "SearchQualityRules", domain: "search", ops: ["index_doc", "query_parse", "rank_boost", "facet_agg", "spell_fix", "cache_hit"] },
];

for (const rd of ruleDomains) {
  const opRegexes = rd.ops
    .map((op, i) => `    ("${op}", re.compile(r"(?i)\\b(?:${op.replace(/_/g, "[_-]?")}|${rd.domain}[._-]${i + 1}|op=${op})\\b"), ${10 + i * 7}),`)
    .join("\n");
  put(`py_analyzer/rules/${rd.mod}.py`, `from __future__ import annotations

from dataclasses import dataclass
import re

from ..models import LogEntry, Severity


@dataclass(frozen=True, slots=True)
class RuleHit:
    rule_code: str
    line_number: int
    client_ip: str
    correlation_id: str
    score: int
    severity: Severity
    detail: str


@dataclass(frozen=True, slots=True)
class DomainEvaluation:
    domain: str
    inspected_count: int
    total_weighted_score: int
    action_counts: dict[str, int]
    region_counts: dict[str, int]
    high_severity_hits: list[RuleHit]


class ${rd.cls}:
    """Complex regex audit rules for the ${rd.domain} domain."""

    DOMAIN = "${rd.domain}"
    OP_PATTERNS: tuple[tuple[str, re.Pattern[str], int], ...] = (
${opRegexes}
    )
    CORR_RE = re.compile(r"(?:corr|req|batch|tx)[=:#](?P<id>[a-zA-Z0-9_-]{3,32})")
    REGION_RE = re.compile(r"\\bregion=(?P<reg>[a-z]{2}-[a-z]+-\\d+)\\b")
    SLOW_OP_RE = re.compile(r"(?i)(?:timeout|retry|rollback|throttl|evict|deadlock)")
    SENSITIVE_OP_RE = re.compile(r"(?i)(?:override|bypass|force|root|admin|elevated)")

    def evaluate_all(self, entries: list[LogEntry]) -> DomainEvaluation:
        inspected = 0
        total_score = 0
        action_counts: dict[str, int] = {op: 0 for op, _, _ in self.OP_PATTERNS}
        region_counts: dict[str, int] = {}
        high_hits: list[RuleHit] = []

        for e in entries:
            inspected += 1
            haystack = f"{e.service} {e.path} {e.message}"
            rm = self.REGION_RE.search(haystack)
            if rm:
                reg = rm.group("reg")
                region_counts[reg] = region_counts.get(reg, 0) + 1
            cm = self.CORR_RE.search(haystack)
            corr = cm.group("id") if cm else (e.trace_id[:8] if e.trace_id else "none")

            entry_score = 0
            matched_op = ""
            for op_name, pat, base_weight in self.OP_PATTERNS:
                if pat.search(haystack):
                    action_counts[op_name] += 1
                    entry_score += base_weight
                    if not matched_op:
                        matched_op = op_name

            if e.is_server_error:
                entry_score += 25
            elif e.is_auth_failure:
                entry_score += 18
            if e.latency_ms > 250.0:
                entry_score += int(min(40, e.latency_ms / 20.0))
            if self.SLOW_OP_RE.search(haystack):
                entry_score += 14
            if self.SENSITIVE_OP_RE.search(haystack):
                entry_score += 22
            if self.DOMAIN in e.service.lower():
                entry_score += 5

            total_score += entry_score
            if entry_score >= 35 and len(high_hits) < 25:
                sev = Severity.CRITICAL if entry_score >= 55 else Severity.WARN
                high_hits.append(RuleHit(
                    rule_code=f"{self.DOMAIN.upper()}-{(matched_op or 'GEN').upper()}",
                    line_number=e.line_number,
                    client_ip=e.client_ip,
                    correlation_id=corr,
                    score=entry_score,
                    severity=sev,
                    detail=f"domain={self.DOMAIN} svc={e.service} score={entry_score}",
                ))

        return DomainEvaluation(
            domain=self.DOMAIN,
            inspected_count=inspected,
            total_weighted_score=total_score,
            action_counts=action_counts,
            region_counts=region_counts,
            high_severity_hits=high_hits,
        )
`);
}

put("py_analyzer/dataset.py", String.raw`from __future__ import annotations

from datetime import datetime, timedelta, timezone
import random

SERVICES = ("auth-gateway", "checkout-api", "billing-worker", "inventory-svc", "ledger-core", "search-edge")
CLIENT_IPS = ("10.24.8.42", "192.168.10.77", "172.16.4.19", "198.51.100.14", "203.0.113.88", "192.0.2.99")
NORMAL_PATHS = (
    "/api/v2/orders/98412?expand=items",
    "/api/v1/users/550e8400-e29b-41d4-a716-446655440000/profile",
    "/api/v2/payments/authorize?currency=USD",
    "/api/v1/inventory/sku/44120/reserve",
    "/api/v2/search?q=wireless+keyboard&page=2",
    "/api/v1/storage/snapshot/7731",
)
USER_AGENTS = (
    "CheckoutSDK/2.4.1 Mobile/17.0",
    "PartnerSync/1.9.4 curl/8.9.1",
    "WebClient/3.12.0 Chrome/138.0.0",
    "LegacyBatch/0.9.1 Java/1.8.0",
    "AnalyticsBot/4.0.2 Python/3.12.9",
)
ATTACK_PAYLOADS = (
    "/api/v2/search?q=1%27+OR+1=1--",
    "/files/../../etc/passwd",
    "/profile?bio=<script>alert(1)</script>",
    "/api/v1/export?cmd=;cat+/etc/shadow",
)


def deterministic_uuid_v4(rng: random.Random) -> str:
    msb = rng.getrandbits(64)
    lsb = rng.getrandbits(64)
    msb = (msb & 0xFFFFFFFFFFFF0FFF) | 0x0000000000004000
    lsb = (lsb & 0x3FFFFFFFFFFFFFFF) | 0x8000000000000000
    return f"{(msb >> 32) & 0xFFFFFFFF:08x}-{(msb >> 16) & 0xFFFF:04x}-{msb & 0xFFFF:04x}-{(lsb >> 48) & 0xFFFF:04x}-{lsb & 0xFFFFFFFFFFFF:012x}"


def generate(event_count: int, seed: int = 20261222) -> list[str]:
    rng = random.Random(seed)
    base = datetime(2026, 12, 22, 15, 0, 0, tzinfo=timezone.utc)
    lines: list[str] = []

    for i in range(event_count):
        ts = (base + timedelta(milliseconds=i * 185)).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
        trace = deterministic_uuid_v4(rng)
        roll = rng.randrange(100)
        if roll < 55:
            ip = CLIENT_IPS[rng.randrange(len(CLIENT_IPS))]
            svc = SERVICES[rng.randrange(len(SERVICES))]
            path = NORMAL_PATHS[rng.randrange(len(NORMAL_PATHS))]
            method = "POST" if "authorize" in path else "GET"
            status = 503 if rng.randrange(50) == 0 else (404 if rng.randrange(25) == 0 else 200)
            lat = 8.0 + rng.random() * 85.0
            if i % 97 == 0:
                lat = 680.0 + rng.random() * 520.0
            b_sent = 256 + rng.randrange(32768)
            ua = USER_AGENTS[rng.randrange(len(USER_AGENTS))]
            lines.append(
                f'{ip} [{ts}] svc={svc} "{method} {path} HTTP/1.1" {status} {b_sent} '
                f'rt={lat:.2f}ms trace={trace} ua="{ua}" region=us-east-{(i % 3) + 1}'
            )
        elif roll < 78:
            svc = SERVICES[rng.randrange(len(SERVICES))]
            ip = CLIENT_IPS[rng.randrange(4)]
            lvl = "WARN" if i % 19 == 0 else ("ERROR" if i % 41 == 0 else "INFO")
            took = 4.5 + rng.random() * 140.0
            sql = (
                f"SELECT order_id, total_cents FROM orders WHERE account_id={1000 + i}"
                if i % 2 == 0
                else "UPDATE inventory_stock SET reserved=reserved+1 FROM warehouse_bins"
            )
            lines.append(
                f"{ts} {lvl} {1200 + (i % 15)} --- [worker-{(i % 8) + 1}] "
                f"com.demo.{svc.replace('-', '.')}.PipelineHandler : [svc={svc}] [ip={ip}] "
                f"[trace={trace}] Processed batch={i} took={took:.2f}ms {sql} "
                f"https://api.internal.example.com:8443/v2/sync"
            )
        elif roll < 88:
            ip = CLIENT_IPS[rng.randrange(len(CLIENT_IPS))]
            svc = SERVICES[rng.randrange(len(SERVICES))]
            lat = 12.0 + rng.random() * 60.0
            lines.append(
                f'ts={ts} level=INFO svc={svc} ip={ip} method=POST path=/audit/v1/checkpoint '
                f'status=200 latency_ms={lat:.2f} bytes={512 + (i % 2048)} trace={trace} '
                f'msg="checkpoint_ok seq={i} release=v2.4.{i % 10}"'
            )
        elif roll < 93:
            attacker_ip = "198.51.100.201" if i % 2 == 0 else "203.0.113.44"
            lat = 15.0 + rng.random() * 25.0
            lines.append(
                f'{attacker_ip} [{ts}] svc=auth-gateway "POST /api/v2/auth/login HTTP/1.1" '
                f'401 184 rt={lat:.2f}ms trace={trace} ua="PartnerSync/1.9.4 curl/8.9.1" account=admin_{i % 5}'
            )
        elif roll < 97:
            payload = ATTACK_PAYLOADS[i % len(ATTACK_PAYLOADS)]
            lat = 22.0 + rng.random() * 45.0
            lines.append(
                f'192.0.2.155 [{ts}] svc=search-edge "GET {payload} HTTP/1.1" '
                f'403 312 rt={lat:.2f}ms trace={trace} ua="LegacyBatch/0.9.1 Java/1.8.0" waf=flagged'
            )
        else:
            ip = CLIENT_IPS[rng.randrange(4)]
            samples = (
                f"Customer email=alice.smith{i}@corp-example.org failed billing check",
                "Debug header auth=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzNCJ9.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
                "Payment retry card=4532-0151-1283-0366 password=SuperSecretPass99",
                "Support ticket ssn=123-45-6789 key=tok_live_9876543210abcdef123456",
            )
            lines.append(
                f"{ts} WARN 2241 --- [audit-2] com.demo.billing.AuditLogger : "
                f"[svc=billing-worker] [ip={ip}] [trace={trace}] {samples[i % 4]} elapsed=19.4ms"
            )

    lines.extend([
        "2026-12-22T15:09:59.001Z ERROR 4102 --- [http-nio-8080-exec-7] com.demo.ledger.SettlementService : [svc=ledger-core] [ip=10.24.8.15] [trace=550e8400-e29b-41d4-a716-446655440099] Transaction rollback elapsed=942.5ms SELECT id,amount FROM ledger_entries",
        "    at com.demo.ledger.SettlementService.commitBatch(SettlementService.java:214)",
        '  File "/app/ledger/settlement.py", line 88, in post_batch',
        "MALFORMED_BINARY_GARBAGE_LINE_WITHOUT_TIMESTAMP_OR_STRUCTURE",
    ])
    return lines
`);

put("py_analyzer/formatter.py", String.raw`from __future__ import annotations

from dataclasses import asdict
from decimal import Decimal
import json
from typing import Any

from .analytics import ServiceHealth
from .compliance import ComplianceSummary
from .models import AuditReport


def _json_default(obj: Any) -> Any:
    if isinstance(obj, Decimal):
        return float(obj)
    return str(obj)


def to_compact_json(report: AuditReport) -> str:
    return json.dumps(asdict(report), default=_json_default, separators=(",", ":"), sort_keys=True)


def to_pretty_json(report: AuditReport) -> str:
    return json.dumps(asdict(report), default=_json_default, indent=2, sort_keys=True)


def human_bytes(n: int) -> str:
    for unit in ("bytes", "KB", "MB", "GB"):
        if n < 1024 or unit == "GB":
            return f"{n} {unit}"
        n //= 1024
    return f"{n} GB"


def render_console_summary(
    report: AuditReport,
    health: dict[str, ServiceHealth],
    compliance: ComplianceSummary,
    histogram: dict[str, int],
    total_bytes: int,
) -> str:
    sep = "=" * 78
    out = [
        sep,
        f"  {report.application_name} (Python {report.python_version})",
        sep,
        f"  Lines: {report.total_lines_processed} | Parsed: {report.parsed_entries} | Malformed: {report.malformed_lines} | Redacted PII: {report.redacted_items} | Volume: {human_bytes(total_bytes)}",
        f"  Latency: avg={report.avg_latency_ms}ms | p50={report.p50_latency_ms}ms | p95={report.p95_latency_ms}ms | p99={report.p99_latency_ms}ms",
        f"  Findings: {report.total_findings} total (max risk={report.max_risk_score}) | Compliance: {compliance.passed_count} PASS, {compliance.warning_count} WARN, {compliance.alert_count} ALERT",
        "",
        "  Service Health:",
    ]
    for sh in health.values():
        out.append(
            f"    {sh.service_name:<16} events={sh.total_events:<4} err={sh.error_events:<3} "
            f"authFail={sh.auth_failures:<3} p95={sh.p95_latency_ms:6.1f}ms grade={sh.health_grade}"
        )
    out.append("")
    out.append("  Findings By Rule:")
    for rule, cnt in report.findings_by_rule.items():
        out.append(f"    {rule:<18} : {cnt}")
    out.append("")
    out.append("  Compliance Controls:")
    for c in compliance.controls:
        out.append(f"    [{c.status.value:<13}] {c.control_id:<14} {c.evidence}")
    out.append(sep)
    return "\n".join(out) + "\n"
`);

put("py_analyzer/cli.py", String.raw`from __future__ import annotations

import platform
import sys
import time

from . import dataset, formatter, patterns
from .analytics import LatencyAnalyzer, ThreatEngine, TimeSeriesRollup
from .compliance import ComplianceEvaluator
from .models import AuditReport
from .parser import LogLineParser
from .pipeline import FingerprintEngine, QueryPlanInspector
from .redactor import PiiRedactor
from .rules.auth_rules import AuthAuditRules
from .rules.gateway_rules import GatewayRoutingRules
from .rules.inventory_rules import InventoryAuditRules
from .rules.payment_rules import PaymentAuditRules
from .rules.search_rules import SearchQualityRules
from .rules.storage_rules import StorageAuditRules


def run_pipeline(event_count: int = 1500, seed: int = 20261222):
    t0 = time.perf_counter()
    raw_lines = dataset.generate(event_count, seed)
    total_bytes = sum(len(s) for s in raw_lines)

    redactor = PiiRedactor(preserve_domain=True)
    parser = LogLineParser(redactor)
    batch = parser.parse_all(raw_lines)
    entries = batch.entries

    threat_engine = ThreatEngine(5, 60)
    findings = list(threat_engine.evaluate(entries, raw_lines))
    lat_summary = LatencyAnalyzer(250.0, 600.0).analyze(entries)
    findings.extend(lat_summary.spike_findings)

    rollup = TimeSeriesRollup()
    minutes = rollup.rollup_by_minute(entries)
    health = rollup.compute_service_health(entries)

    sql_inspect = QueryPlanInspector().inspect(entries)
    clusters = FingerprintEngine().cluster(entries, 8)

    domain_score = 0
    for engine in (
        AuthAuditRules(), PaymentAuditRules(), InventoryAuditRules(),
        GatewayRoutingRules(), StorageAuditRules(), SearchQualityRules(),
    ):
        domain_score += engine.evaluate_all(entries).total_weighted_score

    compliance = ComplianceEvaluator().evaluate(entries, findings, lat_summary.endpoint_metrics)
    stack_frames = ComplianceEvaluator.extract_stack_frames(raw_lines)
    histogram = LatencyAnalyzer.compute_histogram_buckets(entries)

    sev_dist: dict[str, int] = {}
    for e in entries:
        sev_dist[e.severity.name] = sev_dist.get(e.severity.name, 0) + 1
    sev_dist = dict(sorted(sev_dist.items()))

    by_rule = threat_engine.summarize_by_rule(findings)
    max_risk = max((f.risk_score for f in findings), default=0)

    sample_findings = [
        {"ruleId": f.rule_id, "severity": f.severity.name, "sourceIp": f.source_ip, "riskScore": f.risk_score, "summary": f.summary}
        for f in sorted(findings, key=lambda x: (-x.risk_score, x.rule_id))[:6]
    ]

    digest_input = "|".join(str(x) for x in (
        len(raw_lines), len(entries), len(batch.malformed_lines), batch.total_redactions,
        len(findings), max_risk, lat_summary.p95_ms, lat_summary.p99_ms,
        len(minutes), sql_inspect.numeric_predicate_count, len(clusters),
        len(stack_frames), domain_score, len(patterns.all_named_patterns()),
    ))
    digest = FingerprintEngine.sha256_hex(digest_input)[:16]

    report = AuditReport(
        application_name="Enterprise Python 3 Complex Regex Log Analyzer",
        python_version=platform.python_version(),
        total_lines_processed=len(raw_lines),
        parsed_entries=len(entries),
        malformed_lines=len(batch.malformed_lines),
        redacted_items=batch.total_redactions,
        total_findings=len(findings),
        max_risk_score=max_risk,
        avg_latency_ms=lat_summary.avg_ms,
        p50_latency_ms=lat_summary.p50_ms,
        p95_latency_ms=lat_summary.p95_ms,
        p99_latency_ms=lat_summary.p99_ms,
        severity_distribution=sev_dist,
        findings_by_rule=by_rule,
        endpoint_metrics=lat_summary.endpoint_metrics,
        sample_findings=sample_findings,
        sha256_digest=digest,
    )
    compact_json = formatter.to_compact_json(report)
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    return report, health, compliance, histogram, total_bytes, len(stack_frames), len(clusters), len(compact_json), elapsed_ms


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    event_count = int(args[0]) if args and not args[0].startswith("-") else 1500
    print_json = "--json" in args
    report, health, compliance, histogram, total_bytes, frames, clusters, json_len, elapsed_ms = run_pipeline(event_count)
    if print_json:
        print(formatter.to_pretty_json(report))
    else:
        sys.stdout.write(formatter.render_console_summary(report, health, compliance, histogram, total_bytes))
        print(
            f"  Regex catalog: {len(patterns.all_named_patterns())} patterns | Stack frames: {frames} | "
            f"Clusters: {clusters} | JSON size: {json_len} bytes | Elapsed: {elapsed_ms:.1f} ms"
        )
    print(f"PY_DEMO_OK:{report.sha256_digest}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
`);

put("tests/__init__.py", "");
put("tests/fixtures/config.ini", `[analyzer]
expected_patterns = 23
sample_lines = 8
sla_p95_ms = 250
`);
put("tests/fixtures/sample.log", `203.0.113.10 [2026-12-22T12:00:01.100Z] svc=checkout "POST /api/v2/orders/98412 HTTP/1.1" 200 1842 rt=42.5ms trace=550e8400-e29b-41d4-a716-446655440000 ua="CheckoutSDK/2.4.1" email=alice.smith@example.com
203.0.113.11 [2026-12-22T12:00:02.250Z] svc=auth "POST /api/v1/login HTTP/1.1" 401 312 rt=18.2ms trace=550e8400-e29b-41d4-a716-446655440001 ua="MobileApp/3.1.0" password=SuperSecret99!
203.0.113.12 [2026-12-22T12:00:03.400Z] svc=search "GET /api/v2/search?q=1%27+OR+1=1-- HTTP/1.1" 400 512 rt=125.0ms trace=550e8400-e29b-41d4-a716-446655440002 ua="Scanner/1.0.0"
203.0.113.13 [2026-12-22T12:00:04.550Z] svc=storage "GET /files/../../etc/passwd HTTP/1.1" 403 128 rt=9.4ms trace=550e8400-e29b-41d4-a716-446655440003 ua="curl/8.5.0"
203.0.113.14 [2026-12-22T12:00:05.700Z] svc=gateway "GET /profile?bio=<script>alert(1)</script> HTTP/1.1" 200 940 rt=310.8ms trace=550e8400-e29b-41d4-a716-446655440004 ua="Browser/120.0.1"
2026-12-22T12:00:06.100Z WARN 4120 --- [http-nio-8080] com.demo.PayService : [svc=payments] [ip=198.51.100.7] [trace=550e8400-e29b-41d4-a716-446655440005] Retry payment for ssn=123-45-6789 card=4532-0151-1283-0366 took=740ms
2026-12-22T12:00:07.200Z ERROR 4120 --- [worker-3] com.demo.SqlExecutor : [svc=inventory] [ip=198.51.100.8] [trace=550e8400-e29b-41d4-a716-446655440006] Slow query: SELECT id, sku, qty FROM warehouse_items WHERE qty > 10
  File "/app/inventory/stock.py", line 142, in query_available
`);

put("tests/test_suite.py", String.raw`from __future__ import annotations

import configparser
from datetime import datetime, timedelta, timezone
from pathlib import Path
import unittest

from py_analyzer import cli, dataset, formatter, patterns
from py_analyzer.analytics import LatencyAnalyzer, ThreatEngine, TimeSeriesRollup
from py_analyzer.compliance import ComplianceEvaluator
from py_analyzer.models import LogEntry, Severity, normalize_endpoint_path
from py_analyzer.parser import LogLineParser
from py_analyzer.pipeline import FingerprintEngine, QueryPlanInspector
from py_analyzer.redactor import PiiRedactor, is_valid_luhn
from py_analyzer.rules.auth_rules import AuthAuditRules
from py_analyzer.rules.gateway_rules import GatewayRoutingRules
from py_analyzer.rules.inventory_rules import InventoryAuditRules
from py_analyzer.rules.payment_rules import PaymentAuditRules
from py_analyzer.rules.search_rules import SearchQualityRules
from py_analyzer.rules.storage_rules import StorageAuditRules

FIXTURES = Path(__file__).parent / "fixtures"


class TestPatternsAndRedactor(unittest.TestCase):
    def setUp(self) -> None:
        self.redactor = PiiRedactor(True)
        self.parser = LogLineParser(self.redactor)

    def test_catalog_count(self) -> None:
        self.assertEqual(23, len(patterns.all_named_patterns()))

    def test_nginx_named_groups(self) -> None:
        line = '203.0.113.10 [2026-12-22T12:00:01.100Z] svc=checkout "POST /api/v2/orders/98412 HTTP/1.1" 200 1842 rt=42.5ms trace=550e8400-e29b-41d4-a716-446655440000 ua="CheckoutSDK/2.4.1"'
        m = patterns.NGINX_ACCESS.match(line)
        self.assertIsNotNone(m)
        assert m is not None
        self.assertEqual("203.0.113.10", m.group("ip"))
        self.assertEqual("checkout", m.group("svc"))
        self.assertEqual("42.5", m.group("latency"))

    def test_backreference_xss_and_logfmt(self) -> None:
        self.assertIsNotNone(patterns.XSS_PAYLOAD.search("<script>alert(1)</script>"))
        self.assertIsNone(patterns.XSS_PAYLOAD.search("<script>alert(1)</iframe >"))
        pairs = {m.group("key"): (m.group("qval") or m.group("val")) for m in patterns.LOGFMT_PAIR.finditer('a="hello world" b=\'single quote\' c=bare')}
        self.assertEqual({"a": "hello world", "b": "single quote", "c": "bare"}, pairs)

    def test_backreference_duplicate_word(self) -> None:
        self.assertIsNotNone(patterns.DUPLICATE_WORD.search("error error occurred"))
        self.assertIsNone(patterns.DUPLICATE_WORD.search("error warning occurred"))

    def test_pii_redaction_and_luhn(self) -> None:
        self.assertTrue(is_valid_luhn("4532015112830366"))
        self.assertFalse(is_valid_luhn("4532015112830367"))
        raw = "user=alice@example.com ssn=123-45-6789 key=tok_live_AbCdEfGhIjKlMnOpQrStUv password=Secret99 card=4532-0151-1283-0366"
        res = self.redactor.redact(raw)
        self.assertGreaterEqual(len(res.redactions), 5)
        self.assertNotIn("alice@example.com", res.redacted_text)
        self.assertNotIn("123-45-6789", res.redacted_text)
        self.assertNotIn("4532-0151-1283-0366", res.redacted_text)

    def test_load_fixtures_from_disk(self) -> None:
        cfg = configparser.ConfigParser()
        cfg.read(FIXTURES / "config.ini", encoding="utf-8")
        self.assertEqual(23, cfg.getint("analyzer", "expected_patterns"))
        lines = [l for l in (FIXTURES / "sample.log").read_text(encoding="utf-8").splitlines() if l.strip()]
        self.assertEqual(cfg.getint("analyzer", "sample_lines"), len(lines))
        batch = self.parser.parse_all(lines)
        self.assertEqual(7, len(batch.entries))
        self.assertEqual(1, len(batch.malformed_lines))
        self.assertGreaterEqual(batch.total_redactions, 4)


class TestAnalyticsAndRules(unittest.TestCase):
    def test_sqli_traversal_xss_and_bruteforce(self) -> None:
        raw = [
            '203.0.113.12 [2026-12-22T12:00:03.400Z] svc=search "GET /api/v2/search?q=1%27+OR+1=1-- HTTP/1.1" 400 512 rt=15.0ms trace=550e8400-e29b-41d4-a716-446655440002 ua="Scanner/1.0.0"',
            '203.0.113.13 [2026-12-22T12:00:04.550Z] svc=storage "GET /files/../../etc/passwd HTTP/1.1" 403 128 rt=9.4ms trace=550e8400-e29b-41d4-a716-446655440003 ua="curl/8.5.0"',
            '203.0.113.14 [2026-12-22T12:00:05.700Z] svc=gateway "GET /profile?bio=<script>alert(1)</script> HTTP/1.1" 200 940 rt=25.0ms trace=550e8400-e29b-41d4-a716-446655440004 ua="Browser/120.0.1"',
        ]
        batch = LogLineParser(PiiRedactor(True)).parse_all(raw)
        findings = ThreatEngine(5, 60).evaluate(batch.entries, raw)
        cats = {f.category for f in findings}
        self.assertTrue({"SQL_INJECTION", "PATH_TRAVERSAL", "XSS_PAYLOAD"}.issubset(cats))

        base = datetime(2026, 12, 22, 12, 0, 0, tzinfo=timezone.utc)
        bf_entries = [
            LogEntry(i + 1, base + timedelta(seconds=i * 5), Severity.WARN, "auth", "198.51.100.99", "POST", "/login", 401, 10.0, 128, f"t{i}", "ua", "")
            for i in range(6)
        ]
        bf_findings = ThreatEngine(5, 60).evaluate(bf_entries, [])
        self.assertTrue(any(f.category == "BRUTE_FORCE" for f in bf_findings))

    def test_latency_percentiles_and_spikes(self) -> None:
        base = datetime(2026, 12, 22, 12, 0, 0, tzinfo=timezone.utc)
        lats = [20, 22, 24, 21, 23, 25, 22, 20, 24, 23, 21, 22, 24, 25, 23, 22, 21, 24, 23, 950]
        entries = [
            LogEntry(i + 1, base + timedelta(seconds=i), Severity.INFO, "gw", "10.0.0.1", "GET", "/items", 200, float(v), 200, f"t{i}", "ua", "")
            for i, v in enumerate(lats)
        ]
        summary = LatencyAnalyzer(250.0, 600.0).analyze(entries)
        self.assertGreater(float(summary.p99_ms), 600.0)
        self.assertEqual(1, len(summary.spike_findings))
        self.assertEqual(8, len(LatencyAnalyzer.compute_histogram_buckets(entries)))

    def test_sha256_nist_vectors_and_endpoint_norm(self) -> None:
        self.assertEqual("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", FingerprintEngine.sha256_hex(""))
        self.assertEqual("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", FingerprintEngine.sha256_hex("abc"))
        self.assertEqual("/api/v2/orders/{id}", normalize_endpoint_path("/api/v2/orders/98412?x=1"))
        self.assertEqual("/api/v1/users/{uuid}/profile", normalize_endpoint_path("/api/v1/users/550e8400-e29b-41d4-a716-446655440000/profile"))

    def test_all_six_domain_rule_engines(self) -> None:
        raw = dataset.generate(250, 20261222)
        entries = LogLineParser(PiiRedactor(True)).parse_all(raw).entries
        for engine, expected_domain in (
            (AuthAuditRules(), "auth"), (PaymentAuditRules(), "payment"),
            (InventoryAuditRules(), "inventory"), (GatewayRoutingRules(), "gateway"),
            (StorageAuditRules(), "storage"), (SearchQualityRules(), "search"),
        ):
            ev = engine.evaluate_all(entries)
            self.assertEqual(expected_domain, ev.domain)
            self.assertGreater(ev.inspected_count, 0)

    def test_end_to_end_pipeline_and_json(self) -> None:
        report, health, comp, hist, tb, frames, clusters, jlen, _ = cli.run_pipeline(600, 20261222)
        self.assertGreaterEqual(report.parsed_entries, 595)
        self.assertEqual(2, frames)
        self.assertEqual(8, clusters)
        self.assertGreater(jlen, 1000)
        compact = formatter.to_compact_json(report)
        self.assertIn(report.sha256_digest, compact)


if __name__ == "__main__":
    unittest.main()
`);

// Count files and total lines
let totalFiles = 0;
let totalLines = 0;
function countTree(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) countTree(full);
    else if (ent.name.endsWith(".py")) {
      const lines = fs.readFileSync(full, "utf8").split("\n").length;
      totalFiles++;
      totalLines += lines;
    }
  }
}
countTree(ROOT);
console.log(`[create-python-demo] Created ${totalFiles} Python files totaling ${totalLines} lines in ${ROOT}`);
