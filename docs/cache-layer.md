# 本地落库 + 增量同步层（26-09-11）

> 代码：`src/cache/{store,cached-reader,incremental,read-port,cost}.ts` + 测试两份 + `src/cli.ts` 接线。
> 未提交、未 push。`src/clients/*` / `src/index.ts` / `src/tools/*` **一行未动**。

## 1. 为什么值得做

两条通道**都按返回的记录条数计费**（twitterapi.io 15 credits/tweet、18/profile；官方 $0.005/post、$0.010/user）。
所以「同一条推文读第二次」就是「同一条推文付第二次钱」。26-09-10 的 Arc 竞品扫描 1,540 posts + 130 profiles
花了 $9.14（官方）/ 约 $0.25（第三方），而重跑一次其中约 90% 是同一批记录。这一层的全部意义就是让那 90%
不再计费。

这里唯一的可信度来源是 `cache.saved_usd`：省钱看不见就不会有人相信、也不会有人维护它。所以每个响应都带
accounting block，`xdata cache stats` 把它汇总。

## 2. 设计决策

### 2.1 装饰器，不是补丁

`CachedReader implements ReadPort`，包在 `ReaderClient` 外面。`ReaderClient` 是 MCP server 和 CLI 共同持有的
port，缓存必须是「套在它外面的一层」而不是「改进它内部的一段」——`--no-cache` 因此是真正的旁路（同一条
代码路径，少一层），而不是一个 `if (useCache)` 分支。

`ReadPort` 定义在 `src/cache/read-port.ts`（**接口在消费方**），两边互不 import 对方的具体类型。
`ReaderClient` 是结构化满足它的，不需要声明 `implements` —— 这一点由 `src/cli.ts` 里
`const reader: ReadPort = store ? new CachedReader(live, store, …) : live` 在编译期强制。

### 2.2 什么能缓存、什么不能 —— 判断依据

| 调用 | 处理 | 依据 |
|---|---|---|
| `getTweets(ids)` | **按 id 服务** | id 唯一决定一条推文。命中就是答案，不是「近似答案」 |
| `getUserInfo(handle)` | **按 handle 服务** | 同上 |
| `searchTweets` / `FullArchive` | **只写不读** | query 结果本身是时变的。返回昨天的搜索结果不是「便宜的答案」，是**错的答案** |
| `getUserTimeline` / `Mentions` / `Replies` / `Quotes` / `Thread` | **只写不读** | 同上：这些是「某时刻的列表」，不是「某 key 的值」 |
| `getUserFollowers` / `Followings` / `searchUsers` | **只写不读**（写 users） | 同上；且列表项可能是裁剪过的 profile，见 2.3 |
| `getTrends` / `getArticle` / `getArticleMarkdown` | **直通** | 非按 key、非按记录计费（article 按次 100 credits） |

「只写不读」这一栏是命中率的真正来源：**一次 search 付过钱的 20 条推文，之后对它们的 `getTweets` 全免费**。
retweet / quote 嵌套推文一并入库——它们本来就在 payload 里、已经付过钱了，不存反而是浪费。

### 2.3 TTL：按「什么会变」定，不按「多久算新」定

- **推文正文不变，互动数会变**（like / view 只增），且发帖后头几小时变化最快 → 默认 **6h**。够 day-scale
  分析用，同时消灭重跑成本。
- **profile 变得慢**（follower 按天漂）**且单价更贵**（18 vs 15 credits）→ 默认 **24h**。
- 要当前数字就 `--refresh`：那是一次**显式的花钱决定**，不是一次静默的过期读。`--fresh-within N` 覆盖默认值。

实测证据（同一条推文，30 秒内两次）：默认 TTL 下 `cost≈$0.00000 src=cache`；加 `--fresh-within 1` 后
`cost≈$0.00015 src=twitterapi.io:tweets`，且 like 386→387、view 21127→21352 —— 说明 `--refresh`/`--fresh-within`
真的重取了，不是把旧行重播一遍。

