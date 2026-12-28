/**
 * ExIP 策略组批量检测 + 自动选择最低延迟可用节点
 * 1. 一次请求同时检测 e-hentai.org 封禁状态 + home.php 图片配额提示
 * 2. 对「未发现封禁」的节点测 gstatic 204 延迟
 * 3. 按「IP 不受限 > 非封禁节点 > 最低延迟」自动切换
 */


const POLICY_GROUP = "E-hentai";
const TARGET_URL = "https://e-hentai.org/";
const HOME_URL = "https://e-hentai.org/home.php";
const LATENCY_URL = "http://www.gstatic.com/generate_204";
const TIMEOUT = 10000;
const CONCURRENCY = 3;
const DELAY_BETWEEN = 250;


const USER_AGENT = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";


// 可选：登录 e-hentai.org 后的 Cookie，用于检测 home.php 的图片配额提示。
// 获取：浏览器登录 https://e-hentai.org/ → 开发者工具 → Application/存储 → Cookies
// 复制 ipb_member_id、ipb_pass_hash、sk 三个值，拼成下面这种格式：
// "ipb_member_id=xxxx; ipb_pass_hash=xxxx; sk=xxxx"
// 留空则跳过图片配额检测（只做封禁检测）。
const COOKIE = "";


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


/* ==================== 第一阶段：封禁 + 图片配额检测 ==================== */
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


// 有 Cookie：一次请求 home.php，同时判断封禁和图片配额
function testNodeCombined(nodeName) {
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
            finishNode(nodeName, "请求失败", "未知", null);
            return;
        }


        const body = (data || "").toString();
        const statusCode = response && response.status ? response.status : 0;


        if (BAN_REGEX.test(body)) {
            finishNode(nodeName, "IP临时封禁", parseBanRemain(body), null);
            return;
        }
        if (LOGIN_REQUIRED_REGEX.test(body) || statusCode === 302) {
            // Cookie 失效：退回首页只做封禁检测
            testNodeBanOnly(nodeName, "login", "Cookie 无效或未登录");
            return;
        }
        if (QUOTA_RESTRICTED_REGEX.test(body)) {
            finishNode(nodeName, "未发现封禁", "无", { state: "restricted", text: "IP 受限（只能看低分辨率）" });
            return;
        }
        if (QUOTA_IP_NORMAL_REGEX.test(body)) {
            finishNode(nodeName, "未发现封禁", "无", { state: "normal", text: "IP 配额正常（无限制）" });
            return;
        }
        const accountMatch = body.match(QUOTA_ACCOUNT_REGEX);
        if (accountMatch) {
            const used = parseInt(accountMatch[1].replace(/,/g, ""), 10);
            const limit = parseInt(accountMatch[2].replace(/,/g, ""), 10);
            if (!isNaN(used) && !isNaN(limit) && used >= limit) {
                finishNode(nodeName, "未发现封禁", "无", { state: "restricted", text: "账户配额已用尽 " + accountMatch[1] + "/" + accountMatch[2] });
            } else {
                finishNode(nodeName, "未发现封禁", "无", { state: "account", text: "账户配额 " + accountMatch[1] + "/" + accountMatch[2] });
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


        if (error) {
            status = "请求失败";
            remain = "未知";
        } else {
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
        finishNode(nodeName, status, remain, quota);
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


function finishNode(nodeName, status, remain, quota) {
    if (status === "未发现封禁") {
        availableNodes.push(nodeName);
        if (quota) quotaStatus[nodeName] = quota;
    }


    let line = nodeName + " - " + status + " - " + remain;
    if (status === "未发现封禁" && quota) line += " - 配额: " + quota.text;
    console.log(line);


    finished++;


    if (finished >= total) {
        console.log("\n检测完成，可用节点: " + availableNodes.length + " 个");
        if (availableNodes.length === 0) {
            console.log("没有可用节点，结束。");
            $done();
            return;
        }
        startLatencyTest();
        return;
    }


    setTimeout(startNodeTest, DELAY_BETWEEN);
}


/* ==================== 第二阶段：测延迟并自动选择 ==================== */
function startLatencyTest() {
    console.log("\n开始测速（目标: " + LATENCY_URL + "）...\n");


    let latIndex = 0;
    let latFinished = 0;
    const latencyResults = [];   // {name, latency}


    function testNextLatency() {
        if (latIndex >= availableNodes.length) return;


        const nodeName = availableNodes[latIndex];
        latIndex++;


        const start = Date.now();


        $httpClient.get({
            url: LATENCY_URL,
            node: nodeName,
            timeout: 8000,
            headers: {
                "User-Agent": USER_AGENT
            }
        }, function (error, response, data) {
            let latency = -1;


            if (!error && response && (response.status === 204 || response.status === 200)) {
                latency = Date.now() - start;
            }


            latencyResults.push({
                name: nodeName,
                latency: latency
            });


            const quota = quotaStatus[nodeName];
            const quotaText = quota ? "  [" + quota.text + "]" : "";


            if (latency > 0) {
                console.log(nodeName + " - 延迟: " + latency + "ms" + quotaText);
            } else {
                console.log(nodeName + " - 测速失败" + quotaText);
            }


            latFinished++;


            if (latFinished >= availableNodes.length) {
                // 全部测完，选出最优节点
                selectBestNode(latencyResults);
                return;
            }


            setTimeout(testNextLatency, 200);
        });
    }


    // 启动并发测速
    const latConcurrency = Math.min(CONCURRENCY, availableNodes.length);
    for (let i = 0; i < latConcurrency; i++) {
        testNextLatency();
    }
}


function quotaRank(nodeName) {
    const q = quotaStatus[nodeName];
    return q && (q.state === "normal" || q.state === "account") ? 0 : 1;
}


function selectBestNode(results) {
    // 过滤出测速成功的
    const valid = results.filter(r => r.latency > 0);


    if (valid.length === 0) {
        console.log("\n所有可用节点测速均失败，无法自动切换。");
        $done();
        return;
    }


    // 优先级：IP 不受限（normal/account）> 其他非封禁节点（restricted/unknown）> 最低延迟
    const hasUnrestricted = valid.some(r => quotaRank(r.name) === 0);
    if (!hasUnrestricted && valid.some(r => quotaStatus[r.name] && quotaStatus[r.name].state === "restricted")) {
        console.log("\n[提示] 没有 IP 不受限的节点，使用 IP 受限节点中延迟最低的。");
    }


    valid.sort((a, b) => {
        const rankDiff = quotaRank(a.name) - quotaRank(b.name);
        if (rankDiff !== 0) return rankDiff;
        return a.latency - b.latency;
    });


    const best = valid[0];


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