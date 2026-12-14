# URA守札社社团制品统计

URA守札社 QQ 机器人的网页管理后台：维护御守角色的制作进度、出摊计划和淘宝店铺链接。
**后台使用现有的 `PASSWORD` 登录，密码只保留在当前页面内存中。**

## 功能

- 后台首页分为角色管理、出摊计划和店铺设置；登录后操作，退出或刷新需重新登录
- 出摊计划可新增、编辑、删除，填写马 Only 名称、开始/结束日期、摊位号和确认参加状态
- 出摊计划与店铺链接保存后，下一次机器人查询立即使用新数据
- 每个角色一条 todo，显示：简体中文名 + 英文名 + 日文名 + 繁体中文名
- 支持筛选待补译角色，在后台保存简体译名；网页与 bot 共用，自动刷新和重启后保留
- 三态制作进度：未制作、制作中、已制作，分别用灰色、黄色和绿色区分
- 搜索过滤（支持中文 / 日文 / 英文）
- 多人共享同一份清单，后台自动同步角色状态
- 原有角色和库存只读 API 保持兼容；角色、库存和后台设置写入均需管理密码
- 每天 0 点自动重新抓取数据源，更新清单
- 顶部「查看库存」：按角色查看、编辑可售御守数量，支持 − / ＋ 每次调整 1 枚，停止操作 700ms 后自动保存到服务器
- 库存与制作进度独立保存，多人编辑有版本冲突检查；可绑定每个角色对应的独立淘宝商品
- 配置商家授权后，每天 **北京时间 00:00** 将已录入、已绑定商品的数量同步到淘宝

## 访问与密码

| 项目 | 值 |
| --- | --- |
| 端口 | `3000` |
| 后台地址 | `/` |
| 管理密码 | 环境变量 `PASSWORD`（默认 `12345678`） |

修改密码会以请求头 `X-Password` 发送，服务端校验通过后才允许写入。

### 如何在服务器上修改密码

密码通过环境变量 `PASSWORD` 设置，默认 `12345678`。

**Docker 部署**：在项目根目录 `.env` 文件中设置（可从 `.env.example` 复制）：

```dotenv
PASSWORD=你的新密码
```

然后：

```bash
docker compose up -d
```

**Node / pm2 部署**：

```bash
pm2 delete umamusume-todolist
PASSWORD=你的新密码 pm2 start server.js --name umamusume-todolist
pm2 save
```

**直接运行**：

```bash
PASSWORD=你的新密码 npm start
```

修改后刷新页面重新解锁即可生效。

## 每日自动刷新

服务启动后，会每天 **0 点（服务器本地时间）** 自动重新抓取：

- https://umamusu.wiki/List_of_Characters#Umamusume
- https://wiki.biligame.com/umamusume/赛马娘一览

抓取成功后自动更新 `characters.json` 和 `umamusume_characters.csv`，
网页清单也会随之刷新（角色增删会同步，已有的状态和人工译名会保留）。
若抓取失败，会保留旧数据并在日志中报错。

先从 umamusu.wiki 获取英、日、繁体中文名，再从 biligame 按日文名匹配简体译名。没有匹配到简体时，继续显示“繁体名（繁）”，可在后台自行补译。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | 监听端口 |
| `PASSWORD` | `12345678` | 修改密码 |
| `REFRESH_HOUR` | `0` | 每天刷新的小时（0-23） |
| `REFRESH_MINUTE` | `0` | 每天刷新的分钟（0-59） |
| `CSV_PATH` | `umamusume_characters.csv` | CSV 输出文件名（相对于项目目录） |
| `TAOBAO_SYNC_ENABLED` | `false` | 填 `true` 开启淘宝同步（定时和手动） |
| `TAOBAO_APP_KEY` | 无 | 淘宝开放平台应用 App Key |
| `TAOBAO_APP_SECRET` | 无 | 应用 App Secret，仅配置在服务器 |
| `TAOBAO_SESSION` | 无 | 对应店铺的有效商家授权 Session / access_token |

手动触发刷新（需带密码）：

```bash
curl -X POST http://localhost:3000/api/refresh -H "X-Password: 你的密码"
```

## 目录结构

