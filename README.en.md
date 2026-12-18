# AntigravityRegionFix

[简体中文](README.md) | **English**

Bypass the Antigravity client's **"Sorry, this account is ineligible to use Antigravity / not available in your location"** page.

A patch for the Windows / Antigravity 2.x desktop client. Tested on **2.36.0**, **2.40.0** and **2.41.1**.

> **Disclaimer**: this project is local technical research on client behaviour. It contains no account, credential or server-side bypass. It only corrects how the client interprets the `loadCodeAssist` response; it does not change any Google quota, subscription or server-side permission. You are responsible for checking the laws of your region and Google's Terms of Service. Use at your own risk. The script never uploads any data.

> **Credits**: this project originates from [pppopipupu/AntigravityRegionFix](https://github.com/pppopipupu/AntigravityRegionFix) — the main script name, the local proxy on 28888, the `dist/patchProxy.js` injection style (`require("./patchProxy")`) and the `app-src` / `app.asar.bak` naming all follow its design. We rewrote the packing and self-check logic, added the `--verify` health check, and adapted to the asar layout change in 2.40.0 (see [§10](#10-differences-from-upstream)).
>
> The upstream repository ships no license file. This repository's MIT license covers **only the parts we added and rewrote**. If the original author objects to anything here, please open an issue and we will adjust or take it down immediately.

---

## 1. Symptom

After signing in with a Google account, the client stays on a black page:

```
Sorry, this account is ineligible to use Antigravity
Your current account is not eligible for Antigravity,
because it is not currently available in your location.
```

Switching accounts via "Continue with different account" does not help, and neither does using a proxy.

---

## 2. Why this is a client-side decision problem (measured evidence)

Using the proxy in this repository, we intercepted the `loadCodeAssist` request the language server sends to `daily-cloudcode-pa.googleapis.com`. The response was **HTTP 200**, and the key fields of the body (after gzip decompression) were:

```json
{
  "currentTier": { "id": "standard-tier", "name": "Antigravity", "...": "..." },
  "allowedTiers": [ { "id": "standard-tier", "isDefault": true } ],
  "cloudaicompanionProject": "aicode-consumers",
  "ineligibleTiers": [
    { "reasonCode": "UNSUPPORTED_LOCATION", "tierId": "free-tier", "tierName": "Antigravity" }
  ],
  "paidTier": { "id": "g1-pro-tier", "name": "Google AI Pro" }
}
```

Three conclusions:

1. The **only** tier blocked by region is `free-tier`;
2. The paid `standard-tier` appears in `allowedTiers` and is the default tier — **the server does not deny this account**;
3. The status code is **200**, not 403/400 — anything that rewrites "403 into 200" hits the wrong layer.

When the client receives this JSON, `ineligibleTiers` is non-empty, so it takes the ineligible branch and blanks out the tier. The language server log confirms it:

| Moment | Log |
| --- | --- |
| Before patching | `[auth-status] reason=ineligible rpc=get_auth_status valid=false` |
| After patching | `[auth-status] rpc=get_auth_status valid=true` |

So the fix is: **make the client never see that `ineligibleTiers` entry**.

---

## 3. How it works

```
Antigravity.exe
   └─ language_server.exe  --cloud_code_endpoint http://127.0.0.1:28888
            │
            ├─→ 127.0.0.1:28888 (local proxy, injected by this script)
            │        └─→ daily-cloudcode-pa.googleapis.com   ← only this layer rewrites loadCodeAssist
            │
            └─→ generativelanguage.googleapis.com           ← untouched, direct
```

The script makes four minimal changes inside `resources/app.asar`:

| Location | Change |
| --- | --- |
| `dist/lsDefaults.js` | `LS_CLOUD_CODE_ENDPOINT` points to `http://127.0.0.1:28888` |
| `dist/main.js` | `require("./patchProxy")` inserted at line 2 (before the single-instance lock) |
| `dist/patchProxy.js` | New: local proxy that rewrites only HTTP 200 JSON responses whose request path is `loadCodeAssist`; all other paths, status codes, content types and streaming responses pass through unchanged |
| `dist/regionfix-config.json` | New: stores the `rewrite` strategy and the endpoint mode (`ccpa`/`both`) |

The script does not inject any page/preload hook and does not modify authentication or user fields. All other unpacked entries and the entire business code inside the asar stay as they are. The number of unpacked entries changes between versions (377 in 2.36.0, 378 in 2.40.0); after repacking the script asserts that the count matches the original, verifies every unpacked file is byte-for-byte unchanged, and aborts on mismatch, leaving the original `app.asar` in place.

The local proxy also retries transient upstream transport errors (for example `ECONNRESET` when a proxy/TUN route resets the TLS handshake) for `GET`/`HEAD` and read-only RPC `POST`s (`loadCodeAssist`, `fetchUserInfo`, `listExperiments`, `fetchAvailableModels`, `retrieveUserQuotaSummary`), with up to 3 total attempts and a 250 ms delay. Non-read-only `POST`s are never replayed, and HTTP error statuses are passed through rather than retried.

---

## 4. Usage

**Requirements**: Windows, Node.js ≥ 22.12 (required by the pinned `@electron/asar` 4.x package), Antigravity installed and able to sign in. The packing dependency is pinned to an exact version in `package.json` / `package-lock.json`; install it once with `npm ci` in the script directory. The script never downloads dependencies at runtime.

```bat
:: 1. Install the pinned packing dependency once (only this step needs network access)
npm ci

:: 2. Fully quit Antigravity (including the tray icon) and make sure Task Manager has no
::    Antigravity.exe / language_server.exe left
:: 3. Run this from the script directory
node patch-antigravity.js

:: 4. Start Antigravity and sign in — it should go straight into the workspace
```

The script locates `%LOCALAPPDATA%\Programs\antigravity\resources` automatically; use `--resources-path` if the client is installed elsewhere.

The script looks for its companion module `regionfix-proxy.js` **next to itself**, so you can call it from any directory with an absolute path, e.g. `node D:\tools\antigravity-regionfix\patch-antigravity.js`.

Tested versions: **Antigravity 2.36.0 / 2.40.0 / 2.41.1 (Windows x64)**. 2.36.0 and 2.40.0 ran end to end as "patch → launch → `get_auth_status valid=true`"; 2.41.1 ran end to end as "patch → launch → language_server uses the local 28888 proxy → requests answered 200 → sign-in works".

### Options

| Option | Description |
| --- | --- |
| `--resources-path <dir>` | The client's `resources` directory |
| `--endpoints=ccpa` | Default. Redirects only `cloud_code_endpoint` (verified working, smallest change) |
| `--endpoints=both` | Also redirects `api_server_url` to 28889 (not verified end to end) |
| `--rewrite=v1` | Default. Removes `ineligibleTiers` |
| `--rewrite=v2` | Additionally swaps the current tier for `free-tier`, which does not require your own GCP project (try this if v1 does not work) |
| `--rewrite=off` | Pure pass-through plus logging, no upstream rewriting (forensics only) |
| `--verify` | Health check only, changes nothing |
| `--rollback` | Restore from `app.asar.bak` |
| `--help` | Help |

### Health check and rollback

```bat
node patch-antigravity.js --verify
node patch-antigravity.js --rollback
```

`--verify` prints the current endpoints, injection status, rewrite strategy, backup state, patch state and process state. It exits `0` only when the state is healthy or a pristine original, and `2` when the manifest/state is unknown, a transaction is unfinished, or the process state cannot be determined. If a client upgrade replaces the asar, the old backup is archived and a new backup is created for the new version; the script refuses to reuse a backup when the manifest hash does not match.

---

## 5. Logs

Written to `%APPDATA%\Antigravity\logs\regionfix-proxy.log` by default (the single file rotates to `.1` once it exceeds 8 MB). Logging is asynchronous so disk I/O does not block the Electron main process.

- Default: request/response metadata only (method, sanitized path without query string, status, byte counts, duration). Headers and bodies are not logged.
- `AGY_REGIONFIX_LOG_BODY=1`: additionally logs truncated request/rewrite body previews. Use only when needed for diagnosis, because bodies may contain sensitive data.
- `dir=rewrite`: before/after sizes and the result whenever a rewrite happens.
- `dir=rewrite-limit` / `dir=upstream-error` / `dir=upstream-timeout` / `dir=res-error`: explicit failures.

Request headers are never logged in the default mode; when body logs are enabled, only the body preview is added.

---

## 6. FAQ

**Q: The patch is applied but I still see the region-blocked page.**
Run `--verify` and check that the rewrite strategy is `v1`; then retry with `--rewrite=v2`. If it still fails, that version moved the decision elsewhere (for example server-side signing or a different RPC) and `regionfix-proxy.log` needs to be analysed again.

**Q: After patching, the client shows a white screen or crashes.**
Run `--rollback` first, then share the log. The script replaces `app.asar` through a journaled transaction and restores the original on failure.

**Q: It says port 28888 is in use.**
Another Antigravity instance or a leftover `language_server.exe` is running. End all of them and retry; the proxy itself only logs a port conflict and never crashes the client. By default it listens only on 28888 (`--endpoints=ccpa`); `--endpoints=both` also listens on 28889.

**Q: The patch stopped working after a client update.**
An update replaces `app.asar`, so the patch disappears. Just run `node patch-antigravity.js` again — backups are bound to the client version and SHA-256 manifest, and old backups are archived separately, so an old backup never overwrites a newer one.

**Q: Does this touch my account or quota?**
No. The script only modifies local client files; sign-in, quota and subscription are still decided by Google's servers. It does not solve "this account has no usable quota".

---

## 7. Files

```
patch-antigravity.js   patch / verify / rollback (must sit next to the module below)
regionfix-proxy.js     runtime proxy, copied into app.asar as dist/patchProxy.js
package.json           exact pinned dependency (@electron/asar)
package-lock.json      locked transitive dependency tree with integrity hashes
README.md              Chinese documentation (repository home page)
README.en.md           English documentation (this file)
README.zh-CN.md        Legacy redirect page to the Chinese README
LICENSE                MIT license
```

The script's runtime output is in Chinese; `--help` prints both an English and a Chinese section.

---

## 8. Known limits

- Only works on versions where the region decision lives in the `loadCodeAssist` response; if Google moves the decision, the analysis has to be redone.
- Does not lift any server-side quota; nothing here helps if the free tier is exhausted or the account has no subscription entitlement.
- `--endpoints=both` is not verified end to end; it is off by default.
- Every client auto-update overwrites the patch, so it has to be re-applied.
- The proxy only rewrites `loadCodeAssist` HTTP 200 JSON responses; it does not inject page hooks or change authentication/user fields.
- Manual tool only: this release installs no resident watcher, scheduled task or startup entry and never auto-kills Antigravity or re-patches in the background. The planned `--watch` / `--auto` modes are out of scope for this release; rerun the patch manually after a client update.

## 9. License

MIT, see [LICENSE](LICENSE).

Attribution again: the upstream [pppopipupu/AntigravityRegionFix](https://github.com/pppopipupu/AntigravityRegionFix) ships no license file, and the rights to its original code remain with its author. The MIT notice in this repository covers the parts we added and rewrote (packing validation, health check, documentation, proxy module implementation) and does not relicense upstream code.

---

## 10. Differences from upstream

| Capability | Upstream | This repository |
| --- | --- | --- |
| Target platform | Windows / macOS / Linux | Windows (other platforms untested, not claimed) |
| Antigravity 2.40.0 | Not adapted (the asar gains a root-level `icon.ico`, repacking loses the unpacked flags) | Adapted and verified on a real machine |
| Antigravity 2.41.1 | Not adapted | Adapted and verified on a real machine (patch → launch → local proxy answered requests 200 → sign-in works) |
| Repack self-check | None | Asserts that the unpacked entry count, endpoints and injection points match the original; aborts and keeps the original `app.asar` on mismatch |
| Backup strategy | A single `app.asar.bak` | Bound to client version and SHA-256 manifest; corrupt or mismatched backups block patch/rollback |
| Health check | None | `--verify` prints endpoints, injection status, strategy, backups, patch state and process state |
| Rewrite strategy | One fixed behaviour | `--rewrite=v1/v2/off`, with `v1` as the default |
| Transaction safety | In-place overwrite | Isolated staging, journaled commit and automatic recovery of unfinished transactions |
| Forensic logging | None | Metadata-only logs by default; body previews require `AGY_REGIONFIX_LOG_BODY=1` |
| Diagnosing a failure | UI only | The log distinguishes "HTTP status changed", "decision moved to another RPC" and "client is not using the proxy" |

In one sentence: **upstream is a PoC that can work; this version adds the answers to "how do I tell why it stopped working" and "how do I avoid breaking it on the next version".**
