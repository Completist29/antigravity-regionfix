'use strict';
/*
 * AntigravityRegionFix v2.1 —— 运行时代理（会被复制进 app.asar 的 dist/patchProxy.js）
 *
 * 设计原则（与原脚本最大的不同）：
 *   1. 只改写 loadCodeAssist 这一份响应：摘掉 ineligibleTiers（v1）或再换档位（v2）。
 *      其余业务 JSON 一律原样透传，绝不把 403/400 改成 200、绝不吞掉真实错误。
 *   2. 响应按块流式转发，不整包缓冲 —— 否则 SSE 流式输出会被卡住。
 *   3. 端口监听失败只记录、不抛异常 —— 原脚本在 main.js 第 2 行 listen，
 *      而单实例锁在第 84 行，重复启动会因 EADDRINUSE 直接崩掉。
 *   4. 改写策略来自 --rewrite 写入的 dist/regionfix-config.json，默认 v1；
 *      环境变量 AGY_REGIONFIX_REWRITE 可覆盖，设 off 即纯直通取证。
 *
 * 环境变量：
 *   AGY_REGIONFIX_LOG      日志路径，默认 %APPDATA%\Antigravity\logs\regionfix-proxy.log
 *   AGY_REGIONFIX_REWRITE  v1 | v2 | off（覆盖包内配置）
 *   AGY_REGIONFIX_CCPA_HOST 28888 端口的真实上游，默认 daily-cloudcode-pa.googleapis.com
 *   AGY_REGIONFIX_API_HOST  28889 端口的真实上游，默认 generativelanguage.googleapis.com
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');

const LOG_PATH = process.env.AGY_REGIONFIX_LOG ||
    path.join(process.env.APPDATA || os.tmpdir(), 'Antigravity', 'logs', 'regionfix-proxy.log');
// [做什么] 决定改写策略：环境变量 > 包内 regionfix-config.json > 默认 v1
// [为什么] 用户双击启动客户端时带不了环境变量，策略必须能从包里读出来；
//          off 表示纯直通只记录，用于单纯取证
function resolveRewriteMode() {
    let baked = 'v1';
    try {
        const cfgPath = path.join(__dirname, 'regionfix-config.json');
        if (fs.existsSync(cfgPath)) {
            const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
            if (cfg && typeof cfg.rewrite === 'string') baked = cfg.rewrite;
        }
    } catch (e) { /* 配置缺失/损坏时退回默认 */ }
    const raw = String(process.env.AGY_REGIONFIX_REWRITE || baked || 'v1').trim().toLowerCase();
    if (raw === 'off' || raw === 'none' || raw === '0') return '';
    return raw === '1' ? 'v1' : raw;
}
const REWRITE = resolveRewriteMode();
const MAX_LOG_BYTES = 8 * 1024 * 1024;
const MAX_COLLECT = 4 * 1024 * 1024;   // 单次响应最多留存 4MB 原始字节用于解压
const MAX_PREVIEW = 20000;             // 解压后写入日志的正文上限

function rotate() {
    try {
        const st = fs.statSync(LOG_PATH);
        if (st.size > MAX_LOG_BYTES) fs.renameSync(LOG_PATH, LOG_PATH + '.1');
    } catch (e) { /* 文件不存在等，忽略 */ }
}

function log(obj) {
    try {
        rotate();
        fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
        fs.appendFileSync(LOG_PATH, JSON.stringify(obj) + '\n');
    } catch (e) { /* 日志失败不得影响转发 */ }
}

function redactHeaders(h) {
    const out = {};
    for (const k of Object.keys(h || {})) {
        out[k] = /authorization|cookie|x-goog-api-key|token|secret/i.test(k) ? '[redacted]' : h[k];
    }
    return out;
}