**users 表只收完整 profile**：follower/following 列表偶尔给裁剪过的 profile，把它按同一个 key 存进去，
后续 `getUserInfo` 的命中就会变成「以缺字段的方式说谎」。`isCompleteUser()` 要求 `id + userName + followers`
三者齐备，不齐的记在 `cache.skipped` 里报出来，不静默丢。

### 2.4 钱一律用整数 credits

1 USD = 100,000 credits ⇒ 1 credit = $0.00001，**两条通道的每个价格都是它的整数倍**（tweet 15、profile 18、
官方 post 500、官方 user 1000）。savings 是几千条记录上的累加，`15 * 1e-5` 在浮点里不可表示，累加会漂；
累加 15 不会。USD 只在展示层出现一次（`creditsToUsd`）。

测试 `spend and savings accumulate as integer credits` 累加 1000 次后断言 `api_credits === 15_000` 且
`creditsToUsd() === 0.15` 精确相等。

### 2.5 tweet id 只能是 TEXT

SQLite 的 INTEGER 是 64 位，但 `bun:sqlite` 把它交回成 JS number。snowflake id
`2098075137996452026` 超过 2^53，取回来是 `...452000` —— **另一条推文**。26-09-11 实测确认。
所以 id 全程 TEXT，测试里有一条专门断言 `Number(id).toString() !== id`。

### 2.6 省下的钱按「现在重取要花多少」计价

`refetchChannel` = `ReaderClient.firstAvailable("getTweets")`，即此刻重取会落到的第一个可用通道（26-12-20 起按通道顺序算；SocialData 没 key 时就是官方通道，那才是真实的避免成本）。价格表见 `cost.ts` 的 `PRICES`。
`refetchChannel` 由 `cfg.reader?.api_key` 是否存在决定（没有 key 时重取只能走官方通道，那才是真实的避免成本）。

同理 `channelOf()` 在 provenance 认不出来时**按贵的那条算**：低估花费是让成本悄悄爬升的那种错，宁可高估。

### 2.7 屏幕上的行数 ≠ 付过钱的条数

`min_likes` / `max_results` / `min_followers` / `exclude_replies` 是 adapter **收到响应之后**在本地过滤的，
而 provider 按它返回的那一页收费。所以 `-n 3` 显示 3 行、实际付了 20 条的钱。带这些 filter 时账单下限取
一整页（20），并标记 `billed_upper_bound`，CLI 显示 `billed≤20`。

实测：`xdata search "from:arc" -n 3` → `cost≈$0.00300 … cache=0h/3m billed≤20`（改之前它报 $0.00045，
差 6.7 倍）。

⚠️ **顺带发现的一笔浪费（需 adapter 改动，超出本次范围）**：`reader-twitterapi.searchTweets` 的 slice
发生在 adapter 内部，所以那 17 条**已经付过钱的**推文在缓存看到它们之前就被丢掉了。把 slice 移到调用方
（或让 adapter 返回未过滤的整页）能显著提高命中率，**且不增加任何成本**。这是我看到的单项收益最大的后续项。

### 2.8 库文件跟着凭证走，不跟着 `$HOME` 走

`defaultCachePath()`：`TWITTER_MCP_CACHE` > `dirname(TWITTER_MCP_CONFIG)/cache.sqlite` > `~/.twitter-mcp/cache.sqlite`。

第二条不是装饰：本机每个 Claude Code worker 的 `$HOME` 不同，而 `config.json` 是靠 `TWITTER_MCP_CONFIG`
共享的。只按 `homedir()` 定位会让每个 worker 各拿一个空库、各自为同一批推文全价付费——正好是这一层要
消灭的成本。

### 2.9 静默失败被当成最高级 bug 处理

**「缓存返回空」和「API 返回空」必须不可能混淆。** 所以：

