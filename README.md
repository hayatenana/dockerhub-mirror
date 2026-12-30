# Docker Hub 镜像代理（Cloudflare Pages）

一个部署在 Cloudflare Pages 上的只读、仅拉取（pull-only）Docker Hub 镜像代理。项目无广告、无统计脚本、无外链推广，只使用 Cloudflare Pages Advanced Mode 的单个 `_worker.js` 文件，无需构建步骤。

当前部署地址：<https://docker.shiran.icu>（备用：<https://dockerhub-mirror-6m5.pages.dev>）

## 功能

- 仅允许 `GET`、`HEAD`、`OPTIONS`；`POST`、`PUT`、`PATCH`、`DELETE` 等写方法返回 `405`，不支持 push 或删除。
- `GET /v2/` 直接返回 `200` 和 `Docker-Distribution-Api-Version: registry/2.0`，不依赖上游的 `401` 握手。
- 转发 `/v2/<path>` 到 Docker Hub，自动为单段官方镜像名补 `library/`（例如 `/v2/nginx/manifests/latest` 转发到上游 `/v2/library/nginx/manifests/latest`）。
- 由 Worker 服务端向 `auth.docker.io` 获取上游令牌，客户端拿到的 `/token` 只是占位令牌。
- 对镜像 blob 的上游 `3xx` 跳转改写为同域 `/_cdn/...`，只放行 Docker/Cloudflare Storage/AWS S3 相关 HTTPS 主机。
- 所有上游请求异常统一返回结构化 `502` JSON，不向客户端暴露底层异常或凭据。

## 目录结构

```text
docker-pages-mirror/
├── public/
│   └── _worker.js       # Pages Advanced Mode 单文件 ES module Worker
├── tests/
│   └── test_worker.mjs  # 纯 Node 离线测试（mock fetch）
├── check.py             # 语法检查 + 测试，总入口
├── wrangler.toml
└── README.md
```

## 部署方式

以下命令中的 `<你的 Pages 域名>` 请替换为部署后实际分配的域名，例如 `dockerhub-mirror.pages.dev`。

### 方式一：Cloudflare Pages 直传

在 Cloudflare Dashboard 创建 Pages 项目并使用 Direct Upload，上传 `public` 目录；或在项目根目录执行：

```bash
npx wrangler pages deploy public --project-name dockerhub-mirror
```

`wrangler.toml` 已指定 `pages_build_output_dir = "./public"`。无需设置构建命令，`public/_worker.js` 会被 Pages 自动识别为 Advanced Mode Worker。

### 方式二：Git 连接

1. 将本目录内容推送到 Git 仓库。
2. 在 Cloudflare Dashboard 的 Pages 中连接该仓库。
3. 框架预设选择 `None`，构建命令留空，构建输出目录填写 `public`。
4. 保存并触发部署。根目录使用 `/`。

## Docker 使用方法

### 直接拉取

```bash
docker pull <你的 Pages 域名>/nginx
docker pull <你的 Pages 域名>/bitnami/nginx
```

第一条对应官方单段镜像名，Worker 会在访问上游时自动补上 `library/`；第二条保留命名空间 `bitnami/nginx`。

### 配置为 Docker 镜像加速

编辑 `/etc/docker/daemon.json`（如果已有其他配置请合并，不要直接覆盖）：

```json
{
  "registry-mirrors": ["https://<你的 Pages 域名>"]
}
```

保存后重启 Docker，再按普通方式拉取：

```bash
sudo systemctl restart docker
docker pull nginx
```

也可以直接验证接口：

```bash
curl -i https://<你的 Pages 域名>/healthz
curl -i https://<你的 Pages 域名>/v2/
```

## 接口说明

| 路径 | 方法 | 说明 |
| --- | --- | --- |
| `/` | GET / HEAD | 中文使用说明页 |
| `/healthz` | GET / HEAD | 健康检查，返回 `{ "ok": true, "service": "docker-pages-mirror" }` |
| `/v2`、`/v2/` | GET / HEAD | Registry v2 入口，返回 `200` |
| `/token`、`/v2/token` | GET / HEAD | 返回 `{ token: "proxy", access_token: "proxy", expires_in: 300, issued_at }` 占位令牌 |
| `/v2/<path>` | GET / HEAD | 拉取 manifest、blob、tags、referrers 等上游内容 |
| `/_cdn/<host><path+query>` | GET / HEAD | 按白名单回源 CDN，支持 Range |
| 其他路径 | GET / HEAD | `404` 结构化 JSON |
| 任意路径 | OPTIONS | `204` CORS 预检 |

