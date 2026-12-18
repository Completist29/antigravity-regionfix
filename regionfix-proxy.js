'use strict';
/*
 * AntigravityRegionFix v2.2 —— 运行时代理（会被复制进 app.asar 的 dist/patchProxy.js）
 *
 * 设计原则：
 *   1. 只改写 loadCodeAssist 的 HTTP 200 JSON 响应；其他路径/状态一律原样透传。
 *   2. 非目标响应按块 pipeline 转发；目标响应最多缓冲 4MB，超限明确报错，不截断冒充成功。
 *   3. 日志默认只记元数据；正文预览必须显式设置 AGY_REGIONFIX_LOG_BODY=1。
 *   4. 只在需要时监听 28888/28889；监听失败只记录、不抛异常，避免重复启动客户端时崩溃。
 *   5. 环境变量覆盖上游主机必须显式设置 AGY_REGIONFIX_ALLOW_CUSTOM_HOSTS=1，避免静默改道。
 *
 * 环境变量：
 *   AGY_REGIONFIX_LOG              日志路径，默认 %APPDATA%\Antigravity\logs\regionfix-proxy.log
 *   AGY_REGIONFIX_REWRITE          v1 | v2 | off（覆盖包内配置）
 *   AGY_REGIONFIX_LOG_BODY         1 = 额外记录请求/改写正文预览（默认关闭）
 *   AGY_REGIONFIX_TIMEOUT_MS       上游空闲超时毫秒，默认 300000
 *   AGY_REGIONFIX_CCPA_HOST        28888 端口的真实上游（需 ALLOW_CUSTOM_HOSTS=1）
 *   AGY_REGIONFIX_API_HOST         28889 端口的真实上游（需 ALLOW_CUSTOM_HOSTS=1）
 *   AGY_REGIONFIX_ALLOW_CUSTOM_HOSTS 1 = 允许上面的主机覆盖
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const { promisify } = require('util');
const { pipeline } = require('stream');

const LOG_PATH = process.env.AGY_REGIONFIX_LOG ||
    path.join(process.env.APPDATA || os.tmpdir(), 'Antigravity', 'logs', 'regionfix-proxy.log');
const MAX_LOG_BYTES = 8 * 1024 * 1024;
const MAX_COLLECT = 4 * 1024 * 1024;
const MAX_LOG_BODY = 4000;
const MAX_LOG_PREVIEW = 20000;
const LOG_BODY = /^(1|true|yes|on)$/i.test(String(process.env.AGY_REGIONFIX_LOG_BODY || '').trim());
const ALLOW_CUSTOM_HOSTS = /^(1|true|yes|on)$/i.test(String(process.env.AGY_REGIONFIX_ALLOW_CUSTOM_HOSTS || '').trim());
const TIMEOUT_MS = (() => {
    const n = Number(process.env.AGY_REGIONFIX_TIMEOUT_MS);
    return Number.isFinite(n) && n > 0 ? n : 300000;
})();
const HOP_BY_HOP = new Set([
    'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'
]);
// [做什么] 上游连接级错误重试上限与请求体缓存上限
// [为什么] 系统代理/TUN 偶发在握手阶段重置连接（ECONNRESET 等），
//          无响应的只读 RPC 重试即可恢复；超过上限的请求体不再缓存重试
const MAX_UPSTREAM_ATTEMPTS = 3;
const RETRY_DELAY_MS = 250;
const MAX_RETRY_BODY = 1024 * 1024;
const RETRYABLE_UPSTREAM_ERRORS = new Set([
    'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ECONNABORTED', 'EHOSTUNREACH', 'ENETUNREACH'
]);

function readBakedConfig() {
    try {
        const cfgPath = path.join(__dirname, 'regionfix-config.json');
        if (fs.existsSync(cfgPath)) {
            const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
            return cfg && typeof cfg === 'object' ? cfg : {};
        }
    } catch (e) { /* 配置缺失/损坏时退回默认 */ }
    return {};
}

// [做什么] 决定改写策略：环境变量 > 包内 regionfix-config.json > 默认 v1
// [为什么] 用户双击启动客户端时带不了环境变量，策略必须能从包里读出来；
//          off 表示纯直通，不改任何上游响应，用于取证
function resolveRewriteMode() {
    const cfg = readBakedConfig();
    const raw = String(process.env.AGY_REGIONFIX_REWRITE || cfg.rewrite || 'v1').trim().toLowerCase();
    if (raw === 'off' || raw === 'none' || raw === '0') return '';
    if (raw === '1') return 'v1';
    if (raw === 'v1' || raw === 'v2') return raw;
    return 'v1';
}

