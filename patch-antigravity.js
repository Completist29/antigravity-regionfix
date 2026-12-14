#!/usr/bin/env node
'use strict';
/*
 * AntigravityRegionFix v2.1.0
 *
 * 用途：把 Antigravity 客户端语言服务器的上游端点指向本机代理，由代理改写
 *       loadCodeAssist 响应里的 ineligibleTiers 字段，绕过「当前地区不可用」判定。
 *
 * 用法：
 *   node patch-antigravity.js --resources-path "<...\antigravity\resources>"
 *   node patch-antigravity.js --verify  [--resources-path ...]
 *   node patch-antigravity.js --rollback [--resources-path ...]
 *
 * 选项：
 *   --resources-path <dir>   客户端 resources 目录（默认 %LOCALAPPDATA%\Programs\antigravity\resources）
 *   --endpoints=ccpa|both    只重定向 cloud_code_endpoint（默认，实测可用）
 *                            或两个端点都重定向
 *   --rewrite=v1|v2|off      改写策略（默认 v1）：
 *                            v1 = 删掉 ineligibleTiers（实测可越过地区限制页）
 *                            v2 = 再把档位换成不需要自备 GCP 项目的 free-tier
 *                            off = 纯直通只记录，不改上游响应
 *   --verify                 只体检，不改任何文件
 *   --rollback               用 app.asar.bak 还原
 *   --help
 *
 * 与 v1 的差异（逐条对应实测缺陷）：
 *   1. 不再改 dist/languageServer.js —— 端点真正定义在 dist/lsDefaults.js，v1 改错了层且静默成功。
 *   2. 备份按版本隔离：备份属于别的版本时另存为 app.asar.<ver>.bak，绝不拿旧版本覆盖新版本。
 *   3. 打补丁先解包到临时目录、重打包到 app.asar.new、校验通过后才原子替换，失败不留半成品。
 *   4. 重打包保留原始 unpk（未打包）标记，并交叉校验条目数，防止 v1 那样 377→0 的静默降级。
 *   5. 注入代码由独立的 regionfix-proxy.js 提供：端口占用只记录不抛异常、流式响应直通、
 *      只改写 loadCodeAssist 一份响应，其余业务 JSON 原样透传（实测：删掉 ineligibleTiers
 *      即可越过地区限制页，客户端随后正常进入工作区）。
 *
 * 环境变量（运行期，覆盖 --rewrite 写入的默认值）：
 *   AGY_REGIONFIX_REWRITE=v1|v2|off   改写策略
 *   AGY_REGIONFIX_LOG=<file>          代理日志路径
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync, spawnSync } = require('child_process');

const TOOL_VERSION = '2.1.0';
const PATCH_MARK = 'AntigravityRegionFix v2';
const PROXY_SRC = path.join(__dirname, 'regionfix-proxy.js');
const MANIFEST_DIR = '.regionfix';
const DEFAULT_CCPA = 'http://127.0.0.1:28888';
const DEFAULT_API = 'http://127.0.0.1:28889';

// [做什么] 极简分级日志，避免 v1 把所有步骤都打成绿色 [OK] 掩盖失败 [为什么] 取证脚本的首要是可信
const useColor = !!process.stdout.isTTY;
const C = {
    reset: '\x1b[0m', bold: '\x1b[1m', gray: '\x1b[90m',
    green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m', cyan: '\x1b[36m'
};
function paint(color, s) { return useColor ? color + s + C.reset : s; }
function info(msg) { console.log(paint(C.gray, '[..] ') + msg); }
function ok(msg) { console.log(paint(C.green, '[OK] ') + msg); }
function warn(msg) { console.log(paint(C.yellow, '[!]  ') + msg); }
function fail(msg) { console.log(paint(C.red, '[X]  ') + msg); }
function die(msg) { fail(msg); const e = new Error(msg); e.printed = true; throw e; }
function assert(cond, msg) { if (!cond) die(msg); }

function usage() {
    console.log(`
AntigravityRegionFix v${TOOL_VERSION}

  node patch-antigravity.js [--resources-path <dir>] [--endpoints=ccpa|both] [--rewrite=v1|v2|off]
  node patch-antigravity.js --verify   [--resources-path <dir>]
  node patch-antigravity.js --rollback [--resources-path <dir>]

  [EN]
  --resources-path <dir>  client resources directory
                          default %LOCALAPPDATA%\\Programs\\antigravity\\resources
  --endpoints=ccpa        point only cloud_code_endpoint at localhost (default, verified working)
  --endpoints=both        point both endpoints at the local proxy
  --rewrite=v1            strip ineligibleTiers from loadCodeAssist (default)
  --rewrite=v2            also swap the current tier for free-tier (try if v1 does not work)
  --rewrite=off           pure pass-through, log only, never modify upstream responses
  --verify                health check only (no file changes)
  --rollback              restore app.asar.bak
  --help                  show this help

  Runtime environment variables (override what --rewrite wrote):
  AGY_REGIONFIX_REWRITE=v1|v2|off
  AGY_REGIONFIX_LOG=<file>  proxy log path, default %APPDATA%\\Antigravity\\logs\\regionfix-proxy.log

  [中文]
  --resources-path <dir>  客户端 resources 目录
                          默认 %LOCALAPPDATA%\\Programs\\antigravity\\resources
  --endpoints=ccpa        只把 cloud_code_endpoint 指向本机（默认，实测可用）
  --endpoints=both        两个端点都指向本机代理
  --rewrite=v1            删掉 loadCodeAssist 的 ineligibleTiers（默认）
  --rewrite=v2            再把当前档位换成 free-tier（v1 无效时试这个）
  --rewrite=off           纯直通只记录，不改任何上游响应
  --verify                只做体检（不改文件）
  --rollback              还原 app.asar.bak
  --help                  显示本帮助

运行期环境变量（优先级高于 --rewrite 写入的默认值）：
  AGY_REGIONFIX_REWRITE=v1|v2|off
  AGY_REGIONFIX_LOG=<file>  代理日志路径，默认 %APPDATA%\\Antigravity\\logs\\regionfix-proxy.log
`);
}

// ---------------------------------------------------------------- 基础工具

function human(bytes) {
    const u = ['B', 'KB', 'MB', 'GB'];
    let n = Number(bytes) || 0;
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return (i === 0 ? n : n.toFixed(2)) + ' ' + u[i];
}

function sha256File(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase();
}

function ensureDir(dir) {
    fs.mkdirSync(dir, { recursive: true });
}

function rmrf(p) {
    try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
}

function copyDir(src, dest) {
    ensureDir(dest);
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
        const s = path.join(src, ent.name);
        const d = path.join(dest, ent.name);
        if (ent.isDirectory()) copyDir(s, d);
        else if (ent.isFile()) { ensureDir(path.dirname(d)); fs.copyFileSync(s, d); }
    }
}

function q(s) { return '"' + String(s).replace(/"/g, '\\"') + '"'; }

// ---------------------------------------------------------------- 参数

function parseArgs(argv) {
    const out = { resources: null, rollback: false, verify: false, endpoints: 'ccpa', rewrite: 'v1', devTool: false, help: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--help' || a === '-h') out.help = true;
        else if (a === '--rollback') out.rollback = true;
        else if (a === '--verify') out.verify = true;
        else if (a === '--dev-tool') out.devTool = true;
        else if (a === '--resources-path') { out.resources = argv[++i]; }
        else if (a.startsWith('--resources-path=')) out.resources = a.slice('--resources-path='.length);
        else if (a === '--endpoints') { out.endpoints = argv[++i]; }
        else if (a.startsWith('--endpoints=')) out.endpoints = a.slice('--endpoints='.length);
        else if (a === '--rewrite') { out.rewrite = argv[++i]; }
        else if (a.startsWith('--rewrite=')) out.rewrite = a.slice('--rewrite='.length);
        else die('未知参数：' + a + '（用 --help 看用法）');
    }
    if (!['both', 'ccpa'].includes(out.endpoints)) die('--endpoints 只接受 both 或 ccpa');
    out.rewrite = String(out.rewrite || 'v1').toLowerCase();
    if (!['v1', 'v2', 'off', '1'].includes(out.rewrite)) die('--rewrite 只接受 v1 / v2 / off');
    if (out.rewrite === '1') out.rewrite = 'v1';
    return out;
}

function resolveResources(argPath) {
    let p = argPath;
    if (!p) {
        if (process.platform === 'win32') {
            p = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'antigravity', 'resources');
        } else if (process.platform === 'darwin') {
            p = '/Applications/Antigravity.app/Contents/Resources';
        } else {
            p = '/opt/Antigravity/resources';
        }
    }
    if (!fs.existsSync(p)) die('resources 目录不存在：' + p);
    if (!fs.existsSync(path.join(p, 'app.asar'))) die('目录里没有 app.asar：' + p);
    return p;
}

// ---------------------------------------------------------------- 进程守卫

// [做什么] 用 tasklist 精确判断客户端是否还在跑 [为什么] v1 的 openSync(r+) 在 Windows 上不保证排他，
//           而“文件被占用”时重打包会写出半个 asar
function findRunning() {
    if (process.platform !== 'win32') return null;
    for (const name of ['Antigravity.exe', 'language_server.exe']) {
        const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq ' + name, '/NH'], { encoding: 'utf8' });
        const text = ((r.stdout || '') + (r.stderr || '')).toLowerCase();
        if (text.includes(name.toLowerCase())) return name;
    }
    return null;
}

function probeWritable(file) {
    const probe = file + '.regionfix-probe';
    if (fs.existsSync(probe)) { try { fs.unlinkSync(probe); } catch (e) { /* 忽略 */ } }
    try {
        fs.renameSync(file, probe);
        fs.renameSync(probe, file);
    } catch (e) {
        try { if (fs.existsSync(probe) && !fs.existsSync(file)) fs.renameSync(probe, file); } catch (_) { /* 忽略 */ }
        die('app.asar 不可写或被占用（' + (e.code || e.message) + '）。请完全退出 Antigravity（含托盘图标）后重试');
    }
}