- 打不开 / 不是 SQLite 文件 / 权限不足 → **抛错**，不降级成空结果。错误信息里带 `--no-cache` 逃生口。
- 行内 JSON 解析不了 → 抛错并点名是哪条 id（`null` 会交给调用方一个「推文形状的洞」）。
- schema version 比本 build 新 → 拒绝打开（旧二进制写新 schema 会静默丢数据）。
- 时间戳解析不出来 → 存 **NULL 而不是 0**。epoch 0 会排成「1970 年」，让每条新帖永远看起来是新的。
- 请求了但两边都拿不出来的 id → `cache.missing_ids` 逐个点名，CLI 摘要行打 `⚠️missing=N`。
- 没有 id 的记录 → 计入 `skipped` 报出来，不静默丢弃。
- `gc --older-than 0` 用 `<=` 边界：用 `<` 时同一秒写入的行会存活，命令却报告得像已经清完。（这条是
  写测试时发现的真 bug，见 §6。）

## 3. Schema（`user_version = 1`）

```
tweets      id TEXT PK · author_id · author_username · created_at · created_at_epoch
            like/retweet/reply/quote/view/bookmark_count · lang · is_reply
            conversation_id · text · json TEXT NOT NULL · source · fetched_at
            idx: author_username / created_at_epoch DESC / fetched_at

users       id TEXT PK · username(UNIQUE, lowercase) · name · followers · following
            is_verified · is_blue_verified · description · json · source · fetched_at

fetch_log   id · at · op · fingerprint(sha256[:16] of op+params) · records
            credits(INTEGER) · channel · kind('api'|'cache_hit')
            —— append-only 花费账本：'api' 行是花掉的钱，'cache_hit' 行是省下的钱

sync_state  key('timeline:<h>'|'mentions:<h>') · newest_id · newest_at · cursor
            updated_at · runs
```

`json` 列存 adapter 返回的**原对象**，读出来原样交还——调用方分辨不出这一条是库里的还是网上的
（除了 `source` 字段）。抽出来的列只用于查询与排序。

写入全部 `INSERT … ON CONFLICT DO UPDATE`（事务内），重复写同一条只刷新指标与 `fetched_at`。

**`gc` 不动 `fetch_log`**：它是花费账本，剪掉它等于把「一共省了多少」静默清零。

## 4. 增量同步：窗口下到服务端，不在本地过滤

**只有「让 provider 不返回那些记录」才省钱；拉回来本地丢仍然全价。**

26-09-11 实测 `/twitter/tweet/advanced_search`（每次都是一次真实调用）：

| query | 返回条数 |
|---|---|
| `from:arc` | 20（整页） |
| `from:arc since:2026-09-09` | 7 |
| `from:arc since_time:1789002003`（某条已知帖 +1 秒） | 2 |
| `from:arc since_time:1788393600 until_time:1788652800` | 9 |

`since_time:` / `until_time:` 被服务端接受、**秒级精确**。于是 `syncTimeline` 的水位线是进 query 的，
不是进响应后的 `if`。翻页也不用 cursor：下一页把 `until_time` 收到刚才最旧那条即可（port 没暴露 search 的
cursor，而时间窗更便宜也可重入）。

- **首次**（无水位线）：`/twitter/user/last_tweets` 一页（该端点没有任何时间参数）。
- **后续**：`from:<h> since_time:<水位线+1>`。安静的账号返回 0 条 ⇒ **花费 0**。
- 水位线取 `max(sync_state.newest_at, store.newestForAuthor(h))` —— 中间有人跑过 `xdata search` 时
  write-through 会填进更新的行，只信 sync_state 会退化。

**`syncMentions` 做不到服务端窗口**：`/twitter/user/mentions` 本身支持 `sinceTime`/`untilTime`
（见 `endpoint-index.md`），但 `ReaderClient` 只转发 `userName` 和 `cursor`，加参数属于改 `clients/`，
本次明确不碰。所以它 cursor 翻页 + **一页里出现第一条已存记录就停**（mentions 是新→旧，第一条已知记录
就是上次的边界）。代价：每次多买最多一页。

> **后续项（一行改动，收益明确）**：给 `reader-twitterapi.ts` 的 `getUserMentions` / `getTweetQuotes`
> 加上 `sinceTime` 透传，`syncMentions` 就能和 `syncTimeline` 一样零浪费。实测对比见 §5.4。

