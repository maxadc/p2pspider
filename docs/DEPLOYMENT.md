# p2pspider 部署手册

> 更新：2026-12-20 · 当前架构：**应用跑在本机；HTTP/WebSocket 走内网直连（192.168.1.254:8080）；VPS 156.245.144.206 只承担 DHT 入站（UDP 6881）**
>
> 磁力查询工具的完整用法：[磁力搜索使用方法.md](./磁力搜索使用方法.md)（dsearch CLI + 网页过滤）、[磁力搜索API.md](./磁力搜索API.md)（JSON 接口）。

## 1. 架构总览

```
HTTP 访问（内网直连）：
  浏览器 ──> http://192.168.1.254:8080 ──> node app.js (pm2 管理, 本机)
                                              TCP :8080 (HTTP + WebSocket)
                                              UDP :6881 (DHT)
                                              SQLite ./data/magnet.db

DHT 入站（公网）：
  外部 DHT 节点 ──> VPS 156.245.144.206:6881/udp
                     │ iptables DNAT + MASQUERADE
                     ▼
                easytier overlay "mynet" (10.20.0.0/24)
                VPS tun0 10.20.0.245 ──> 本机 tun0 10.20.0.254（静态）
                     │
                     ▼
                本机 UDP :6881
```

| 组件 | 位置 | 说明 |
|---|---|---|
| 应用 | 本机 `/data/github/p2pspider` | DHT 爬虫 + Web，pm2 管理 |
| DHT 入站入口 | VPS `156.245.144.206`（ssh 端口 26727，root 密钥登录） | 只映射 UDP 6881；HTTP 不再经过它 |
| 内网互联 | easytier（两台都有，同名网络 `mynet`） | 本机 `10.20.0.254`、VPS `10.20.0.245`，均为 client.conf 静态 IP |
| 数据库 | 本机 `./data/magnet.db`（SQLite，WAL 模式） | `DB_TYPE=sqlite`，无 Redis/ES |

访问地址：**http://192.168.1.254:8080**（WebSocket 同端口 `ws://192.168.1.254:8080`，由 `.env` 的 `SITE_HOSTNAME` 决定）

> 注意：HTTP 目前只有内网可达。若以后需要从外网访问，恢复 VPS 的 8080 映射并把 `SITE_HOSTNAME` 改回 `http://156.245.144.206:8080`（命令见第 9 节变更记录）。

## 2. 环境清单

### 本机（主部署）
- Debian 13 (trixie)，systemd
- Node **v24.13.1**（nvm：`/root/.nvm/versions/node/v24.13.1/bin/node`）
- 项目：`/data/github/p2pspider`（origin: github.com/thejordanprice/p2pspider）
- pm2：**无全局 pm2**，用项目自带 `./node_modules/.bin/pm2`
- 进程管理：
  - `pm2-root.service`（systemd，enabled）→ `pm2 resurrect`
  - `go-supervisord.service`（enabled）→ supervisord 管理 easytier（`autostart=true`）

### VPS 156.245.144.206（DHT 入站）
- Debian 13，~1GB RAM + 3.8G swap（CPU 弱，所以应用不放这里）
- ssh：`ssh 156.245.144.206`（端口 26727，密钥认证，已写入 `~/.ssh/config`）
- Node v24.13.1：`/usr/local/lib/nodejs/node-v24.13.1-linux-x64`（软链到 `/usr/local/bin`，当前闲置）
- `iptables-persistent`（enabled）：规则存于 `/etc/iptables/rules.v4`
- 既有服务（未动）：caddy(443/2019)、BT-Panel(8866)、docker、xray、easytier(supervisord)
- 注意：**FORWARD 链 policy 是 DROP**（docker 所致），映射需要显式 ACCEPT 规则

## 3. 配置

### 本机 `.env`（gitignored，勿提交）

```ini
SITE_HOSTNAME=http://192.168.1.254:8080    # 关键：带协议，websocket.js 会把它转成 ws:// 给前端
SITE_NAME=DHT Spider
SITE_PORT=8080
DB_TYPE=sqlite
SQLITE_PATH=./data/magnet.db
USE_REDIS=false
USE_ELASTICSEARCH=false
RUN_DAEMON=true
RUN_WEBSERVER=true
# P2P_PORT 默认 6881，P2P_HOST 默认 0.0.0.0（见 config/env.js）
```

### VPS iptables 映射规则（当前：仅 DHT 入站 4 条）

