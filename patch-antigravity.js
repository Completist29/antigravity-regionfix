#!/usr/bin/env node
'use strict';
/*
 * AntigravityRegionFix v2.2.0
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
 *   --rewrite=v1|v2|off      改写策略（默认 v1，仅作用于 loadCodeAssist 的 HTTP 200 JSON）：
 *                            v1 = 删掉 ineligibleTiers（实测可越过地区限制页）
 *                            v2 = 再把档位换成不需要自备 GCP 项目的 free-tier
 *                            off = 纯直通只记录，不改上游响应
 *   --verify                 只体检，不改任何文件
 *   --rollback               用 app.asar.bak 还原
 *   --help
 *
 * 与 v1 的差异（逐条对应实测缺陷）：
 *   1. 不再改 dist/languageServer.js —— 端点真正定义在 dist/lsDefaults.js，v1 改错了层且静默成功。
 *   2. 备份绑定版本与 SHA-256 清单：同版本不同构建、损坏备份或丢失清单时拒绝继续或回滚。
 *   3. 打补丁在 .regionfix 隔离暂存区解包/重打包/校验，提交用事务日志保护，失败会恢复原文件。
 *   4. 重打包保留原始 unpk（未打包）标记，并交叉校验条目数，防止 v1 那样 377→0 的静默降级。
 *   5. 注入代码由独立的 regionfix-proxy.js 提供：端口占用只记录不抛异常、流式响应直通、
 *      只改写 loadCodeAssist 一份响应，其余业务 JSON 原样透传（实测：删掉 ineligibleTiers
 *      即可越过地区限制页，客户端随后正常进入工作区）。
 *   6. 已移除 preload 页面钩子，不再修改页面 fetch 或认证/用户字段，严格限制在代理改写范围内。
 *
 * 环境变量（运行期，覆盖 --rewrite 写入的默认值）：
 *   AGY_REGIONFIX_REWRITE=v1|v2|off   改写策略
 *   AGY_REGIONFIX_LOG=<file>          代理日志路径
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const TOOL_VERSION = '2.2.0';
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
  AGY_REGIONFIX_LOG_BODY=1  also log request/rewrite body previews (off by default)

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
  AGY_REGIONFIX_LOG_BODY=1  额外记录请求/改写正文预览（默认关闭）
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

function randomToken() { return crypto.randomBytes(6).toString('hex'); }

function writeTextAtomic(file, text) {
    ensureDir(path.dirname(file));
    const tmp = file + '.tmp-' + process.pid + '-' + randomToken();
    fs.writeFileSync(tmp, text, 'utf8');
    try { fs.renameSync(tmp, file); }
    catch (e) { try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ } throw e; }
}

// [做什么] 解析脚本目录下按 package.json 精确版本安装的 @electron/asar CLI
// [为什么] 运行期 npx -y 会自动获取最新代码，既不可复现也绕过了依赖审查；
//           依赖必须在发布时锁定，由用户执行 npm ci 预先安装
function resolveAsarCli(baseDir = __dirname) {
    const pkgPath = path.join(baseDir, 'package.json');
    assert(fs.existsSync(pkgPath), '缺少 package.json：无法确认固定的 @electron/asar 版本');
    const pinned = (JSON.parse(fs.readFileSync(pkgPath, 'utf8')).dependencies || {})['@electron/asar'];
    assert(pinned && /^\d+\.\d+\.\d+$/.test(pinned), 'package.json 未精确锁定 @electron/asar 版本');
    const libDir = path.join(baseDir, 'node_modules', '@electron', 'asar');
    const libPkg = path.join(libDir, 'package.json');
    if (!fs.existsSync(libPkg)) {
        die('缺少固定依赖 @electron/asar@' + pinned + '：请先在脚本目录执行 npm ci（本脚本不会在运行期联网下载依赖）');
    }
    const installed = JSON.parse(fs.readFileSync(libPkg, 'utf8'));
    assert(installed.version === pinned, '已安装的 @electron/asar ' + installed.version +
        ' 与 package.json 锁定版本 ' + pinned + ' 不一致，请重新执行 npm ci');
    const binField = installed.bin;
    const binRel = typeof binField === 'string' ? binField : (binField && binField.asar);
    assert(binRel, '@electron/asar 缺少 asar 命令行入口');
    const cli = path.resolve(libDir, binRel);
    assert(fs.existsSync(cli), '@electron/asar 命令行入口不存在：' + cli);
    return cli;
}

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

// [做什么] 用 tasklist 判断客户端是否还在跑，并把“查询失败/输出无法识别”与“未运行”区分开
// [为什么] 旧实现把 tasklist 失败当成未运行；若后续接入自动流程会放行危险操作
function queryProcessByName(name) {
    if (process.platform !== 'win32') return 'not-running';
    const r = spawnSync('tasklist.exe', ['/FI', 'IMAGENAME eq ' + name, '/NH'], {
        encoding: 'utf8', windowsHide: true
    });
    if (r.error || r.status !== 0) return 'unknown';
    const text = String(r.stdout || '');
    const safe = name.replace(/\./g, '\\.');
    if (new RegExp('^\\s*' + safe + '\\s+\\d+', 'im').test(text)) return 'running';
    // tasklist 的无匹配提示是本地化文本（中文 Windows 上是 GBK 字节），
    // 不能按 UTF-8 英文提示判断；退出码为 0 且没有任何“镜像名 + PID”行即视为未运行
    return 'not-running';
}

function queryProcessState() {
    if (process.platform !== 'win32') return { state: 'not-running', running: [] };
    const running = [];
    for (const name of ['Antigravity.exe', 'language_server.exe']) {
        const s = queryProcessByName(name);
        if (s === 'unknown') return { state: 'unknown', running: [] };
        if (s === 'running') running.push(name);
    }
    return { state: running.length ? 'running' : 'not-running', running };
}

function assertNotRunning(actionLabel) {
    const ps = queryProcessState();
    if (ps.state === 'unknown') {
        die('无法确认 Antigravity/language_server 的运行状态（tasklist 查询失败或输出无法识别）；请先手动确认并完全退出后再' + (actionLabel || '继续'));
    }
    if (ps.state === 'running') {
        die('检测到 ' + ps.running.join('、') + ' 正在运行，请完全退出 Antigravity（含托盘图标）后重试');
    }
    return ps;
}

// [做什么] 非破坏式地探测目录可写与目标文件可打开 [为什么] 旧实现先把 app.asar 改名再改回，
//           异常退出时会留下占位名或误删恢复材料
function probeWritable(file) {
    const dir = path.dirname(file);
    const probe = path.join(dir, '.regionfix-write-probe-' + process.pid + '-' + randomToken());
    let fd = null;
    try {
        fd = fs.openSync(probe, 'wx');
        fs.writeFileSync(fd, 'probe');
    } catch (e) {
        if (fd !== null) { try { fs.closeSync(fd); } catch (_) { /* ignore */ } }
        try { fs.unlinkSync(probe); } catch (_) { /* ignore */ }
        die('目录不可写（' + (e.code || e.message) + '）：' + dir);
    }
    try { fs.closeSync(fd); } catch (_) { /* ignore */ }
    try { fs.unlinkSync(probe); } catch (_) { /* ignore */ }
    try {
        const f = fs.openSync(file, 'r+');
        fs.closeSync(f);
    } catch (e) {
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
    writeTextAtomic(manifestPath(res), JSON.stringify(manifest, null, 2));
}

