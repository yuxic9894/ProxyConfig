/**
 * MagicRule Health Check
 * Platform: Loon
 *
 * 检测网站 HTTP 状态：
 * HTTP 200：发送通知，点击后更新 Loon 订阅
 * 其他状态：不执行更新，保留现有规则
 */

const CONFIG = {
    url: "https://magicrule.pages.dev/",
    timeout: 10000,
    updateURL: "loon://update?sub=all"
};

$httpClient.get({
    url: CONFIG.url,
    timeout: CONFIG.timeout,
    headers: {
        "User-Agent": "Loon-MagicRule-HealthCheck/1.0",
        "Cache-Control": "no-cache"
    },
    "auto-redirect": true
}, function (error, response, data) {

    // 网络请求失败
    if (error || !response) {
        console.log("[MagicRule] 检测失败：" + (error || "无响应"));

        $notification.post(
            "MagicRule",
            "网站检测失败",
            "网络请求异常，未执行订阅更新。原有规则保持不变。"
        );

        $done();
        return;
    }

    const status = response.status;

    // 只有 HTTP 200 才允许进入更新流程
    if (status === 200) {

        console.log("[MagicRule] HTTP 200，网站可用");

        $notification.post(
            "MagicRule",
            "网站状态正常",
            "HTTP 200：服务器成功返回页面。点击此通知更新 Loon 全部订阅。",
            {
                openUrl: CONFIG.updateURL
            }
        );

    } else {

        console.log("[MagicRule] HTTP " + status + "，停止更新");

        $notification.post(
            "MagicRule",
            "网站状态异常",
            "HTTP " + status + "：未执行订阅更新，原有规则保持不变。"
        );
    }

    $done();
});