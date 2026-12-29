/**
 * ExIP 策略组批量检测 + 自动选择最优节点
 * 1. 有 Cookie：一次请求 home.php 同时检测封禁状态、图片配额提示和响应耗时
 *    无 Cookie：请求首页检测封禁状态和响应耗时
 * 2. 排序：IP 受限/未知节点按「延迟 + RESTRICTED_PENALTY_MS」折算，再取最低
 */

const POLICY_GROUP = "E-hentai";
const TARGET_URL = "https://e-hentai.org/";
const HOME_URL = "https://e-hentai.org/home.php";
const TIMEOUT = 10000;
const CONCURRENCY = 3;
const DELAY_BETWEEN = 250;
const USER_AGENT = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

// 登录 e-hentai.org 后的 Cookie，用于请求 home.php 的「Image Limits」图片配额提示。
// 留空则退化为只请求首页做封禁检测。
const COOKIE = "ipb_member_id=...; ipb_pass_hash=...; sk=...";

// IP 受限/未知节点在排序时按「延迟 + 该值」折算：
// 调大更偏向 IP 正常，调小更偏向低延迟（1500 = 为了 IP 正常最多多忍 1.5 秒）
const RESTRICTED_PENALTY_MS = 1500;

const BAN_REGEX = /temporarily banned due to an excessive request rate/i;
const EXPIRE_REGEX = /ban expires in\s+(.+)/i;
const QUOTA_RESTRICTED_REGEX = /your IP is currently restricted to lower-resolution images/i;
const QUOTA_IP_NORMAL_REGEX = /No restrictions are currently in effect/i;
const QUOTA_ACCOUNT_REGEX = /You are currently at\s*(?:<strong>)?([\d,]+)(?:<\/strong>)?\s*towards your account limit of\s*(?:<strong>)?([\d,]+)(?:<\/strong>)?/i;
const LOGIN_REQUIRED_REGEX = /requires you to log on|ipb_login_form/i;

let nodes = [];
let total = 0;
let finished = 0;
let index = 0;

// 收集「未发现封禁」的节点
const availableNodes = [];
// 记录每个节点的图片配额检测结果 { state, text }
const quotaStatus = {};
// 记录每个节点 home.php（或回退首页）的请求耗时
const requestLatency = {};

console.log("========== ExIP 策略组检测开始 ==========");
console.log("并发数: " + CONCURRENCY + "  |  超时: " + TIMEOUT + "ms\n");

