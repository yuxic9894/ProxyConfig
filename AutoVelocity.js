/**
 * AutoVelocity
 *
 * 第一阶段：Google 204 HTTPS 延迟检测
 * 第二阶段：初筛前 24 个节点额外复测 2 次
 * 第三阶段：计算延迟中位数并筛选候选节点
 * 第四阶段：Cloudflare 3MB 下载测速
 * 第五阶段：选择下载速度最快的节点并自动切换
 *
 * 适用环境：Loon
 */

// =====================================================
// 1. 基础配置
// =====================================================

var GROUP = "AutoVelocity";

// Google 204 延迟检测
var LATENCY_URL = "https://www.google.com/generate_204";
var LATENCY_TIMEOUT = 5000;
var LATENCY_CONCURRENCY = 4;

// 初筛后复测数量
var LATENCY_RETEST_COUNT = 24;

// 每个入选节点额外复测次数
var LATENCY_RETEST_TIMES = 2;

// 最低有效样本数
var LATENCY_MIN_SUCCESS = 2;

// 延迟筛选容差
var LATENCY_TOLERANCE = 50;

// Cloudflare 下载测速
var SPEED_URL = "https://speed.cloudflare.com/__down?bytes=";
var DOWNLOAD_BYTES = 3000000;
var DOWNLOAD_TIMEOUT = 15000;
var DOWNLOAD_CONCURRENCY = 2;

// 最多参与下载测速的节点
var MAX_SPEED_TEST_NODES = 12;

// 持久化结果名称
var RESULT_KEY = "AutoVelocity_LastResult";


// =====================================================
// 2. 全局状态
// =====================================================

var finished = false;
var requestId = 0;


// =====================================================
// 3. 日志与结束处理
// =====================================================

function log(message) {
  console.log("[AutoVelocity] " + String(message));
}

function finish() {
  if (finished) return;

  finished = true;

  log("========== AutoVelocity V3 测速结束 ==========");

  $done();
}


// =====================================================
// 4. 通用工具
// =====================================================

function makeCacheKey() {
  requestId++;

  return Date.now() + "_" + requestId;
}

function getBytes(data) {
  if (data === null || data === undefined) {
    return 0;
  }

  if (typeof data === "string") {
    return data.length;
  }

  if (typeof data.byteLength === "number") {
    return data.byteLength;
  }

  if (typeof data.length === "number") {
    return data.length;
  }

  return 0;
}

function getMedian(values) {
  if (!values || values.length === 0) {
    return 0;
  }

  var sorted = values.slice();

  sorted.sort(function(a, b) {
    return a - b;
  });

  var middle = Math.floor(sorted.length / 2);

  if (sorted.length % 2 === 0) {
    return (sorted[middle - 1] + sorted[middle]) / 2;
  }

  return sorted[middle];
}


// =====================================================
// 5. 并发任务池
// =====================================================

function runPool(items, concurrency, worker, complete) {
  var index = 0;
  var active = 0;
  var completed = 0;
  var results = [];

  if (!items || items.length === 0) {
    complete(results);
    return;
  }

  function pump() {
    while (
      active < concurrency &&
      index < items.length
    ) {
      (function(item, currentIndex) {
        active++;

        var callbackCalled = false;

        function workerDone(result) {
          if (callbackCalled) return;

          callbackCalled = true;

          results[currentIndex] = result;

          active--;
          completed++;

          if (completed === items.length) {
            complete(results);
          } else {
            pump();
          }
        }

        try {
          worker(item, workerDone);
        } catch (e) {
          workerDone({
            ok: false,
            error: String(e)
          });
        }

      })(items[index], index);

      index++;
    }
  }

  pump();
}


// =====================================================
// 6. Google 204 延迟检测
// =====================================================