// [做什么] 决定需要监听哪些本地端口 [为什么] --endpoints=ccpa 时 28889 无人使用，
//           不应无谓监听；未写入该字段的旧配置按 both 兼容
function resolveEndpointsMode() {
    return readBakedConfig().endpoints === 'ccpa' ? 'ccpa' : 'both';
}

const REWRITE = resolveRewriteMode();

let logQueue = Promise.resolve();
function flushLogs() { return logQueue; }

// [做什么] 异步串行写日志并在 8MB 时轮转 [为什么] 代理运行在 Electron 主进程，
//           同步磁盘写入会阻塞主线程；日志失败也不能影响转发
function logEntry(obj, logPath = LOG_PATH) {
    const line = JSON.stringify(obj) + '\n';
    logQueue = logQueue.then(async () => {
        try {
            await fs.promises.mkdir(path.dirname(logPath), { recursive: true });
            let rotate = false;
            try {
                const st = await fs.promises.stat(logPath);
                rotate = st.size + Buffer.byteLength(line, 'utf8') > MAX_LOG_BYTES;
            } catch (e) { /* 文件尚不存在 */ }
            if (rotate) {
                try { await fs.promises.rename(logPath, logPath + '.1'); } catch (e) { /* 忽略 */ }
            }
            await fs.promises.appendFile(logPath, line, 'utf8');
        } catch (e) { /* 日志失败不得影响转发 */ }
    });
    return logQueue;
}

const gunzip = promisify(zlib.gunzip);
const inflate = promisify(zlib.inflate);
const brotliDecompress = promisify(zlib.brotliDecompress);

// [做什么] 按 content-encoding 异步解压 [为什么] Google 端点默认 gzip；异步处理避免阻塞主进程
async function decodeBody(buf, encoding) {
    const enc = String(encoding || '').toLowerCase();
    try {
        if (enc.indexOf('gzip') >= 0) return (await gunzip(buf)).toString('utf8');
        if (enc.indexOf('br') >= 0) return (await brotliDecompress(buf)).toString('utf8');
        if (enc.indexOf('deflate') >= 0) return (await inflate(buf)).toString('utf8');
        return buf.toString('utf8');
    } catch (e) {
        return null;
    }
}