// [做什么] 按 content-encoding 解压后取文本 [为什么] Google 端点默认 gzip，
//           直接读原始字节只会得到乱码，取证等于白做
function decodeBody(buf, encoding) {
    const enc = String(encoding || '').toLowerCase();
    try {
        if (enc.indexOf('gzip') >= 0) return zlib.gunzipSync(buf).toString('utf8');
        if (enc.indexOf('br') >= 0) return zlib.brotliDecompressSync(buf).toString('utf8');
        if (enc.indexOf('deflate') >= 0) return zlib.inflateSync(buf).toString('utf8');
    } catch (e) {
        return null; // 截断/半包，退回原始字节的 base64
    }
    return buf.toString('utf8');
}

// [做什么] loadCodeAssist 响应改写变体（仅 AGY_REGIONFIX_REWRITE 非空时启用）
// [为什么] 服务端对免费档返回 ineligibleTiers(reasonCode=UNSUPPORTED_LOCATION)，
//          客户端读到后把档位置空并走 ineligible 分支；改写只针对这一份响应，
//          不触碰任何其他 JSON，避免误伤 business 接口
//   v1 / 1 : 删掉 ineligibleTiers（赌「字段非空即判死」）
//   v2     : 再把 currentTier/allowedTiers 换成不需要自备 GCP 项目的 free-tier
function variantLoadCodeAssist(data) {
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
    if (REWRITE === 'v2') {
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

function rewriteJson(status, contentType, rawBody, encoding) {
    if (!REWRITE) return null;
    if (!/application\/json/i.test(contentType || '')) return null;
    const text = decodeBody(rawBody, encoding);
    if (!text) return null;
    let data;
    try { data = JSON.parse(text); } catch (e) { return null; }
    const next = variantLoadCodeAssist(data);
    if (!next) return null;
    // 改完按未压缩正文发回，必须同时去掉 content-encoding，否则客户端解压失败
    return { status: 200, body: Buffer.from(JSON.stringify(next), 'utf8'), identity: true };
}

function createProxy(port, targetHost) {
    const server = http.createServer((clientReq, clientRes) => {
        const reqChunks = [];
        let reqBytes = 0;

        clientReq.on('error', () => { /* 客户端中断，忽略 */ });
        clientReq.on('data', (c) => { reqChunks.push(c); reqBytes += c.length; });

        clientReq.on('end', () => {
            const reqBody = Buffer.concat(reqChunks);
            let reqPath = clientReq.url || '/';
            if (/^https?:\/\//i.test(reqPath)) reqPath = reqPath.replace(/^https?:\/\/[^/]+/i, '');

            log({
                t: new Date().toISOString(), dir: 'req', port, target: targetHost,
                method: clientReq.method, url: reqPath,
                headers: redactHeaders(clientReq.headers), reqBytes,
                reqPreview: reqBody.length ? reqBody.slice(0, 4000).toString('utf8') : ''
            });

            const headers = Object.assign({}, clientReq.headers, { host: targetHost });
            const proxyReq = https.request({
                hostname: targetHost, port: 443, path: reqPath,
                method: clientReq.method, headers, servername: targetHost
            }, (proxyRes) => {
                const resChunks = [];
                let resBytes = 0;

                // 直通模式：数据一到就原样回写状态行与响应头，保证流式不被卡住。
                // 改写模式才需要攒满整包（要改 JSON 就必须先有完整 body）。
                if (!REWRITE) {
                    proxyRes.on('data', (c) => {
                        if (!clientRes.headersSent) {
                            clientRes.writeHead(proxyRes.statusCode, proxyRes.headers);
                        }
                        resBytes += c.length;
                        if (resBytes <= MAX_COLLECT) resChunks.push(c);
                        if (!clientRes.write(c)) {
                            proxyReq.pause();
                            clientRes.once('drain', () => proxyReq.resume());
                        }
                    });
                } else {
                    proxyRes.on('data', (c) => {
                        resBytes += c.length;
                        if (resBytes <= MAX_COLLECT) resChunks.push(c);
                    });
                }

                proxyRes.on('end', () => {
                    const ct = proxyRes.headers['content-type'] || '';
                    const enc = proxyRes.headers['content-encoding'] || '';
                    const collected = Buffer.concat(resChunks);
                    const decoded = decodeBody(collected, enc);
                    log({
                        t: new Date().toISOString(), dir: 'res', port, method: clientReq.method, url: reqPath,
                        status: proxyRes.statusCode, contentType: ct, resBytes,
                        encoded: enc,
                        truncated: resBytes > MAX_COLLECT,
                        decodedBytes: decoded ? decoded.length : 0,
                        // 解压后的正文预览（未压缩时与原始文本相同）
                        preview: decoded ? decoded.slice(0, MAX_PREVIEW) : '',
                        // 解压失败（半包/非文本）时保留原始字节，便于事后自行解码
                        rawB64: decoded ? '' : collected.slice(0, 262144).toString('base64')
                    });
                    if (!REWRITE) {
                        if (!clientRes.headersSent) clientRes.writeHead(proxyRes.statusCode, proxyRes.headers);
                        clientRes.end();
                        return;
                    }
                    const full = collected;
                    const patched = rewriteJson(proxyRes.statusCode, ct, full, enc);
                    const outHeaders = Object.assign({}, proxyRes.headers);
                    const body = patched ? patched.body : full;
                    outHeaders['content-length'] = String(body.length);
                    if (patched) {
                        // 改写后的正文是未压缩文本，编码头必须同步摘掉
                        if (patched.identity) delete outHeaders['content-encoding'];
                        if (!/json/i.test(outHeaders['content-type'] || '')) {
                            outHeaders['content-type'] = 'application/json; charset=utf-8';
                        }
                        log({
                            t: new Date().toISOString(), dir: 'rewrite', url: reqPath, mode: REWRITE,
                            inBytes: full.length, outBytes: body.length,
                            preview: body.toString('utf8').slice(0, 600)
                        });
                    }
                    clientRes.writeHead(patched ? patched.status : proxyRes.statusCode, outHeaders);
                    clientRes.end(body);
                });

                proxyRes.on('error', (e) => {
                    log({ t: new Date().toISOString(), dir: 'res-error', url: reqPath, error: e.message });
                    try { clientRes.destroy(); } catch (_) { /* ignore */ }
                });
            });

            proxyReq.on('error', (e) => {
                log({ t: new Date().toISOString(), dir: 'upstream-error', port, url: reqPath, error: e.message });
                if (!clientRes.headersSent) clientRes.writeHead(502);
                clientRes.end();
            });

            clientRes.on('close', () => { try { proxyReq.destroy(); } catch (_) { /* ignore */ } });
            proxyReq.end(reqBody);
        });
    });

    server.on('error', (e) => {
        // 关键修复：原脚本在这里是未捕获异常，重复启动会让整个客户端崩溃
        log({ t: new Date().toISOString(), dir: 'listen-error', port, error: e.message });
        console.error('[RegionFix] 代理端口 ' + port + ' 监听失败：' + e.message);
    });

    server.listen(port, '127.0.0.1', () => {
        log({ t: new Date().toISOString(), dir: 'listen', port, target: targetHost });
        console.log('[RegionFix] 代理已监听 127.0.0.1:' + port + ' -> https://' + targetHost);
    });

    return server;
}

function start() {
    const list = [
        { port: 28888, host: process.env.AGY_REGIONFIX_CCPA_HOST || 'daily-cloudcode-pa.googleapis.com' },
        { port: 28889, host: process.env.AGY_REGIONFIX_API_HOST || 'generativelanguage.googleapis.com' }
    ];
    for (const item of list) {
        try {
            createProxy(item.port, item.host);
        } catch (e) {
            console.error('[RegionFix] 代理启动失败（' + item.port + '）：' + e.message);
        }
    }
}

start();