function requestLatency(node, callback) {
  var started = Date.now();
  var callbackCalled = false;

  function done(result) {
    if (callbackCalled) return;

    callbackCalled = true;

    callback(result);
  }

  try {
    $httpClient.get({
      url: LATENCY_URL + "?av=" + makeCacheKey(),
      node: node,
      timeout: LATENCY_TIMEOUT,
      headers: {
        "Cache-Control": "no-cache",
        "Pragma": "no-cache"
      }
    }, function(error, response, data) {

      var elapsed = Date.now() - started;

      var status = response && response.status
        ? response.status
        : 0;

      if (error) {
        done({
          ok: false,
          node: node,
          latency: elapsed,
          error: String(error)
        });

        return;
      }

      // Google generate_204 正常应返回 HTTP 204
      if (status !== 204) {
        done({
          ok: false,
          node: node,
          latency: elapsed,
          error: "HTTP " + status
        });

        return;
      }

      done({
        ok: true,
        node: node,
        latency: elapsed
      });
    });

  } catch (e) {
    done({
      ok: false,
      node: node,
      latency: Date.now() - started,
      error: String(e)
    });
  }
}


// =====================================================
// 7. Cloudflare 下载测速
// =====================================================

function requestDownload(node, bytes, callback) {
  var started = Date.now();
  var callbackCalled = false;

  function done(result) {
    if (callbackCalled) return;

    callbackCalled = true;

    callback(result);
  }

  try {
    $httpClient.get({
      url: SPEED_URL + bytes + "&cache=" + makeCacheKey(),
      node: node,
      timeout: DOWNLOAD_TIMEOUT,
      "binary-mode": true,
      headers: {
        "Cache-Control": "no-cache",
        "Pragma": "no-cache"
      }
    }, function(error, response, data) {

      var elapsed = Date.now() - started;

      var status = response && response.status
        ? response.status
        : 0;

      var received = getBytes(data);

      if (error) {
        done({
          ok: false,
          node: node,
          latency: elapsed,
          bytes: received,
          error: String(error)
        });

        return;
      }

      if (status < 200 || status >= 300) {
        done({
          ok: false,
          node: node,
          latency: elapsed,
          bytes: received,
          error: "HTTP " + status
        });

        return;
      }

      if (received <= 0) {
        done({
          ok: false,
          node: node,
          latency: elapsed,
          bytes: received,
          error: "No download data"
        });

        return;
      }

      // Mbps = bytes * 8 / milliseconds / 1000
      var speed = received * 8 / elapsed / 1000;

      done({
        ok: true,
        node: node,
        latency: elapsed,
        bytes: received,
        speed: speed
      });
    });

  } catch (e) {
    done({
      ok: false,
      node: node,
      latency: Date.now() - started,
      bytes: 0,
      error: String(e)
    });
  }
}


// =====================================================
// 8. 获取策略组真实节点
// =====================================================

function getNodeNames(items) {
  var result = [];

  for (var i = 0; i < items.length; i++) {
    var item = items[i];

    if (typeof item === "string") {
      if (item.length > 0) {
        result.push(item);
      }
    } else if (
      item &&
      item.type === "node" &&
      item.name
    ) {
      result.push(item.name);
    }
  }

  return result;
}


// =====================================================
// 9. 第一阶段：所有节点初筛
// =====================================================

function startInitialLatencyTests(nodes) {
  log("========== 第一阶段：Google 204 初筛 ==========");

  log("节点总数: " + nodes.length);
  log("延迟并发: " + LATENCY_CONCURRENCY);
  log("单次超时: " + LATENCY_TIMEOUT + " ms");

  runPool(
    nodes,
    LATENCY_CONCURRENCY,

    function(node, callback) {
      requestLatency(node, function(result) {

        if (result.ok) {
          log(
            "初筛成功: " + node +
            " | " + result.latency + " ms"
          );
        } else {
          log(
            "初筛失败: " + node +
            " | " + result.error
          );
        }

        callback(result);
      });
    },

    function(results) {
      var valid = [];

      for (var i = 0; i < results.length; i++) {
        if (results[i] && results[i].ok) {
          valid.push({
            node: results[i].node,
            firstLatency: results[i].latency
          });
        }
      }

      log("初筛成功: " + valid.length + "/" + nodes.length);

      if (valid.length === 0) {
        log("所有节点初筛失败，终止任务");
        finish();
        return;
      }

      valid.sort(function(a, b) {
        return a.firstLatency - b.firstLatency;
      });

      // 选取初筛延迟最低的前 N 个节点复测
      var retestNodes = valid.slice(
        0,
        LATENCY_RETEST_COUNT
      );

      log(
        "进入复测的节点数: " +
        retestNodes.length
      );

      startLatencyRetests(retestNodes);
    }
  );
}