```
todo-app/
├── server.js            # Express 后端 + 每日定时刷新 + 密码校验
├── inventory.js         # 库存校验、版本冲突检查和原子文件保存
├── bot-settings.js      # 后台设置、出摊计划和店铺链接的持久化
├── character-translations.js # 人工简体译名、自动译名合并与版本检查
├── taobao.js            # 淘宝签名请求及北京时间零点调度
├── scraper.js           # 抓取逻辑（umamusu.wiki + biligame）
├── package.json
├── characters.json      # 角色数据（由抓取生成）
├── umamusume_characters.csv  # CSV（由抓取生成）
├── data/state.json      # 勾选状态（自动生成，持久化）
├── data/inventory.json  # 可售库存、商品绑定、最近同步结果（自动生成）
├── data/bot-settings.json # 后台保存的出摊计划与店铺链接（首次保存时生成）
├── data/character-translations.json # 后台保存的人工简体译名（首次保存时生成）
└── public/
    ├── index.html
    ├── admin.js         # 后台登录、角色管理与计划编辑
    ├── admin.css        # 后台样式
    ├── inventory.html
    ├── inventory.js
    ├── style.css
    └── app.js
```

## 御守库存与淘宝配置

1. 在清单顶部点击「查看库存」，使用同一个修改密码解锁。
2. 默认显示已完成制作或已录入库存的角色，也可切换「全部角色」录入。数字是**当前可售现货**，不是累计制作量。制作状态变化和重置清单不会清空库存。
3. 点击数量两侧的「−」「＋」每次减/加 1 枚，也可直接输入；未录入时点击「＋」从 1 枚开始，0 枚不能再减。连续点击会累积数量，停止操作 700ms 后保存；成功后显示「已保存到服务器」。保存期间按钮暂时禁用。断网或密码失效会保留当前页面的草稿并提供重试，离开页面前请确认保存成功。多人修改同一角色时，需要载入最新库存再编辑。
4. 展开角色下的「淘宝商品绑定」，填写该角色独立商品链接中的数字 `id`，点击「保存绑定」。同一个商品不能重复绑定不同角色。绑定编辑与数量编辑同时进行时，点击「保存绑定」一起保存。
5. 尚未录入的数量显示「未录入」，不会向淘宝发送；明确输入 `0` 才会同步零库存。未绑定商品的库存只保存在本站。

### 尚未申请淘宝开放平台授权时

