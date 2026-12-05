/**
 * AutoVelocity V2 自动延迟 + 下载速度择优
 *
 * 流程：
 * 1. 获取 AutoVelocity 中的真实节点
 * 2. 第一阶段：所有节点进行一次延迟初筛
 * 3. 第二阶段：延迟排名前 24 的节点额外复测两次
 * 4. 使用三次采样的中位数计算最终延迟
 * 5. 筛选最低延迟 + 50ms 的候选节点
 * 6. 最多选取 12 个节点进行下载测速
 * 7. 选择下载速度最高的节点
 * 8. 自动切换策略组并保存结果
 */

var GROUP = "AutoVelocity";

// =========================
// 延迟测试
// =========================

var LATENCY_BYTES = 1024;
var LATENCY_TIMEOUT = 5000;
var LATENCY_CONCURRENCY = 4;

// 进入复测的节点数量
var LATENCY_REFINE_NODES = 24;

// 初筛后，每个节点额外复测次数
var LATENCY_REPEAT = 2;

// 至少需要成功多少次才保留节点
var LATENCY_MIN_SUCCESS = 2;

// 自动选路条件
var LATENCY_TOLERANCE = 50;

// =========================
// 下载测速
// =========================

var DOWNLOAD_BYTES = 3000000;
var DOWNLOAD_TIMEOUT = 15000;
var DOWNLOAD_CONCURRENCY = 2;

var MAX_SPEED_TEST_NODES = 12;

// =========================
// Cloudflare
// =========================

var SPEED_URL = "https://speed.cloudflare.com/__down?bytes=";

var finished = false;
var requestId = 0;

// =========================
// 日志
// =========================

function log(message) {
  console.log("[AutoVelocity] " + String(message));
}

// =========================
// 任务结束
// =========================

function finish() {
  if (finished) return;

  finished = true;

  log("========== 测速任务结束 ==========");

  $done();
}

// =========================
// 字节长度
// =========================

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

// =========================
// URL
// =========================

function makeURL(bytes) {
  requestId++;

  return SPEED_URL +
    bytes +
    "&cache=" +
    Date.now() +
    "_" +
    requestId;
}

// =========================
// HTTP 请求
// =========================

