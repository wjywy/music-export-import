# 部署：挂到现有站点 /tool/music

目标地址：

```text
https://a2a-platform.com/tool/music/
```

公共工具入口 `/tool/` 是独立静态页，文件和反代顺序见 [tool/README.md](../tool/README.md)；它不能覆盖 `/tool/music/`。

架构：

```text
浏览器
  └─ https://a2a-platform.com/tool/music/     （现有站点 Caddy，已有证书）
       └─ 127.0.0.1:8090                      （本项目的 web 容器）
            ├─ /assets/*                      前端静态文件
            └─ /api/*                         转发到 api 容器
                 └─ MySQL（仅容器网络）
```

前端和 API 同一个域名，**不需要额外域名、不需要 CORS、不需要再起 TLS 服务**。

## 一、代码已经按子路径改好

- Vite `base`：`/tool/music/`
- React Router `basename`：`/tool/music`
- API 默认地址：`/tool/music/api`
- 页面内所有 `/app`、`/login` 链接都会自动带 `/tool/music` 前缀
- 生产构建通过 `VITE_BASE` 注入，开发环境仍然是 `/`

## 二、服务器启动

```bash
git clone git@github.com:wjywy/music-export-import.git /home/admin/dukou
cd /home/admin/dukou
cp .env.production.example .env.production
```

编辑 `.env.production`：

```dotenv
MYSQL_ROOT_PASSWORD=强密码
DB_PASSWORD=强密码
JWT_SECRET=openssl rand -base64 32
CREDENTIALS_SECRET=openssl rand -base64 32

VITE_BASE=/tool/music/
WEB_ORIGIN=https://a2a-platform.com
WEB_BASE_URL=https://a2a-platform.com/tool/music
WEB_PORT=8090
WEB_BIND=127.0.0.1
NPM_REGISTRY=https://registry.npmmirror.com

# 默认 PC 扫码：传统二维码和独立后端会话，不需要申请 AppID
NETEASE_QR_PROVIDER=pc
# 个人 CLI 授权可选；需显式改为 openapi，并确认应用授权范围
NETEASE_OPENAPI_APP_ID=
NETEASE_OPENAPI_APP_KEY=
# 单行 PKCS#8 Base64 私钥，或用 \n 分隔的 RSA PEM
NETEASE_OPENAPI_PRIVATE_KEY=

# Apple Music 站内直写（可选）：自动签发开发者 token（推荐）
# 不配置 APPLE_MUSIC_* 时，前端使用 Soundiiz 免费导入
APPLE_MUSIC_STOREFRONT=cn
APPLE_MUSIC_TEAM_ID=
APPLE_MUSIC_KEY_ID=
# .p8 内容；换行写成 \n
APPLE_MUSIC_PRIVATE_KEY=
# 也可以改为手工 JWT：APPLE_MUSIC_TOKEN=
```

默认使用 `NETEASE_QR_PROVIDER=pc`。渡口生成传统 `/login?codekey=` 二维码，由后端每 3 秒至多查询一次，复用该用户独立的设备与 Cookie 会话；收到扫码确认及登录 Cookie 后加密保存。手机用户可长按保存或截图，在网易云扫一扫中从相册识别，确认后回到渡口自动检查。二维码在渡口最多展示 3 分钟，网易云可能提前使其失效。这一可见流程参考 Soundiiz，不代表已知其私有后端实现，也不保证所有账号都能通过平台风控。

备用官网浏览器模式可设置 `NETEASE_QR_PROVIDER=browser`，需可运行的 Chromium，二维码最多保留 2 分钟。镜像已安装 Chromium，`CHROME_PATH` 可保持默认值。配置 `NETEASE_OPENAPI_*` 不会自动切换新二维码来源。

官方 API 扫码需显式设置 `NETEASE_QR_PROVIDER=openapi`，使用 `https://openapi.music.163.com`，二维码最多保留 5 分钟。取码与轮询复用同一设备的匿名令牌，每 3 秒轮询一次；扫码成功后停止轮询，再读取账号资料。若资料接口返回 `301`，页面会说明账号资料授权受限，不会把它显示为二维码过期。个人应用的账号及接口授权范围有限，不能假定创建者申请一次 AppID 就允许任意用户扫码接入。`NETEASE_OPENAPI_*` 只在服务器配置。切换二维码模式不删除已有账号凭据，后续读写继续使用该账号原先保存的会话；断开后重新扫码才会使用新模式。真实应用凭证和用户授权令牌不要提交到仓库。

Apple Music 的 `APPLE_MUSIC_*` 变量会传给 API 容器；`APPLE_MUSIC_PRIVATE_KEY` 里的 `$` 等字符不要做 shell 展开。配置后用 `GET /api/platforms/apple/config` 确认 `configured: true`。

启动：

```bash
sudo docker compose -p dukou -f docker-compose.prod.yml --env-file .env.production up -d --build
```

确认容器：

```bash
sudo docker compose -p dukou -f docker-compose.prod.yml --env-file .env.production ps
curl http://127.0.0.1:8090/api/health
```