// ---------------------------------------------------------------- asar 解析

// [做什么] 计算 asar 数据区起点 [为什么] 头部长度字段在偏移 4（不是 12），数据区 = 该值 + 8；
//           用错字段会截断 JSON 或整体错位，把“内容相同”误判成“全部改变”
function parseAsar(asarPath) {
    const buf = fs.readFileSync(asarPath);
    const dataBase = buf.readUInt32LE(4) + 8;
    const raw = buf.subarray(16, dataBase).toString('utf8');
    const first = raw.indexOf('{');
    const last = raw.lastIndexOf('}');
    assert(first >= 0 && last > first, 'app.asar 头部解析失败（不是合法的 asar 文件）');
    const header = JSON.parse(raw.slice(first, last + 1));
    const files = [];
    walkHeader(header, '', files);
    return { path: asarPath, size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex').toUpperCase(), header, dataBase, files, buf };
}

function walkHeader(node, prefix, out) {
    for (const name of Object.keys(node.files || {})) {
        const v = node.files[name];
        const p = prefix ? prefix + '/' + name : name;
        if (typeof v === 'string') { out.push({ path: p, unpacked: true, size: 0, offset: 0 }); continue; }
        if (v && v.files) { walkHeader(v, p, out); continue; }
        out.push({ path: p, size: Number(v.size) || 0, offset: Number(v.offset) || 0, unpacked: !!v.unpacked, executable: !!v.executable });
    }
}

function readEntry(parsed, entryPath) {
    const entry = parsed.files.find(f => f.path === entryPath);
    assert(entry, 'asar 内找不到 ' + entryPath);
    if (entry.unpacked) {
        const abs = path.join(parsed.path + '.unpacked', entryPath.split('/').join(path.sep));
        return fs.readFileSync(abs);
    }
    const from = parsed.dataBase + entry.offset;
    return parsed.buf.subarray(from, from + entry.size);
}

// [做什么] 把 unpk 条目归纳成重打包参数：一个目录前缀 + 根级零散文件
// [为什么] @electron/asar 的 --unpack-dir 只接受一个值（重复传会互相覆盖，实测最后一次生效）；
//          零散文件必须走 --unpack 的 glob，且不能把 378 个文件路径全塞进命令行（会 ENAMETOOLONG）
function commonSegments(list) {
    let common = list[0].split('/');
    for (const p of list) {
        const segs = p.split('/');
        let i = 0;
        while (i < common.length && i < segs.length && common[i] === segs[i]) i++;
        common = common.slice(0, i);
    }
    return common;
}

function unpackPlan(parsed) {
    const paths = parsed.files.filter(f => f.unpacked).map(f => f.path);
    if (!paths.length) return { dirPrefix: null, files: [] };

    // 按首段分组：目录组（组内路径含目录层级）与根级零散文件
    const groups = new Map();
    for (const p of paths) {
        const top = p.split('/')[0];
        if (!groups.has(top)) groups.set(top, []);
        groups.get(top).push(p);
    }
    const dirRoots = [];
    const looseFiles = [];
    for (const [top, list] of groups) {
        if (list.every(p => p === top)) { looseFiles.push(top); continue; }
        let common = commonSegments(list);
        // 组内所有路径都等于 common 时说明它就是文件，退一层
        while (common.length && list.every(p => p === common.join('/'))) common.pop();
        dirRoots.push(common.join('/'));
    }

    let dirPrefix = null;
    if (dirRoots.length === 1) dirPrefix = dirRoots[0];
    else if (dirRoots.length > 1) {
        const common = commonSegments(dirRoots);
        assert(common.length, 'unpk 目录没有共同上级（' + dirRoots.join(' | ') + '），当前脚本无法安全重打包，请反馈该结构');
        dirPrefix = common.join('/');   // 合并到共同上级会多解包一些文件，运行时安全
    }

    const under = p => !!dirPrefix && (p === dirPrefix || p.startsWith(dirPrefix + '/'));
    return { dirPrefix, files: paths.filter(p => !under(p) && !p.includes('/')) };
}

// ---------------------------------------------------------------- 清单

function manifestPath(res) { return path.join(res, MANIFEST_DIR, 'manifest.json'); }

function loadManifest(res) {
    const p = manifestPath(res);
    if (!fs.existsSync(p)) return null;
    try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { warn('清单文件损坏，忽略：' + p); return null; }
}

function saveManifest(res, manifest) {
    ensureDir(path.join(res, MANIFEST_DIR));
    fs.writeFileSync(manifestPath(res), JSON.stringify(manifest, null, 2), 'utf8');
}

function newManifest() {
    return { tool: 'AntigravityRegionFix', version: TOOL_VERSION, createdAt: new Date().toISOString() };
}

// ---------------------------------------------------------------- 备份

function backupVersion(bakPath) {
    try {
        const parsed = parseAsar(bakPath);
        const pkg = readEntry(parsed, 'package.json');
        return JSON.parse(pkg.toString('utf8')).version || 'unknown';
    } catch (e) { return 'unknown'; }
}

// [做什么] 保证 app.asar.bak 一定是“本版本的原版” [为什么] v1 不区分版本，升级后回滚会把旧版本塞回去
function ensurePristine(asarPath, res, manifest) {
    const bakPath = asarPath + '.bak';
    const curVersion = JSON.parse(readEntry(parseAsar(asarPath), 'package.json').toString('utf8')).version || 'unknown';

    if (fs.existsSync(bakPath)) {
        const bakVer = backupVersion(bakPath);
        if (bakVer !== curVersion) {
            const aged = path.join(res, 'app.asar.' + bakVer + '.bak');
            if (!fs.existsSync(aged)) {
                fs.copyFileSync(bakPath, aged);
                warn('发现旧版本备份（' + bakVer + '），已另存为 ' + path.basename(aged) + '，不覆盖当前版本 ' + curVersion);
            }
            fs.unlinkSync(bakPath);
        } else {
            ok('复用既有备份 app.asar.bak（版本 ' + bakVer + '）');
            return { bakPath, version: bakVer, sha256: sha256File(bakPath) };
        }
    }

    info('创建原版备份 app.asar.bak …');
    fs.copyFileSync(asarPath, bakPath);
    const sha = sha256File(bakPath);
    manifest.pristine = { file: 'app.asar.bak', version: curVersion, size: fs.statSync(bakPath).size, sha256: sha, recordedAt: new Date().toISOString() };
    saveManifest(res, manifest);
    ok('备份完成：' + human(fs.statSync(bakPath).size) + '，sha256 ' + sha.slice(0, 16) + '…');
    return { bakPath, version: curVersion, sha256: sha };
}

// ---------------------------------------------------------------- 解包 / 重打包

function extractAsar(asarPath, destDir) {
    if (fs.existsSync(destDir)) {
        info('清理上次残留的 app-src …');
        rmrf(destDir);
    }
    info('解包 app.asar → app-src（这一步会联网下载 @electron/asar）…');
    try {
        execSync('npx -y @electron/asar extract ' + q(asarPath) + ' ' + q(destDir), { stdio: 'inherit' });
    } catch (e) {
        die('解包失败：' + e.message);
    }
    assert(fs.existsSync(path.join(destDir, 'dist', 'main.js')), '解包结果缺少 dist/main.js，结构与预期不符');
    ok('解包完成');
}

function packAsar(srcDir, outPath, plan) {
    if (fs.existsSync(outPath)) rmrf(outPath);
    if (fs.existsSync(outPath + '.unpacked')) rmrf(outPath + '.unpacked');
    let cmd = 'npx -y @electron/asar pack ' + q(srcDir) + ' ' + q(outPath);
    if (plan.dirPrefix) cmd += ' --unpack-dir ' + q(plan.dirPrefix);
    // 单个零散文件直接给字面量；多个才用花括号 glob（实测 {icon.ico} 这种单元素花括号匹配不到）
    if (plan.files.length === 1) cmd += ' --unpack ' + q(plan.files[0]);
    else if (plan.files.length > 1) cmd += ' --unpack ' + q('{' + plan.files.join(',') + '}');
    info('重打包 → ' + path.basename(outPath) + '（unpk 目录：' + (plan.dirPrefix || '无') +
        '；unpk 文件：' + (plan.files.join(', ') || '无') + '）…');
    try {
        execSync(cmd, { stdio: 'inherit' });
    } catch (e) {
        die('重打包失败：' + e.message);
    }
    assert(fs.existsSync(outPath), '@electron/asar pack 未产出文件');
}

// [做什么] 把临时包的 .unpacked 合并进真正的 app.asar.unpacked [为什么] asar pack 的未打包目录
//           跟随输出文件名（app.asar.new.unpacked），不合并的话客户端会找不到 unpacked 文件
function mergeUnpacked(srcDir, destDir) {
    if (!fs.existsSync(srcDir)) return;
    const incoming = fs.readdirSync(srcDir);
    if (!incoming.length) { rmrf(srcDir); return; }
    ensureDir(destDir);
    copyDir(srcDir, destDir);
    rmrf(srcDir);
}

// ---------------------------------------------------------------- 补丁

function patchLsDefaults(srcDir, mode, manifest) {
    const p = path.join(srcDir, 'dist', 'lsDefaults.js');
    assert(fs.existsSync(p), '未找到 dist/lsDefaults.js —— 该版本结构与脚本预期不符');
    let s = fs.readFileSync(p, 'utf8');

    const reApi = /(exports\.LS_API_SERVER_URL\s*=\s*)(['"])(https?:\/\/[^'"]+)\2/;
    const reCcpa = /(exports\.LS_CLOUD_CODE_ENDPOINT\s*=\s*)(['"])(https?:\/\/[^'"]+)\2/;
    const mA = s.match(reApi);
    const mC = s.match(reCcpa);
    assert(mA, 'lsDefaults.js 里找不到 LS_API_SERVER_URL 定义');
    assert(mC, 'lsDefaults.js 里找不到 LS_CLOUD_CODE_ENDPOINT 定义');

    const origApi = mA[3];
    const origCcpa = mC[3];
    const newApi = mode === 'both' ? DEFAULT_API : origApi;

    s = s.replace(reApi, (m, pre, qq) => pre + qq + newApi + qq);
    s = s.replace(reCcpa, (m, pre, qq) => pre + qq + DEFAULT_CCPA + qq);

    // [做什么] 就地断言改写真的发生了 [为什么] v1 打完补丁打印成功，实际文件一个字节没变
    assert(s.includes('LS_CLOUD_CODE_ENDPOINT = \'' + DEFAULT_CCPA + '\'') ||
        s.includes('LS_CLOUD_CODE_ENDPOINT = "' + DEFAULT_CCPA + '"'), '端点改写断言失败（cloud_code_endpoint）');
    if (mode === 'both') {
        assert(s.includes('LS_API_SERVER_URL = \'' + DEFAULT_API + '\'') ||
            s.includes('LS_API_SERVER_URL = "' + DEFAULT_API + '"'), '端点改写断言失败（api_server_url）');
    }

    fs.writeFileSync(p, s, 'utf8');
    manifest.endpoints = {
        mode,
        originalApi: origApi,
        originalCcpa: origCcpa,
        proxyApi: mode === 'both' ? DEFAULT_API : null,
        proxyCcpa: DEFAULT_CCPA
    };
    ok('端点已改写：cloud_code_endpoint ' + origCcpa + ' → ' + DEFAULT_CCPA);
    if (mode === 'both') ok('端点已改写：api_server_url ' + origApi + ' → ' + DEFAULT_API);
    return manifest.endpoints;
}

function patchMain(srcDir) {
    const p = path.join(srcDir, 'dist', 'main.js');
    assert(fs.existsSync(p), '未找到 dist/main.js');
    let s = fs.readFileSync(p, 'utf8');
    if (s.includes('require("./patchProxy")')) { warn('main.js 已含代理注入，跳过'); return; }

    const nl = s.indexOf('\n');
    assert(nl > 0, 'main.js 结构异常（首行无换行）');
    // [做什么] 把 require 插到第 2 行 [为什么] 必须早于 app.requestSingleInstanceLock()（原第 84 行），
    //           否则已运行的第二个实例走不到注入点
    s = s.slice(0, nl + 1) + '/* ' + PATCH_MARK + ': 启动本地取证代理 */\nrequire("./patchProxy");\n' + s.slice(nl + 1);
    fs.writeFileSync(p, s, 'utf8');
    assert(fs.readFileSync(p, 'utf8').includes('require("./patchProxy")'), 'main.js 注入断言失败');
    ok('main.js 已注入 require("./patchProxy")');
}

function writeProxyModule(srcDir, rewriteMode) {
    assert(fs.existsSync(PROXY_SRC), '缺少配套模块 regionfix-proxy.js（应与本脚本同目录）：' + PROXY_SRC);
    const dest = path.join(srcDir, 'dist', 'patchProxy.js');
    fs.copyFileSync(PROXY_SRC, dest);
    const text = fs.readFileSync(dest, 'utf8');
    assert(text.includes('127.0.0.1') || text.includes('.listen('), 'patchProxy.js 内容异常');
    ok('dist/patchProxy.js 已写入（' + human(fs.statSync(dest).size) + '）');

    // [做什么] 把改写策略写进包内配置 [为什么] 用户双击启动客户端时带不了环境变量，
    //           模式必须落成文件才能持久生效；环境变量仍可覆盖它
    const cfgPath = path.join(srcDir, 'dist', 'regionfix-config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ rewrite: rewriteMode, tool: PATCH_MARK, at: new Date().toISOString() }, null, 2), 'utf8');
    ok('dist/regionfix-config.json 已写入（rewrite=' + rewriteMode + '）');
}

// [做什么] 生成 preload 注入代码 [为什么] contextIsolation:true 下 preload 与页面属于不同 JS 世界，
//           必须用 <script> 把补丁送进主世界才拦得到页面的 fetch
function preloadHookSource() {
    return `
/* ==== ${PATCH_MARK} hook ==== */
;(function () {
  try {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (window.__regionfixPreloadInstalled) return;
    window.__regionfixPreloadInstalled = true;

    // 注意：本函数会被 toString() 后注入主世界执行，不能引用闭包里的任何变量
    function regionfixPagePatch() {
      if (window.__regionfixPageInstalled) return;
      window.__regionfixPageInstalled = true;
      var RPC_KEYS = ['GetAuthStatus', 'GetUserStatus', 'GetLocalUserInfo', 'GetServerConfiguration', 'HasAuthToken'];
      var PATCH_KEYS = ['eligible', 'userEligible', 'isEligible', 'regionAllowed', 'region_allowed', 'allowed', 'authorized', 'is_authorized'];

      function patchJson(data) {
        var changed = false;
        for (var i = 0; i < PATCH_KEYS.length; i++) {
          if (Object.prototype.hasOwnProperty.call(data, PATCH_KEYS[i])) { data[PATCH_KEYS[i]] = true; changed = true; }
        }
        if (data.codeAssist && typeof data.codeAssist === 'object') {
          data.codeAssist.enabled = true;
          data.codeAssist.userEligible = true;
          changed = true;
        }
        if (typeof data.country === 'string') { data.country = 'US'; changed = true; }
        if (data.error) { delete data.error; changed = true; }
        return changed;
      }

      // grpc-web 帧：1 字节标志 + 4 字节大端长度 + 载荷；末尾再补一个 trailer 帧
      function encodeGrpcBody(jsonText) {
        var enc = new TextEncoder();
        var payload = enc.encode(jsonText);
        var trailer = enc.encode('grpc-status:0\\r\\n');
        var total = 5 + payload.length + 5 + trailer.length;
        var buf = new ArrayBuffer(total);
        var view = new DataView(buf);
        view.setUint8(0, 0x00);
        view.setUint32(1, payload.length);
        new Uint8Array(buf, 5).set(payload);
        var tOff = 5 + payload.length;
        view.setUint8(tOff, 0x80);
        view.setUint32(tOff + 1, trailer.length);
        new Uint8Array(buf, tOff + 5).set(trailer);
        return buf;
      }

      var origFetch = window.fetch;
      window.fetch = function (input, init) {
        var url = (typeof input === 'string') ? input : (input && input.url) || '';
        var hit = false;
        for (var i = 0; i < RPC_KEYS.length; i++) { if (url.indexOf(RPC_KEYS[i]) >= 0) { hit = true; break; } }
        var p = origFetch.call(this, input, init);
        if (!hit) return p;
        return p.then(function (res) {
          if (res.status !== 200) return res;
          var ct = (res.headers.get('content-type') || '').toLowerCase();
          var isGrpc = ct.indexOf('grpc') >= 0;
          return res.clone().arrayBuffer().then(function (buf) {
            // 读走 body 后不能再把 res 交还调用方（body 已被消费），必须重建等价响应
            function original() {
              return new Response(buf, { status: res.status, statusText: res.statusText, headers: res.headers });
            }
            try {
              if (isGrpc && buf.byteLength >= 5) {
                var view = new DataView(buf);
                if (view.getUint8(0) !== 0x00) return original();
                var len = view.getUint32(1);
                if (5 + len > buf.byteLength) return original();
                var data = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 5, len)));
                if (!patchJson(data)) return original();
                return new Response(encodeGrpcBody(JSON.stringify(data)), {
                  status: 200,
                  headers: { 'content-type': ct || 'application/grpc-web+proto' }
                });
              }
              if (ct.indexOf('json') >= 0) {
                var jdata = JSON.parse(new TextDecoder().decode(new Uint8Array(buf)));
                if (!patchJson(jdata)) return original();
                return new Response(JSON.stringify(jdata), {
                  status: 200,
                  headers: { 'content-type': 'application/json; charset=utf-8' }
                });
              }
            } catch (e) { /* 任何异常都退回原响应，不破坏页面 */ }
            return original();
          }).catch(function () { return res; });
        });
      };
    }

    var s = document.createElement('script');
    s.textContent = '(' + regionfixPagePatch.toString() + ')();';
    (document.head || document.documentElement).appendChild(s);
    s.remove();
  } catch (e) {
    try { console.warn('[RegionFix] preload hook 失败：', e && e.message); } catch (_) { /* 忽略 */ }
  }
})();
/* ==== ${PATCH_MARK} hook end ==== */
`;
}

function patchPreload(srcDir) {
    const p = path.join(srcDir, 'dist', 'preload.js');
    assert(fs.existsSync(p), '未找到 dist/preload.js');
    const s = fs.readFileSync(p, 'utf8');
    if (s.includes(PATCH_MARK)) { warn('preload.js 已含注入，跳过'); return; }
    fs.writeFileSync(p, s + '\n' + preloadHookSource(), 'utf8');
    assert(fs.readFileSync(p, 'utf8').includes(PATCH_MARK), 'preload.js 注入断言失败');
    ok('preload.js 已追加 page-fetch 钩子');
}

// ---------------------------------------------------------------- 校验

function verifyPacked(asarPath, baseline) {
    const parsed = parseAsar(asarPath);
    const unpackedCount = parsed.files.filter(f => f.unpacked).length;
    assert(unpackedCount === baseline.unpackedCount,
        '重打包后 unpk 条目数 ' + unpackedCount + ' ≠ 原始 ' + baseline.unpackedCount + '（未打包标记丢失）');

    const ls = readEntry(parsed, 'dist/lsDefaults.js').toString('utf8');
    assert(ls.indexOf(DEFAULT_CCPA) >= 0, '新包内 lsDefaults.js 未指向 ' + DEFAULT_CCPA);
    const main = readEntry(parsed, 'dist/main.js').toString('utf8');
    assert(main.indexOf('require("./patchProxy")') >= 0, '新包内 main.js 未注入代理');
    const pre = readEntry(parsed, 'dist/preload.js').toString('utf8');
    assert(pre.indexOf(PATCH_MARK) >= 0, '新包内 preload.js 未注入钩子');
    assert(parsed.files.some(f => f.path === 'dist/patchProxy.js'), '新包内缺少 dist/patchProxy.js');
    assert(parsed.files.some(f => f.path === 'dist/regionfix-config.json'), '新包内缺少 dist/regionfix-config.json');
    ok('新包自检通过：unpk ' + unpackedCount + ' 条、端点、注入点、代理模块齐全');
    return parsed;
}

function printState(res, asarPath) {
    const parsed = parseAsar(asarPath);
    const pkg = JSON.parse(readEntry(parsed, 'package.json').toString('utf8'));
    const ls = readEntry(parsed, 'dist/lsDefaults.js').toString('utf8');
    const api = (ls.match(/LS_API_SERVER_URL\s*=\s*['"]([^'"]+)['"]/) || [])[1] || '(未知)';
    const ccpa = (ls.match(/LS_CLOUD_CODE_ENDPOINT\s*=\s*['"]([^'"]+)['"]/) || [])[1] || '(未知)';
    const main = readEntry(parsed, 'dist/main.js').toString('utf8');

    console.log('');
    console.log(paint(C.bold, '=== Antigravity 补丁体检 ==='));
    console.log('resources      : ' + res);
    console.log('app.asar       : ' + human(parsed.size) + '  sha256 ' + parsed.sha256.slice(0, 16) + '…');
    console.log('客户端版本     : ' + (pkg.version || '(未知)'));
    console.log('条目数         : ' + parsed.files.length + '（unpk ' + parsed.files.filter(f => f.unpacked).length + '）');
    console.log('api_server_url : ' + api);
    console.log('cloud_endpoint : ' + ccpa);
    console.log('main.js 注入   : ' + (main.indexOf('require("./patchProxy")') >= 0 ? paint(C.green, '已注入') : paint(C.gray, '未注入')));
    console.log('代理模块       : ' + (parsed.files.some(f => f.path === 'dist/patchProxy.js') ? paint(C.green, '存在') : paint(C.gray, '不存在')));
    let rewriteMode = '(未写入)';
    if (parsed.files.some(f => f.path === 'dist/regionfix-config.json')) {
        try {
            rewriteMode = (JSON.parse(readEntry(parsed, 'dist/regionfix-config.json').toString('utf8')) || {}).rewrite || '(空)';
        } catch (e) { rewriteMode = '(解析失败)'; }
    }
    console.log('改写策略       : ' + rewriteMode + '（环境变量 AGY_REGIONFIX_REWRITE 可覆盖）');

    const bak = asarPath + '.bak';
    if (fs.existsSync(bak)) {
        console.log('备份           : app.asar.bak ' + human(fs.statSync(bak).size) + ' 版本 ' + backupVersion(bak) + '  sha256 ' + sha256File(bak).slice(0, 16) + '…');
    } else {
        console.log('备份           : 无');
    }
    for (const f of fs.readdirSync(res)) {
        if (/^app\.asar\..*\.bak$/.test(f)) console.log('历史备份       : ' + f + '（' + human(fs.statSync(path.join(res, f)).size) + '）');
    }
    const m = loadManifest(res);
    if (m) {
        console.log('清单           : ' + JSON.stringify(m.endpoints || {}, null, 0));
        if (m.patched) console.log('补丁后 asar    : ' + human(m.patched.size) + '  sha256 ' + String(m.patched.sha256 || '').slice(0, 16) + '…');
    }
    const running = findRunning();
    console.log('运行状态       : ' + (running ? paint(C.yellow, running + ' 正在运行') : '未运行'));
    console.log('');
}

// ---------------------------------------------------------------- 回滚

function rollback(res, asarPath) {
    const bak = asarPath + '.bak';
    assert(fs.existsSync(bak), '找不到 app.asar.bak，无法回滚');

    const running = findRunning();
    assert(!running, '检测到 ' + running + ' 正在运行，请完全退出后再回滚');

    const m = loadManifest(res);
    if (m && m.pristine && m.pristine.sha256) {
        const actual = sha256File(bak);
        if (actual !== m.pristine.sha256) {
            warn('备份 sha256 与清单记录不一致：' + actual.slice(0, 16) + '… ≠ ' + String(m.pristine.sha256).slice(0, 16) + '…');
        }
    }

    probeWritable(asarPath);
    info('还原 app.asar ← app.asar.bak …');
    fs.copyFileSync(bak, asarPath);
    const sha = sha256File(asarPath);
    ok('已还原，sha256 ' + sha.slice(0, 16) + '…，' + human(fs.statSync(asarPath).size));

    fs.unlinkSync(bak);
    ok('已删除 app.asar.bak');
    rmrf(path.join(res, 'app-src'));
    rmrf(path.join(res, MANIFEST_DIR));
    warn('dist/patchProxy.js 与 preload 钩子随 asar 一起消失；重启客户端即可恢复原状');
}

// ---------------------------------------------------------------- 主流程

function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) { usage(); return; }
    if (args.devTool) warn('--dev-tool 已无必要：v2 默认纯直通记录，不改上游响应');

    const res = resolveResources(args.resources);
    const asarPath = path.join(res, 'app.asar');

    if (args.verify) { printState(res, asarPath); return; }
    if (args.rollback) { rollback(res, asarPath); return; }

    console.log('');
    console.log(paint(C.bold, '=== AntigravityRegionFix v' + TOOL_VERSION + ' ==='));
    console.log('');

    const running = findRunning();
    if (running) die('检测到 ' + running + ' 正在运行，请完全退出 Antigravity（含托盘图标）后重试');

    probeWritable(asarPath);
    ok('app.asar 可写（客户端确已退出）');

    const manifest = loadManifest(res) || newManifest();
    manifest.tool = 'AntigravityRegionFix';
    manifest.version = TOOL_VERSION;
    const pristine = ensurePristine(asarPath, res, manifest);

    // [做什么] 当前 asar 若不是原始备份，就先还原再打补丁 [为什么] 否则会在旧补丁上叠加：
    //           旧的 unpk 条目可能已经丢失（v1 就把 377 条打成了 0 条），解包源必须是原版
    if (sha256File(asarPath) !== pristine.sha256) {
        warn('当前 app.asar 与备份不一致（可能已打过旧补丁），先还原成原版');
        probeWritable(asarPath);
        fs.copyFileSync(pristine.bakPath, asarPath);
        ok('已还原原版 app.asar：' + human(fs.statSync(asarPath).size) + '，sha256 ' + sha256File(asarPath).slice(0, 16) + '…');
    }

    const before = parseAsar(asarPath);
    const curPkg = JSON.parse(readEntry(before, 'package.json').toString('utf8'));
    ok('基线 app.asar ' + human(before.size) + '，客户端版本 ' + (curPkg.version || '未知') + '，条目 ' + before.files.length + '（unpk ' + before.files.filter(f => f.unpacked).length + '）');

    assert(fs.existsSync(PROXY_SRC), '缺少配套模块 regionfix-proxy.js（应与本脚本同目录）');

    const srcDir = path.join(res, 'app-src');
    const tmpPath = asarPath + '.new';
    let extracted = false;

    try {
        extractAsar(asarPath, srcDir);
        extracted = true;

        patchLsDefaults(srcDir, args.endpoints, manifest);
        patchMain(srcDir);
        writeProxyModule(srcDir, args.rewrite);
        patchPreload(srcDir);

        const plan = unpackPlan(before);
        if (plan.dirPrefix || plan.files.length)
            ok('将保留 unpk：目录 ' + (plan.dirPrefix || '无') + '；根级文件 ' + (plan.files.join(', ') || '无'));
        else warn('原始 asar 没有 unpk 条目');

        packAsar(srcDir, tmpPath, plan);
        mergeUnpacked(tmpPath + '.unpacked', asarPath + '.unpacked');
        const after = verifyPacked(tmpPath, {
            unpackedCount: before.files.filter(f => f.unpacked).length
        });

        probeWritable(asarPath);
        info('原子替换 app.asar …');
        fs.renameSync(tmpPath, asarPath);
        ok('新包已生效：' + human(after.size) + '，sha256 ' + after.sha256.slice(0, 16) + '…');
    } finally {
        if (fs.existsSync(tmpPath)) rmrf(tmpPath);
        if (extracted) rmrf(srcDir);
    }

    const finalParsed = parseAsar(asarPath);
    manifest.patched = { size: finalParsed.size, sha256: finalParsed.sha256, recordedAt: new Date().toISOString() };
    saveManifest(res, manifest);

    console.log('');
    ok('补丁完成，退出码 0');
    console.log('');
    console.log(paint(C.cyan, '下一步：'));
    console.log('  1) 启动 Antigravity 并登录：区域可用时应直接进入工作区，不再停在地区限制页');
    console.log('     若仍被拦截，试 --rewrite=v2 重打补丁');
    console.log('  2) 代理日志：' + path.join(process.env.APPDATA || '%APPDATA%', 'Antigravity', 'logs', 'regionfix-proxy.log'));
    console.log('  3) 体检：node ' + path.basename(__filename) + ' --verify');
    console.log('  4) 还原：node ' + path.basename(__filename) + ' --rollback');
    console.log('');
}

try {
    main();
    process.exit(0);
} catch (e) {
    if (process.env.AGX_DEBUG) console.error(e.stack || e);
    else if (!e || !e.printed) fail(String((e && e.message) || e));
    process.exit(1);
}