## 环境变量

在 Cloudflare Pages 项目的 Settings → Variables and Secrets 中配置，不要写入仓库：

| 名称 | 必填 | 说明 |
| --- | --- | --- |
| `DH_USERNAME` | 否 | Docker Hub 用户名；用于向 `auth.docker.io` 获取上游令牌 |
| `DH_PASSWORD` | 否 | Docker Hub 密码或访问令牌；仅在 `DH_USERNAME` 同时存在时生效 |

- 两个变量都配置时：Worker 使用 `Basic` 认证向 `auth.docker.io` 换取真实上游令牌，真实令牌仅保存在 Worker 内存并用于向 `registry-1.docker.io` 发起请求。
- 未配置或只配置其中一个时：按匿名方式获取上游令牌。
- 这些变量用于 Worker 访问上游，不是客户端登录凭据；客户端传给 Worker 的 `Authorization` 不会转发到上游或 CDN，`/token` 也绝不会返回真实上游令牌。
- 日志、响应和源码中不写入上述凭据或真实令牌。

## 实现说明

- 上游令牌缓存位于单个 Worker isolate 的内存 `Map` 中，键为 `用户名|scope`（匿名时为 `anonymous|scope`），最多 1000 条，按 `expires_in - 60` 秒计算缓存有效期；失败时做 30 秒负缓存。缓存不会跨 isolate 共享，重启后清空。
- 上游返回 `401` 且 `WWW-Authenticate` 带有与当前不同的 `scope` 时，按新 `scope` 重新取令牌并仅重试一次；仍为 `401` 时把 `realm` 改写为 `https://<本次请求的 host>/token`。
- 上游 `301/302/303/307/308` 带 `Location` 时，仅接受 HTTPS 且主机命中以下白名单的地址：`docker.com`、`*.docker.com`、`docker.io`、`*.docker.io`、`*.cloudflarestorage.com`、`*.amazonaws.com`。命中后改写为同域 `/_cdn/<host><path+query>`，否则返回 `502`。
- 只转发允许的请求头：`accept`、`accept-encoding`、`user-agent`、`range`、`if-range`、`if-none-match`、`if-modified-since`；CDN 请求转发 `range`、`if-range`、`if-none-match`、`if-modified-since`、`user-agent`。
- 响应头按白名单转发必要字段，移除 `docker-ratelimit-source` 及 hop-by-hop 头，并统一添加 `access-control-allow-origin: *`。
- 无 Node API、无 `process`、无文件系统依赖，只使用 Web 标准 API，兼容 Cloudflare Pages Functions 的 module worker 形式。

## 限制

- 仅提供镜像拉取，不提供 push、删除、客户端登录、权限隔离或私有仓库访问控制。若配置了可访问私有仓库的 DH 凭据，任何能访问本服务的人都可按仓库名拉取该账号可读的内容；建议使用仅用于公开拉取或权限受限的专用账号，并妥善保管 `DH_USERNAME` 与 `DH_PASSWORD`。
- 不是通用反代：`/v2/` 与 `/_cdn/` 的路由和主机白名单固定，不能代理任意外部站点。
- 仍受 Docker Hub 自身拉取限流、Cloudflare 请求/CPU/时长限制影响；配置 `DH_USERNAME` 与 `DH_PASSWORD` 只改变 Worker 访问上游时使用的账号，不保证绕过限流。
- `/token` 与 `/v2/token` 返回的始终是占位令牌 `proxy`，不是可用的 Docker Hub 令牌。
- 上游 CDN 跳转若不在白名单内会直接返回 `502`；遇到 Docker Hub 调整 CDN 域名时需同步更新白名单。
- 仓库内只包含源码与离线测试；未在部署前连接真实 Docker Hub，也未执行任何 Cloudflare 或 GitHub 操作。

## 本地校验

需要本机已安装 Node.js（建议 22 及以上；本项目在 Node.js 24 验证）与 Python 3：

```bash
python check.py
```

`check.py` 依次执行：

1. `node --check public/_worker.js` 语法检查；
2. 检查 `public/_worker.js` 行数不超过 450 行；
3. `node tests/test_worker.mjs` 纯离线测试（使用 mock `globalThis.fetch`，不访问外网）。

全部通过时末尾输出 `DOCKER_MIRROR_OK`。测试覆盖首页与接口、方法限制、自动补 `library/`、令牌缓存、`401` scope 重试与 realm 改写、`307` 改写与 CDN Range 回源、CDN 白名单、Basic 凭据不泄露、上游异常 `502`、HEAD 无响应体等行为。