## 三、现有站点反向代理

### 当前服务器：Caddy

配置文件在 `/home/admin/caddy/Caddyfile`，是挂进 `caddy` 容器的。在 `a2a-platform.com { ... }` 里、默认 `handle` 之前加：

```caddyfile
  redir /tool /tool/ 308
  redir /tool/music /tool/music/ 308

  # 渡口：去掉 /tool/music 前缀后交给容器里的 nginx
  handle_path /tool/music/* {
    reverse_proxy 127.0.0.1:8090
  }

  # /tool/ 工具入口：静态文件已经打进 web 镜像的 /tool/
  handle /tool/* {
    reverse_proxy 127.0.0.1:8090
  }
```

`handle_path` 会去掉 `/tool/music` 前缀，再交给 web 容器，所以容器内部仍然按 `/` 和 `/api` 工作。

```bash
sudo docker exec caddy caddy reload \
  --config /etc/caddy/Caddyfile \
  --adapter caddyfile
```

### 如果站点用 nginx

在 `a2a-platform.com` 的 `server { ... }` 里加：

```nginx
location = /tool {
    return 301 /tool/;
}

location = /tool/music {
    return 301 /tool/music/;
}

# 工具入口：web 容器里的 /tool/
location /tool/ {
    proxy_pass http://127.0.0.1:8090;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}

location /tool/music/ {
    proxy_pass http://127.0.0.1:8090/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 300s;
    proxy_send_timeout 300s;
    proxy_buffering off;
}
```

`proxy_pass` 末尾的 `/` 不能丢。改完：

```bash
sudo nginx -t
sudo systemctl reload nginx
```

## 四、验证

```bash
curl -I https://a2a-platform.com/tool/
curl -I https://a2a-platform.com/tool/music/
curl -fsS https://a2a-platform.com/tool/music/api/health
```

- `/tool/` 返回 200，且能看到渡口卡片；
- `/tool/tools.js` 返回 200；
- `/tool/music/` 返回 200；
- `/tool/music/api/health` 返回 `{"ok":true,...}`；
- 直接刷新 `/tool/music/app` 不 404；
- 注册、导入、扫码迁移走通。

SEO 相关：

```bash
curl -fsS https://a2a-platform.com/tool/music/ | grep -q 'rel="canonical"'
curl -fsS https://a2a-platform.com/tool/music/robots.txt
curl -fsS https://a2a-platform.com/tool/music/sitemap.xml
curl -fsSI https://a2a-platform.com/tool/music/og-image.png
```

根域名 `https://a2a-platform.com/robots.txt` 里还应有一行
`Sitemap: https://a2a-platform.com/tool/music/sitemap.xml`。完整的 SEO 说明、
结构化数据与搜索引擎提交步骤见 [docs/seo.md](seo.md)。

## 五、更新

```bash
cd /home/admin/dukou
git pull --ff-only origin main
bash scripts/deploy-prod.sh
```

脚本沿用现有 `.env.production`，先依次构建 API 和 web 镜像以降低内存峰值，等数据库和 API 健康后重新创建 web，最后通过 web 检查 API 健康状态。web 必须在 API 更新后重新创建，让 nginx 使用新的 API 容器地址。脚本保留 MySQL 数据卷，migration 在 API 启动前自动执行。

这次的实时进度需要同时更新 API 和 web。API 通过已认证的 POST 请求返回 `text/event-stream`；浏览器请求 JSON 时保留原来的返回格式。容器 nginx 会转发 `X-Accel-Buffering: no`，当前 Caddy 可直接转发进度。若使用其他 nginx 反代，按上面的配置关闭响应缓冲。

默认 PC 扫码只需 `NETEASE_QR_PROVIDER=pc`，不需要 Chromium 或开放平台凭证；`browser` 是需要 Chromium 的备用模式。只有显式选择 `openapi` 或 H5 授权才需要服务器 `.env.production` 中的 `NETEASE_OPENAPI_*`。本地授权保存在本地数据库，服务器部署后需在服务器页面扫码连接一次。不要用本地 `.env` 覆盖服务器的数据库密码或加密密钥。

## 六、备份

```bash
set -a; source .env.production; set +a
sudo -E ./scripts/backup-mysql.sh
```

## 七、GitHub Actions 自动部署

工作流：`.github/workflows/deploy.yml`，手动触发。

GitHub Secrets：

| Secret | 说明 |
| --- | --- |
| `ALIYUN_HOST` | 现有站点服务器 IP / 域名 |
| `ALIYUN_USER` | SSH 用户 |
| `ALIYUN_PORT` | SSH 端口 |
| `ALIYUN_SSH_KEY` | 私钥 |
| `ALIYUN_DEPLOY_PATH` | 服务器仓库路径，例如 `/home/admin/dukou` |

服务器需要先按上面步骤 clone、创建 `.env.production`，并且反向代理已加好 `/tool/music` 路由。工作流只负责 `git pull` + `docker compose up -d --build`，不会改 nginx。

## 八、常见问题

**页面空白 / assets 404**