function requestNode(node, bytes, timeout, callback) {
  var started = Date.now();
  var called = false;

  function done(result) {
    if (called) return;

    called = true;
    callback(result);
  }

  try {
    $httpClient.get({
      url: makeURL(bytes),
      node: node,
      timeout: timeout,
      "binary-mode": true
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
          error: "Empty response"
        });

        return;
      }

      // 防止超出预期的异常耗时进入延迟排名
      if (elapsed > timeout + 1000) {
        done({
          ok: false,
          node: node,
          latency: elapsed,
          bytes: received,
          error: "Elapsed time exceeded timeout"
        });

        return;
      }

      done({
        ok: true,
        node: node,
        latency: elapsed,
        bytes: received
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

// =========================
// 并发任务队列
// =========================

function runPool(items, concurrency, worker, complete) {
  var index = 0;
  var active = 0;
  var completed = 0;
  var results = [];

  if (items.length === 0) {
    complete(results);
    return;
  }

  function pump() {
    if (finished) return;

    while (
      active < concurrency &&
      index < items.length
    ) {
      (function(item, currentIndex) {

        active++;

        var called = false;

        function done(result) {
          if (called) return;

          called = true;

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
          worker(item, done);
        } catch (e) {
          log("任务异常: " + String(e));

          done({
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

// =========================
// 节点名称提取
// =========================

function getNodeNames(items) {
  var result = [];

  for (var i = 0; i < items.length; i++) {
    var item = items[i];
    var name = null;

    if (typeof item === "string") {
      name = item;
    } else if (
      item &&
      item.type === "node" &&
      item.name
    ) {
      name = item.name;
    }

    if (name && result.indexOf(name) === -1) {
      result.push(name);
    }
  }

  return result;
}

// =========================
// 中位数
// =========================

function median(values) {
  if (!values || values.length === 0) {
    return 0;
  }

  var sorted = values.slice().sort(function(a, b) {
    return a - b;
  });

  var middle = Math.floor(sorted.length / 2);

  if (sorted.length % 2 === 0) {
    return (
      sorted[middle - 1] +
      sorted[middle]
    ) / 2;
  }

  return sorted[middle];
}

// =========================
// 延迟复测
// =========================

function refineLatency(initialResults, currentSelected) {

  initialResults.sort(function(a, b) {
    return a.latency - b.latency;
  });

  var targets = initialResults.slice(
    0,
    LATENCY_REFINE_NODES
  );

  log("进入延迟复测阶段");
  log("复测节点数量: " + targets.length);
  log("每个节点额外测试: " + LATENCY_REPEAT + " 次");

  runPool(
    targets,
    LATENCY_CONCURRENCY,

    function(item, callback) {

      var samples = [item.latency];
      var failures = 0;
      var round = 0;

      function next() {

        if (round >= LATENCY_REPEAT) {

          var successCount = samples.length;

          if (successCount < LATENCY_MIN_SUCCESS) {

            log(
              "复测不合格: " + item.node +
              " | 成功 " + successCount +
              "/" + (LATENCY_REPEAT + 1)
            );

            callback({
              ok: false,
              node: item.node,
              latency: 0,
              samples: samples,
              failures: failures
            });

            return;
          }

          var finalLatency = median(samples);

          log(
            "复测结果: " + item.node +
            " | 中位延迟 " + finalLatency.toFixed(1) +
            " ms" +
            " | 成功 " + successCount +
            "/" + (LATENCY_REPEAT + 1)
          );

          callback({
            ok: true,
            node: item.node,
            latency: finalLatency,
            samples: samples,
            failures: failures
          });

          return;
        }

        round++;

        requestNode(
          item.node,
          LATENCY_BYTES,
          LATENCY_TIMEOUT,
          function(result) {

            if (result.ok) {
              samples.push(result.latency);
            } else {
              failures++;

              log(
                "复测失败: " + item.node +
                " | " + result.error
              );
            }

            next();
          }
        );
      }

      next();
    },

    function(refinedResults) {

      var valid = [];

      for (var i = 0; i < refinedResults.length; i++) {
        if (
          refinedResults[i] &&
          refinedResults[i].ok
        ) {
          valid.push(refinedResults[i]);
        }
      }

      if (valid.length === 0) {
        log("所有复测节点均不合格，不切换节点");
        finish();
        return;
      }

      valid.sort(function(a, b) {
        return a.latency - b.latency;
      });

      var minLatency = valid[0].latency;

      var threshold =
        minLatency + LATENCY_TOLERANCE;

      var candidates = [];

      for (var j = 0; j < valid.length; j++) {
        if (valid[j].latency <= threshold) {
          candidates.push(valid[j]);
        }
      }

      log("复测成功节点: " + valid.length);
      log("最低中位延迟: " + minLatency.toFixed(1) + " ms");
      log("延迟筛选上限: " + threshold.toFixed(1) + " ms");
      log("符合条件节点: " + candidates.length);

      startDownloadTests(
        candidates,
        currentSelected
      );
    }
  );
}

// =========================
// 下载测速
// =========================

function startDownloadTests(candidates, currentSelected) {

  log("进入下载速度测试阶段");

  candidates.sort(function(a, b) {
    return a.latency - b.latency;
  });

  if (candidates.length > MAX_SPEED_TEST_NODES) {

    candidates = candidates.slice(
      0,
      MAX_SPEED_TEST_NODES
    );
  }

  log("实际下载测速节点数: " + candidates.length);

  runPool(
    candidates,
    DOWNLOAD_CONCURRENCY,

    function(item, callback) {

      log("下载测速: " + item.node);

      requestNode(
        item.node,
        DOWNLOAD_BYTES,
        DOWNLOAD_TIMEOUT,

        function(result) {

          if (!result.ok) {

            log(
              "下载失败: " + item.node +
              " | " + result.error
            );

            callback({
              ok: false,
              node: item.node,
              latency: item.latency,
              speed: 0,
              bytes: result.bytes
            });

            return;
          }

          // Mbps = bytes * 8 / milliseconds / 1000
          var speed =
            result.bytes * 8 /
            result.latency / 1000;

          log(
            "下载结果: " + item.node +
            " | 延迟 " + item.latency.toFixed(1) + " ms" +
            " | 速度 " + speed.toFixed(2) + " Mbps"
          );

          callback({
            ok: true,
            node: item.node,
            latency: item.latency,
            speed: speed,
            bytes: result.bytes
          });
        }
      );
    },

    function(speedResults) {

      var valid = [];

      for (var i = 0; i < speedResults.length; i++) {
        if (
          speedResults[i] &&
          speedResults[i].ok
        ) {
          valid.push(speedResults[i]);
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

      var best = valid[0];

      log("========== 下载测速排名 ==========");

      for (var j = 0; j < valid.length; j++) {

        log(
          (j + 1) + ". " + valid[j].node +
          " | " + valid[j].speed.toFixed(2) + " Mbps" +
          " | 延迟 " + valid[j].latency.toFixed(1) + " ms"
        );
      }

      log("最终选择: " + best.node);
      log("最终速度: " + best.speed.toFixed(2) + " Mbps");

      if (currentSelected === best.node) {

        log("当前已经是最佳节点，无需切换");

      } else {

        try {

          var changed = $config.setSelectPolicy(
            GROUP,
            best.node
          );

          log("切换操作返回: " + String(changed));

          if (changed) {
            log("已切换至: " + best.node);
          } else {
            log("切换失败，请检查策略组和节点名称");
          }

        } catch (e) {

          log("策略组切换异常: " + String(e));
        }
      }

      var summary = {
        time: new Date().toISOString(),
        group: GROUP,
        selected: best.node,
        speedMbps: best.speed,
        latencyMs: best.latency,
        tested: valid.length,
        latencyTolerance: LATENCY_TOLERANCE,
        results: valid
      };

      try {

        var saved = $persistentStore.write(
          JSON.stringify(summary),
          "AutoVelocity_LastResult"
        );

        log("测速结果保存状态: " + String(saved));

      } catch (e) {

        log("结果保存失败: " + String(e));
      }

      finish();
    }
  );
}

// =========================
// 第一阶段：全节点初筛
// =========================

function startLatencyTests(nodes, currentSelected) {

  log("开始第一阶段延迟测试");
  log("节点总数: " + nodes.length);
  log("并发数: " + LATENCY_CONCURRENCY);

  runPool(
    nodes,
    LATENCY_CONCURRENCY,

    function(node, callback) {

      requestNode(
        node,
        LATENCY_BYTES,
        LATENCY_TIMEOUT,

        function(result) {

          if (result.ok) {

            log(
              "初筛延迟: " + node +
              " | " + result.latency + " ms"
            );

            callback({
              ok: true,
              node: node,
              latency: result.latency
            });

          } else {

            log(
              "初筛失败: " + node +
              " | " + result.error
            );

            callback({
              ok: false,
              node: node,
              latency: 0
            });
          }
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

      log(
        "初筛成功: " +
        valid.length + "/" + nodes.length
      );

      if (valid.length === 0) {
        log("没有可用节点，保留当前选择");
        finish();
        return;
      }

      valid.sort(function(a, b) {
        return a.latency - b.latency;
      });

      log("初筛最低延迟: " + valid[0].latency + " ms");

      refineLatency(
        valid,
        currentSelected
      );
    }
  );
}

// =========================
// 主程序
// =========================

log("========== AutoVelocity V2 开始 ==========");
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

    var currentSelected =
      $config.getSelectedPolicy(GROUP);

    log("当前选择: " + String(currentSelected));

    $config.getSubPolicies(
      GROUP,
      function(text) {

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

        startLatencyTests(
          nodes,
          currentSelected
        );
      }
    );
  }

} catch (e) {

  log("脚本异常: " + String(e));
  finish();
}
