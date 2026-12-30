/**
 * ExIP 策略组批量检测 + 自动选择最优节点
 * Fast（默认）：每节点最多 2 个请求（home.php + exhentai.org），快速筛选并自动切换
 * Deep（可选）：复用 Fast 请求，每节点额外最多 3 个请求（home.php + exhentai.org + 27KB WebP 图片），综合评分
 */

const MODE = "fast"; // "fast"（默认）或 "deep"
const POLICY_GROUP = "E-hentai";
const TARGET_URL = "https://e-hentai.org/";
const HOME_URL = "https://e-hentai.org/home.php";
const EXHENTAI_URL = "https://exhentai.org/";
const IMAGE_URL = "https://ehgt.org/w/02/911/15383-nf4stpel.webp";
const TIMEOUT = 10000;
const EXHENTAI_TIMEOUT = 8000;
const IMAGE_TIMEOUT = 10000;
const CONCURRENCY = 4;
const DELAY_BETWEEN = 250;
const USER_AGENT = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

// 登录 e-hentai.org 后的 Cookie，用于请求 home.php 的「Image Limits」图片配额提示。
// 留空则退化为只请求首页做封禁检测。
const COOKIE = "ipb_member_id=6809411; ipb_pass_hash=0fcb3489141b4e69ac1577781215c77d; sk=ksgistb7x8jcxiikioi3s5fsj8jy";

// IP 受限/未知节点在排序时按「延迟 + 该值」折算：
// 调大更偏向 IP 正常，调小更偏向低延迟（1500 = 为了 IP 正常最多多忍 1.5 秒）
const RESTRICTED_PENALTY_MS = 1500;
// ExHentai 请求失败/超时/重定向时的显式惩罚
const EXHENTAI_FAIL_PENALTY_MS = 3000;

const BAN_REGEX = /temporarily banned due to an excessive request rate/i;
const EXPIRE_REGEX = /ban expires in\s+(.+)/i;
const QUOTA_RESTRICTED_REGEX = /your IP is currently restricted to lower-resolution images/i;
const QUOTA_IP_NORMAL_REGEX = /No restrictions are currently in effect/i;
const QUOTA_ACCOUNT_REGEX = /You are currently at\s*(?:<strong>)?([\d,]+)(?:<\/strong>)?\s*towards your account limit of\s*(?:<strong>)?([\d,]+)(?:<\/strong>)?/i;
const LOGIN_REQUIRED_REGEX = /requires you to log on|ipb_login_form/i;

const SCRIPT_START = Date.now();
let nodes = [];
let total = 0;
let finished = 0;
let index = 0;

// 收集「未发现封禁」的节点
const availableNodes = [];
// 记录每个节点的图片配额检测结果 { state, text }
const quotaStatus = {};
// 记录每个节点 home.php（或回退首页）的请求耗时与响应大小
const requestLatency = {};
const responseBytes = {};
const nodeIndex = {};
const abnormalNodes = [];
const notes = [];
let cookieInvalid = false;

// ExHentai 检测结果
const exResults = {};
let exTotal = 0;
let exIndex = 0;
let exFinished = 0;
let exOkCount = 0;
let exEmptyCount = 0;
let exFailCount = 0;

// Deep 性能测试结果
const deepResults = {};
let deepTotal = 0;
let deepIndex = 0;
let deepFinished = 0;

console.log("========== ExIP 策略组检测开始 ==========");
console.log("模式: " + (MODE === "deep" ? "Deep" : "Fast") + "  |  并发数: " + CONCURRENCY + "  |  超时: " + TIMEOUT + "ms");
console.log("TTFB: 不支持（Loon API 仅提供请求总耗时）");
if (MODE === "deep") {
    console.log("评分: 网页 70%（耗时 60% + HTML 速度 30% + 稳定性 10%）+ 图片 30%（单次 27KB WebP，仅作参考）");
}
console.log("");

$config.getSubPolicies(POLICY_GROUP, function (text) {
    try {
        const policies = text ? JSON.parse(text) : [];
        nodes = policies.filter(item => item && item.type === "node" && item.name);
    } catch (e) {
        console.log("[错误] 解析策略组失败: " + e);
        finishScript();
        return;
    }
    total = nodes.length;
    if (total === 0) {
        console.log("[错误] 策略组「" + POLICY_GROUP + "」中没有找到节点");
        finishScript();
        return;
    }
    console.log("共 " + total + " 个节点，开始" + (COOKIE ? "封禁 + 图片配额" : "封禁") + "检测...\n");
    for (let i = 0; i < CONCURRENCY; i++) {
        startNodeTest();
    }
});