function newManifest() {
    return { tool: 'AntigravityRegionFix', version: TOOL_VERSION, createdAt: new Date().toISOString() };
}

// ---------------------------------------------------------------- 备份

function normalizeSha(v) { return String(v || '').toUpperCase(); }

function asarIdentity(asarPath) {
    const parsed = parseAsar(asarPath);
    const pkg = JSON.parse(readEntry(parsed, 'package.json').toString('utf8'));
    return { version: pkg.version || 'unknown', size: parsed.size, sha256: parsed.sha256 };
}

function backupVersion(bakPath) {
    try { return asarIdentity(bakPath).version; } catch (e) { return 'unknown'; }
}

function archiveOldBackup(res, bakPath, identity) {
    const safeVer = String(identity.version || 'unknown').replace(/[^0-9A-Za-z._-]/g, '_');
    let target = path.join(res, 'app.asar.' + safeVer + '.' + identity.sha256.slice(0, 12) + '.bak');
    let n = 2;
    while (fs.existsSync(target)) {
        target = path.join(res, 'app.asar.' + safeVer + '.' + identity.sha256.slice(0, 12) + '.' + n + '.bak');
        n++;
    }
    fs.renameSync(bakPath, target);
    return target;
}

// [做什么] 保证 app.asar.bak 一定是“本版本的原版”，且与清单记录一致
// [为什么] 相同版本号不代表相同构建；未验证备份前不得还原或覆盖，否则可能
//           把新版 EXE 配旧版 ASAR，或把已损坏的备份当成原版
function ensurePristine(asarPath, res, manifest) {
    const bakPath = asarPath + '.bak';
    const current = asarIdentity(asarPath);
    const recordedPristine = manifest && manifest.pristine ? manifest.pristine : null;
    const recordedPatched = manifest && manifest.patched ? manifest.patched : null;
    const currentMatchesPristine = !!recordedPristine && normalizeSha(recordedPristine.sha256) === current.sha256;
    const currentMatchesPatched = !!recordedPatched && normalizeSha(recordedPatched.sha256) === current.sha256;

    if (fs.existsSync(bakPath)) {
        let bak;
        try { bak = asarIdentity(bakPath); }
        catch (e) { die('原版备份损坏或不是有效 asar：' + bakPath + '（' + e.message + '）'); }

        if (bak.version !== current.version) {
            if (currentMatchesPatched) {
                die('备份版本 ' + bak.version + ' 与当前已打补丁版本 ' + current.version + ' 不一致，无法安全继续');
            }
            const moved = archiveOldBackup(res, bakPath, bak);
            warn('发现旧版本备份（' + bak.version + '），已另存为 ' + path.basename(moved) + '，不覆盖当前版本 ' + current.version);
        } else {
            if (!recordedPristine || normalizeSha(recordedPristine.sha256) !== bak.sha256) {
                die('既有备份与清单记录不符（或清单缺失），无法确认它是本版本原版；已停止。备份：' + bakPath);
            }
            if (recordedPristine.version && recordedPristine.version !== bak.version) {
                die('清单记录的原版版本与备份不一致：' + recordedPristine.version + ' ≠ ' + bak.version);
            }
            if (!currentMatchesPristine && !currentMatchesPatched) {
                die('当前 app.asar 既不是记录的原版备份，也不是记录的上次补丁产物（同版本不同构建或已被修改）；为避免跨构建恢复已停止');
            }
            ok('复用既有备份 app.asar.bak（版本 ' + bak.version + '）');
            return { bakPath, version: bak.version, sha256: bak.sha256, currentIsPristine: currentMatchesPristine };
        }
    } else {
        if (currentMatchesPatched) {
            die('找不到原版备份 app.asar.bak，而当前 app.asar 看起来是已打补丁产物；已停止，请先恢复官方安装');
        }
        if (recordedPristine && normalizeSha(recordedPristine.sha256) !== current.sha256) {
            die('找不到原版备份，且当前 app.asar 与清单记录的原版哈希不一致；已停止');
        }
    }

    info('创建原版备份 app.asar.bak …');
    const tmp = bakPath + '.tmp-' + process.pid + '-' + randomToken();
    try {
        fs.copyFileSync(asarPath, tmp);
        const tmpIdentity = asarIdentity(tmp);
        if (tmpIdentity.sha256 !== current.sha256 || tmpIdentity.version !== current.version) {
            die('新备份校验失败（原文件在复制期间变化或不是有效 asar）');
        }
        fs.renameSync(tmp, bakPath);
    } catch (e) {
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
        throw e;
    }
    const bak = asarIdentity(bakPath);
    manifest.pristine = {
        file: 'app.asar.bak', version: bak.version, size: bak.size,
        sha256: bak.sha256, recordedAt: new Date().toISOString()
    };
    delete manifest.patched;
    try {
        saveManifest(res, manifest);
    } catch (e) {
        try { fs.unlinkSync(bakPath); } catch (_) { /* ignore */ }
        die('无法写入清单，已撤销新备份：' + e.message);
    }
    ok('备份完成：' + human(bak.size) + '，sha256 ' + bak.sha256.slice(0, 16) + '…');
    return { bakPath, version: bak.version, sha256: bak.sha256, currentIsPristine: true };
}