## 5. 实测结果（Done 标准逐条）

环境：`TWITTER_MCP_CONFIG=/Users/aaron/.twitter-mcp/config.json`（worker 的 `$HOME` 不是 `/Users/aaron`），
库落在 `/Users/aaron/.twitter-mcp/cache.sqlite`。

### 5.1 `bunx tsc --noEmit` 干净

```
$ bunx tsc --noEmit 2>&1 | grep -v tough-cookie
（无输出）
```

外加 24 个单测全绿（`bun test src/cache`，无网络、无凭证、无花费）：

```
 24 pass
 0 fail
 69 expect() calls
Ran 24 tests across 2 files. [161.00ms]
```

### 5.2 同一查询连跑两次，第二次命中且省钱 ✅

```
$ xdata cache gc --older-than 0
gc: dropped 20 tweets, 1 users older than 0s from /Users/aaron/.twitter-mcp/cache.sqlite
    fetch_log kept (it is the spend ledger — pruning it would zero the savings figure)

$ xdata tweets 2098075137996452026,2098050410334589003,2097852566507810992 -w 30
n=3   cost≈$0.00045   src=twitterapi.io:tweets   cache=0h/3m saved≈$0.00000 new=3
@arc               138358   296    11139    Thu Sep 10 15:44  Arc Mainnet is approaching. St
@arc               138358   386    21127    Thu Sep 10 14:06  Arc x Aave: Bringing Lending I
@arc               138359   473    24645    Thu Sep 10 01:00  When the future of internet fi

$ xdata tweets 2098075137996452026,2098050410334589003,2097852566507810992 -w 30
n=3   cost≈$0.00000   src=cache   cache=3h/0m saved≈$0.00045 new=0
@arc               138358   296    11139    Thu Sep 10 15:44  Arc Mainnet is approaching. St
@arc               138358   386    21127    Thu Sep 10 14:06  Arc x Aave: Bringing Lending I
@arc               138359   473    24645    Thu Sep 10 01:00  When the future of internet fi
```

`hits=3`、`saved_usd=$0.00045`、`spent=0`，两次输出逐行相同。

profile 同理（`cache=1h/0m saved≈$0.00018`，`src=cache:users`）。

**部分命中 + 无法解析的 id 一并点名**（5 条命中 + 1 个不存在的 id）：

```json
{"hits": 5, "misses": 0, "saved_usd": 0.00075, "spent_usd": 0, "fresh_within": 21600,
 "stored": 0, "stored_new": 0, "missing_ids": ["1111111111111111111"], "oldest_hit_age": 29}
```

### 5.3 `xdata cache stats` 有真实数字 ✅

```
$ xdata cache stats
store   /Users/aaron/.twitter-mcp/cache.sqlite   840 KB
records tweets=138  users=111   fetched 2026-09-10T16:52Z … 2026-09-10T16:59Z
api     calls=21  records=232  spend≈$0.03489
cache   hits=9  records=27  saved≈$0.00411  hit-rate=10.4%
sync    mentions:arc                 runs=3  newest=2098094099387822496 @ 2026-09-10T16:59Z
sync    timeline:defi88888888        runs=2  newest=2095473652972310642 @ 2026-09-03T11:27Z
by op:
  getUserMentions          api        calls=   8  rec=  160  $0.02400
  searchTweets             api        calls=   4  rec=   43  $0.00645
  getTweets                cache_hit  calls=   7  rec=   25  $0.00375
  getUserTimeline          api        calls=   1  rec=   20  $0.00300
  getTweets                api        calls=   5  rec=    6  $0.00090
  getUserInfo              api        calls=   3  rec=    3  $0.00054
  getUserInfo              cache_hit  calls=   2  rec=    2  $0.00036
```

**hit-rate 10.4% 不是失败**，它是「一个刚建的库 + 一次 160 条的 mentions bootstrap」的必然结果：
分母里全是首次买入。命中率随复用上升，而不是随时间衰减——`getTweets` 这一行已经是
25 条命中 / 6 条买入（80.6%）。

