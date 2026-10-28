# reader: 单通道 → 双通道（26-09-10）

## 起因

26-07-20 twitterapi.io credits 耗尽（402），key 被清空。当时只有一个读 adapter，于是结论写成了
「读侧全失效，勿再调用读工具」。**这个结论是错的**：官方 X API v2 的 OAuth 1.0a 凭证一直在同一个
`config.json` 里、一直可用。代价是 26-09-09 的一份 Arc 生态报告据此判「该话题无人讨论」（实际 9
小时内 1,181 条），以及 26-09-10 用最贵的通道花 $9.14 重新发现了本该 $0.27 拿到的数据。

**一个 provider 断掉只该让成本变高，不该让能力消失。** 这次改动就是把这句话变成结构。

## 结构

```
ReaderClient (port，方法签名与工具名全不变)
├── TwitterApiIoReader   primary   $0.00015/post   能力超集
└── OfficialReader       fallback  $0.005/post     ~33x 贵
CountsClient (独立)      官方 App-Only bearer      按请求计费
```

| 文件 | 作用 |
|---|---|
`src/clients/reader.ts` | 路由器。主通道失败且属于 provider 故障 → 切 fallback，并在响应里打 `fallback` 标记 |
`src/clients/reader-twitterapi.ts` | 主通道（新建，恢复自 26-07-20 前的实现 + 新 key） |
`src/clients/reader-official.ts` | fallback（26-09-10 早先写的官方 v2 adapter，原 `reader.ts`） |
`src/clients/counts.ts` | counts / 地区 trends / usage —— 这三个端点拒 OAuth 1.0a，走 bearer |
`src/tools/discovery.ts` | 新增 `get_tweet_counts`、`get_api_usage` |
`src/config.ts` | `reader` 变可选；新增 `official.bearer` |

`~/.twitter-mcp/config.json` 是凭证唯一事实源（600）：`reader.api_key`（twitterapi.io 新 key）+
`writer.*`（OAuth 1.0a 四件套）+ `official.bearer`。备份 `config.json.bak-26-09-10-dual`。
凭证位置登记在 `/Users/aaron/.claude/rules/infra.md` 凭证索引（`~/.claude/secrets/api-keys.yaml` 已于 26-10-03 退役）。

## Bearer 不需要单独申请

```
POST https://api.x.com/oauth2/token   grant_type=client_credentials
Authorization: Basic base64(urlencode(consumer_key):urlencode(consumer_secret))
```

用 `writer` 的 consumer key/secret 直接换 App-Only bearer（116 字符，不过期）。之前以为要去
developer portal 取，是多余的一步。

## 为什么 counts 值得单独一个 client

**counts 按请求计费，不按记录**，且完全不消耗 project 的 post-read 配额。实测：连打 5 次
counts 覆盖 482,286 条匹配推文，`project_usage` 从 1737 到 1737，**零增长**。

```
counts/recent  $0.005/请求    counts/all  $0.010/请求    trends  $0.010/请求
posts read     $0.005/每条    user read   $0.010/每条
```

代价是 counts 只给数量、不给内容和作者。**用法是两段式**：counts 先找出哪个 query、哪个时间窗
值得看（近乎免费），再只对那个窗口拉 post。这一步比换任何 provider 都省。

## 主通道是官方读接口的能力超集（26-09-10 实测）

| 能力 | twitterapi.io | 官方 v2 |
|---|---|---|
`viewCount`（曝光） | ✅ | ✅ `impression_count` |
`source` 字段 | ✅ | ❌ 2023 已移除 |
full-archive 搜索 | ✅ 同价 | ✅ 但 $0.005/条 |
`min_faves:` 等前端运算符 | ✅ | ❌ 不支持 |
user search | ✅ | ❌ 端点不存在 |
长文 article 正文 | ✅ | ❌ 端点不存在 |
post counts 时间序列 | ❌ | ✅ 按请求计费 |
写操作 | ❌ | ✅ |

`min_faves` 的成本意义：官方要拉 1000 条回来自己筛出 20 条高互动（$5），这边直接返回那 20 条
（300 credits ≈ $0.003）。

## 两个踩到的坑（都会造成静默错误答案）

1. **`/twitter/user/last_tweets` 的数据在 `data.tweets`**，不在顶层 `tweets`（唯一一个嵌套的
   list 端点，`data.pin_tweet` 另放置顶推）。读顶层会拿到 0 条——长得跟「这个账号没发过帖」
   一模一样。
2. **端点是 `/twitter/user/followings`（复数），数组 key 也是 `followings`**，参数
   `userName` / `cursor` / `pageSize`。单数的 `/twitter/user/following` **不是一条路由**，打它会
   得到 HTTP 200 + `status:"error"` + `msg:"user not found"` —— 看起来像 provider 挂了，实际是
   URL 错了。

   ⚠️ **这个坑是自己造的**：单数路径来自 26-07-20 前的旧实现（那个方法大概从未被真正调用验证
   过），我从备份恢复时照抄了，测失败后又归因给 provider，还把「provider 侧坏了」写进了文档和
   memory。修法不是加 fallback，是**去查端点文档**。同一个错误模式在这次会话里犯了两次：先把
   「provider 报错」当成「能力没了」，再把「URL 错了」当成「provider 坏了」——都是归因太快、
   没查一手来源。

   保留下来的护栏（本身有价值，只是当初用错了触发案例）：adapter 检查 body 的 `status`，非
   `success` 一律抛错**绝不静默返回空**；其中 `msg` 含 `not found` 视为有效答案（资源真的不
   存在，换通道也一样）→ 抛普通错误；其他非 success 才带 `[provider-error]` → router 换通道。