// ---------------------------------------------------------------- 解包 / 重打包

function extractAsar(asarPath, destDir) {
    if (fs.existsSync(destDir)) {
        info('清理上次残留的 app-src …');
        rmrf(destDir);
    }
    const cli = resolveAsarCli();
    info('解包 app.asar → app-src（固定依赖 @electron/asar）…');
    const r = spawnSync(process.execPath, [cli, 'extract', asarPath, destDir], { stdio: 'inherit', windowsHide: true });
    if (r.error) die('解包失败：' + r.error.message);
    if (r.status !== 0) die('解包失败：@electron/asar 退出码 ' + r.status);
    assert(fs.existsSync(path.join(destDir, 'dist', 'main.js')), '解包结果缺少 dist/main.js，结构与预期不符');
    ok('解包完成');
}

function packAsar(srcDir, outPath, plan) {
    if (fs.existsSync(outPath)) rmrf(outPath);
    if (fs.existsSync(outPath + '.unpacked')) rmrf(outPath + '.unpacked');
    const cli = resolveAsarCli();
    const cliArgs = [cli, 'pack', srcDir, outPath];
    if (plan.dirPrefix) cliArgs.push('--unpack-dir', plan.dirPrefix);
    // 单个零散文件直接给字面量；多个才用花括号 glob（实测 {icon.ico} 这种单元素花括号匹配不到）
    if (plan.files.length === 1) cliArgs.push('--unpack', plan.files[0]);
    else if (plan.files.length > 1) cliArgs.push('--unpack', '{' + plan.files.join(',') + '}');
    info('重打包 → ' + path.basename(outPath) + '（unpk 目录：' + (plan.dirPrefix || '无') +
        '；unpk 文件：' + (plan.files.join(', ') || '无') + '）…');
    const r = spawnSync(process.execPath, cliArgs, { stdio: 'inherit', windowsHide: true });
    if (r.error) die('重打包失败：' + r.error.message);
    if (r.status !== 0) die('重打包失败：@electron/asar 退出码 ' + r.status);
    assert(fs.existsSync(outPath), '@electron/asar pack 未产出文件');
}