### 5.4 `sync timeline` 第二次新增明显更少 ✅

```
$ xdata sync timeline defi88888888
sync timeline:defi88888888   mode=bootstrap   since=-
  pages=1  fetched=20  new=20  cost≈$0.00300
  watermark=2095473652972310642 @ 2026-09-03T11:27:05.000Z

$ xdata sync timeline defi88888888
sync timeline:defi88888888   mode=incremental   since=2026-09-03T11:27:06.000Z
  pages=1  fetched=0  new=0  cost≈$0.00000
  watermark=2095473652972310642 @ 2026-09-03T11:27:05.000Z
```

第二次 **fetched=0**（不是「拉了 20 条丢了 20 条」），成本 $0.00000 —— 服务端窗口的全部价值。

**「零」是真零，用另一条通道独立核实过**（官方 counts，按请求计费，不吃 post-read 配额）：

```
$ xdata counts "from:defi88888888" --day
total=0  buckets=8  cost≈$0.00500 (per request)
2026-09-03        0 … 2026-09-10        0
```

**mentions（无服务端窗口，对比用）**：

```
run 1  mode=bootstrap     pages=5  fetched=100  new=100  cost≈$0.01500   ← 撞 5 页上限
run 2  mode=incremental   pages=2  fetched=40   new=2    cost≈$0.00600   ← 早停改进前
run 3  mode=incremental   pages=1  fetched=20   new=11   cost≈$0.00300   ← 早停改进后
       note: stopped at page 1: reached already-stored records (11 new of 20)
```

run 2 → run 3 是改了早停条件（从「整页都已知才停」改成「出现第一条已知就停」）省下的一页。
和 timeline 的 $0.00000 对比，就是 §4 那个 `sinceTime` 后续项的价值。

### 5.5 负向测试：报错而不是静默返回空 ✅

四种坏库，全部 **exit=1 + 明确错误**（不是空结果）：

```
$ printf 'x' > unreadable.sqlite && chmod 000 unreadable.sqlite
$ xdata cache stats --db unreadable.sqlite
error: cache: …/unreadable.sqlite is not a usable SQLite database (unable to open database file).
       Fix or delete the file, or pass --no-cache to bypass the cache entirely.
exit=1

$ head -c 4096 /dev/urandom > garbage.sqlite
$ xdata cache stats --db garbage.sqlite
error: cache: …/garbage.sqlite is not a usable SQLite database (file is not a database). …
exit=1

# 合法库，但把一行的 json 改成 "{not-json"
$ xdata tweets 2098075137996452026 --db corrupt-row.sqlite
error: cache: tweet 2098075137996452026 is corrupt in …/corrupt-row.sqlite
       (JSON Parse error: Expected '}'). Delete the file to rebuild, or pass --no-cache to bypass.
exit=1

# PRAGMA user_version = 99
$ xdata cache stats --db future.sqlite
error: cache: …/future.sqlite has schema version 99, this build understands 1.
       Refusing to touch it — an older binary writing a newer schema loses data silently.
exit=1
```

**同一个坏库上逃生口仍然可用**（证明报错不是把功能锁死）：

```
$ xdata tweets 2098075137996452026 --no-cache --db corrupt-row.sqlite
n=1   cost≈$0.00015   src=twitterapi.io:tweets
exit=0
```

**并且这些断言不是 gate theater** —— 把 `parseRow` 的 throw 换成 `return null`（即一个静默缓存会做的事），
测试立刻变红，改回来恢复全绿：

```
=== mutation: swallow the corrupt row ===
108 |   expect(() => reopened.lookupTweets([SNOWFLAKE], 3600)).toThrow(/corrupt/);
Expected pattern: /corrupt/
(fail) a corrupt row throws instead of reading as a missing tweet
 12 pass  1 fail
=== reverted ===
 24 pass  0 fail
```

### 5.6 花费 ≤ $0.10 ✅ —— 实际 **$0.0459**