/* ==================== 第一阶段：封禁 + 图片配额 + 耗时检测 ==================== */
function startNodeTest() {
    if (index >= total) return;
    const nodeName = nodes[index].name;
    index++;
    nodeIndex[nodeName] = index;
    if (COOKIE) {
        testNodeCombined(nodeName);
    } else {
        testNodeBanOnly(nodeName, null, null);
    }
}

// 有 Cookie：一次请求 home.php，同时判断封禁、图片配额和响应耗时
function testNodeCombined(nodeName) {
    const start = Date.now();
    $httpClient.get({
        url: HOME_URL,
        node: nodeName,
        timeout: TIMEOUT,
        "auto-redirect": false,
        "auto-cookie": false,
        headers: {
            "User-Agent": USER_AGENT,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
            "Cookie": COOKIE
        }
    }, function (error, response, data) {
        if (error) {
            finishNode(nodeName, "请求失败", "未知", null, -1, 0);
            return;
        }
        const elapsed = Date.now() - start;
        const body = (data || "").toString();
        const statusCode = response && response.status ? response.status : 0;
        if (BAN_REGEX.test(body)) {
            finishNode(nodeName, "IP临时封禁", parseBanRemain(body), null, elapsed, body.length);
            return;
        }
        if (LOGIN_REQUIRED_REGEX.test(body) || statusCode === 302) {
            // Cookie 失效：退回首页只做封禁检测
            cookieInvalid = true;
            testNodeBanOnly(nodeName, "login", "Cookie 无效或未登录");
            return;
        }
        if (statusCode >= 300 && statusCode < 400) {
            testNodeBanOnly(nodeName, "unknown", describeHttp(statusCode));
            return;
        }
        if (QUOTA_RESTRICTED_REGEX.test(body)) {
            finishNode(nodeName, "未发现封禁", "无", { state: "restricted", text: "IP 受限" }, elapsed, body.length);
            return;
        }
        if (QUOTA_IP_NORMAL_REGEX.test(body)) {
            finishNode(nodeName, "未发现封禁", "无", { state: "normal", text: "IP 正常" }, elapsed, body.length);
            return;
        }
        const accountMatch = body.match(QUOTA_ACCOUNT_REGEX);
        if (accountMatch) {
            const used = parseInt(accountMatch[1].replace(/,/g, ""), 10);
            const limit = parseInt(accountMatch[2].replace(/,/g, ""), 10);
            if (!isNaN(used) && !isNaN(limit) && used >= limit) {
                finishNode(nodeName, "未发现封禁", "无", { state: "restricted", text: "账户配额已用尽 " + accountMatch[1] + "/" + accountMatch[2] }, elapsed, body.length);
            } else {
                finishNode(nodeName, "未发现封禁", "无", { state: "account", text: "账户配额 " + accountMatch[1] + "/" + accountMatch[2] }, elapsed, body.length);
            }
            return;
        }
        // 未识别的响应：退回首页只做封禁检测
        if (statusCode === 200 && body.length > 200) {
            testNodeBanOnly(nodeName, "unknown", "无法判断（未识别的配额响应）");
        } else if (statusCode === 200) {
            testNodeBanOnly(nodeName, "unknown", "无法判断（空响应）");
        } else {
            testNodeBanOnly(nodeName, "unknown", "无法判断（" + describeHttp(statusCode) + "）");
        }
    });
}

