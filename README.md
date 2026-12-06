# dsh-qqbridge

把 QQ 接入 DSH（DeepSeek Harness）的**部署插件**。

它做的事：检查环境 → 上传桥接引擎 → 装依赖 → 生成配置 → 装 DSH 端 preset/MCP → 装 systemd 服务。

**为什么选它**：让 AI 真的能一直待在群里。lite 模式一轮约 **¥0.0027**、一天 80 轮 ¥0.2 出头，是走完整 agent 会话的 **1/75**；人格卡、看图看视频、群图素材库、翻旧聊天，一样都不少。

---

## 这东西从哪来

`assets/` 下的桥接引擎 **fork 自 [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge)**（MIT 许可，版权归原作者，见 [`LICENSE-UPSTREAM`](LICENSE-UPSTREAM)）。

我们在其基础上加了一批改动，最核心的是 **lite 模式**：

| 改动 | 说明 |
|---|---|
| **lite 模式** | 绕过 DSH 直连 DeepSeek `chat/completions`，一次回应一次 HTTP 请求。实测 **¥0.0027/次**（空闲时段；高峰翻倍），而 agent 模式 **¥0.2 左右/次**（约 75 倍差距）。明细见下面的「跑起来花多少钱」 |
| **人格卡系统** | `roles/*.md` 分角色卡、可切换；带 AI 味黑名单、正反例、群暗号 |
| **图片 vision 管线** | 压缩 + 直连多模态，让 lite 也能看图。群友图片、市场表情、视频抽帧、**QQ 官方机器人的 markdown 卡片图**（`![..](qqbot.ugcimg.cn/...)`）都在同一条下载链上 |
| **视频管线** | 逐点 seek 抽帧 + 每格时间码 + 台词（SenseVoice，可选）。9 分钟 1080p 片子 2 秒出图，比旧的 fps 滤镜快 11 倍 |
| **唤醒规则** | 只认这些：@她、叫名字、关键词、被拍（**只在拍她自己时**，拍别人不醒）、在场窗口接着聊、概率、私聊。不问句、不因别人互拍而醒 |
| **视频抽帧** | 三种来源都能看：B 站链接 / B 站分享卡片（小程序 json）/ QQ 视频消息与 mp4 文件。收到即预取到 `state/videocache/`（QQ 的 rkey 直链几分钟就过期），唤醒时 ffmpeg 抽帧拼图当一张图给模型；布局按时长自适应 |
| **群聊冷存储** | 每天 04:00 归档原文（不摘要）+ **当天滚动临时库**（每 2 分钟，今天的事今天能查）；`recall.mjs` 按关键词摊开上下文，`lite-recall.mjs` 在她说「想不起来」时自动查 |
| **素材库（图库 + 表情）** | 群里收到的图异步入库、自动打标签（视觉模型，只处理新图）；和收藏表情合成统一素材池，她按标签挑一张单独发出来。**标签表为空时会明确告诉她「这轮别发表情」**，不让她照着示例词瞎猜 |
| **近况记忆** | 7 天滚动卡（`state/recent-card.json`）+ 每天一张摘要（`state/daily/`），让她知道群里最近在聊什么。成本 +0.6%（缓存命中）到 +5.9% |
| **她自己的检索** | lite 输出里可以带 `recall: "关键词"`——她自己觉得某个梗/名字/旧事不懂时才查，平时零成本 |
| **掉线自检 + 看门狗** | 连续 30 分钟无消息主动探活；独立的 `watchdog.sh` 每 30 分钟查端口/服务/health.json，异常发邮件（QQ 掉线时 QQ 自己发不出去，必须走邮件） |
| **夜间静默 + 不乱补唤醒** | 0:00–7:00 不主动开口，有人 @ 照常醒；重启后不把「过期几小时」的潜水当成现在该醒（04:00 归档重启必踩） |
| **连发上限 / 唤醒取图 / @ 解析修正** | 详见源码注释，每处都写了踩坑原因 |

### 人格卡结构

同名 `角色.persona.md` 和 `角色.voice.md` 齐全时，先注入 persona，再注入 voice；缺一份则用原 `角色.md`。记忆继续由近况卡和现有记忆库提供，不另建静态 `memory.md`。

