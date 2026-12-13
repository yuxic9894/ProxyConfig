/**
 * ExIP 策略组批量检测 + 自动选择最低延迟可用节点
 * 1. 检测 e-hentai.org 是否被临时封禁
 * 2. 对「未发现封禁」的节点测 gstatic 204 延迟
 * 3. 自动切换到延迟最低的可用节点
 */

const POLICY_GROUP = "E-hentai";
const TARGET_URL = "https://e-hentai.org/";
const LATENCY_URL = "http://www.gstatic.com/generate_204";
const TIMEOUT = 10000;
const CONCURRENCY = 3;
const DELAY_BETWEEN = 250;

const USER_AGENT = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

const BAN_REGEX = /temporarily banned due to an excessive request rate/i;
const EXPIRE_REGEX = /ban expires in\s+(.+)/i;

let nodes = [];
let total = 0;
let finished = 0;
let index = 0;

// 收集「未发现封禁」的节点
const availableNodes = [];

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

    console.log("共 " + total + " 个节点，开始封禁检测...\n");

    for (let i = 0; i < CONCURRENCY; i++) {
        startBanTest();
    }
});

/* ==================== 第一阶段：封禁检测 ==================== */
function startBanTest() {
    if (index >= total) return;

    const nodeName = nodes[index].name;
    index++;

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
                const match = body.match(EXPIRE_REGEX);
                if (match && match[1]) {
                    remain = match[1].trim()
                        .replace(/hours?/i, "小时")
                        .replace(/minutes?/i, "分钟")
                        .replace(/and/i, "")
                        .replace(/\s+/g, "")
                        .replace(/(\d+)小时(\d+)分钟/, "$1小时$2分钟");
                } else {
                    remain = "未知";
                }
            } else if (statusCode === 200 && body.length > 200 && /e-hentai|gallery|hentai/i.test(body)) {
                status = "未发现封禁";
                remain = "无";
                availableNodes.push(nodeName);   // 记录可用节点
            } else if (statusCode === 200) {
                status = "无法判断";
                remain = "异常响应";
            } else {
                status = "请求失败";
                remain = "HTTP " + statusCode;
            }
        }

        console.log(nodeName + " - " + status + " - " + remain);

        finished++;

        if (finished >= total) {
            console.log("\n封禁检测完成，可用节点: " + availableNodes.length + " 个");
            if (availableNodes.length === 0) {
                console.log("没有可用节点，结束。");
                $done();
                return;
            }
            // 进入第二阶段：测延迟
            startLatencyTest();
            return;
        }

        setTimeout(startBanTest, DELAY_BETWEEN);
    });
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

            if (latency > 0) {
                console.log(nodeName + " - 延迟: " + latency + "ms");
            } else {
                console.log(nodeName + " - 测速失败");
            }

            latFinished++;

            if (latFinished >= availableNodes.length) {
                // 全部测完，选出最低延迟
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

function selectBestNode(results) {
    // 过滤出测速成功的
    const valid = results.filter(r => r.latency > 0);

    if (valid.length === 0) {
        console.log("\n所有可用节点测速均失败，无法自动切换。");
        $done();
        return;
    }

    // 按延迟升序排序
    valid.sort((a, b) => a.latency - b.latency);

    const best = valid[0];

    console.log("\n========== 测速结果 ==========");
    valid.forEach((r, i) => {
        const mark = i === 0 ? " ← 最优" : "";
        console.log((i + 1) + ". " + r.name + "  " + r.latency + "ms" + mark);
    });

    // 切换策略组
    const success = $config.setSelectPolicy(POLICY_GROUP, best.name);

    if (success) {
        console.log("\n✅ 已自动切换「" + POLICY_GROUP + "」到最低延迟节点：");
        console.log("   " + best.name + "  (" + best.latency + "ms)");
    } else {
        console.log("\n❌ 切换策略组失败，请手动选择：" + best.name);
    }

    console.log("\n========== 全部完成 ==========");
    $done();
}