// 无 Cookie 或 home.php 响应异常时：请求首页只做封禁检测
function testNodeBanOnly(nodeName, quotaState, quotaText) {
    const start = Date.now();
    $httpClient.get({
        url: TARGET_URL,
        node: nodeName,
        timeout: TIMEOUT,
        "auto-redirect": false,
        "auto-cookie": false,
        headers: {
            "User-Agent": USER_AGENT,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9"
        }
    }, function (error, response, data) {
        let status = "无法判断";
        let remain = "无";
        let elapsed = -1;
        let bytes = 0;
        if (error) {
            status = "请求失败";
            remain = "未知";
        } else {
            elapsed = Date.now() - start;
            const body = (data || "").toString();
            bytes = body.length;
            const statusCode = response && response.status ? response.status : 0;
            if (BAN_REGEX.test(body)) {
                status = "IP临时封禁";
                remain = parseBanRemain(body);
            } else if (statusCode === 200 && body.length > 200 && /e-hentai|gallery|hentai/i.test(body)) {
                status = "未发现封禁";
                remain = "无";
            } else if (statusCode === 200) {
                status = "无法判断";
                remain = "异常响应";
            } else {
                status = "请求失败";
                remain = describeHttp(statusCode);
            }
        }
        const quota = quotaState ? { state: quotaState, text: quotaText } : null;
        finishNode(nodeName, status, remain, quota, elapsed, bytes);
    });
}

function parseBanRemain(body) {
    const match = body.match(EXPIRE_REGEX);
    if (!match || !match[1]) return "未知";
    return match[1].trim()
        .replace(/days?/i, "天")
        .replace(/hours?/i, "小时")
        .replace(/minutes?/i, "分钟")
        .replace(/and/i, "")
        .replace(/\s+/g, "");
}

function finishNode(nodeName, status, remain, quota, latency, bytes) {
    if (status === "未发现封禁") {
        availableNodes.push(nodeName);
        if (quota) quotaStatus[nodeName] = quota;
        if (typeof latency === "number" && latency > 0) requestLatency[nodeName] = latency;
        if (typeof bytes === "number" && bytes > 0) responseBytes[nodeName] = bytes;
        if (quota && quota.state === "unknown") notes.push(nodeName + ": " + quota.text);
    } else if (status === "IP临时封禁") {
        abnormalNodes.push({ name: nodeName, reason: "IP临时封禁（" + remain + "）" });
    } else if (status === "请求失败") {
        abnormalNodes.push({ name: nodeName, reason: "请求失败" + (remain && remain !== "未知" ? "（" + remain + "）" : "") });
    } else {
        abnormalNodes.push({ name: nodeName, reason: status + (remain ? "（" + remain + "）" : "") });
    }
    const idx = nodeIndex[nodeName] || (finished + 1);
    let line = "[" + idx + "/" + total + "] " + nodeName + " - ";
    if (status === "未发现封禁") {
        line += (quota ? quota.text : "未发现封禁");
        if (latency > 0) line += " - 基础耗时 " + latency + "ms";
    } else {
        line += status + (remain ? " - " + remain : "");
    }
    console.log(line);
    finished++;
    if (finished >= total) {
        console.log("\n检测完成，可用节点: " + availableNodes.length + " 个");
        if (availableNodes.length === 0) {
            console.log("没有可用节点，结束。");
            logAbnormalAndNotes();
            finishScript();
            return;
        }
        startExhentaiPhase();
        return;
    }
    setTimeout(startNodeTest, DELAY_BETWEEN);
}

/* ==================== 第二阶段：ExHentai 请求（Fast 评分 / Deep 第 1 轮） ==================== */
function canTestExhentai() {
    return !!COOKIE && !cookieInvalid;
}

function startExhentaiPhase() {
    if (availableNodes.length === 0) {
        afterExhentaiPhase();
        return;
    }
    if (!canTestExhentai()) {
        console.log("\n" + (COOKIE ? "Cookie 无效或未登录，跳过 ExHentai 检测" : "未配置 Cookie，跳过 ExHentai 检测"));
        afterExhentaiPhase();
        return;
    }
    console.log("\n开始 ExHentai 检测（" + availableNodes.length + " 个节点）...");
    exTotal = availableNodes.length;
    exIndex = 0;
    exFinished = 0;
    exOkCount = 0;
    exEmptyCount = 0;
    exFailCount = 0;
    for (let i = 0; i < CONCURRENCY; i++) {
        startExhentaiTest();
    }
}