```bash
# DNAT：公网 6881 → 本机 tun0（HTTP 走内网，无需映射）
iptables -t nat -A PREROUTING -p udp --dport 6881 -j DNAT --to-destination 10.20.0.254:6881
# MASQUERADE：保证回程流量对称（本机在路由器 NAT 后，不回 VPS 会导致源 IP 不对称）
iptables -t nat -A POSTROUTING -d 10.20.0.254 -p udp --dport 6881 -j MASQUERADE
# FORWARD 放行（policy DROP，必须显式加）
iptables -A FORWARD -d 10.20.0.254 -p udp --dport 6881 -j ACCEPT
iptables -A FORWARD -s 10.20.0.254 -p udp --sport 6881 -j ACCEPT
# 持久化
iptables-save > /etc/iptables/rules.v4
```

> 规则里写死了 `10.20.0.254`（本机 easytier 静态 IP）。只要本机 `/data/soft/easytier/client.conf` 的 `ipv4` 不改，就无需维护。

## 4. 开机自启链（**无需手动启动**）

本机重启后自动恢复，全链无需人工干预：

1. systemd `go-supervisord`（enabled）→ supervisord → **easytier**（`autostart=true`）→ tun0 `10.20.0.254` 起来
2. systemd `pm2-root`（enabled）→ `pm2 resurrect` → 读 `/root/.pm2/dump.pm2` → **p2pspider 自启**（TCP 8080 + UDP 6881）
3. VPS 侧：`netfilter-persistent`（enabled）重启后恢复 rules.v4；easytier 由 supervisord 拉起

验证自启：`reboot` 后执行 `./node_modules/.bin/pm2 ls` + 第 6 节验证命令。

## 5. 日常运维

```bash
cd /data/github/p2pspider
PM2=./node_modules/.bin/pm2

$PM2 ls                                  # 进程状态
$PM2 logs p2pspider                       # 实时日志（Ctrl+C 退出）
$PM2 logs p2pspider --nostream --lines 50 # 看最近日志
$PM2 restart p2pspider                     # 重启（改 .env / 改 ejs 模板后必须重启）
$PM2 monit                                 # 资源监控
```

- 日志文件：`/root/.pm2/logs/p2pspider-out-0.log`、`p2pspider-error-0.log`
- 数据库：`./data/magnet.db`（表 `magnets`；`-shm`/`-wal` 是 WAL 正常文件）；仓库有 `reset_data.sh` 可清空
- 直接查库：
  ```bash
  node -e "const s=require('sqlite3');const db=new s.Database('./data/magnet.db',s.OPEN_READONLY);db.all('SELECT COUNT(*) AS c FROM magnets',[],(e,r)=>console.log(r))"
  ```

### 更新代码

```bash
cd /data/github/p2pspider
git pull
npm install                # package.json 有变化时
./node_modules/.bin/pm2 restart p2pspider
```

> 生产模式（ecosystem.json 设了 NODE_ENV=production）下 EJS 模板有缓存，**改 views/ 后需重启**。

## 6. 验证

```bash
# HTTP（内网直连）
curl -s -o /dev/null -w '%{http_code}\n' http://192.168.1.254:8080/          # 期望 200
curl -s http://192.168.1.254:8080/api/count                                  # 收录数
curl -s -o /dev/null -w '%{http_code}\n' 'http://192.168.1.254:8080/search?q=test'

# WebSocket
node -e "const WS=require('./node_modules/ws');const w=new WS('ws://192.168.1.254:8080/');w.on('open',()=>{console.log('WS OK');process.exit(0)});w.on('error',e=>{console.log('WS ERR',e.message);process.exit(1)})"

# 监听端口
ss -tlnp | grep 8080    # TCP
ss -ulpn | grep 6881    # UDP (DHT)

# 从 VPS 侧验证 overlay + 应用（VPS 可直连 10.20.0.254，不依赖 iptables）
ssh 156.245.144.206 'curl -s -m 5 http://10.20.0.254:8080/api/count'
```

## 7. 故障排查