从现有原卡生成：`node assets/scripts/split-role-card.mjs`；`--check` 只核对文字与原文行号，`--force` 才会备份并覆盖拆分文件。服务器上用 `--roles-dir` 指向该服务器的原卡目录，保留服务器自己的称呼和内容。控制台可查看、切换拆分人格；编辑、改名、删除按两份文件和回退原卡一起在文件层管理。

### 查询蛰伏记忆

开启 `socialV2.recency.typedRetention` 后，`socialV2.recency.dormant` 默认开启。分类保留期到期的摘要不进普通近况；过期天数为 0–14 时，只在本会话有人明确提起（例如“还记得上次打羽毛球吗？”）或手动查询时返回。过期第 15 天起，近况与这个查询入口都不再返回该条，不删除原历史档案。

```sh
node assets/scripts/search-dormant-memory.mjs --key group:123 --query "羽毛球"
```

用实际会话标识替换 `group:123`（私聊用 `private:账号`）。默认读 `assets/state` 和 `assets/config.json`；可通过 `--state`、`--config` 指定其他本地路径。该命令不写盘、不调模型。

只想要干净的上游，直接用 [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge)；本仓库的价值在于上面这些实战改动和「一条命令部署」。

---

## 隐私边界（重要）

**本仓库不含任何账号、密钥、群号、服务器地址。**

- 引擎与人格卡里的个人信息全部是占位符：`{{OWNER_QQ}}`、`{{OWNER_NAME}}`、`{{SPONSOR_NAME}}`、`{{GROUP_NAME}}`，由部署参数替换
- 冷存储/告警脚本里的群号与收件邮箱也是占位符：`__GROUP_ID__`、`__NOTIFY_EMAIL__`
- systemd 单元里的安装路径是 `__INSTALL_DIR__`，`EnvironmentFile` 是 `__ENV_FILE__`（目标机没有该文件时自动去掉整行）
- 生成的 `config.json` 写到目标机，权限 600，不进仓库；SMTP 授权码单独存 `state/mail-auth.json`（600）
- 插件代码里没有默认 QQ 号 —— `ownerQQ` 缺失直接抛错，不猜

---

## 跑起来花多少钱

按 2026-11-05 实测，单位人民币。

| 项目 | 单价 | 说明 |
|---|---|---|
| **lite 一轮** | **¥0.0027**（空闲）／**¥0.0054**（高峰） | 一次请求约 11.6k 输入 token（其中 8.7k 命中缓存）+ 100 左右输出 token。上下文越长越贵 |
| **一天 80 轮** | **¥0.22**（全空闲）～**¥0.44**（全高峰） | 轮数看活跃度：最忙的一天 187 轮 ≈ ¥0.5 |
| **联网搜索一次** | ¥0.002 | 只在她自己说「这题我拿不准」时才搜；搜到的结果存本地库，同样的问题再问不花钱 |
| **agent 模式一轮** | ¥0.2 左右 | 走完整 DSH 会话，一般是 lite 的 75 倍，只在要动工具时用 |
| **视频抽帧** | 0 | 本地 ffmpeg，不调模型 |
| **语音（TTS）** | 0（默认关） | `socialV2.voice.enabled` 开了才花钱，走的是第三方接口 |

高峰时段 = 北京时间周一至周五 9:00–12:00、14:00–18:00（法定节假日不算），其余时间单价减半。

钱按 token 算、不按条数算：一轮发 2 条短消息和发 1 条差不多贵。真正拉开差距的是**上下文长度**（`contextWindow` / `recentLimit`）和**唤醒频率**——这两项调小之前先看 `state/lite-usage.jsonl` 里的 `miss` / `hit` 两列，别凭感觉。

---

## 安装

本插件未发布到 npm，从 GitHub 装：

```bash
dsh plugin --profile web add github:moyu474/dsh-qqbridge
```

装完重启 `dsh web`。

Windows 上如果 pnpm 报符号链接权限错误，把目录复制到 `~/.dsh/profiles/web/node_modules/dsh-qqbridge`，
再在 profile 的 `package.json` 里加依赖与 `dsh.profile.bundles` 条目。

---

## 四个工具

### `qqbridge_check` —— 只读体检

