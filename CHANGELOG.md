# Changelog

## 3.1.0 (2026-12-27)

### Improvements

- **Upgraded `ftp-response-parser` to `^2.0.0`:** Uses native Node.js `stream.Transform` and built-in `maxSize` bounding, removing `BoundedResponseParser` and `readable-stream@1`, and fixing RFC 959 multiline responses containing embedded non-matching reply codes.
- **Reduced runtime dependencies:** Removed `unorm` (replaced with native `String.prototype.normalize("NFC")`) and `stream-combiner` (replaced with direct `socket.pipe(resParser)`).
- **Consistent `Error` objects:** All FTP protocol error callbacks now return `Error` instances with `err.code` and `err.response = { code, text }`, including empty-listing `451` errors from `list()`.
- **Package & test cleanup:** Replaced `.npmignore` with `files` in `package.json`, removed the nonstandard `"id"` field, normalized `repository.url`, replaced deprecated `new Buffer()` calls in tests with `Buffer.from()`, and updated `README.md` with error shape and `put()` callback docs.

## 3.0.0 (2026-12-27)

### Security Fixes

- **CRLF / NUL command injection:** Reject `\r`, `\n`, and `\0` characters in all FTP commands and arguments (`execute()`, `send()`, `raw()`, `auth()`, `list()`, `get()`, `put()`, `rename()`, `ls()`), and validate paths before opening passive sockets.
- **PASV SSRF / FTP bounce:** Ignore the host/IP advertised in `227` PASV responses and connect passive data sockets to the control connection's peer address (or the configured `host` when using a custom `createSocket`). Strictly validate PASV port octets (`0..255`, port `1..65535`).
- **Bounded buffering & transfer deadlines:** Added configurable `maxResponseSize` and `maxListingSize` limits (16 MB default) and an overall `transferTimeout` deadline (10 minutes default) to prevent unbounded memory consumption and slow-drip hangs.
- **Transfer integrity & flush verification:** Wait for the server's final `2xx` transfer-completion response (and reject late `4xx`/`5xx` errors such as `426`) before reporting success for `get()`, `put()`, and `list()`. Verify local `WriteStream` flush on downloads and complete source/socket flush on uploads.
- **Debug log credential redaction:** Redact arguments to `PASS` and `ACCT` commands in `jsftp:command` debug logs.
- **Plaintext transport documentation:** Added a Security section to `README.md` documenting plaintext FTP risks and how to configure TLS sockets via `createSocket`.

### Breaking Changes

- **Node.js requirement:** Minimum supported Node.js version is now `>=20` (was `>=6`).
- **PASV host handling:** Servers that advertise a different IP address in `227` responses than the control connection peer are no longer followed automatically.
- **Default transfer and buffer limits:** Active transfers exceeding `transferTimeout` (default `10 * 60 * 1000` ms) fail with `ETIMEDOUT`; directory listings or control responses exceeding `maxListingSize` / `maxResponseSize` (default `16 * 1024 * 1024` bytes) fail with `EFBIG`. All limits are configurable in `new Ftp(options)`.
- **Strict transfer completion:** Non-compliant servers that omit the final `2xx` completion response after closing a passive data socket will time out instead of silently succeeding. Queued commands wait for active transfers to complete.
- **`put()` / `getPutSocket()` callback arguments:** Callback now follows standard Node conventions `(err, response)` (`null` on success, `Error` on failure) instead of passing the socket close event's boolean `hadError`.
- **Command validation:** Passing embedded `\r`, `\n`, or `\0` characters to `raw()`, `execute()`, or `send()` now fails with an error.

### Other Changes

- Fixed `put()` stream piping stall on Node 10+ caused by attaching a `"readable"` listener before `.pipe()`.
- Propagated `auth()` errors in `runCommand()` instead of sending queued commands unauthenticated.
- Updated production (`debug`, `unorm`) and development dependencies, added `package-lock.json`, and added self-contained security unit tests (`npm run test:unit`).