```
开工前  twitterapi.io  recharge=2,000,000cr ($20.00)  bonus=17,476cr ($0.17, 30d expiry)
        x-api-v2       post_reads=1,756/3,000,000  spend≈$8.78
收工后  twitterapi.io  recharge=1,994,531cr ($19.95)  bonus=0cr
        x-api-v2       post_reads=1,756/3,000,000  spend≈$8.78     ← 官方 post 通道全程未动
```

**我自己的花费（逐项，来自 `fetch_log` + 手工记账的三笔）：**

| 项 | credits | USD |
|---|---|---|
| `fetch_log` 里 `kind='api'` 全部（21 次调用 / 232 条记录） | 3,489 | $0.03489 |
| 建库之前的 4 次探测搜索（验证 `since:` / `since_time:` / `until_time:`，38 条） | 570 | $0.00570 |
| 2 次 `--no-cache` 调用（不进 fetch_log，因为旁路了 store） | 30 | $0.00030 |
| 1 次官方 counts 请求（按请求计费，不吃配额） | — | $0.00500 |
| **合计** | **4,089** | **$0.04589** |

⚠️ **provider 余额的差值（22,945 cr ≈ $0.229）不能全算在我头上，原因有三，都要说清楚**：

1. **bonus 17,476 cr 是过期不是消费**。它在我基线之后不久整数归零，而同期我的消费只有约 1,600 cr；
   如果是「优先花 bonus」，它应该只掉 1,600。CLI 自己就标着 `30d expiry`。
2. **这把 key 是共享的**，同一时段至少还有一个 worker 在改这个仓库（`bin/xdata` 与 `src/tools/*` 在我
   工作期间被别人改动）。余额差值里含别人的调用。
3. **余额结算有约一分钟延迟**，不是逐次计量。实测过一次受控对照：`sync mentions` 两次跑掉
   2,100 credits，余额随后正好掉 2,100 cr（1,996,700 → 1,994,600）——**这也正好校准了我的记账模型
   与 provider 账单一致**。

所以口径是：**我的 `fetch_log` 是更细粒度、且已被 provider 余额校准过的度量；裸余额差值不是。**

## 6. 写测试时发现并修掉的两个真 bug

1. **`gc --older-than 0` 清不干净**：`fetched_at < now()` 让同一秒写入的行存活，而命令报告得像清完了。
   改成 `<=`。（测试 `gc drops records but keeps the spend ledger` 抓到的。）
2. **`searchTweets` 低估花费 6.7 倍**：见 §2.7。首次实现按屏幕行数计费，实测发现 `-n 3` 报 $0.00045、
   实际付 $0.003。

另外修了一个卫生问题：CLI 退出时 `store.close()`（`process.on("exit")`），让 SQLite checkpoint WAL——
否则库文件单独拷走不是一个完整数据库，`cp` 出来的副本会读成空表。（这一点我在测试过程中真的踩到过，
一开始还误以为是代码 bug，实际是 `bun -e` 的 `process.argv` 偏移把我的测试脚本喂了个 in-memory 库。）

## 7. 已知限制

- **只覆盖 CLI**。`src/index.ts` / `src/tools/*` 没接缓存（明确不在范围内）。接法是一行：把
  `new ReaderClient(cfg)` 换成 `new CachedReader(new ReaderClient(cfg), CacheStore.open())`，
  因为 port 签名完全没变。
- **`direct`（`TwitterApiIoReader`）路径不走缓存**：`timeline-id` / `retweeters` / `batch-users` /
  `follower-ids` / `verified-followers` / `about` / `follows` 这些 primary-only 命令仍然全价。
  它们不在 `ReadPort` 里，纳入需要扩 port。
- **`searchTweets` 的 filter 在 adapter 内部 slice**，最多 17 条已付费记录进不了库（§2.7）。
- **`syncMentions` 没有服务端窗口**（§4），每次最多多买一页。
- **`from:` 搜索与 timeline 端点返回的集合不完全相同**：搜索会弱化对他人的回复。`syncTimeline` 跟的是
  原创帖；要含回复需要第二趟 `filter:replies`。这个语义缝隙写在了函数注释里。