## 不 fallback 的两类

- **官方没有对应端点的**（`searchUsers` / `getArticle*`）→ 主通道的错误原样抛出，不假装能救。
- **400 / 404**（请求本身错）→ 换 provider 会同样失败，重试只是白花钱。

## 实测（26-09-10，`bun /tmp/verify-dual.ts`）

主通道 11/11 全绿且全走 twitterapi.io：`searchTweets`（含 `min_faves`）、`searchTweetsFullArchive`
（拉到 2025-08 历史）、`getTweets`、`getUserInfo`、`getUserTimeline`、`getUserMentions`、
`getTweetReplies`、`getTweetQuotes`、`getTweetThread`、`getTrends`、`searchUsers`。
counts 侧：`counts/recent` 8 桶、`counts/all` 31 桶、`trends/by/woeid` 20 条、`usage` 读到
`1751/3000000`（≈$8.76）。
Fallback：坏 key → 自动切官方且带标记；`searchUsers` 坏 key → 按设计不 fallback（官方无此能力）；
`getUserFollowing("arc")` → 走主通道拿到 20 条、首个 @edgeX_exchange、**无** fallback 标记；
非长文推文调 `getArticle` → 报 `article not found` 且不带 `[provider-error]`、不换通道。

数据一致性交叉验证：同一条推文，官方读到 like=312/view=15357，twitterapi.io 读到 like=366/
view=18869（一小时后，同向增长）；@arc 粉丝 138,272 vs 138,320；@arc 关注列表首位两边都是
@edgeX_exchange。数字可信。

## ⚠️ 改完必须 `/mcp` reconnect twitter

stdio server 是启动时拉起的进程，不热加载源码。

## 未解决

- **filtered stream 计费未测出**：`stream/rules` 可写（201）、限额 40000，但 `search/stream` 连接
  返回 503，没收到真实 post，所以「按 post 计费还是按连接」仍未知。它是唯一支持关键词布尔规则的
  实时通道，值得再试。
- **`project_usage` 只统计 post reads**：user read 计费但不占那 3M cap（fallback 测试拉了 20 个
  profile，cap 没动）。所以 usage 端点不能当完整账单看。

## MCP 精简：只留写操作 + counts（26-09-11，Aaron 拍板）

**读工具全部从 MCP 移除，内容读取走 `xdata` CLI。**

| 移除（13 个 + get_trends） | 保留（9 个） |
|---|---|
`search_tweets` `search_tweets_full_archive` `search_users` `get_tweet` `get_article` `get_article_markdown` `get_tweet_replies` `get_tweet_quotes` `get_tweet_thread` `get_user` `get_user_timeline` `get_user_followers` `get_user_following` `get_user_mentions` `get_trends` | `post_tweet` `like_tweet` `unlike_tweet` `retweet` `delete_tweet`（写：需要在对话里确认后立即执行，MCP 更合适）· `get_tweet_counts` `get_api_usage`（payload 极小）· `get_for_you_feed` `get_following_feed`（cookie 通道的私有 feed，CLI 尚未覆盖） |

删掉 `src/tools/{search,users,tweets}.ts`，`discovery.ts` 去掉 `get_trends` 与 `reader` 依赖，`index.ts` 不再实例化 `ReaderClient`（MCP 侧已无读路径；`ReaderClient` 现在只服务 CLI，port 复用、两个 composition root）。版本号 → 2.0.0。

**实测收益**（用 MCP 协议直接 `tools/list` 量的，不是估算）：

```
精简前 (HEAD)  21 个工具  schema 7,594 chars ≈ 1,898 token
精简后          9 个工具  schema 3,947 chars ≈   986 token
常驻节省 ≈ 911 token
```

⚠️ **911 token 不是这件事的主要收益**，schema 本来就不大。真正的差别在返回值：一次 20 条 search 的完整 JSON 进 context 约 20–40k token，而 CLI 默认紧凑输出同样 20 条约 600 token、`--out` 模式约 30 token。**移除读工具的意义是让大 payload 没有进入上下文的路径**，而不是省那点 schema。

启动时 stderr 会提示 `Content reads are not exposed here — use the \`xdata\` CLI`。

## 缓存层与两处成本修复（26-09-11）

`src/cache/`（SQLite 落库 + 增量同步，`bun:sqlite`，零新依赖）以**装饰器**方式包在 `ReaderClient`
外面 —— port 签名一行未变，所以 CLI 接了缓存而其余调用方无感。设计与全部实测见
`docs/cache-layer.md`。TTL：推文 6h（正文不变、互动数变）、profile 24h（漂得慢且单价更贵）。

两处随后在 `clients/` 侧修掉的成本漏洞：

1. **`searchTweets` 丢弃已付费记录** — provider 按整页计费，adapter 却在返回前 slice。现在
   `NormalizedFeed.billed_tweets` 把全量交给缓存吸收，调用方仍拿过滤后的结果。
   实测 `-n 3`：入库从 3 条变 20 条（`new=17`），花费不变。
2. **`getUserMentions`/`getTweetQuotes` 缺服务端时间窗** — `sinceTime`/`untilTime`（unix 秒）现在
   贯穿 port 到 adapter，`syncMentions` 用水位线 -1s。实测第二次同步从 $0.003 降到 $0.00015。
   官方 `quote_tweets` 无时间参数 → 显式写进 `unavailable_fields`，不静默忽略。
