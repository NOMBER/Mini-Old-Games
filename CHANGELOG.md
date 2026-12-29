# Changelog

## 1.2.0-rc (Unreleased — Stage IV-A.7 Release Candidate)
- **OBSIGAMA SDK 0.2.4:** vendored byte-identically from ObsiGama #1 (`SHA256SUMS`).
- **Per-account achievement isolation:** achievements for OBSIGAMA sync are evaluated per linked account in `obsigama-sessions.json` so Account B on a shared device can independently earn achievements that Account A already unlocked, without inheriting A's records or modifying `data.json`.
- **Achievements tab status (IV-A.6):** honest aggregate sync status (`signed out` / `not connected` / `pending` / `error` / `partial` / `synced`).
- **Security:** `esbuild` updated to `0.25.12` (`npm audit`: 0 vulnerabilities).