- **`gc` 不做 `VACUUM`**：文件不会立刻变小（页会被复用）。
- **`--fresh-within` 同时作用于推文和 profile**，没有分开的旋钮（默认值是分开的：6h / 24h）。
- **followers/followings 列表按 2 credits/条估价**（provider 是 1–3，按页大小分档），这一档是估算而非精确。

---

## 交付后的两处修复（26-09-11，由 lead 在 `clients/` 侧完成）

本文报告里列为「超范围没动」的前两条已经修了，都在 `src/clients/`：

### 1. `searchTweets` 不再丢弃已付费记录

**原状**：provider 按整页（~20 条）计费，adapter 在返回前按 `max_results` 本地 slice，于是 `-n 3`
只有 3 条进库、17 条已付费记录被丢掉。

**修法**：`NormalizedFeed` 增加 `billed_tweets?` —— 仅当本地过滤丢弃了记录时出现，装的是这次调用
实际返回并计费的**全量**。两个 adapter（twitterapi.io 与官方 v2，后者 over-fetch 5x 丢得更多）都会
填它；`absorbFeed` 入库用 `billed_tweets ?? tweets`，返回给调用方仍是过滤后的 `tweets`，并在
`cache.absorbed_beyond_result` 报出多存了几条。该字段在返回前被剥离——它是内部交接，留着会让每个
payload 翻倍。

**实测**：`xdata search '"arc chain"' --top -n 3` → `n=3 cost≈$0.00300 new=17 billed≤20`。
同样的钱，入库记录 3 → 20 条。

### 2. `getUserMentions` / `getTweetQuotes` 接上服务端时间窗

`sinceTime` / `untilTime` 是 **unix 秒**（已从 OpenAPI spec 确认类型，不是猜的）。新增 `TimeWindow`
类型贯穿 `ReadPort` → `ReaderClient` → 两个 adapter → `CachedReader`（参数指纹含 window，避免不同
时间窗撞同一条 `fetch_log`）→ `syncMentions`（用 `newest_at - 1s` 作水位线，1 秒重叠防同秒写入漏读）。

官方 v2 侧：`/2/users/:id/mentions` 有 `start_time`/`end_time`（转成 RFC3339）；
**`/2/tweets/:id/quote_tweets` 完全不支持时间边界** → 传了 window 会在
`unavailable_fields` 里明确标注「results are unfiltered」，不静默忽略——静默忽略会让未过滤的结果
看起来像过滤过的。

**实测** `xdata sync mentions arc` 连跑两次：
```
①  pages=4  fetched=80  new=79  cost≈$0.01
②  pages=1  fetched=1   new=0   cost≈$0.00015   note: server-side window: sinceTime=…（watermark-1s）
```
从原来「每次多买一页 $0.003」降到 $0.00015 —— **20 倍**。

### 其余几条的处置

- **MCP 侧未接缓存**：不需要了。26-09-11 MCP 已按拍板精简成只留写操作 + counts，读全部走 CLI，
  而 CLI 已接缓存 —— 这条自动消解。
- 库文件跟凭证走（`TWITTER_MCP_CACHE` > `dirname($TWITTER_MCP_CONFIG)` > `~/.twitter-mcp`）这个设计
  正好解决了另一个当天发现的问题：worker home 下 `$HOME/.twitter-mcp` 不存在。已给三个 worker home
  建了 `.twitter-mcp -> real` 的 symlink（thin worker 模式），worker 里现在可直接跑 `xdata`。
- tweet id 只能 TEXT（`bun:sqlite` 把 INTEGER 交回成 JS number，snowflake 精度丢失）、
  `gc --older-than 0` 的 `<` vs `<=`、退出前 WAL checkpoint —— 三条都已在本文正文，保持不变。

改完 `bunx tsc --noEmit` 干净，**本层 24 个单测仍全绿**（修改没有破坏既有成果）。