$config.getSubPolicies(POLICY_GROUP, function (text) {
    try {
        const policies = text ? JSON.parse(text) : [];
        nodes = policies.filter(item => item && item.type === "node" && item.name);
    } catch (e) {
        console.log("[错误] 解析策略组失败: " + e);
        $done();
        return;
    }
    total = nodes.length;
    if (total === 0) {
        console.log("[错误] 策略组「" + POLICY_GROUP + "」中没有找到节点");
        $done();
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
        headers: {
            "User-Agent": USER_AGENT,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
            "Cookie": COOKIE
        }
    }, function (error, response, data) {
        if (error) {
            finishNode(nodeName, "请求失败", "未知", null, -1);
            return;
        }
        const elapsed = Date.now() - start;
        const body = (data || "").toString();
        const statusCode = response && response.status ? response.status : 0;
        if (BAN_REGEX.test(body)) {
            finishNode(nodeName, "IP临时封禁", parseBanRemain(body), null, elapsed);
            return;
        }
        if (LOGIN_REQUIRED_REGEX.test(body) || statusCode === 302) {
            // Cookie 失效：退回首页只做封禁检测
            testNodeBanOnly(nodeName, "login", "Cookie 无效或未登录");
            return;
        }
        if (QUOTA_RESTRICTED_REGEX.test(body)) {
            finishNode(nodeName, "未发现封禁", "无", { state: "restricted", text: "IP 受限" }, elapsed);
            return;
        }
        if (QUOTA_IP_NORMAL_REGEX.test(body)) {
            finishNode(nodeName, "未发现封禁", "无", { state: "normal", text: "IP 正常" }, elapsed);
            return;
        }
        const accountMatch = body.match(QUOTA_ACCOUNT_REGEX);
        if (accountMatch) {
            const used = parseInt(accountMatch[1].replace(/,/g, ""), 10);
            const limit = parseInt(accountMatch[2].replace(/,/g, ""), 10);
            if (!isNaN(used) && !isNaN(limit) && used >= limit) {
                finishNode(nodeName, "未发现封禁", "无", { state: "restricted", text: "账户配额已用尽 " + accountMatch[1] + "/" + accountMatch[2] }, elapsed);
            } else {
                finishNode(nodeName, "未发现封禁", "无", { state: "account", text: "账户配额 " + accountMatch[1] + "/" + accountMatch[2] }, elapsed);
            }
            return;
        }
        // 未识别的响应：退回首页只做封禁检测
        if (statusCode === 200 && body.length > 200) {
            testNodeBanOnly(nodeName, "unknown", "无法判断（未识别的配额响应）");
        } else {
            testNodeBanOnly(nodeName, "unknown", "无法判断（HTTP " + statusCode + "）");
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
        headers: {
            "User-Agent": USER_AGENT,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9"
        }
    }, function (error, response, data) {
        let status = "无法判断";
        let remain = "无";
        let elapsed = -1;
        if (error) {
            status = "请求失败";
            remain = "未知";
        } else {
            elapsed = Date.now() - start;
            const body = (data || "").toString();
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
                remain = "HTTP " + statusCode;
            }
        }
        const quota = quotaState ? { state: quotaState, text: quotaText } : null;
        finishNode(nodeName, status, remain, quota, elapsed);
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

function finishNode(nodeName, status, remain, quota, latency) {
    if (status === "未发现封禁") {
        availableNodes.push(nodeName);
        if (quota) quotaStatus[nodeName] = quota;
        if (typeof latency === "number" && latency > 0) requestLatency[nodeName] = latency;
    }
    let line = nodeName + " - " + status;
    if (status === "未发现封禁") {
        if (quota) line += " - 配额: " + quota.text;
    } else if (remain) {
        line += " - " + remain;
    }
    console.log(line);
    finished++;
    if (finished >= total) {
        console.log("\n检测完成，可用节点: " + availableNodes.length + " 个");
        if (availableNodes.length === 0) {
            console.log("没有可用节点，结束。");
            $done();
            return;
        }
        startLatencySelection();
        return;
    }
    setTimeout(startNodeTest, DELAY_BETWEEN);
}

/* ==================== 第二阶段：用请求耗时直接选择 ==================== */
function startLatencySelection() {
    console.log("\n使用" + (COOKIE ? " home.php " : "首页") + "请求耗时作为节点延迟...\n");
    const results = availableNodes.map(name => ({
        name: name,
        latency: requestLatency[name] || -1
    }));
    results.forEach(r => {
        const quota = quotaStatus[r.name];
        const quotaText = quota ? "  [" + quota.text + "]" : "";
        if (r.latency > 0) {
            console.log(r.name + " - 耗时: " + r.latency + "ms" + quotaText);
        } else {
            console.log(r.name + " - 耗时: 未知" + quotaText);
        }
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
        $done();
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
        console.log((i + 1) + ". " + r.name + "  " + r.latency + "ms" + quotaText + mark);
    });

    // 切换策略组
    const success = $config.setSelectPolicy(POLICY_GROUP, best.name);
    if (success) {
        console.log("\n✅ 已自动切换「" + POLICY_GROUP + "」到最优节点：");
        console.log("   " + best.name + "  (" + best.latency + "ms)");
        const bestQuota = quotaStatus[best.name];
        if (bestQuota) {
            console.log("   图片配额: " + bestQuota.text);
        }
    } else {
        console.log("\n❌ 切换策略组失败，请手动选择：" + best.name);
    }
    console.log("\n========== 全部完成 ==========");
    $done();
}