查六步各缺什么：Node / Docker 与协议端容器 / DSH 是否在线 / 桥接代码 / `config.json` / DSH 端 preset / 服务状态。

第 2、3 步最容易漏，**漏了的表现是 QQ 上毫无反应且不报错** —— 这个工具就是为了让它显出形来。

### `qqbridge_config` —— 生成配置

```json
{
  "host": "myserver",
  "installDir": "~/qq-bridge",
  "ownerQQ": "你的QQ号",
  "allowGroups": "群号1,群号2",
  "napcatWsUrl": "ws://127.0.0.1:3001",
  "napcatHttpUrl": "http://127.0.0.1:3000"
}
```

以现有 `config.json` 为底稿，只覆盖传入的字段。

### `qqbridge_deploy` —— 一键部署

上传引擎 → 填人格卡占位符 → `npm install` → 生成配置 → `scripts/setup-dsh.mjs` → 装 systemd。

```json
{
  "host": "myserver",
  "ownerQQ": "你的QQ号",
  "ownerName": "你的群昵称",
  "sponsorName": "最初教你说话的人",
  "groupName": "群名",
  "allowGroups": "群号"
}
```

重复执行安全：已有配置只在传了对应参数才覆盖。

### `qqbridge_status` —— 看它活着没

服务状态 + 协议端端口 + 日志里值得看的行。

排查顺序固定：**服务 → 协议端端口 → 日志里的「唤醒投递失败」**。

---

## 装完会跑起来的定时任务

`qqbridge_deploy` 会装好并启用这四组 systemd 单元（漏一个都会静默出问题）：

| 单元 | 时间 | 干什么 | 漏了会怎样 |
|---|---|---|---|
| `qqbridge.service` | 常驻 | 桥接主进程 | —— |
| `qqbridge-daily-archive.timer` | 每天 04:00 | 归档昨天原文到 `state/memory/<会话>/chat-*.jsonl`（群聊 `group_<群号>`、私聊 `private_<QQ号>`，各写各的目录）、轮转 `qq-activity.log`、开新会话 | 冷存储永远是空的，检索永远查不到 |
| `qqbridge-today-sync.timer` | 每 2 分钟 | 把「最近一次 04:00 之后」的原文刷进 `today.jsonl`（幂等覆盖） | 今天发生的事要等明天 04:00 才能查 |
| `qqbridge-watchdog.timer` | 每 30 分钟 | 查 OneBot 端口 / 服务 / `health.json`，异常发邮件（每小时最多一封） | 掉线没人喊 |

冷存储相关的命令（在安装目录下）：

```bash
node archive.mjs                    # 手动归档所有会话（群聊 + 私聊各写各的目录）
node archive.mjs <群号>             # 只归档指定的群
node archive.mjs --switch           # 归档并开新会话（之后要重启 bridge）
node sync-today.mjs                 # 手动刷今天的临时库
node recall.mjs 白饭 --context=15   # 按关键词翻原文，每段 15 条带时间
node recall.mjs github --limit=3    # 最多展开 3 处命中
```

**往事检索是怎么进 prompt 的**（`src/lite-recall.mjs`）：群聊默认不注入；只有出现「上次 / 之前 / 还记得 / 老梗」这类词，或**她自己**在输出里写了 `recall: "关键词"`（表示这个梗/名字/旧事她不懂）时才查。命中结果按「▸ 时间范围（几天前）」分段、每条带 `MM-DD HH:MM` 和说话人，最多 3 段、每段 10 条、整块 ≤2400 字。**私聊每轮都查**（本地纯计算、0 次 API，只有你们两个人，滥一点没有副作用）。

**群聊与私聊的往事库物理隔离**：检索只读当前会话自己的目录——群聊只翻群聊、私聊只翻私聊，两个方向都不串。提示词组装（`assets/src/lite-prompt.js`）和模型主动回忆（`assets/src/bridge.js` 的 `recall` 动作）都只传单个会话目录，检索层（`assets/src/lite-recall.mjs`）不再接收目录列表。物理上分目录存，永不混写。