function startExhentaiTest() {
    if (exIndex >= exTotal) return;
    const nodeName = availableNodes[exIndex];
    exIndex++;
    requestSample(EXHENTAI_URL, nodeName, EXHENTAI_TIMEOUT, true, false, function (sample) {
        const result = classifyExSample(sample);
        exResults[nodeName] = result;
        if (result.state === "ok") {
            exOkCount++;
        } else if (result.state === "empty") {
            exEmptyCount++;
        } else {
            exFailCount++;
            abnormalNodes.push({ name: nodeName, reason: "ExHentai 失败（" + result.text + "）" });
        }
        exFinished++;
        if (exFinished % 5 === 0 || exFinished === exTotal) {
            console.log("[ExHentai 进度] " + exFinished + "/" + exTotal);
        }
        if (exFinished >= exTotal) {
            console.log("ExHentai 检测完成：有效 " + exOkCount + " / 空响应 " + exEmptyCount + " / 失败 " + exFailCount);
            if (exEmptyCount > 0) notes.push("ExHentai 空响应（缺少 igneous，未计入评分）：" + exEmptyCount + " 个节点");
            afterExhentaiPhase();
            return;
        }
        setTimeout(startExhentaiTest, DELAY_BETWEEN);
    });
}

function afterExhentaiPhase() {
    if (MODE === "deep") {
        startDeepPhase();
    } else {
        selectFast();
    }
}

/* ==================== 第三阶段（Deep）：追加性能样本 + 图片参考测速 ==================== */
function startDeepPhase() {
    if (availableNodes.length === 0) {
        finishScript();
        return;
    }
    console.log("\n开始 Deep 性能测试（" + availableNodes.length + " 个节点，每节点 " + (canTestExhentai() ? 3 : 2) + " 个额外请求）...");
    deepTotal = availableNodes.length;
    deepIndex = 0;
    deepFinished = 0;
    for (let i = 0; i < CONCURRENCY; i++) {
        startDeepTest();
    }
}

function startDeepTest() {
    if (deepIndex >= deepTotal) return;
    const nodeName = availableNodes[deepIndex];
    deepIndex++;
    deepResults[nodeName] = { e2: null, ex2: null, image: null };
    runDeepNode(nodeName, function () {
        deepFinished++;
        if (deepFinished % 5 === 0 || deepFinished === deepTotal) {
            console.log("[Deep 进度] " + deepFinished + "/" + deepTotal);
        }
        if (deepFinished >= deepTotal) {
            console.log("Deep 性能测试完成");
            selectDeep();
            return;
        }
        setTimeout(startDeepTest, DELAY_BETWEEN);
    });
}

function runDeepNode(nodeName, done) {
    const useCookie = canTestExhentai();
    const eUrl = useCookie ? HOME_URL : TARGET_URL;
    requestSample(eUrl, nodeName, TIMEOUT, useCookie, false, function (sample) {
        deepResults[nodeName].e2 = sample;
        if (!sample.ok) {
            abnormalNodes.push({ name: nodeName, reason: "E-Hentai 第 2 轮失败（" + sample.reason + "）" });
        }
        if (!useCookie) {
            runImageTest(nodeName, done);
            return;
        }
        requestSample(EXHENTAI_URL, nodeName, EXHENTAI_TIMEOUT, true, false, function (exSample) {
            const result = classifyExSample(exSample);
            deepResults[nodeName].ex2 = result;
            if (result.state === "fail") {
                abnormalNodes.push({ name: nodeName, reason: "ExHentai 第 2 轮失败（" + result.text + "）" });
            }
            runImageTest(nodeName, done);
        });
    });
}

function runImageTest(nodeName, done) {
    requestSample(IMAGE_URL, nodeName, IMAGE_TIMEOUT, false, true, function (sample) {
        deepResults[nodeName].image = sample;
        done();
    });
}

/* ==================== 公共请求工具 ==================== */
function requestSample(url, nodeName, timeout, withCookie, binary, cb) {
    const start = Date.now();
    const headers = {
        "User-Agent": USER_AGENT,
        "Accept": binary ? "image/webp,image/*,*/*;q=0.8" : "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9"
    };
    if (withCookie && COOKIE) headers["Cookie"] = COOKIE;
    const opts = {
        url: url,
        node: nodeName,
        timeout: timeout,
        "auto-redirect": false,
        "auto-cookie": false,
        headers: headers
    };
    if (binary) opts["binary-mode"] = true;
    $httpClient.get(opts, function (error, response, data) {
        const elapsed = Date.now() - start;
        if (error) {
            cb({ ok: false, error: true, status: 0, bytes: 0, elapsed: elapsed, reason: "请求失败" });
            return;
        }
        const statusCode = response && response.status ? response.status : 0;
        const bytes = dataLength(data);
        let reason = "";
        if (statusCode !== 200) reason = describeHttp(statusCode);
        else if (bytes === 0) reason = "空响应（0 字节）";
        cb({ ok: statusCode === 200 && bytes > 0, error: false, status: statusCode, bytes: bytes, elapsed: elapsed, reason: reason });
    });
}