// =====================================================
// 10. 第二阶段：延迟复测
// =====================================================

function startLatencyRetests(nodes) {
  log("========== 第二阶段：Google 204 延迟复测 ==========");

  log("复测节点数: " + nodes.length);
  log("额外复测次数: " + LATENCY_RETEST_TIMES);

  var tasks = [];

  for (var i = 0; i < nodes.length; i++) {
    tasks.push(nodes[i]);
  }

  runPool(
    tasks,
    LATENCY_CONCURRENCY,

    function(item, callback) {
      var samples = [item.firstLatency];

      var attempts = 0;

      function next() {
        if (attempts >= LATENCY_RETEST_TIMES) {

          var median = getMedian(samples);

          callback({
            node: item.node,
            samples: samples,
            success: samples.length,
            median: median
          });

          return;
        }

        attempts++;

        requestLatency(item.node, function(result) {

          if (result.ok) {
            samples.push(result.latency);

            log(
              "复测成功: " + item.node +
              " | 第 " + attempts + " 次" +
              " | " + result.latency + " ms"
            );

          } else {
            log(
              "复测失败: " + item.node +
              " | 第 " + attempts + " 次" +
              " | " + result.error
            );
          }

          next();
        });
      }

      next();
    },

    function(results) {
      var valid = [];

      for (var i = 0; i < results.length; i++) {
        var item = results[i];

        if (
          item &&
          item.success >= LATENCY_MIN_SUCCESS
        ) {
          valid.push(item);
        } else if (item) {
          log(
            "节点有效样本不足: " + item.node +
            " | 成功 " + item.success + " 次"
          );
        }
      }

      if (valid.length === 0) {
        log("没有满足最低成功次数的节点");
        finish();
        return;
      }

      valid.sort(function(a, b) {
        return a.median - b.median;
      });

      log("复测有效节点: " + valid.length);

      log("========== 延迟排名 ==========");

      for (var j = 0; j < valid.length; j++) {
        log(
          (j + 1) + ". " + valid[j].node +
          " | 中位数 " + valid[j].median.toFixed(1) + " ms" +
          " | 成功 " + valid[j].success + "/3"
        );
      }

      startLatencyFiltering(valid);
    }
  );
}


// =====================================================
// 11. 第三阶段：延迟筛选
// =====================================================

function startLatencyFiltering(valid) {
  log("========== 第三阶段：延迟筛选 ==========");

  var minLatency = valid[0].median;

  var threshold = minLatency + LATENCY_TOLERANCE;

  var candidates = [];

  log("最低延迟: " + minLatency.toFixed(1) + " ms");

  log("延迟容差: " + LATENCY_TOLERANCE + " ms");

  log("筛选上限: " + threshold.toFixed(1) + " ms");

  for (var i = 0; i < valid.length; i++) {
    if (valid[i].median <= threshold) {
      candidates.push(valid[i]);
    }
  }

  log("延迟合格节点: " + candidates.length);

  if (candidates.length === 0) {
    log("没有符合延迟条件的节点");
    finish();
    return;
  }

  // 先按延迟排序
  candidates.sort(function(a, b) {
    return a.median - b.median;
  });

  // 限制下载测速节点数
  if (candidates.length > MAX_SPEED_TEST_NODES) {
    candidates = candidates.slice(
      0,
      MAX_SPEED_TEST_NODES
    );
  }

  log(
    "实际下载测速节点数: " +
    candidates.length
  );

  startDownloadTests(candidates);
}


// =====================================================
// 12. 第四阶段：Cloudflare 下载测速
// =====================================================