先在 [淘宝开放平台](https://open.taobao.com/) 创建适合自己店铺的应用，并按平台要求申请商品库存修改接口权限。平台是否允许申请、需要的资质及审核结果以应用控制台为准。

本项目调用官方 [taobao.item.quantity.update](https://developer.alibaba.com/docs/api.htm?apiId=10591)，使用 `num_iid` 定位独立商品，`type=1` 全量设置可售数量。该接口需要有效商家授权及接口调用权限。绑定后端库存或分销库存的特殊商品不适用此普通商品接口，详见 [官方商品接口说明](https://developer.alibaba.com/docs/doc.htm?articleId=108956&docType=1&treeId=796)。

在应用控制台取得 App Key 和 App Secret，依照 [官方商家授权流程](https://developer.alibaba.com/docs/doc.htm?articleId=102635&docType=1&treeId=154) 为目标店铺取得 Session / access_token：配置应用回调地址，引导店铺账号授权，再由服务端用授权 code 换取令牌。淘宝账号登录密码不能替代这些值。本项目不提供 OAuth 回调及自动续期；授权过期后需重新授权，并更新服务器环境变量、重启服务。凭据只配置在服务器，不填写到库存页，也不要提交到 Git。

**Docker Compose 配置**：复制 `.env.example` 为 `.env`，填写修改密码及三项淘宝凭据。核对角色与商品的绑定和现货数量后，将 `TAOBAO_SYNC_ENABLED` 改为 `true`，运行：

```bash
docker compose up -d --build
```

**Node / pm2 配置**：将同名变量配置到进程环境并重启（pm2 更新环境需 `--update-env`）。本项目不会自动读取 `.env`；该文件由 Docker Compose 读取，直接 Node 运行需通过进程管理器或服务环境注入变量。

启用后页面显示下次同步时间，也可解锁后点击「立即同步淘宝」检查配置。首次部署不会立即批量修改淘宝，自动任务等待下一个北京时间 00:00，与容器/主机时区无关。服务器必须持续运行；停机期间错过的任务不会补跑，恢复后等待下次零点，也可核对后手动同步。单次任务中的失败会按角色记录，其他角色继续；不自动重试可能已成功的请求，避免再次覆盖期间产生的销售扣减。同步中服务器重启会显示「上次同步被中断」。

**库存口径**：淘宝销售和预留数量不会自动回写本站。同步前必须确保本站数字已扣除售出/预留数量，否则每日全量同步会把淘宝库存增加回旧数字。当前按「本站可售现货为准」单向同步，不包含订单扣库存或多渠道库存管理。

库存和最近同步结果存储在 `data/inventory.json`，Docker 的 `./data:/app/data` 挂载会持久保存；请备份整个 `data/` 目录。当前 JSON 存储与定时任务适用于**单进程、单实例**，不要用 pm2 cluster 或多个容器同时写入同一数据目录。

库存接口：`GET /api/inventory`；`POST /api/inventory/:id` 接收 `{ "revision": 0, "quantity": 12 }` 或 `{ "revision": 0, "numIid": "商品ID" }`，需要 `X-Password`，版本冲突返回 409；`POST /api/taobao/sync` 需密码和启用配置。密钥不会通过接口返回。

运行 `npm run test:inventory` 验证库存、权限、冲突、持久化、淘宝签名、错误处理与零点调度。测试使用临时目录及模拟淘宝响应，不会修改真实店铺。

## QQ 查询机器人

机器人支持清单查询和「马娘英文名挑战」。群聊中使用 QQ 的 `@` 功能选中机器人后发送，单聊中可直接发送：

| 指令 | 回复 |
| --- | --- |
| `@机器人 /御守角色` | “下面是御守制作清单哦～”及所有角色的 PNG 长图，按简体中文名的完整拼音 A–Z 排序 |
| `@机器人 /出摊计划` | “下面是我们的出摊计划！”及已确定出摊的马 Only 长图，依次显示进行中、未开始和已结束的活动 |
| `@机器人 /淘宝店铺` | “这是我们的淘宝店铺！”及淘宝店铺链接 |
| `@机器人 /关于bot` | 作者、社团介绍与扩列/入群欢迎文字（纯文字） |

图片指令会先回复提示文字，再紧接着发送图片；店铺提示与链接在同一条文字消息中发送。

角色图按拼音顺序连续排列，已完成制作用绿色、未开始用灰色、制作中用黄色标注，并显示对应状态文字；制作状态与库存无关。角色图不显示表头或首字母检索目录，页脚保留更新时间。出摊图包含名称、日期与摊位号，已结束用灰色，未开始及进行中用绿色。进行中的活动排最上面，其次是未开始的活动，按开始日期由近到远排列；已结束的活动排最后，按结束日期由近到远排列，单日活动以当天作为结束日期。日期以北京时间判断，结束当天仍算进行中。所有匹配项均放在同一张长图中，不分页，不省略往期出摊。

### 马娘英文名挑战

从现有角色名单中随机抽取一个英文名，按字母逐个揭开。开局从该名字出现过的不同 A–Z 字母中等概率抽取一种，直接揭开它的所有位置，不扣体力。每个字母之间空一格，单词之间空三格，同时标注各单词的字母数。例如 `Special Week` 开局随机抽中 E 时：

```text
英文名：_ _ E _ _ _ _   _ E E _
字母数：7 + 4

再猜中 S 后：
英文名：S _ E _ _ _ _   _ E E _
```

| 指令 | 功能 |
| --- | --- |
| `@机器人 /猜马娘` | 开始一题；已有题目时查看当前进度 |
| `@机器人 /猜字母 E` | 猜一个 A–Z 字母，揭开所有相同字母，忽略大小写 |
| `@机器人 /猜答案 Special Week` | 直接猜英文全名 |
| `@机器人 /结束猜马娘` | 主动结束当前题目并揭晓答案 |
| `@机器人 /猜马娘帮助` | 查看规则 |

群聊中每条指令都需要真正 `@` 选中机器人。每群共用一题和 6 格体力，单聊独立进行；题目不限时。猜中字母不扣体力，猜错字母或英文全名各扣一格；重复字母、重复错误全名和无效输入不扣体力。英文全名匹配忽略大小写、空白和句点、连字符、撇号差异；题面标点默认显示，字母数只计 A–Z。全部字母揭开或猜中全名即通关；体力耗尽或主动结束后公布英文名和中文名。

进行中的题目和开局揭开的字母保存在 `data/english-game.json`，查看已有题目或重启服务都不会重新抽取提示，沿用现有 `data/` 挂载。旧版存档会兼容保留未完成的题目；原有积分字段留在文件中，但不再读取或更新。开局指令现为 `/猜马娘`，旧 `/猜英语` 不再开局；旧 `/结束猜英语` 和 `/猜英语帮助` 仍可使用。启用 QQ 机器人后无需额外开关；更新部署时需重建容器或重启 Node / pm2 服务，新的指令才会生效。

无需连接 QQ，也可以在项目目录打开终端试玩：

```bash
npm run english:play
```

输入 `/猜马娘` 开局，输入 `exit` 退出。本地试玩使用独立的 `data/english-game-local.json`，独立于 QQ 正式存档。如需指定其他存档路径：

```bash
npm run english:play -- --data /指定路径/试玩存档.json
```

运行 `npm run test:english` 检查玩法、本地试玩与模拟 QQ 消息链路；测试使用临时存档与模拟 QQ 响应。

### 先在本地预览查询图片

```bash
npm ci
npm run qq:preview -- "/御守角色"
npm run qq:preview -- "/出摊计划"
npm run qq:preview -- "/淘宝店铺"
npm run qq:preview -- "/关于bot"
```

图片默认输出到 `outputs/qq-bot/`，也可加 `--out /图片的完整路径.png`。预览只读取数据、生成图片，不启动定时抓取或淘宝同步，不调用 QQ 接口，也不修改角色进度。长图在后台线程中生成，不阻塞清单服务。直接 Node 部署需要可用的中文字体，自动探测 macOS 的 Arial Unicode / PingFang、Linux 的 Noto CJK 等；也可用环境变量 `QQ_BOT_FONT_PATH` 指定 `.ttf/.otf/.ttc` 字体文件。Docker 构建时会安装中文字体。

### 维护出摊计划和店铺链接

打开网站首页，使用现有管理密码登录后，进入「出摊计划」。新增或选中一条计划，填写名称、日期、摊位号和是否确认参加，再点击保存发布。店铺链接在「店铺设置」中维护；两个区块共用一份草稿和版本号，切换区块不会丢失未保存内容。

保存后立即影响 `/出摊计划` 和 `/淘宝店铺`，无需重启。多名管理员同时编辑时，旧版本会被拒绝；保存失败会保留当前草稿，先保留内容再重新载入最新版本。删除计划同样需要保存发布。

后台数据保存在 `data/bot-settings.json`，使用现有 `data/` 挂载持久化。该文件与角色进度、库存独立保存。升级现有服务器时保留原来的 `data/`，无需把只读 `config/` 挂载改成可写。

首次没有后台数据文件时，会从 `config/qq-bot.json` 读取已有店铺链接和计划作为初始值；第一次保存后，以后台数据文件为准。配置模板示例如下（示例活动仅用于说明格式，请替换为真实记录）：

```json
{
  "shopUrl": "https://shop418316752.taobao.com/category.htm",
  "events": [
    {
      "name": "示例马 Only",
      "startDate": "2027-01-02",
      "endDate": "",
      "booth": "A-01",
      "confirmed": true
    }
  ]
}
```

日期格式为 `YYYY-MM-DD`；多日活动填结束日期，单日活动留空。摊位未公布时 `booth` 留空，图片显示“待公布”。`confirmed` 不填视为已确定，设为 `false` 的活动不展示。当前配置没有虚构的出摊记录，空列表会生成“暂无已确定的出摊计划”图片。店铺默认使用此前提供的 URA 店铺链接，日常在后台的「店铺设置」修改。

Docker Compose 已只读挂载 `./config:/app/config`，作为初始配置来源。直接 Node 运行也可通过 `QQ_BOT_CONFIG` 指定初始配置路径。已有后台数据或配置文件损坏时会报告不可用，不会用空记录覆盖。备份整个 `data/` 目录即可保留后台设置。继续使用单进程、单实例部署。

后台接口均需 `X-Password`：`GET /api/admin/bot` 返回当前版本、计划、店铺链接和脱敏的机器人配置状态；`POST /api/admin/bot` 接收 `{ revision, shopUrl, events }`，计划包含 `id`、`name`、`startDate`、`endDate`、`booth` 和 `confirmed`。冲突返回 409，保存成功后版本递增。AppSecret 和其他服务端凭据不通过后台接口返回。

### 连接 QQ 官方机器人

1. 在 [QQ 开放平台](https://q.qq.com/) 创建机器人，取得 `AppID`、`AppSecret`，并确认后台有 Webhook 事件回调配置入口。
2. 将 `.env.example` 复制为 `.env`，保留原有网站配置，填写 `QQ_BOT_APP_ID`、`QQ_BOT_APP_SECRET`，将 `QQ_BOT_ENABLED` 设为 `true`。凭据仅保存在服务器，不提交到 Git。
3. 为网站配置公网可访问的 HTTPS 地址，运行 `docker compose up -d --build`，或向 Node / pm2 进程注入对应环境变量并重启。直接 `npm start` 不会自动加载 `.env`。
4. 服务启动后，在 QQ 后台将 Webhook 地址设为 `https://你的域名/api/qq/webhook`，通过地址验证，并订阅 `GROUP_AT_MESSAGE_CREATE`（群聊 @ 消息）和需要时的 `C2C_MESSAGE_CREATE`（单聊消息）。
5. 按控制台要求设置使用范围、测试账号/群和公网出口 IP 白名单，添加机器人后实测三条指令。

普通查询在回调确认后处理。图片通过 QQ 官方文件接口直接上传，再作为图片消息回复，不依赖公开图片托管地址。未识别的指令不会回复，机器人没有通过 QQ 修改网站数据的功能。请保持服务器时钟同步，反向代理需原样转发回调正文和 `X-Signature-*` 请求头。允许的 HTTPS 回调端口及权限以[官方 Webhook 文档](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/webhook.html)和控制台为准。

后台发送失败会记录脱敏后的错误，用户可以重新发送指令。进程重启期间尚未发送的查询不会持久化。

```bash
npm run test:qq
```

测试使用本地临时数据和模拟 QQ API，不会发送真实群消息；真实接入仍需使用自己的机器人完成联调。

## 部署方式（任选其一）

### 方式 A：直接用 Node 运行

服务器需要安装 Node.js 18+。

```bash
cd todo-app
npm install
npm start          # 默认监听 3000 端口
```

生产环境建议用进程守护工具，例如 pm2：

```bash
npm install -g pm2
pm2 start server.js --name umamusume-todolist
pm2 save
pm2 startup
```

自定义端口或密码：

```bash
PORT=8080 PASSWORD=你的密码 npm start
```

### 方式 B：Docker（推荐，最省心）

服务器需要安装 Docker 和 Docker Compose。

```bash
cd todo-app
docker compose up -d --build
```

数据会持久化到宿主机 `./data/state.json`，重启容器不丢失。

### 方式 C：Nginx 反向代理（可选，绑定域名 + HTTPS）

把 3000 端口反代到你的域名：

```nginx
server {
    listen 80;
    server_name your-domain.com;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
    }
}
```

然后用 certbot 申请 HTTPS 即可。

## 如何共享给别人

部署完成后，通过配置好的 HTTPS 域名访问管理后台。

- 使用服务器配置的 `PASSWORD` 登录后台；
- 保存角色进度、出摊计划和店铺链接后，机器人查询使用对应的新数据。

## 自定义角色数据

简体译名可直接在网页首页维护：

1. 使用管理密码登录，进入「角色管理」，勾选「仅看待补译」定位尚未找到简体译名的角色，也可搜索任意角色。
2. 点击角色的「编辑译名」，参考日文、繁体名和自动译名填写简体中文名，点击保存后立即生效。
3. 网页、库存页和 bot 的下一次角色查询会使用保存的译名。已有人工译名也可再次修改，或点击「恢复自动译名」回到抓取结果。

译名优先级为：**人工简体译名 → 自动获取的简体译名 → 繁体名（繁）**。人工译名单独保存在 `data/character-translations.json`，每日抓取、手动刷新和重启服务都不会覆盖它。部署升级时保留整个 `data/` 目录即可；Docker 已挂载此目录。`characters.json` 与 CSV 仍记录自动抓取结果。

译名保存独立于制作状态和出摊计划，无需点击「保存并发布」。多人同时编辑发生版本冲突时，需要重新载入最新译名、核对后保存。

译名接口均需 `X-Password`：`GET /api/admin/translations` 返回 `{ revision, updatedAt, items }`；`POST /api/admin/translations/:id` 接收 `{ revision, chineseSimplified }`，成功返回 `{ revision, updatedAt, item }`。`chineseSimplified` 为空字符串时删除人工覆盖，其他值需为最多 100 字且不含换行或控制字符的名称；版本冲突返回 409。

运行 `npm run test:translations` 验证译名保存、权限、冲突、刷新保留及网页/bot 共用数据。测试使用临时目录和模拟抓取数据。

如需增删角色，编辑 `characters.json`（数组，每项字段：`id`、`english`、
`japanese`、`chineseTraditional`、`chineseSimplified`），重启服务即可。

如需手动重新抓取，调用 `POST /api/refresh`（见上文「每日自动刷新」）。