function dataLength(data) {
    if (!data) return 0;
    if (typeof data === "string") return data.length;
    if (typeof data.byteLength === "number") return data.byteLength;
    if (typeof data.length === "number") return data.length;
    return 0;
}

function classifyExSample(sample) {
    if (sample.error) return { state: "fail", text: "请求失败", elapsed: sample.elapsed };
    if (sample.status === 200) {
        if (sample.bytes === 0) return { state: "empty", text: "空响应（缺少 igneous，未计入评分）", elapsed: sample.elapsed, bytes: 0 };
        return { state: "ok", text: "有效", elapsed: sample.elapsed, bytes: sample.bytes };
    }
    return { state: "fail", text: describeHttp(sample.status), elapsed: sample.elapsed, bytes: sample.bytes };
}

function describeHttp(status) {
    if (status >= 300 && status < 400) return "HTTP " + status + " 重定向";
    if (status === 403) return "HTTP 403 禁止访问";
    if (status === 429) return "HTTP 429 请求过多";
    if (status >= 500 && status < 600) return "HTTP " + status + " 服务器错误";
    return "HTTP " + status;
}

/* ==================== Fast 选择：有效耗时 ==================== */
function selectFast() {
    const results = availableNodes.map(name => {
        const base = requestLatency[name] > 0 ? requestLatency[name] : -1;
        let latency = base;
        if (canTestExhentai()) {
            const ex = exResults[name];
            if (ex && ex.state === "ok") {
                latency = base > 0 ? (base + ex.elapsed) / 2 : ex.elapsed;
            } else if (ex && ex.state === "empty") {
                latency = base;
            } else {
                latency = base > 0 ? base + EXHENTAI_FAIL_PENALTY_MS : -1;
            }
        }
        return { name: name, latency: latency };
    });
    selectBestNode(results);
}

function quotaRank(nodeName) {
    const q = quotaStatus[nodeName];
    return q && (q.state === "normal" || q.state === "account") ? 0 : 1;
}

function selectBestNode(results) {
    const valid = results.filter(r => r.latency > 0);
    if (valid.length === 0) {
        console.log("\n所有可用节点测速均失败，无法自动切换。");
        finishScript();
        return;
    }

    // IP 受限/未知节点按「延迟 + RESTRICTED_PENALTY_MS」折算，再按折算值升序
    const score = r => r.latency + (quotaRank(r.name) === 0 ? 0 : RESTRICTED_PENALTY_MS);
    valid.sort((a, b) => score(a) - score(b) || quotaRank(a.name) - quotaRank(b.name) || a.latency - b.latency);

    const best = valid[0];
    const hasUnrestricted = valid.some(r => quotaRank(r.name) === 0);
    if (hasUnrestricted && quotaRank(best.name) !== 0) {
        console.log("\n[提示] IP 正常节点比最快节点慢超过 " + RESTRICTED_PENALTY_MS + "ms，已选择延迟最低的节点。");
    } else if (!hasUnrestricted && valid.some(r => quotaStatus[r.name] && quotaStatus[r.name].state === "restricted")) {
        console.log("\n[提示] 没有 IP 不受限的节点，使用 IP 受限节点中延迟最低的。");
    }

    console.log("\n========== 测速结果 ==========");
    valid.forEach((r, i) => {
        const mark = i === 0 ? " ← 最优" : "";
        const quota = quotaStatus[r.name];
        const quotaText = quota ? "  [" + quota.text + "]" : "";
        console.log((i + 1) + ". " + r.name + "  " + Math.round(r.latency) + "ms" + quotaText + mark);
    });

    logAbnormalAndNotes();

    // 切换策略组
    const success = $config.setSelectPolicy(POLICY_GROUP, best.name);
    if (success) {
        console.log("\n✅ 已自动切换「" + POLICY_GROUP + "」到最优节点：");
        console.log("   " + best.name + "  (" + Math.round(best.latency) + "ms)");
        const bestQuota = quotaStatus[best.name];
        if (bestQuota) {
            console.log("   图片配额: " + bestQuota.text);
        }
    } else {
        console.log("\n❌ 切换策略组失败，请手动选择：" + best.name);
    }
    finishScript();
}