function startDownloadTests(candidates) {
  log("========== 第四阶段：Cloudflare 下载测速 ==========");

  log("测速节点数: " + candidates.length);
  log("下载数据量: " + DOWNLOAD_BYTES + " bytes");
  log("下载并发: " + DOWNLOAD_CONCURRENCY);

  runPool(
    candidates,
    DOWNLOAD_CONCURRENCY,

    function(item, callback) {
      log("开始下载测速: " + item.node);

      requestDownload(
        item.node,
        DOWNLOAD_BYTES,

        function(result) {

          if (!result.ok) {
            log(
              "下载失败: " + item.node +
              " | " + result.error
            );

            callback({
              ok: false,
              node: item.node,
              latency: item.median,
              speed: 0,
              bytes: result.bytes
            });

            return;
          }

          log(
            "下载成功: " + item.node +
            " | 延迟 " + item.median.toFixed(1) + " ms" +
            " | 速度 " + result.speed.toFixed(2) + " Mbps"
          );

          callback({
            ok: true,
            node: item.node,
            latency: item.median,
            speed: result.speed,
            bytes: result.bytes,
            downloadTime: result.latency,
            samples: item.samples
          });
        }
      );
    },

    function(results) {
      var valid = [];

      for (var i = 0; i < results.length; i++) {
        if (results[i] && results[i].ok) {
          valid.push(results[i]);
        }
      }

      if (valid.length === 0) {
        log("所有候选节点下载测速失败，不切换节点");
        finish();
        return;
      }

      valid.sort(function(a, b) {
        return b.speed - a.speed;
      });

      selectBestNode(valid);
    }
  );
}


// =====================================================
// 13. 第五阶段：选择最佳节点并切换
// =====================================================

function selectBestNode(valid) {
  log("========== 下载测速排名 ==========");

  for (var i = 0; i < valid.length; i++) {
    log(
      (i + 1) + ". " + valid[i].node +
      " | " + valid[i].speed.toFixed(2) + " Mbps" +
      " | 延迟 " + valid[i].latency.toFixed(1) + " ms"
    );
  }

  var best = valid[0];

  log("最佳节点: " + best.node);
  log("最佳速度: " + best.speed.toFixed(2) + " Mbps");

  var currentSelected = $config.getSelectedPolicy(GROUP);

  log("当前选择: " + String(currentSelected));

  var switchResult = true;

  if (currentSelected === best.node) {
    log("当前已经是最佳节点，无需切换");
  } else {
    try {
      switchResult = $config.setSelectPolicy(
        GROUP,
        best.node
      );

      log("切换操作返回: " + String(switchResult));

      if (switchResult) {
        log("已请求切换至: " + best.node);
      } else {
        log("切换失败，请检查策略组和节点名称");
      }

    } catch (e) {
      switchResult = false;

      log("切换异常: " + String(e));
    }
  }

  saveResults(valid, best, switchResult);
}


// =====================================================
// 14. 保存测速结果
// =====================================================

function saveResults(valid, best, switchResult) {
  var summary = {
    version: "3.0",
    time: new Date().toISOString(),

    group: GROUP,

    latencyURL: LATENCY_URL,
    downloadURL: SPEED_URL,

    selected: best.node,

    speedMbps: best.speed,
    latencyMs: best.latency,

    switchResult: switchResult,

    tested: valid.length,

    results: valid
  };

  try {
    $persistentStore.write(
      JSON.stringify(summary),
      RESULT_KEY
    );

    log("测速结果已保存");
    log("存储键: " + RESULT_KEY);

  } catch (e) {
    log("结果保存失败: " + String(e));
  }

  log("========== 最终结果 ==========");
  log("策略组: " + GROUP);
  log("最佳节点: " + best.node);
  log("延迟中位数: " + best.latency.toFixed(1) + " ms");
  log("下载速度: " + best.speed.toFixed(2) + " Mbps");
}


// =====================================================
// 15. 主程序
// =====================================================

log("========== AutoVelocity V3 开始 ==========");

log("设备: " + $loon);
log("策略组: " + GROUP);

try {
  var config = JSON.parse(
    $config.getConfig() || "{}"
  );

  var groups = config.all_policy_groups || [];

  if (groups.indexOf(GROUP) === -1) {
    log("错误：找不到策略组 " + GROUP);
    finish();

  } else {

    var currentSelected = $config.getSelectedPolicy(GROUP);

    log("当前选择: " + String(currentSelected));

    $config.getSubPolicies(GROUP, function(text) {

      if (finished) return;

      var items = [];

      try {
        items = JSON.parse(text || "[]");

      } catch (e) {
        log("节点列表解析失败: " + String(e));
        finish();
        return;
      }

      var nodes = getNodeNames(items);

      log("获取到的真实节点数: " + nodes.length);

      if (nodes.length === 0) {
        log("错误：策略组中没有可用节点");
        finish();
        return;
      }

      startInitialLatencyTests(nodes);
    });
  }

} catch (e) {
  log("主程序异常: " + String(e));
  finish();
}