function listUnpackedTree(root) {
    const out = new Map();
    if (!fs.existsSync(root)) return out;
    (function walk(dir, prefix) {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            const abs = path.join(dir, ent.name);
            const rel = prefix ? prefix + '/' + ent.name : ent.name;
            if (ent.isDirectory()) walk(abs, rel);
            else if (ent.isFile()) {
                const buf = fs.readFileSync(abs);
                out.set(rel, {
                    size: buf.length,
                    sha256: crypto.createHash('sha256').update(buf).digest('hex').toUpperCase()
                });
            }
        }
    })(root, '');
    return out;
}

// [做什么] 校验暂存 unpacked 与现有 unpacked 完全一致 [为什么] 脚本只修改打包文件；
//           不能先合并到正式目录再校验，否则失败会留下半套资源
function verifyUnpackedUnchanged(stagedUnpacked, originalUnpacked) {
    const staged = listUnpackedTree(stagedUnpacked);
    const original = listUnpackedTree(originalUnpacked);
    if (staged.size !== original.size) {
        die('暂存 unpacked 文件数 ' + staged.size + ' ≠ 现有 ' + original.size + '；脚本无意修改未打包文件，已停止');
    }
    for (const [rel, meta] of original) {
        const s = staged.get(rel);
        if (!s || s.size !== meta.size || s.sha256 !== meta.sha256) {
            die('暂存 unpacked 与现有文件不一致：' + rel + '；脚本无意修改未打包文件，已停止');
        }
    }
    ok('unpacked 校验通过：' + original.size + ' 个文件与现有安装完全一致（未改动）');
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

function writeProxyModule(srcDir, rewriteMode, endpoints) {
    assert(fs.existsSync(PROXY_SRC), '缺少配套模块 regionfix-proxy.js（应与本脚本同目录）：' + PROXY_SRC);
    const dest = path.join(srcDir, 'dist', 'patchProxy.js');
    fs.copyFileSync(PROXY_SRC, dest);
    const text = fs.readFileSync(dest, 'utf8');
    assert(text.includes('127.0.0.1') || text.includes('.listen('), 'patchProxy.js 内容异常');
    ok('dist/patchProxy.js 已写入（' + human(fs.statSync(dest).size) + '）');

    // [做什么] 把改写策略写进包内配置 [为什么] 用户双击启动客户端时带不了环境变量，
    //           模式必须落成文件才能持久生效；环境变量仍可覆盖它
    const cfgPath = path.join(srcDir, 'dist', 'regionfix-config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ rewrite: rewriteMode, endpoints, tool: PATCH_MARK, at: new Date().toISOString() }, null, 2), 'utf8');
    ok('dist/regionfix-config.json 已写入（rewrite=' + rewriteMode + '，endpoints=' + endpoints + '）');
}

// preload 页面钩子已移除：它改写超出 loadCodeAssist 范围的认证/用户字段，
// 与 README 声明的修改范围不一致；本补丁只保留代理改写。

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
    assert(parsed.files.some(f => f.path === 'dist/patchProxy.js'), '新包内缺少 dist/patchProxy.js');
    assert(parsed.files.some(f => f.path === 'dist/regionfix-config.json'), '新包内缺少 dist/regionfix-config.json');
    ok('新包自检通过：unpk ' + unpackedCount + ' 条、端点、注入点、代理模块齐全（未注入 preload 钩子）');
    return parsed;
}

function printState(res, asarPath) {
    const parsed = parseAsar(asarPath);
    const pkg = JSON.parse(readEntry(parsed, 'package.json').toString('utf8'));
    const ls = readEntry(parsed, 'dist/lsDefaults.js').toString('utf8');
    const api = (ls.match(/LS_API_SERVER_URL\s*=\s*['"]([^'"]+)['"]/) || [])[1] || '(未知)';
    const ccpa = (ls.match(/LS_CLOUD_CODE_ENDPOINT\s*=\s*['"]([^'"]+)['"]/) || [])[1] || '(未知)';
    const main = readEntry(parsed, 'dist/main.js').toString('utf8');
    const hasInjection = main.indexOf('require("./patchProxy")') >= 0;
    const hasProxy = parsed.files.some(f => f.path === 'dist/patchProxy.js');
    const originalApi = 'https://generativelanguage.googleapis.com';
    const originalCcpa = 'https://daily-cloudcode-pa.googleapis.com';
    let healthy = true;

    console.log('');
    console.log(paint(C.bold, '=== Antigravity 补丁体检 ==='));
    console.log('resources      : ' + res);
    console.log('app.asar       : ' + human(parsed.size) + '  sha256 ' + parsed.sha256.slice(0, 16) + '…');
    console.log('客户端版本     : ' + (pkg.version || '(未知)'));
    console.log('条目数         : ' + parsed.files.length + '（unpk ' + parsed.files.filter(f => f.unpacked).length + '）');
    console.log('api_server_url : ' + api);
    console.log('cloud_endpoint : ' + ccpa);
    console.log('main.js 注入   : ' + (hasInjection ? paint(C.green, '已注入') : paint(C.gray, '未注入')));
    console.log('代理模块       : ' + (hasProxy ? paint(C.green, '存在') : paint(C.gray, '不存在')));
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
    let state = '未知（与清单不匹配）';
    if (m && m.pristine && normalizeSha(m.pristine.sha256) === parsed.sha256) {
        state = '原版（未打补丁）';
    } else if (m && m.patched && normalizeSha(m.patched.sha256) === parsed.sha256) {
        state = '已打补丁';
    } else if (!m && !hasInjection && !hasProxy && api === originalApi && ccpa === originalCcpa) {
        state = '原版（未打补丁）';
    } else if (!m && hasInjection && hasProxy) {
        state = '已打补丁（缺少清单，建议重新打补丁）';
        healthy = false;
    } else {
        healthy = false;
    }
    console.log('补丁状态       : ' + state);
    if (fs.existsSync(txnJournalPath(res))) {
        console.log(paint(C.yellow, '未完成事务     : 存在事务记录，运行 patch/rollback 会自动恢复'));
        healthy = false;
    }
    const ps = queryProcessState();
    const runningText = ps.state === 'unknown'
        ? paint(C.red, '未知（tasklist 查询失败或输出无法识别）')
        : (ps.state === 'running' ? paint(C.yellow, ps.running.join('、') + ' 正在运行') : '未运行');
    console.log('运行状态       : ' + runningText);
    if (ps.state === 'unknown') healthy = false;
    if (!healthy) console.log(paint(C.red, '体检结论       : 异常（状态不完整或无法确认）'));
    else console.log(paint(C.green, '体检结论       : 通过'));
    console.log('');
    return healthy ? 0 : 2;
}

// ---------------------------------------------------------------- 事务

function txnJournalPath(res) { return path.join(res, MANIFEST_DIR, 'txn.json'); }

function resolveUnderRes(res, rel) {
    const root = path.resolve(res);
    const abs = path.resolve(root, rel);
    if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error('事务路径越界：' + rel);
    return abs;
}

function readJournal(res) {
    const p = txnJournalPath(res);
    if (!fs.existsSync(p)) return null;
    let j;
    try { j = JSON.parse(fs.readFileSync(p, 'utf8')); }
    catch (e) { die('事务记录损坏，无法判断上次操作状态：' + p); }
    if (!j || j.tool !== 'AntigravityRegionFix') die('事务记录格式不认识：' + p);
    return j;
}

function writeJournal(res, journal) {
    writeTextAtomic(txnJournalPath(res), JSON.stringify(journal, null, 2));
}

function cleanupTxnDir(res, journal) {
    if (journal && journal.txDir) {
        try { rmrf(resolveUnderRes(res, journal.txDir)); } catch (e) { /* ignore */ }
    }
    try { fs.unlinkSync(txnJournalPath(res)); } catch (e) { /* ignore */ }
}

function removeManifestDirIfEmpty(res) {
    const dir = path.join(res, MANIFEST_DIR);
    try {
        if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
    } catch (e) { /* ignore */ }
}

// [做什么] 恢复未完成事务或清理已提交事务的遗留材料
// [为什么] 断电/异常退出时不能留下“新 asar + 旧清单”或半套恢复文件
function recoverTransaction(res, asarPath) {
    const journal = readJournal(res);
    if (!journal) return false;
    if (resolveUnderRes(res, journal.target || 'app.asar') !== asarPath) {
        die('事务记录指向的 app.asar 与当前目标不一致，已停止');
    }
    const oldAsar = journal.oldAsar ? resolveUnderRes(res, journal.oldAsar) : null;
    const manifestBefore = journal.manifestBefore ? resolveUnderRes(res, journal.manifestBefore) : null;
    const manifestAbs = manifestPath(res);

    if (journal.phase === 'committed') {
        info('发现已提交但未清理的补丁事务，正在清理 …');
        if (journal.deleteBackup) {
            try {
                const b = resolveUnderRes(res, journal.deleteBackup);
                if (fs.existsSync(b)) fs.unlinkSync(b);
            } catch (e) { /* ignore */ }
        }
        if (journal.deleteManifest) {
            try { if (fs.existsSync(manifestAbs)) fs.unlinkSync(manifestAbs); } catch (e) { /* ignore */ }
        }
        cleanupTxnDir(res, journal);
        removeManifestDirIfEmpty(res);
        ok('已清理已完成事务的恢复材料');
        return true;
    }

    info('发现未完成的补丁事务，正在恢复原 app.asar …');
    if (oldAsar && fs.existsSync(oldAsar)) {
        if (fs.existsSync(asarPath)) {
            try { fs.unlinkSync(asarPath); }
            catch (e) { die('无法移除未完成的新 app.asar：' + e.message); }
        }
        fs.renameSync(oldAsar, asarPath);
    }
    if (manifestBefore && fs.existsSync(manifestBefore)) {
        ensureDir(path.dirname(manifestAbs));
        fs.copyFileSync(manifestBefore, manifestAbs);
    } else if (journal.hadManifest === false) {
        try { if (fs.existsSync(manifestAbs)) fs.unlinkSync(manifestAbs); } catch (e) { /* ignore */ }
    }
    cleanupTxnDir(res, journal);
    removeManifestDirIfEmpty(res);
    ok('已从上次未完成事务恢复原 app.asar');
    return true;
}

// [做什么] 用事务记录替换 app.asar [为什么] 暂存校验、旧文件保留、清单更新与
//           恢复记录必须成组完成；任何异常都不能只改一半
function installAsarTransaction(res, asarPath, stagedAsar, options = {}) {
    const after = asarIdentity(stagedAsar);
    if (options.expectedSha && normalizeSha(options.expectedSha) !== after.sha256) {
        die('暂存 asar 哈希与预期不一致，拒绝提交');
    }
    const before = asarIdentity(asarPath);
    if (options.expectedBeforeSha && normalizeSha(options.expectedBeforeSha) !== before.sha256) {
        die('提交前当前 app.asar 已变化，拒绝提交');
    }

    const txid = Date.now() + '-' + randomToken();
    const txDirRel = path.join(MANIFEST_DIR, 'txn-' + txid);
    const txDirAbs = resolveUnderRes(res, txDirRel);
    ensureDir(txDirAbs);
    const oldAsarRel = path.join(txDirRel, 'app.asar.old');
    const oldAsarAbs = resolveUnderRes(res, oldAsarRel);
    const manifestAbs = manifestPath(res);
    const hadManifest = fs.existsSync(manifestAbs);
    const manifestBeforeRel = hadManifest ? path.join(txDirRel, 'manifest.before.json') : null;
    if (hadManifest) fs.copyFileSync(manifestAbs, resolveUnderRes(res, manifestBeforeRel));

    const journal = {
        tool: 'AntigravityRegionFix', version: TOOL_VERSION, txid,
        phase: 'prepared', target: 'app.asar', txDir: txDirRel,
        oldAsar: oldAsarRel, manifestBefore: manifestBeforeRel,
        hadManifest, beforeSha256: before.sha256, afterSha256: after.sha256,
        startedAt: new Date().toISOString(),
        deleteBackup: options.deleteBackup || null,
        deleteManifest: !!options.deleteManifest
    };
    writeJournal(res, journal);
    let oldMoved = false;
    let newInstalled = false;
    try {
        fs.renameSync(asarPath, oldAsarAbs);
        oldMoved = true;
        journal.phase = 'old-moved';
        writeJournal(res, journal);

        fs.renameSync(stagedAsar, asarPath);
        newInstalled = true;
        journal.phase = 'new-installed';
        writeJournal(res, journal);

        const actual = asarIdentity(asarPath);
        if (actual.sha256 !== after.sha256) {
            die('新 app.asar 落地哈希与预期不一致：' + actual.sha256.slice(0, 16) + ' ≠ ' + after.sha256.slice(0, 16));
        }
        if (options.onInstalled) options.onInstalled(actual);

        journal.phase = 'committed';
        writeJournal(res, journal);
        if (fs.existsSync(oldAsarAbs)) fs.unlinkSync(oldAsarAbs);
        if (options.deleteBackup) {
            const b = resolveUnderRes(res, options.deleteBackup);
            if (fs.existsSync(b)) fs.unlinkSync(b);
        }
        if (options.deleteManifest && fs.existsSync(manifestAbs)) fs.unlinkSync(manifestAbs);
        rmrf(txDirAbs);
        fs.unlinkSync(txnJournalPath(res));
        removeManifestDirIfEmpty(res);
    } catch (e) {
        if (journal.phase === 'committed') {
            warn('事务已提交，但清理恢复材料失败：' + e.message + '；下次运行会自动清理');
            return after;
        }
        try {
            if (newInstalled && fs.existsSync(asarPath)) fs.unlinkSync(asarPath);
            if (oldMoved && fs.existsSync(oldAsarAbs)) fs.renameSync(oldAsarAbs, asarPath);
            if (manifestBeforeRel) {
                const mb = resolveUnderRes(res, manifestBeforeRel);
                if (fs.existsSync(mb)) {
                    ensureDir(path.dirname(manifestAbs));
                    fs.copyFileSync(mb, manifestAbs);
                }
            } else if (!hadManifest) {
                try { if (fs.existsSync(manifestAbs)) fs.unlinkSync(manifestAbs); } catch (_) { /* ignore */ }
            }
            rmrf(txDirAbs);
            try { fs.unlinkSync(txnJournalPath(res)); } catch (_) { /* ignore */ }
        } catch (re) {
            // 本地恢复失败时保留事务记录，下次运行 recoverTransaction 再恢复
        }
        throw e;
    }
    return after;
}

// ---------------------------------------------------------------- 回滚

function rollback(res, asarPath) {
    const bak = asarPath + '.bak';
    assert(fs.existsSync(bak), '找不到 app.asar.bak，无法回滚');
    assertNotRunning('回滚');

    const manifest = loadManifest(res);
    let bakId;
    try { bakId = asarIdentity(bak); }
    catch (e) { die('原版备份损坏或不是有效 asar：' + bak + '（' + e.message + '）'); }
    if (!manifest || !manifest.pristine || normalizeSha(manifest.pristine.sha256) !== bakId.sha256) {
        die('回滚已停止：备份与清单记录不一致（或清单缺失），无法确认它是本版本原版');
    }
    if (manifest.pristine.version && manifest.pristine.version !== bakId.version) {
        die('回滚已停止：清单记录的原版版本与备份不一致');
    }

    let currentId;
    try { currentId = asarIdentity(asarPath); }
    catch (e) { die('当前 app.asar 不是有效 asar，无法判断是否可回滚：' + e.message); }
    const currentIsPristine = currentId.sha256 === bakId.sha256;
    const currentIsPatched = !!manifest.patched && normalizeSha(manifest.patched.sha256) === currentId.sha256;
    if (!currentIsPristine && !currentIsPatched) {
        die('回滚已停止：当前 app.asar 既不是原版备份，也不是记录的补丁产物（可能客户端已升级或被第三方修改）');
    }
    if (currentIsPristine) {
        ok('当前 app.asar 已是原版，无需还原');
        return;
    }

    probeWritable(asarPath);
    const stageDir = path.join(res, MANIFEST_DIR, 'rollback-' + Date.now() + '-' + randomToken());
    ensureDir(stageDir);
    const staged = path.join(stageDir, 'app.asar');
    try {
        fs.copyFileSync(bak, staged);
        const stagedId = asarIdentity(staged);
        if (stagedId.sha256 !== bakId.sha256) die('回滚暂存文件校验失败');

        installAsarTransaction(res, asarPath, staged, {
            expectedBeforeSha: currentId.sha256,
            expectedSha: bakId.sha256,
            deleteBackup: 'app.asar.bak',
            deleteManifest: true
        });
        ok('已还原 app.asar，sha256 ' + bakId.sha256.slice(0, 16) + '…，' + human(bakId.size));
        ok('已删除 app.asar.bak 与补丁清单');
        rmrf(path.join(res, 'app-src'));
        warn('dist/patchProxy.js 随 asar 一起消失；重启客户端即可恢复原状');
    } finally {
        rmrf(stageDir);
    }
    removeManifestDirIfEmpty(res);
}

// ---------------------------------------------------------------- 主流程

function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) { usage(); return; }
    if (args.devTool) warn('--dev-tool 已无必要：默认只改写 loadCodeAssist；纯直通取证请用 --rewrite=off');

    const res = resolveResources(args.resources);
    const asarPath = path.join(res, 'app.asar');

    if (args.verify) { process.exitCode = printState(res, asarPath); return; }
    assertNotRunning(args.rollback ? '回滚' : '打补丁');
    recoverTransaction(res, asarPath);
    if (args.rollback) { rollback(res, asarPath); return; }

    // [做什么] 在触碰安装目录前确认打包依赖已按锁定版本就绪
    // [为什么] 缺依赖应在改动任何文件（备份/清单）之前失败
    resolveAsarCli();

    console.log('');
    console.log(paint(C.bold, '=== AntigravityRegionFix v' + TOOL_VERSION + ' ==='));
    console.log('');

    probeWritable(asarPath);
    ok('app.asar 可写（客户端确已退出）');

    const manifest = loadManifest(res) || newManifest();
    manifest.tool = 'AntigravityRegionFix';
    manifest.version = TOOL_VERSION;
    const pristine = ensurePristine(asarPath, res, manifest);

    const current = asarIdentity(asarPath);
    const currentIsPristine = current.sha256 === pristine.sha256;
    const currentIsPatched = !!manifest.patched && normalizeSha(manifest.patched.sha256) === current.sha256;
    if (!currentIsPristine && !currentIsPatched) {
        die('当前 app.asar 既不是原版备份也不是记录的补丁产物（可能客户端已升级或被修改）；已停止');
    }

    // [做什么] 始终从原版（当前原版或备份）在隔离暂存区重建新包 [为什么] 当前 app.asar
    //           可能是上一版补丁产物；正式目录在提交前必须完全不动
    const sourceAsar = currentIsPristine ? asarPath : pristine.bakPath;
    const before = parseAsar(sourceAsar);
    const curPkg = JSON.parse(readEntry(before, 'package.json').toString('utf8'));
    ok('基线 app.asar ' + human(before.size) + '，客户端版本 ' + (curPkg.version || '未知') + '，条目 ' + before.files.length + '（unpk ' + before.files.filter(f => f.unpacked).length + '）');

    assert(fs.existsSync(PROXY_SRC), '缺少配套模块 regionfix-proxy.js（应与本脚本同目录）');

    const stageRoot = path.join(res, MANIFEST_DIR, 'stage-' + Date.now() + '-' + randomToken());
    const inputDir = path.join(stageRoot, 'input');
    const inputAsar = path.join(inputDir, 'app.asar');
    const srcDir = path.join(stageRoot, 'app-src');
    const stagedAsar = path.join(stageRoot, 'out', 'app.asar');
    const realUnpacked = asarPath + '.unpacked';

    try {
        ensureDir(inputDir);
        ensureDir(path.dirname(stagedAsar));
        fs.copyFileSync(sourceAsar, inputAsar);
        if (fs.existsSync(realUnpacked)) copyDir(realUnpacked, inputAsar + '.unpacked');
        extractAsar(inputAsar, srcDir);

        patchLsDefaults(srcDir, args.endpoints, manifest);
        patchMain(srcDir);
        writeProxyModule(srcDir, args.rewrite, args.endpoints);

        const plan = unpackPlan(before);
        if (plan.dirPrefix || plan.files.length)
            ok('将保留 unpk：目录 ' + (plan.dirPrefix || '无') + '；根级文件 ' + (plan.files.join(', ') || '无'));
        else warn('原始 asar 没有 unpk 条目');

        packAsar(srcDir, stagedAsar, plan);
        const after = verifyPacked(stagedAsar, {
            unpackedCount: before.files.filter(f => f.unpacked).length
        });
        verifyUnpackedUnchanged(stagedAsar + '.unpacked', realUnpacked);

        assertNotRunning('提交补丁');
        if (sha256File(asarPath) !== current.sha256) die('提交前当前 app.asar 已变化，拒绝提交');
        if (sha256File(pristine.bakPath) !== pristine.sha256) die('提交前原版备份发生变化，拒绝提交');

        installAsarTransaction(res, asarPath, stagedAsar, {
            expectedBeforeSha: current.sha256,
            expectedSha: after.sha256,
            onInstalled: (actual) => {
                manifest.patched = { size: actual.size, sha256: actual.sha256, recordedAt: new Date().toISOString() };
                saveManifest(res, manifest);
            }
        });
        ok('新包已生效：' + human(after.size) + '，sha256 ' + after.sha256.slice(0, 16) + '…');
    } finally {
        rmrf(stageRoot);
    }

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

if (require.main === module) {
    try {
        main();
        process.exit(0);
    } catch (e) {
        if (process.env.AGX_DEBUG) console.error(e.stack || e);
        else if (!e || !e.printed) fail(String((e && e.message) || e));
        process.exit(1);
    }
}

module.exports = {
    parseArgs, resolveResources, queryProcessState, assertNotRunning, probeWritable,
    parseAsar, sha256File, asarIdentity, ensurePristine, recoverTransaction,
    installAsarTransaction, rollback, main, loadManifest, manifestPath, txnJournalPath,
    verifyUnpackedUnchanged, resolveAsarCli
};