- 构建时 `VITE_BASE` 不是 `/tool/music/`；
- 或者 nginx `proxy_pass` 末尾少了 `/`。

**`/tool/music/api/health` 404**

- 检查 `proxy_pass` 是否是 `http://127.0.0.1:8080/`；
- 检查容器是否健康：`curl http://127.0.0.1:8090/api/health`。

**刷新子路由 404**

- web 容器 nginx 已经有 `try_files ... /index.html`；
- 确认请求被 host nginx 转发到了 web 容器，而不是被现有站点的 `/` 规则截走。

**8080 是否需要开安全组**

不需要。它只绑定 `127.0.0.1`，由现有 nginx 反代。确认 `.env.production` 里是 `WEB_BIND=127.0.0.1`。

**Docker Hub 拉不动**

配置镜像加速，或把 `MYSQL_IMAGE` 换成可达镜像。`node:22-alpine`、`nginx:1.27-alpine` 也需要能拉取。


### 网易云 H5 授权（手机可用）

迁移弹窗中的“前往网易云授权”在当前浏览器打开网易云官方授权页；完成后回到渡口，由后端使用临时 code 换取令牌并加密保存。用户返回歌单后手动继续迁移。无需浏览器扩展或复制 Cookie。

服务器 `.env.production` 除原有 `NETEASE_OPENAPI_*` 凭证外，增加：

```dotenv
NETEASE_OPENAPI_REDIRECT_URL=https://a2a-platform.com/tool/music/app/netease-callback
NETEASE_OPENAPI_CLIENT_TYPE=web
```

在网易云控制台登记同一个公网 HTTPS 授权回调地址；`clientType` 必须与应用创建时的类型一致，`web` 仅为配置示例。不能直接用 localhost 回调。授权须在发起连接的同一浏览器中完成，回调还要求登录原渡口账号。授权请求 10 分钟有效且只能使用一次；API 重启后需重新发起。

H5 登录独立于 `NETEASE_QR_PROVIDER`。页面显示“获取应用信息失败”时，需要网易云确认 AppID 的 H5 接入资格和端类型；换码接口返回 `300` 或资料接口返回 `301` 时，会显示权限问题。接入代码不会自动开通应用权限。

## 生产日志巡检

在渡口所在的 Linux 主机上运行一次检查，要求 Python 3.6 以上，当前用户可以通过 `sudo -n` 查看 Docker 和内核日志。默认检查当前容器过去 24 小时的记录，并从本机回环地址检查 API、应用清单和分享图。

```bash
python3 -B scripts/check_production.py --port 8090
```

可传入 `--since` 和 Unix 秒数，选取最近七天内的起点。输出 JSON 仅含固定分类、计数、时间范围和资源状态。每个来源最多读取十万行。容器重建会丢失旧容器日志，轮转也可能缩短保留时间。切换前先留存脱敏报告，切换后再按新容器启动时间检查。

- 退出码 `0` 表示在已读记录和当前探测中未发现需要排查的问题。`1` 表示需要查看 `review`。`2` 表示记录可能不完整，先看 `incomplete`，并同时检查 `review`。
- `info` 包含登录失败、用户取消、备用搜索启用等信号。`web` 与 `api` 可能记录同一次失败，不能把各类计数相加当成受影响人数。重启次数为容器累计值，应与上次记录对比。
- 迁移使用事件流。HTTP 200 只表示连接建立，`push` 记录写入结果或失败阶段。`match` 记录查询失败，`upstream=0` 表示未取得可用状态码。搜索失败不会保存为没有匹配。先检查平台状态和可重试条件，避免重放建单或写入请求。
- 汽水和酷我在写入结果不确定时最多进行三轮只读核对。酷我会检查歌单首尾，按目标平台和歌曲 ID 计数。`write_check` 表示单批核对结果。只有全部确认后才继续提交下一批，未确认的歌曲可在迁移结果中查看。
- 酷我只在用户同意创建公开歌单后才写入。如果账号回读遇到上游错误或超时，剩余轮次会对同一个歌单 ID 进行无凭据的公开查询，巡检分类带有 `.public`。遇到限流或授权失效会停止核对。建单结果不明时不重试，不按名称接管已有歌单，界面会列出未提交的歌曲。汽水不使用公开回读。
- QQ 音乐每张歌单最多同时查 3 首，每个 API 进程最多同时查 4 次。网页搜索 5xx 会退避后重试一次，持续异常时优先使用备用曲库 30 秒。触发限流时暂停查询。酷我只对允许重试的曲库查询超时补查一次。
- 如果主机可用内存低于 128 MiB 或根分区可用空间低于 1536 MiB，检查脚本会提示。小内存主机应先在本地或构建机编译并验证镜像，避免在生产服务器直接构建。使用预先准备好的镜像切换时，只操作 API 和 web，保留旧镜像以便回滚，核对 MySQL 进程、重启次数和健康状态。

此命令只读取状态和日志，不会定时运行、修改数据或触发部署。可在本地运行 `python3 -B scripts/test_check_production.py` 检查日志分类规则。