| 症状 | 排查顺序 |
|---|---|
| 8080 打不开 | ① `pm2 ls` 应用 online？ ② 访问的是 http://192.168.1.254:8080（内网直连，VPS 已不映射 8080）③ 应用日志有无 HTTP Server error |
| DHT 不收录 | `ss -ulpn \| grep 6881`；`pm2 logs` 看 "Added to database"；出网查询走 eno1+NAT（有状态即可），**入站**查询依赖 VPS 映射（easytier 断了入站会停） |
| 首页/接口数字偏小 | `/api/count` 和首页计数有 **1 小时内存缓存**（`CACHE_DURATION=3600`），重启 pm2 立即刷新；搜索/`/latest` 直接查库不受影响 |
| WebSocket 连不上 | `SITE_HOSTNAME` 必须带 `http://` 前缀（`services/websocket.js` 据此生成 `ws://`），且要与实际访问地址一致 |
| 未知 URL 返回 500 | 项目缺 `views/404.ejs`（已补，**未提交 git**） |
| easytier 挂了 | `systemctl status go-supervisord`；日志 `/data/soft/easytier/easytier-client.log`；VPS 侧同理由 supervisord 管理 |

## 8. 已知备注 / 决策记录

- **为什么应用在本机**：VPS 只有 ~1GB RAM 且 CPU 弱（DHT 爬虫 maxConnections=500 吃资源）；本机 93GB RAM 轻松。
- **为什么 HTTP 走内网**：使用者主要在内网访问，省掉 VPS 中转；VPS 只保留 DHT 入站（公网可见性对爬虫有价值）。
- **为什么需要 MASQUERADE**（6881 入站同样需要）：本机在路由器 NAT 后，若不做 SNAT，回包会走 eno1 出去，对端看到的源 IP 不是 156.245.144.206。MASQUERADE 让 VPS 成为对称中继。
- **ecosystem.json**：单实例 fork 模式，`--max-old-space-size=2048`（本机内存充足，无需调小）。
- **DHT 端口**：UDP 6881 入站经 VPS 映射；应用出网查询走 eno1 + 路由器 NAT（有状态即可工作）。
- VPS 上残留：Node v24.13.1 安装保留（闲置）；最初的 `/var/www/p2pspider` 部署已删除。

## 9. 变更记录

### 2026-12-20 初始部署
- 本机：`npm install`（491 包）、创建 `.env`、pm2 启动 + `pm2 save` + `pm2 startup`（pm2-root enabled）
- VPS：iptables DNAT/MASQ/FORWARD 规则 + `iptables-persistent` 持久化；安装 Node v24.13.1；删除试部署的 `/var/www/p2pspider`
- 新增 `views/404.ejs`（修复未知 URL 500）——**未提交 git**
- 验证通过：首页/搜索/`api/count`/WebSocket 全 200，DHT 开始收录

### 2026-12-20 搜索支持中文
- `controllers/magnetController.js`：搜索最短长度改为 CJK 感知——查询含日文字符（假名 `\u3040-\u30ff` / CJK `\u3400-\u9fff` / 兼容表意文字 `\uf900-\ufaff`）时 **1 个字即可**，拉丁文保持 3 字符门槛
- 原因：原 `query.length < 3` 是按英文设计的，"长沙"（2 字符）被拦
- 验证：`/search?q=长沙` 命中「长沙高档小区公寓」；单字 `q=电` 可用；`q=ab` 仍提示 "longer search query"；公网/内网均 200

### 2026-12-20 改为内网直连
- VPS：删除 8080 的 4 条映射规则（DNAT/MASQUERADE/FORWARD×2），只保留 UDP 6881（DHT 入站），重存 `rules.v4`；公网 8080 现在 connection refused
- 本机 `.env`：`SITE_HOSTNAME` → `http://192.168.1.254:8080`（WebSocket 也走内网），pm2 重启生效
- 验证：内网首页/WS/中文搜索全通；DHT 正常增长（当时已收录 12,475 条）
- 恢复公网 HTTP 的方法：
  ```bash
  ssh 156.245.144.206 'iptables -t nat -A PREROUTING -p tcp --dport 8080 -j DNAT --to-destination 10.20.0.254:8080 \
    && iptables -t nat -A POSTROUTING -d 10.20.0.254 -p tcp --dport 8080 -j MASQUERADE \
    && iptables -A FORWARD -d 10.20.0.254 -p tcp --dport 8080 -j ACCEPT \
    && iptables -A FORWARD -s 10.20.0.254 -p tcp --sport 8080 -j ACCEPT \
    && iptables-save > /etc/iptables/rules.v4'
  # 并把 .env 的 SITE_HOSTNAME 改回 http://156.245.144.206:8080 后 pm2 restart
  ```