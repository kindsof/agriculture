#!/bin/sh
# 跑前端运行时冒烟检查（jsdom 真执行页面 JS）。
#
#   tests/run_dom.sh            # 需要检索服务在跑
#   BASE_URL=... tests/run_dom.sh
#
# 为什么单独一个脚本：这台 VM 没有浏览器，node 也只有系统自带的 v10（解析不了
# ?. 这类语法），所以 node 与 jsdom 都装在仓库外：
#   /home/zjz/nongye/.node20    node v20（npmmirror 解包，不需要 root）
#   /home/zjz/nongye/.jsdom     jsdom 24（npm i --registry=npmmirror）
# CI（GitHub Actions）没有这两样，dom_smoke.mjs 就不会被 unittest 拉起，
# 那里由 tests/test_web_scripts.py 的 node --check 兜住语法这一类。
set -e
cd "$(dirname "$0")/.."

NODE=${NODE_BIN:-/home/zjz/nongye/.node20/bin/node}
BASE=${BASE_URL:-http://127.0.0.1:52346}

[ -x "$NODE" ] || { echo "找不到 node：$NODE（装法见本文件注释）"; exit 2; }
[ -d "${JSDOM_DIR:-/home/zjz/nongye/.jsdom}/node_modules/jsdom" ] \
  || { echo "找不到 jsdom：跑 cd /home/zjz/nongye/.jsdom && npm i jsdom@24 --registry=https://registry.npmmirror.com"; exit 2; }
curl -sf -m 5 "$BASE/api/health" >/dev/null \
  || { echo "检索服务没在 $BASE 上跑：./corpus/run_api.sh start"; exit 2; }

NODE_BIN="$NODE" exec "$NODE" tests/dom_smoke.mjs
