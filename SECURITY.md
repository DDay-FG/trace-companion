# Security Policy

## Local-only trust boundary

Trace Companion binds strictly to `127.0.0.1` and rejects non-loopback bind hosts. It reads local session transcripts in read-only mode and makes zero outbound network requests.

Camera Safe mode (`--camera-safe`) masks emails, API keys, Bearer tokens, RFC 6598 tailnet IPs, local user paths, local username and hostname, `--blur` terms, and `TRACE_REDACT_TERMS` in memory before HTTP or SSE serialization without altering files on disk.

## Reporting a vulnerability

If you find a path traversal issue, host-binding bypass, XSS vector, or redaction bypass, open a private security advisory on GitHub or report it directly through the repository's Security tab. Include reproduction steps and the affected parser or endpoint. Do not include private transcripts or credentials in public issues.