**长话题靠「话头追踪」**（`src/lite-thread.mjs`）：每轮先从最近 12 条算出话题签名，再把窗口外跟它沾边的前因捞回来，拼成「开头锚点 + 中间最要紧的 6 条 + 最近 N 条」，中间如实标出略过多少条。想让这个生效，`socialV2.context.recentLimit`（内存保留条数）别低于 100，默认给的是 200。

### 用锚（Anchor）当协议端的话，另加一个看门狗

锚与 QQ 的长连接会「假活」——进程还在、端口还开着，但 MSF 通道断了以后不再收发，日志也停了；docker daemon 重启时，没写 restart policy 的容器还会直接不起来。这两种都不会自愈，群里表现为静默。

`assets/anchor-watchdog.sh` 每 10 分钟查一次，两种异常重启容器：

1. `/get_login_info` 不通，或返回的 `retcode` 非 0
2. `anchor.log` 超过 30 分钟没有新行（正常时每 30 秒都有 `[watch]` 或 `[msf]`）

20 分钟内重启过就跳过，避免崩溃时反复拉容器。它只重启容器，不动 bridge——bridge 自己会重连。

```bash
install -m 755 anchor-watchdog.sh /root/qq-bridge/anchor-watchdog.sh
( crontab -l 2>/dev/null | grep -v anchor-watchdog; \
  echo '*/10 * * * * /root/qq-bridge/anchor-watchdog.sh >/dev/null 2>&1' ) | crontab -
```

可用环境变量覆盖：`ANCHOR_HOME`（默认 `$HOME/anchor-home`）、`ANCHOR_CONTAINER`（默认 `anchor-test`）、`ANCHOR_HTTP`（默认 `http://127.0.0.1:3000`）、`ANCHOR_STALE_SEC`、`ANCHOR_COOLDOWN_SEC`。日志写在 `$ANCHOR_HOME/anchor-watchdog.log`。

它不管扫码。如果登录态被作废，重启后会停在二维码，脚本会一直重启却永远不出现「正常」——那时该去扫码，把 cron 停掉：`crontab -l | grep -v anchor-watchdog | crontab -`。

---

## 部署前必须有的东西

插件**不会**替你装这些：

1. **DSH** 在目标机跑着（默认 `127.0.0.1:3080`）
2. **协议端**（NapCat / SnowLuma）已安装并**扫码登录**，OneBot HTTP(3000) 与 WS(3001) 开着
3. 目标机能 `ssh` 免密登录

协议端那一步最容易卡：QQ 掉线是常态（实测约 24 小时一次），掉线时协议端会跟着停，恢复要重新扫码。

---

## 常见坑（都踩过）

- **DSH 端 preset 没装** → QQ 上毫无反应，日志也不报错
- **`allowAllWhenEmpty: true`** → 白名单空着就放行全部，等于把账号交给模型
- **`allowAllPrivate: true`** → 私聊全放行（群友可以直接找她，不用一个个加白名单），`deny.private` 优先级更高；群聊不受影响，仍然只认 `allow.groups`
- **把 WS 端口填进 `httpUrl`** → 报 HTTP 426
- **NapCat 容器重启后要重新扫码**，登录态不一定保得住
- **掉线时告警别走 QQ** —— QQ 都挂了，消息发不出去
- **媒体入库时把 `kind` 拍平** → 视频存成 image，之后找 `kind==='video'` 永远落空，抽帧一步静默不执行（改媒体字段时务必核对 `appendSocialV2Message` 的归一化）
- **QQ 媒体直链带 rkey、几分钟就过期** → 下载必须在收到消息的当下做，等唤醒再下就是 `download url has expired`
- **B 站分享到 QQ 是小程序卡片** → 真链在 `meta.detail_1.qqdocurl`，整串 JSON 的 `/` 是 `\/`，按 `https://` 正则抠不到
- **04:00 归档会重启 bridge** → 恢复定时器时别把「过期几小时」的潜水当成现在该醒，否则每天凌晨莫名冒泡一次
- **`qq-activity.log` 有行数上限**（默认 5000）→ 上限太小会在活跃日悄悄丢消息，归档跟着缺

---

## License

本仓库的插件代码与我们的改动：MIT。

`assets/` 下的引擎源自 [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge)，MIT，版权归原作者，见 [`LICENSE-UPSTREAM`](LICENSE-UPSTREAM)。