/* ==================== Deep 评分与选择 ==================== */
function buildDeepResult(nodeName) {
    const d = deepResults[nodeName] || {};
    const ex1 = exResults[nodeName];
    const ex2 = d.ex2;
    const e2 = d.e2;
    const eTimes = [];
    const exTimes = [];
    const rounds = [];
    let failures = 0;
    let exFailed = false;

    const e1 = requestLatency[nodeName] || -1;
    if (e1 > 0) {
        eTimes.push(e1);
        rounds.push({ elapsed: e1, bytes: responseBytes[nodeName] || 0 });
    } else {
        failures++;
    }
    if (e2 && e2.ok && e2.elapsed > 0) {
        eTimes.push(e2.elapsed);
        rounds.push({ elapsed: e2.elapsed, bytes: e2.bytes });
    } else {
        failures++;
    }
    if (canTestExhentai()) {
        [ex1, ex2].forEach(ex => {
            if (!ex) {
                failures++;
                exFailed = true;
            } else if (ex.state === "ok" && ex.elapsed > 0) {
                exTimes.push(ex.elapsed);
                rounds.push({ elapsed: ex.elapsed, bytes: ex.bytes });
            } else if (ex.state === "fail") {
                failures++;
                exFailed = true;
            }
        });
    }

    const ratios = [];
    if (eTimes.length > 1) ratios.push(Math.min.apply(null, eTimes) / Math.max.apply(null, eTimes));
    if (exTimes.length > 1) ratios.push(Math.min.apply(null, exTimes) / Math.max.apply(null, exTimes));
    const consistency = ratios.length > 0 ? ratios.reduce((s, r) => s + r, 0) / ratios.length : 1;
    const attempts = rounds.length + failures;
    const successRate = attempts > 0 ? rounds.length / attempts : 0;
    const unstable = failures > 0 || ratios.some(r => r <= 0.5);

    const totalElapsed = rounds.reduce((s, r) => s + r.elapsed, 0);
    const totalBytes = rounds.reduce((s, r) => s + r.bytes, 0);
    let webTime = rounds.length > 0 ? totalElapsed / rounds.length : 0;
    if (exFailed) webTime += EXHENTAI_FAIL_PENALTY_MS;
    if (quotaRank(nodeName) !== 0) webTime += RESTRICTED_PENALTY_MS;
    const htmlSpeed = totalElapsed > 0 ? totalBytes / totalElapsed : 0;

    const image = d.image;
    const imageOk = !!(image && image.ok && image.elapsed > 0);
    const imageSpeed = imageOk ? image.bytes / image.elapsed : 0;
    const imageFailReason = image ? (image.reason || "未知错误") : "未执行";

    const valid = rounds.length > 0 && webTime > 0;
    if (valid && unstable) {
        const reasons = [];
        if (ratios.some(r => r <= 0.5)) reasons.push("两轮耗时差异 ≥ 2 倍");
        if (failures > 0) reasons.push("存在失败请求");
        notes.push(nodeName + ": 标记不稳定（" + reasons.join("，") + "）");
    }
    return { name: nodeName, valid: valid, webTime: webTime, htmlSpeed: htmlSpeed, stability: successRate * consistency, unstable: unstable, imageOk: imageOk, imageSpeed: imageSpeed, imageFailReason: imageFailReason };
}

function formatSpeed(bytesPerMs) {
    return Math.round(bytesPerMs * 1000 / 1024) + "KB/s";
}