// [做什么] 仅匹配目标 RPC 路径 [为什么] 上一版会改写所有含相近字段的 JSON；
//           loadCodeAssist 是本项目唯一需要处理的响应
function isRewriteTargetPath(reqPath) {
    return /(?:^|[/:])loadCodeAssist(?:$|[?/#])/.test(String(reqPath || ''));
}

// [做什么] 只对无副作用的只读 RPC 或 GET/HEAD 重试
// [为什么] POST 重试可能让有副作用的请求重复执行；loadCodeAssist/fetch* 等读取接口重试安全
function isRetryableRequest(method, reqPath) {
    const m = String(method || '').toUpperCase();
    if (m === 'GET' || m === 'HEAD') return true;
    if (m !== 'POST') return false;
    return /(?:^|[/:])(?:loadCodeAssist|fetchUserInfo|listExperiments|fetchAvailableModels|retrieveUserQuotaSummary)(?:$|[?/#])/.test(String(reqPath || ''));
}

// [做什么] loadCodeAssist 响应改写变体
// [为什么] 服务端对免费档返回 ineligibleTiers(reasonCode=UNSUPPORTED_LOCATION)，
//          客户端读到后把档位置空并走 ineligible 分支；改写只针对这一份响应
//   v1 / 1 : 删掉 ineligibleTiers
//   v2     : 再把 currentTier/allowedTiers 换成不需要自备 GCP 项目的 free-tier
function variantLoadCodeAssist(data, mode = REWRITE) {
    const isCodeAssist = data && (
        Array.isArray(data.ineligibleTiers) ||
        Array.isArray(data.allowedTiers) ||
        (data.currentTier && typeof data.currentTier === 'object')
    );
    if (!isCodeAssist) return null;

    let changed = false;
    if (Array.isArray(data.ineligibleTiers) && data.ineligibleTiers.length) {
        delete data.ineligibleTiers;
        changed = true;
    }
    if (mode === 'v2') {
        // free-tier 是 Google 托管项目，不需要用户自备 cloudaicompanionProject；
        // userDefinedCloudaicompanionProject 必须为 false，否则客户端仍会要项目
        const freeTier = {
            id: 'free-tier',
            name: 'Antigravity',
            description: 'Unlimited coding assistant with the most powerful Gemini models',
            userDefinedCloudaicompanionProject: false,
            privacyNotice: {},
            isDefault: true,
            usesGcpTos: true
        };
        data.currentTier = freeTier;
        data.allowedTiers = [freeTier];
        if (!data.cloudaicompanionProject) data.cloudaicompanionProject = 'aicode-consumers';
        changed = true;
    }
    return changed ? data : null;
}

// [做什么] 只对 loadCodeAssist 的 200 JSON 响应执行改写 [为什么] 路径、状态码和内容类型
//           三重限制，避免把 4xx/5xx 错误或无关 JSON 改写成功/改坏
async function rewriteJson(status, contentType, rawBody, encoding, reqPath, mode = REWRITE) {
    if (!mode) return null;
    if (status !== 200) return null;
    if (!isRewriteTargetPath(reqPath)) return null;
    if (!/application\/json/i.test(contentType || '')) return null;
    const text = await decodeBody(rawBody, encoding);
    if (!text) return null;
    let data;
    try { data = JSON.parse(text); } catch (e) { return null; }
    const next = variantLoadCodeAssist(data, mode);
    if (!next) return null;
    return { status: 200, body: Buffer.from(JSON.stringify(next), 'utf8') };
}

// [做什么] 去掉逐跳头和逐跳头里声明的扩展头 [为什么] 直接把连接级头转发给另一段连接，
//           可能产生转发畸形或请求走私类问题
function filterHeaders(headers, host) {
    const out = {};
    const drop = new Set(HOP_BY_HOP);
    const conn = headers && headers.connection;
    if (conn) {
        const tokens = Array.isArray(conn) ? conn.join(',').split(',') : String(conn).split(',');
        for (const t of tokens) {
            const k = t.trim().toLowerCase();
            if (k) drop.add(k);
        }
    }
    for (const [k, v] of Object.entries(headers || {})) {
        const lk = String(k).toLowerCase();
        if (drop.has(lk) || lk === 'host' || v === undefined) continue;
        out[k] = v;
    }
    if (host) out.host = host;
    return out;
}

function parseRequestPath(raw) {
    const s = String(raw || '/');
    if (/^https?:\/\//i.test(s)) {
        try {
            const u = new URL(s);
            return (u.pathname || '/') + (u.search || '');
        } catch (e) {
            return '/';
        }
    }
    return s.startsWith('/') ? s : '/' + s;
}

function safeUrl(reqPath) {
    return String(reqPath || '/').split('#')[0].split('?')[0];
}

function sendJson(clientRes, status, obj) {
    if (clientRes.writableEnded || clientRes.destroyed || clientRes.headersSent) return false;
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    clientRes.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(body.length),
        'cache-control': 'no-store'
    });
    clientRes.end(body);
    return true;
}

function writeHeadSafe(res, status, statusMessage, headers) {
    if (statusMessage) res.writeHead(status, statusMessage, headers);
    else res.writeHead(status, headers);
}

function upstreamHostHeader(host, port) {
    return port === 443 ? host : host + ':' + port;
}

function resolveTargetHost(envName, defaultHost) {
    const custom = process.env[envName];
    if (!custom) return defaultHost;
    if (ALLOW_CUSTOM_HOSTS) return custom;
    logEntry({
        t: new Date().toISOString(), dir: 'config-warning',
        message: envName + ' ignored (set AGY_REGIONFIX_ALLOW_CUSTOM_HOSTS=1 to override)'
    }, LOG_PATH);
    return defaultHost;
}

// [做什么] 创建代理 HTTP 服务但暂不 listen [为什么] start() 统一监听；测试可传本地 HTTP
//           上游与端口 0，避免真的访问 Google
function createProxy(port, targetHost, options = {}) {
    const transport = options.transport || https;
    const targetPort = options.targetPort || 443;
    const rewriteMode = options.rewriteMode !== undefined ? options.rewriteMode : REWRITE;
    const logPath = options.logPath || LOG_PATH;
    const logBody = options.logBody !== undefined ? options.logBody : LOG_BODY;
    const timeoutMs = options.timeoutMs !== undefined ? options.timeoutMs : TIMEOUT_MS;
    const hostHeader = upstreamHostHeader(targetHost, targetPort);

    const server = http.createServer((clientReq, clientRes) => {
        const reqPath = parseRequestPath(clientReq.url);
        const logUrl = safeUrl(reqPath);
        let reqBytes = 0;
        let reqPreview = [];
        let reqPreviewBytes = 0;
        let reqLogged = false;
        let proxyReq = null;
        let replied = false;
        const maxAttempts = options.retryAttempts !== undefined ? options.retryAttempts : MAX_UPSTREAM_ATTEMPTS;
        const retryDelayMs = options.retryDelayMs !== undefined ? options.retryDelayMs : RETRY_DELAY_MS;
        const retryable = maxAttempts > 1 && isRetryableRequest(clientReq.method, reqPath);
        let attempt = 0;
        let clientReqEnded = false;
        let clientReqAborted = false;
        const reqBodyChunks = [];
        let reqBodyBytes = 0;
        let reqBodyOverflow = false;

        function writeReqLog(extra) {
            if (reqLogged) return;
            reqLogged = true;
            const entry = {
                t: new Date().toISOString(), dir: 'req', port, target: targetHost,
                method: clientReq.method, url: logUrl, reqBytes
            };
            if (extra) Object.assign(entry, extra);
            if (logBody) entry.preview = Buffer.concat(reqPreview).toString('utf8');
            logEntry(entry, logPath);
        }

        clientReq.on('data', (c) => {
            reqBytes += c.length;
            if (retryable) {
                if (!reqBodyOverflow && reqBodyBytes + c.length <= MAX_RETRY_BODY) {
                    reqBodyChunks.push(Buffer.from(c));
                    reqBodyBytes += c.length;
                } else {
                    reqBodyOverflow = true;
                    reqBodyChunks.length = 0;
                    reqBodyBytes = 0;
                }
            }
            if (logBody && reqPreviewBytes < MAX_LOG_BODY) {
                const take = c.subarray(0, Math.min(c.length, MAX_LOG_BODY - reqPreviewBytes));
                reqPreview.push(Buffer.from(take));
                reqPreviewBytes += take.length;
            }
        });
        clientReq.on('end', () => {
            clientReqEnded = true;
            writeReqLog();
        });
        clientReq.on('aborted', () => {
            clientReqAborted = true;
            writeReqLog({ aborted: true });
        });
        clientReq.on('error', () => { if (proxyReq) proxyReq.destroy(); });

        function handleResponse(proxyRes) {
            const resStartedAt = Date.now();
            const status = proxyRes.statusCode || 502;
            const contentType = String(proxyRes.headers['content-type'] || '');
            const contentEncoding = String(proxyRes.headers['content-encoding'] || '');
            const isTarget = !!rewriteMode &&
                clientReq.method !== 'HEAD' &&
                status === 200 &&
                /application\/json/i.test(contentType) &&
                isRewriteTargetPath(reqPath);
            let mode = isTarget ? 'buffer' : 'pass';
            const declaredLength = Number(proxyRes.headers['content-length']);
            if (mode === 'buffer' && Number.isFinite(declaredLength) && declaredLength > MAX_COLLECT) {
                mode = 'pass';
                logEntry({
                    t: new Date().toISOString(), dir: 'rewrite-skip', port,
                    url: logUrl, reason: 'content-length-limit'
                }, logPath);
            }

            let resBytes = 0;
            let resPreview = [];
            let resPreviewBytes = 0;
            const captureResPreview = (c) => {
                if (!logBody || resPreviewBytes >= MAX_LOG_BODY) return;
                const take = c.subarray(0, Math.min(c.length, MAX_LOG_BODY - resPreviewBytes));
                resPreview.push(Buffer.from(take));
                resPreviewBytes += take.length;
            };
            const finishLog = (extra) => {
                const entry = {
                    t: new Date().toISOString(), dir: 'res', port, target: targetHost,
                    method: clientReq.method, url: logUrl, status, contentType, contentEncoding,
                    resBytes, durationMs: Date.now() - resStartedAt
                };
                if (extra) Object.assign(entry, extra);
                if (logBody && !contentEncoding && resPreview.length) {
                    entry.preview = Buffer.concat(resPreview).toString('utf8');
                }
                logEntry(entry, logPath);
            };

            if (mode === 'pass') {
                const outHeaders = filterHeaders(proxyRes.headers);
                try {
                    writeHeadSafe(clientRes, status, proxyRes.statusMessage, outHeaders);
                } catch (e) {
                    replied = true;
                    if (!clientRes.destroyed) clientRes.destroy();
                    try { proxyRes.destroy(); } catch (_) { /* ignore */ }
                    logEntry({
                        t: new Date().toISOString(), dir: 'res-error', port, url: logUrl,
                        error: e.code || e.message
                    }, logPath);
                    return;
                }
                replied = true;
                proxyRes.on('data', (c) => {
                    resBytes += c.length;
                    captureResPreview(c);
                });
                pipeline(proxyRes, clientRes, (err) => {
                    finishLog(err ? { error: err.code || err.message } : {});
                });
                return;
            }

            const chunks = [];
            let total = 0;
            let bufferFailed = false;
            const failBuffered = (dir, payload, statusCode) => {
                if (replied) return;
                bufferFailed = true;
                replied = true;
                logEntry({
                    t: new Date().toISOString(), dir, port, url: logUrl,
                    error: payload.error || 'rewrite-failed', resBytes: total
                }, logPath);
                sendJson(clientRes, statusCode, payload);
            };

            proxyRes.on('data', (c) => {
                if (bufferFailed) return;
                total += c.length;
                resBytes = total;
                if (total > MAX_COLLECT) {
                    failBuffered('rewrite-limit', { error: 'regionfix rewrite response exceeded the size limit' }, 502);
                    try { proxyRes.destroy(); } catch (_) { /* ignore */ }
                    return;
                }
                chunks.push(c);
                captureResPreview(c);
            });
            proxyRes.on('error', (e) => {
                if (bufferFailed || replied) return;
                failBuffered('res-error', { error: 'regionfix upstream response error' }, 502);
            });
            proxyRes.on('aborted', () => {
                if (bufferFailed || replied) return;
                failBuffered('res-error', { error: 'regionfix upstream response aborted' }, 502);
            });
            proxyRes.on('end', async () => {
                if (bufferFailed || replied) return;
                resBytes = total;
                const raw = Buffer.concat(chunks);
                let patched = null;
                try {
                    patched = await rewriteJson(status, contentType, raw, contentEncoding, reqPath, rewriteMode);
                } catch (e) {
                    patched = null;
                }
                if (clientRes.destroyed || clientRes.writableEnded) {
                    replied = true;
                    finishLog({ error: 'client-closed' });
                    return;
                }
                const outHeaders = filterHeaders(proxyRes.headers);
                delete outHeaders['transfer-encoding'];
                outHeaders['content-length'] = String(patched ? patched.body.length : raw.length);
                if (patched) {
                    delete outHeaders['content-encoding'];
                    delete outHeaders['etag'];
                    delete outHeaders['content-md5'];
                    delete outHeaders['digest'];
                    if (!/json/i.test(outHeaders['content-type'] || '')) {
                        outHeaders['content-type'] = 'application/json; charset=utf-8';
                    }
                    logEntry({
                        t: new Date().toISOString(), dir: 'rewrite', port, target: targetHost,
                        url: logUrl, mode: rewriteMode, status,
                        inBytes: raw.length, outBytes: patched.body.length
                    }, logPath);
                    if (logBody) {
                        logEntry({
                            t: new Date().toISOString(), dir: 'rewrite-preview', url: logUrl,
                            preview: patched.body.toString('utf8').slice(0, MAX_LOG_PREVIEW)
                        }, logPath);
                    }
                }
                try {
                    writeHeadSafe(clientRes, patched ? patched.status : status, proxyRes.statusMessage, outHeaders);
                    clientRes.end(patched ? patched.body : raw);
                } catch (e) {
                    if (!clientRes.destroyed) clientRes.destroy();
                }
                replied = true;
                finishLog({ rewritten: !!patched });
            });
        }

        clientRes.on('close', () => {
            if (!replied && proxyReq) {
                try { proxyReq.destroy(); } catch (_) { /* ignore */ }
            }
        });

        function logUpstreamError(dir, code) {
            logEntry({
                t: new Date().toISOString(), dir, port, target: targetHost,
                method: clientReq.method, url: logUrl, errorCode: code
            }, logPath);
        }

        function sendUpstream() {
            if (replied || clientRes.destroyed || clientRes.writableEnded) return;
            attempt += 1;
            let attemptReq;
            try {
                const headers = filterHeaders(clientReq.headers, hostHeader);
                attemptReq = transport.request({
                    hostname: targetHost,
                    port: targetPort,
                    path: reqPath,
                    method: clientReq.method,
                    headers,
                    servername: targetHost
                }, handleResponse);
            } catch (e) {
                writeReqLog({ error: e.code || e.message });
                if (!replied) {
                    replied = true;
                    sendJson(clientRes, 502, { error: 'regionfix request setup failed' });
                }
                clientReq.resume();
                return;
            }
            proxyReq = attemptReq;

            if (timeoutMs > 0) {
                attemptReq.setTimeout(timeoutMs, () => {
                    attemptReq.destroy(Object.assign(new Error('upstream timeout'), { code: 'ETIMEDOUT' }));
                });
            }

            attemptReq.on('error', (e) => {
                if (proxyReq !== attemptReq) return;
                const code = (e && e.code) || 'ERROR';
                const canRetry = attempt < maxAttempts && retryable && clientReqEnded &&
                    !clientReqAborted && !reqBodyOverflow && !replied &&
                    !clientRes.destroyed && RETRYABLE_UPSTREAM_ERRORS.has(code);
                if (canRetry) {
                    logEntry({
                        t: new Date().toISOString(), dir: 'upstream-retry', port, target: targetHost,
                        method: clientReq.method, url: logUrl, attempt, errorCode: code
                    }, logPath);
                    proxyReq = null;
                    setTimeout(sendUpstream, retryDelayMs);
                    return;
                }
                const dir = code === 'ETIMEDOUT' ? 'upstream-timeout' : 'upstream-error';
                logUpstreamError(dir, code);
                if (!replied) {
                    replied = true;
                    sendJson(clientRes, code === 'ETIMEDOUT' ? 504 : 502, { error: 'regionfix upstream error' });
                } else if (!clientRes.destroyed) {
                    clientRes.destroy();
                }
            });

            if (attempt === 1) {
                clientReq.pipe(attemptReq);
            } else {
                attemptReq.end(Buffer.concat(reqBodyChunks));
            }
        }

        sendUpstream();
    });

    return server;
}

function start() {
    const mode = resolveEndpointsMode();
    const list = [
        {
            port: 28888,
            host: resolveTargetHost('AGY_REGIONFIX_CCPA_HOST', 'daily-cloudcode-pa.googleapis.com')
        }
    ];
    if (mode === 'both') {
        list.push({
            port: 28889,
            host: resolveTargetHost('AGY_REGIONFIX_API_HOST', 'generativelanguage.googleapis.com')
        });
    }
    const servers = [];
    for (const item of list) {
        try {
            const server = createProxy(item.port, item.host);
            server.on('error', (e) => {
                logEntry({
                    t: new Date().toISOString(), dir: 'listen-error', port: item.port,
                    errorCode: e.code || 'ERROR', error: e.message
                }, LOG_PATH);
                console.error('[RegionFix] 代理端口 ' + item.port + ' 监听失败：' + e.message);
            });
            server.listen(item.port, '127.0.0.1', () => {
                logEntry({
                    t: new Date().toISOString(), dir: 'listen', port: item.port, target: item.host
                }, LOG_PATH);
                console.log('[RegionFix] 代理已监听 127.0.0.1:' + item.port + ' -> https://' + item.host);
            });
            servers.push(server);
        } catch (e) {
            console.error('[RegionFix] 代理启动失败（' + item.port + '）：' + e.message);
        }
    }
    return servers;
}

module.exports = {
    createProxy,
    start,
    isRewriteTargetPath,
    variantLoadCodeAssist,
    rewriteJson,
    resolveRewriteMode,
    resolveEndpointsMode,
    flushLogs,
    LOG_PATH,
    MAX_COLLECT
};

// [做什么] 被 Electron 主进程 require 时自动启动；测试用 AGY_REGIONFIX_NO_START=1 只导入工具
if (process.env.AGY_REGIONFIX_NO_START !== '1') {
    try {
        start();
    } catch (e) {
        console.error('[RegionFix] 代理启动失败：' + e.message);
    }
}
