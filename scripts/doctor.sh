#!/bin/bash
# Nexus Chat 环境健康检查：默认输出人类可读文本，--json 输出结构化结果。
# 本脚本只读检查，不自动安装依赖、不修改 lockfile、不打印环境变量值。

set -u

JSON_MODE=false
if [ "${1:-}" = "--json" ]; then
  JSON_MODE=true
fi

CHECK_NAMES=()
CHECK_STATUSES=()
CHECK_MESSAGES=()
CHECK_SUGGESTIONS=()
CRITICAL_COUNT=0
WARN_COUNT=0

add_check() {
  local status="$1"
  local name="$2"
  local message="$3"
  local suggestion="${4:-}"

  CHECK_NAMES+=("$name")
  CHECK_STATUSES+=("$status")
  CHECK_MESSAGES+=("$message")
  CHECK_SUGGESTIONS+=("$suggestion")

  if [ "$status" = "CRITICAL" ]; then
    CRITICAL_COUNT=$((CRITICAL_COUNT + 1))
  elif [ "$status" = "WARN" ]; then
    WARN_COUNT=$((WARN_COUNT + 1))
  fi
}

json_escape() {
  local value="$1"
  value=${value//\\/\\\\}
  value=${value//\"/\\\"}
  printf '%s' "$value"
}

check_node() {
  if ! command -v node >/dev/null 2>&1; then
    add_check "CRITICAL" "Node.js" "未安装或不在 PATH 中" "安装 Node.js LTS，确认版本后写入 Volta 或 .nvmrc，再执行 npm run init"
    return
  fi

  local current expected=""
  current=$(node -v 2>/dev/null)

  if [ -f .nvmrc ]; then
    expected=$(tr -d '[:space:]' < .nvmrc)
  elif [ -f package.json ]; then
    expected=$(node -e "const p=require('./package.json'); process.stdout.write(p.volta && p.volta.node ? p.volta.node : '')" 2>/dev/null)
  fi

  if [ -z "$expected" ]; then
    add_check "WARN" "Node.js 版本" "当前为 ${current}，尚未锁定项目版本" "团队确认 Node.js 版本后，用 Volta pin 或写入 .nvmrc"
    return
  fi

  local current_plain expected_plain
  current_plain=${current#v}
  expected_plain=${expected#v}
  if [ "$current_plain" = "$expected_plain" ] || [[ "$current_plain" == "$expected_plain".* ]]; then
    add_check "OK" "Node.js 版本" "${current}，符合项目锁定版本 ${expected}"
  else
    add_check "CRITICAL" "Node.js 版本" "当前为 ${current}，项目要求 ${expected}" "用 Volta 或 nvm 切换到 ${expected} 后重试"
  fi
}

check_npm() {
  if command -v npm >/dev/null 2>&1; then
    add_check "OK" "npm" "已安装（$(npm -v 2>/dev/null)）"
  else
    add_check "CRITICAL" "npm" "未安装或不在 PATH 中" "安装与项目 Node.js 版本匹配的 npm 后执行 npm run init"
  fi
}

check_dependencies() {
  if [ ! -f package.json ]; then
    add_check "CRITICAL" "项目清单" "缺少 package.json" "在项目根目录恢复 package.json 后执行 npm run init"
    return
  fi

  add_check "OK" "项目清单" "package.json 存在"

  if ! command -v node >/dev/null 2>&1; then
    return
  fi

  local has_dependencies
  has_dependencies=$(node -e "const p=require('./package.json'); const n=Object.keys(p.dependencies||{}).length+Object.keys(p.devDependencies||{}).length; process.stdout.write(n>0?'yes':'no')" 2>/dev/null)

  if [ "$has_dependencies" != "yes" ]; then
    add_check "OK" "依赖状态" "当前未声明第三方依赖；Next.js/ESLint 等将在应用初始化时加入"
    return
  fi

  if [ ! -d node_modules ]; then
    add_check "CRITICAL" "依赖状态" "已声明依赖，但 node_modules 不存在" "执行 npm run init"
    return
  fi

  if npm ls --depth=0 >/dev/null 2>&1; then
    add_check "OK" "依赖状态" "顶层依赖已安装且与 package.json 匹配"
  else
    add_check "CRITICAL" "依赖状态" "依赖缺失、版本不匹配或安装损坏" "执行 npm install；若仍失败，保留错误日志并排查 lockfile"
  fi
}

check_env() {
  if [ -f .env.example ] && [ ! -f .env.local ]; then
    add_check "WARN" "本地环境变量" "存在 .env.example，但缺少 .env.local" "复制 .env.example 为 .env.local，并填写本地开发值"
    return
  fi

  if [ ! -f .env.local ]; then
    add_check "OK" "本地环境变量" "当前未要求 .env.local"
    return
  fi

  local missing=""
  if ! grep -q '^NEXT_PUBLIC_SUPABASE_URL=' .env.local; then
    missing="NEXT_PUBLIC_SUPABASE_URL"
  fi
  if ! grep -q '^NEXT_PUBLIC_SUPABASE_ANON_KEY=' .env.local; then
    missing="${missing:+$missing、}NEXT_PUBLIC_SUPABASE_ANON_KEY"
  fi

  if [ -n "$missing" ]; then
    add_check "WARN" "Supabase 公开配置" ".env.local 缺少：$missing" "只填写项目 URL 与 anon key；service_role 不得进入浏览器代码"
  else
    add_check "OK" "Supabase 公开配置" "公开环境变量名称已配置（未读取或输出其值）"
  fi
}

check_docker() {
  if [ ! -f supabase/config.toml ] && [ ! -f docker-compose.yml ] && [ ! -f docker-compose.yaml ] && [ ! -f compose.yml ] && [ ! -f compose.yaml ]; then
    add_check "OK" "Docker" "项目未声明 Supabase 本地服务或 Docker Compose，跳过"
    return
  fi

  if ! command -v docker >/dev/null 2>&1; then
    add_check "WARN" "Docker" "项目声明了本地服务，但 Docker 不可用" "安装并启动 Docker Desktop，或改用项目约定的 Supabase 云服务"
  elif docker info >/dev/null 2>&1; then
    add_check "OK" "Docker" "Docker 服务正在运行"
  else
    add_check "WARN" "Docker" "Docker 已安装，但服务未运行" "启动 Docker Desktop 后执行 npm run db:start"
  fi
}

check_supabase() {
  if [ ! -f supabase/config.toml ]; then
    return
  fi

  local version=""
  if command -v supabase >/dev/null 2>&1; then
    version=$(supabase --version 2>/dev/null)
  elif [ -x node_modules/.bin/supabase ]; then
    version=$(node_modules/.bin/supabase --version 2>/dev/null)
  fi

  if [ -n "$version" ]; then
    add_check "OK" "Supabase CLI" "已安装（${version}）"
  else
    add_check "CRITICAL" "Supabase CLI" "未安装或本地依赖尚未安装" "执行 npm run init 后重试"
  fi

  if ! command -v curl >/dev/null 2>&1; then
    add_check "WARN" "Supabase 本地服务" "缺少 curl，无法检查服务可达性" "安装 curl，或启动服务后人工确认 API 可访问"
    return
  fi

  local url="http://127.0.0.1:54321"
  if [ -f .env.local ]; then
    local configured_url
    configured_url=$(grep '^NEXT_PUBLIC_SUPABASE_URL=' .env.local | cut -d= -f2-)
    if [ -n "$configured_url" ]; then
      url="$configured_url"
    fi
  fi

  if curl -sS -o /dev/null --max-time 2 "${url}/" >/dev/null 2>&1; then
    add_check "OK" "Supabase 本地服务" "API 地址可连接（未输出地址或密钥）"
  else
    add_check "WARN" "Supabase 本地服务" "API 地址当前不可连接" "启动 Docker Desktop 后执行 npm run db:start"
  fi
}

print_console() {
  local i status suggestion
  printf 'Nexus Chat 环境健康检查\n\n'
  for ((i = 0; i < ${#CHECK_NAMES[@]}; i++)); do
    status=${CHECK_STATUSES[$i]}
    printf '[%-8s] %s: %s\n' "$status" "${CHECK_NAMES[$i]}" "${CHECK_MESSAGES[$i]}"
    suggestion=${CHECK_SUGGESTIONS[$i]}
    if [ -n "$suggestion" ]; then
      printf '  建议: %s\n' "$suggestion"
    fi
  done
}

print_json() {
  local overall="OK"
  if [ "$CRITICAL_COUNT" -gt 0 ]; then
    overall="CRITICAL"
  elif [ "$WARN_COUNT" -gt 0 ]; then
    overall="WARN"
  fi

  printf '{\n  "status": "%s",\n  "checks": [\n' "$overall"
  local i suggestion_json
  for ((i = 0; i < ${#CHECK_NAMES[@]}; i++)); do
    suggestion_json="null"
    if [ -n "${CHECK_SUGGESTIONS[$i]}" ]; then
      suggestion_json="\"$(json_escape "${CHECK_SUGGESTIONS[$i]}")\""
    fi
    printf '    {"name":"%s","status":"%s","message":"%s","suggestion":%s}' \
      "$(json_escape "${CHECK_NAMES[$i]}")" \
      "${CHECK_STATUSES[$i]}" \
      "$(json_escape "${CHECK_MESSAGES[$i]}")" \
      "$suggestion_json"
    if [ "$i" -lt $((${#CHECK_NAMES[@]} - 1)) ]; then
      printf ','
    fi
    printf '\n'
  done
  printf '  ]\n}\n'
}

check_node
check_npm
check_dependencies
check_env
check_docker
check_supabase

if [ "$JSON_MODE" = true ]; then
  print_json
else
  print_console
fi

if [ "$CRITICAL_COUNT" -gt 0 ]; then
  exit 1
fi
exit 0