function selectDeep() {
    const results = availableNodes.map(buildDeepResult).filter(r => r.valid);
    if (results.length === 0) {
        console.log("\n所有可用节点 Deep 评分失败，无法自动切换。");
        finishScript();
        return;
    }

    let bestTime = results[0].webTime;
    let bestSpeed = results[0].htmlSpeed;
    results.forEach(r => {
        if (r.webTime < bestTime) bestTime = r.webTime;
        if (r.htmlSpeed > bestSpeed) bestSpeed = r.htmlSpeed;
    });
    results.forEach(r => {
        r.timeScore = bestTime > 0 ? bestTime / r.webTime * 100 : 0;
        r.speedScore = bestSpeed > 0 ? r.htmlSpeed / bestSpeed * 100 : 0;
        r.stabilityScore = r.stability * 100;
        r.webScore = 0.6 * r.timeScore + 0.3 * r.speedScore + 0.1 * r.stabilityScore;
    });

    let bestImageSpeed = 0;
    results.forEach(r => {
        if (r.imageOk && r.imageSpeed > bestImageSpeed) bestImageSpeed = r.imageSpeed;
    });
    results.forEach(r => {
        if (bestImageSpeed > 0) {
            r.imageScore = r.imageOk && r.imageSpeed > 0 ? r.imageSpeed / bestImageSpeed * 100 : 0;
            r.finalScore = 0.7 * r.webScore + 0.3 * r.imageScore;
        } else {
            r.imageScore = null;
            r.finalScore = r.webScore;
        }
    });
    if (bestImageSpeed === 0) {
        notes.push("图片测速全部失败，图片不参与评分（最终得分 = 网页得分）");
    } else {
        results.forEach(r => {
            if (!r.imageOk) abnormalNodes.push({ name: r.name, reason: "图片测速失败（" + r.imageFailReason + "）" });
        });
    }

    results.sort((a, b) => b.finalScore - a.finalScore || b.webScore - a.webScore || a.webTime - b.webTime || quotaRank(a.name) - quotaRank(b.name));
    const best = results[0];
    const hasUnrestricted = results.some(r => quotaRank(r.name) === 0);
    if (hasUnrestricted && quotaRank(best.name) !== 0) {
        console.log("\n[提示] IP 正常节点比最快节点慢超过 " + RESTRICTED_PENALTY_MS + "ms，已选择综合得分最高的节点。");
    } else if (!hasUnrestricted && results.some(r => quotaStatus[r.name] && quotaStatus[r.name].state === "restricted")) {
        console.log("\n[提示] 没有 IP 不受限的节点，使用综合得分最高的节点。");
    }

    console.log("\n========== 检测结果（Deep） ==========");
    console.log("TTFB: 不支持（Loon API 仅提供请求总耗时）  |  图片测速仅作参考（单次 27KB WebP）");
    results.forEach((r, i) => {
        const mark = i === 0 ? " ← 最优" : "";
        const quota = quotaStatus[r.name];
        const quotaText = quota ? "  [" + quota.text + "]" : "";
        let imageText;
        if (r.imageScore === null) imageText = "图片 不参与";
        else if (r.imageOk) imageText = "图片 " + r.imageScore.toFixed(1) + " (" + formatSpeed(r.imageSpeed) + ")";
        else imageText = "图片 0.0 (失败)";
        console.log((i + 1) + ". " + r.name + "  总分 " + r.finalScore.toFixed(1) + "  网页 " + r.webScore.toFixed(1) + " (" + Math.round(r.webTime) + "ms)  " + imageText + quotaText + mark);
    });

    logAbnormalAndNotes();

    const success = $config.setSelectPolicy(POLICY_GROUP, best.name);
    if (success) {
        console.log("\n✅ 已自动切换「" + POLICY_GROUP + "」到最优节点：");
        console.log("   " + best.name + "  (总分 " + best.finalScore.toFixed(1) + "，网页 " + best.webScore.toFixed(1) + (best.imageScore === null ? "，图片不参与" : "，图片 " + best.imageScore.toFixed(1)) + ")");
        const bestQuota = quotaStatus[best.name];
        if (bestQuota) {
            console.log("   图片配额: " + bestQuota.text);
        }
    } else {
        console.log("\n❌ 切换策略组失败，请手动选择：" + best.name);
    }
    finishScript();
}

/* ==================== 收尾 ==================== */
function logAbnormalAndNotes() {
    console.log("\n" + (abnormalNodes.length === 0 ? "异常节点: 无" : "异常节点:"));
    abnormalNodes.forEach(a => {
        console.log("[异常] " + a.name + ": " + a.reason);
    });
    if (notes.length > 0) {
        console.log("注意事项:");
        notes.forEach(n => {
            console.log("[注意] " + n);
        });
    }
}

function finishScript() {
    const elapsed = (Date.now() - SCRIPT_START) / 1000;
    console.log("\n总耗时: " + elapsed.toFixed(1) + "s");
    console.log("\n========== 全部完成 ==========");
    $done();
}
