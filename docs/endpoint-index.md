# X 数据通道端点索引 — 官方 v2 与 twitterapi.io 对照
> 生成于 26-09-11，来源是两边的机器可读 spec，不是文档页转述：
> `https://api.x.com/2/openapi.json`（X API v2 **2.168**，157 paths）与
> `https://docs.twitterapi.io/api-reference/openapi.json`（76 paths，已剔除 `/plants/{id}` 这条模板残留）。
> 定价来自 `docs.x.com/x-api/getting-started/pricing` 与 twitterapi.io 各端点 description，**换算 1 USD = 100,000 credits**。
> 重新生成：`python3 /tmp/gen-index.py`（两份 spec 需先 curl 到 /tmp）。

## 怎么用这份索引

选路只看三个问题：

1. **要的是"多少"还是"是什么"？** 要量级 → 官方 `counts`（**按请求** $0.005，不吃 3M post-read 配额）。要内容 → twitterapi.io（$0.00015/post，比官方便宜 33x）。
2. **是固定账号还是探索性关键词？** 固定账号 → 流式（两边都有，见 ①）。探索性 → `counts` 圈窗口再拉内容。
3. **官方独占的只有三件**：`counts` 时间序列、写操作的官方口径、compliance/firehose 类。其余读能力 twitterapi.io 都有，且多数更全。

⚠️ **实测优先于本表**：spec 会漂移，且 twitterapi.io 的 spec 有已知瑕疵（模板残留、部分端点无 description）。本表标注的价格与参数已在 26-09-10/11 抽样实测，但未逐条覆盖。


## 一、X 官方 API v2（157 paths）

鉴权列：`app-only` = OAuth 2.0 Application-Only（bearer，可用 consumer key/secret 走 `client_credentials` 自换）；`oauth1` = OAuth 1.0a user context；`oauth2-user` = OAuth 2.0 PKCE。

**只有 app-only 的端点用 OAuth 1.0a 会 403**，这是 counts / stream / usage 之前打不通的唯一原因。

### ① 流式 / 实时

| path | M | 鉴权 | 计费 | summary |
|---|---|---|---|---|
| `/2/account_activity/subscriptions/count` | GET | app-only | 按 resource 分类（未逐一核实） | Get Account Activity Subscription Count |
| `/2/account_activity/webhooks/{webhook_id}/subscriptions/all` | GET | oauth2-user+oauth1 | 按 resource 分类（未逐一核实） | Validate Account Activity Subscription |
| `/2/account_activity/webhooks/{webhook_id}/subscriptions/all` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Create subscription |
| `/2/account_activity/webhooks/{webhook_id}/subscriptions/all/list` | GET | app-only | 按 resource 分类（未逐一核实） | Get Account Activity Subscriptions |
| `/2/account_activity/webhooks/{webhook_id}/subscriptions/{user_id}/all` | DELETE | app-only | per request $0.005–0.015（按 write 分类） | Delete subscription |
| `/2/activity/stream` | GET | app-only | 未列入定价页（未核实） | Activity Stream |
| `/2/activity/subscriptions` | DELETE | app-only | per request $0.005–0.015（按 write 分类） | Delete X activity subscriptions by IDs |
| `/2/activity/subscriptions` | GET | app-only+oauth2-user+oauth1 | 按 resource 分类（未逐一核实） | Get X activity subscriptions |
| `/2/activity/subscriptions` | POST | app-only+oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Create X activity subscription |
| `/2/activity/subscriptions/{subscription_id}` | DELETE | app-only+oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Deletes X activity subscription |
| `/2/activity/subscriptions/{subscription_id}` | PUT | app-only+oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Update X activity subscription |
| `/2/likes/compliance/stream` | GET | app-only | 未列入定价页（未核实） | Stream Likes compliance data |
| `/2/likes/firehose/stream` | GET | app-only | 未列入定价页（未核实） | Stream all Likes |
| `/2/likes/sample10/stream` | GET | app-only | 未列入定价页（未核实） | Stream sampled Likes |
| `/2/tweets/compliance/stream` | GET | app-only | 未列入定价页（未核实） | Stream Posts compliance data |
| `/2/tweets/firehose/stream` | GET | app-only | 未列入定价页（未核实） | Stream all Posts |
| `/2/tweets/firehose/stream/lang/en` | GET | app-only | 未列入定价页（未核实） | Stream English Posts |
| `/2/tweets/firehose/stream/lang/ja` | GET | app-only | 未列入定价页（未核实） | Stream Japanese Posts |
| `/2/tweets/firehose/stream/lang/ko` | GET | app-only | 未列入定价页（未核实） | Stream Korean Posts |
| `/2/tweets/firehose/stream/lang/pt` | GET | app-only | 未列入定价页（未核实） | Stream Portuguese Posts |
| `/2/tweets/label/stream` | GET | app-only | 未列入定价页（未核实） | Stream Post labels |
| `/2/tweets/sample/stream` | GET | app-only | 未列入定价页（未核实） | Stream sampled Posts |
| `/2/tweets/sample10/stream` | GET | app-only | 未列入定价页（未核实） | Stream 10% sampled Posts |
| `/2/tweets/search/stream` | GET | app-only | 未列入定价页（未核实） | Stream filtered Posts |
| `/2/tweets/search/stream/rules` | GET | app-only | 未列入定价页（未核实） | Get filtered-stream rules |
| `/2/tweets/search/stream/rules` | POST | app-only | 未列入定价页（未核实） | Update stream rules |
| `/2/tweets/search/stream/rules/counts` | GET | app-only | 未列入定价页（未核实） | Get Rule Counts |
| `/2/tweets/search/webhooks` | GET | app-only | per resource $0.005 (Posts: Read) | Get stream links |
| `/2/tweets/search/webhooks/{webhook_id}` | DELETE | app-only | per request $0.005–0.015（按 write 分类） | Delete stream link |
| `/2/tweets/search/webhooks/{webhook_id}` | POST | app-only | per request $0.005–0.015（按 write 分类） | Create stream link |
| `/2/users/compliance/stream` | GET | app-only | 未列入定价页（未核实） | Stream Users compliance data |
| `/2/webhooks` | GET | app-only+oauth2-user+oauth1 | 按 resource 分类（未逐一核实） | Get webhook |
| `/2/webhooks` | POST | app-only+oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Create webhook |
| `/2/webhooks/replay` | POST | app-only | per request $0.005–0.015（按 write 分类） | Create replay job for webhook |
| `/2/webhooks/{webhook_id}` | DELETE | app-only+oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Delete webhook |
| `/2/webhooks/{webhook_id}` | PUT | app-only+oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Validate webhook |

### ② 聚合与计量（按请求计费）

| path | M | 鉴权 | 计费 | summary |
|---|---|---|---|---|
| `/2/trends/by/woeid/{woeid}` | GET | app-only+oauth2-user | per request $0.010 | Get Trends by Woeid |
| `/2/tweets/counts/all` | GET | app-only | per request $0.010 | Get Posts Counts All |
| `/2/tweets/counts/recent` | GET | app-only+oauth2-user | per request $0.005 | Get Posts Counts Recent |
| `/2/usage/credits` | GET | app-only+oauth2-user | 未见计费 | Get usage credits |
| `/2/usage/tweets` | GET | app-only | 未见计费 | Get Usage |

### ③ 搜索

| path | M | 鉴权 | 计费 | summary |
|---|---|---|---|---|
| `/2/communities/search` | GET | oauth2-user+oauth1 | per resource $0.005 (Community: Read) | Search Communities |
| `/2/news/search` | GET | app-only+oauth2-user+oauth1 | per resource $0.005 (Posts: Read) | Search News |
| `/2/notes/search/notes_written` | GET | oauth2-user+oauth1 | per resource $0.005 (Posts: Read) | Search Community Notes Written |
| `/2/notes/search/posts_eligible_for_notes` | GET | oauth2-user+oauth1 | per resource $0.005 (Posts: Read) | Search Eligible Posts |
| `/2/spaces/search` | GET | app-only+oauth2-user | per resource $0.005 (Space: Read) | Search Spaces |
| `/2/tweets/search/all` | GET | app-only+oauth2-user+oauth1 | per resource $0.005 (Posts: Read) | Search Posts All |
| `/2/tweets/search/recent` | GET | app-only+oauth2-user+oauth1 | per resource $0.005 (Posts: Read) | Search Posts Recent |
| `/2/users/search` | GET | oauth2-user+oauth1 | per resource $0.010 (User: Read) | Search Users |

### ④ 用户

| path | M | 鉴权 | 计费 | summary |
|---|---|---|---|---|
| `/2/users` | GET | app-only+oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Users by IDs |
| `/2/users/by` | GET | app-only+oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Users by Usernames |
| `/2/users/by/username/{username}` | GET | app-only+oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Users by Username |
| `/2/users/me` | GET | oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Users Me |
| `/2/users/personalized_trends` | GET | oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Trends Personalized Trends |
| `/2/users/public_keys` | GET | oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get public keys |
| `/2/users/reposts_of_me` | GET | oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Users Reposts of Me |
| `/2/users/{id}` | GET | app-only+oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Users by ID |
| `/2/users/{id}/affiliates` | GET | app-only+oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Users Affiliates |
| `/2/users/{id}/bookmarks` | GET | oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Users Bookmarks |
| `/2/users/{id}/bookmarks` | POST | oauth2-user | per request $0.005–0.015（按 write 分类） | Create Bookmark |
| `/2/users/{id}/bookmarks/folders` | GET | oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Users Bookmark Folders |
| `/2/users/{id}/bookmarks/folders` | POST | oauth2-user | per request $0.005–0.015（按 write 分类） | Create Bookmark Folder |
| `/2/users/{id}/bookmarks/folders/{folder_id}` | GET | oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Users Bookmarks by Folder ID |
| `/2/users/{id}/bookmarks/{tweet_id}` | DELETE | oauth2-user | per request $0.005–0.015（按 write 分类） | Delete Bookmark |
| `/2/users/{id}/dm/block` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Block Users Dms |
| `/2/users/{id}/dm/unblock` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Unblock Users Dms |
| `/2/users/{id}/followed_lists` | GET | app-only+oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Users Followed Lists |
| `/2/users/{id}/followed_lists` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Follow List |
| `/2/users/{id}/followed_lists/{list_id}` | DELETE | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Unfollow a List |
| `/2/users/{id}/liked_tweets` | GET | oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Users Liked Posts |
| `/2/users/{id}/likes` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Like Post |
| `/2/users/{id}/likes/{tweet_id}` | DELETE | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Unlike Post |
| `/2/users/{id}/list_memberships` | GET | app-only+oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Users List Memberships |
| `/2/users/{id}/mentions` | GET | app-only+oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Users Mentions |
| `/2/users/{id}/owned_lists` | GET | app-only+oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Users Owned Lists |
| `/2/users/{id}/pinned_lists` | GET | oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Users Pinned Lists |
| `/2/users/{id}/pinned_lists` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Pin List |
| `/2/users/{id}/pinned_lists/{list_id}` | DELETE | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Unpin a List |
| `/2/users/{id}/public_keys` | GET | oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get public keys |
| `/2/users/{id}/public_keys` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Add public key |
| `/2/users/{id}/retweets` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Repost Post |
| `/2/users/{id}/retweets/{source_tweet_id}` | DELETE | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Unrepost Post |
| `/2/users/{id}/timelines/reverse_chronological` | GET | oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Users Timeline |
| `/2/users/{id}/tweets` | GET | app-only+oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Users Posts |

### ⑤ 关系图谱

| path | M | 鉴权 | 计费 | summary |
|---|---|---|---|---|
| `/2/users/{id}/blocking` | GET | oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Users Blocking |
| `/2/users/{id}/blocking` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Users ID Block |
| `/2/users/{id}/followers` | GET | app-only+oauth2-user+oauth1 | per resource $0.010 (Following/Followers: Read) | Get Users Followers |
| `/2/users/{id}/following` | GET | app-only+oauth2-user+oauth1 | per resource $0.010 (Following/Followers: Read) | Get Users Following |
| `/2/users/{id}/following` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Follow User |
| `/2/users/{id}/muting` | GET | oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Users Muting |
| `/2/users/{id}/muting` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Mute User |
| `/2/users/{source_user_id}/blocking/{target_user_id}` | DELETE | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Unblock User |
| `/2/users/{source_user_id}/following/{target_user_id}` | DELETE | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Unfollow User |
| `/2/users/{source_user_id}/muting/{target_user_id}` | DELETE | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Unmute User |

### ⑥ 推文

| path | M | 鉴权 | 计费 | summary |
|---|---|---|---|---|
| `/2/lists/{id}/tweets` | GET | app-only+oauth2-user+oauth1 | per resource $0.005 (List: Read) | Get Lists Posts |
| `/2/spaces/{id}/tweets` | GET | app-only+oauth2-user | per resource $0.005 (Space: Read) | Get Space Posts |
| `/2/tweets` | GET | app-only+oauth2-user+oauth1 | per resource $0.005 (Posts: Read) | Get Posts by IDs |
| `/2/tweets` | POST | oauth2-user+oauth1 | per request $0.015（含链接 $0.200） | Create Posts |
| `/2/tweets/analytics` | GET | oauth2-user+oauth1 | per resource $0.005 (Posts: Read) | Get Posts Analytics |
| `/2/tweets/{id}` | DELETE | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Delete Posts |
| `/2/tweets/{id}` | GET | app-only+oauth2-user+oauth1 | per resource $0.005 (Posts: Read) | Get Posts by ID |
| `/2/tweets/{id}/liking_users` | GET | oauth2-user+oauth1 | per resource $0.010 (User)  | Get Posts Liking Users |
| `/2/tweets/{id}/quote_tweets` | GET | app-only+oauth2-user+oauth1 | per resource $0.005 (Posts: Read) | Get Posts Quoted Posts |
| `/2/tweets/{id}/retweeted_by` | GET | app-only+oauth2-user+oauth1 | per resource $0.005 (Posts: Read) | Get Posts Reposted by |
| `/2/tweets/{id}/retweets` | GET | app-only+oauth2-user+oauth1 | per resource $0.005 (Posts: Read) | Get Posts Reposts |
| `/2/tweets/{tweet_id}/hidden` | PUT | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Hide reply |

### ⑦ 合规

| path | M | 鉴权 | 计费 | summary |
|---|---|---|---|---|
| `/2/compliance/jobs` | GET | app-only | 按 resource 分类（未逐一核实） | Get Compliance Jobs |
| `/2/compliance/jobs` | POST | app-only | per request $0.005–0.015（按 write 分类） | Create Compliance Job |
| `/2/compliance/jobs/{id}` | DELETE | app-only | per request $0.005–0.015（按 write 分类） | Cancel Compliance Job |
| `/2/compliance/jobs/{id}` | GET | app-only | 按 resource 分类（未逐一核实） | Get Compliance Job by ID |
| `/2/compliance/jobs/{id}/download` | GET | app-only | 按 resource 分类（未逐一核实） | Download Compliance Job Results |
| `/2/compliance/jobs/{id}/upload` | PUT | app-only | per request $0.005–0.015（按 write 分类） | Upload Compliance Job Submission |

### ⑧ DM

| path | M | 鉴权 | 计费 | summary |
|---|---|---|---|---|
| `/2/dm_conversations` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Create DM conversation |
| `/2/dm_conversations/media/{dm_id}/{media_id}/{resource_id}` | GET | oauth2-user | per resource $0.010 (User: Read) | Download DM Media |
| `/2/dm_conversations/with/{participant_id}/dm_events` | GET | oauth2-user+oauth1 | per resource $0.010 (DM Event: Read) | Get Direct Messages Events by Participant ID |
| `/2/dm_conversations/with/{participant_id}/messages` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Create DM message by participant ID |
| `/2/dm_conversations/{dm_conversation_id}/messages` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Create Direct Messages by Conversation ID |
| `/2/dm_conversations/{id}/dm_events` | GET | oauth2-user+oauth1 | per resource $0.010 (DM Event: Read) | Get Direct Messages Events by Conversation ID |
| `/2/dm_events` | GET | oauth2-user+oauth1 | per resource $0.010 (DM Event: Read) | Get Direct Messages Events |
| `/2/dm_events/{event_id}` | DELETE | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Delete DM event |
| `/2/dm_events/{event_id}` | GET | oauth2-user+oauth1 | per resource $0.010 (DM Event: Read) | Get Direct Messages Events by ID |

### ⑨ 列表

| path | M | 鉴权 | 计费 | summary |
|---|---|---|---|---|
| `/2/lists` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Create Lists |
| `/2/lists/{id}` | DELETE | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Delete List |
| `/2/lists/{id}` | GET | app-only+oauth2-user+oauth1 | per resource $0.005 (List: Read) | Get Lists by ID |
| `/2/lists/{id}` | PUT | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Update List |
| `/2/lists/{id}/followers` | GET | app-only+oauth2-user+oauth1 | per resource $0.010 (Following/Followers: Read) | Get Lists Followers |
| `/2/lists/{id}/members` | GET | app-only+oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Lists Members |
| `/2/lists/{id}/members` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Add Lists Member |
| `/2/lists/{id}/members/{user_id}` | DELETE | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Remove a List member |

### ⑩ Spaces

| path | M | 鉴权 | 计费 | summary |
|---|---|---|---|---|
| `/2/spaces` | GET | app-only+oauth2-user | per resource $0.005 (Space: Read) | Get Spaces by IDs |
| `/2/spaces/by/creator_ids` | GET | app-only+oauth2-user | per resource $0.005 (Space: Read) | Get Spaces by Creator IDs |
| `/2/spaces/{id}` | GET | app-only+oauth2-user | per resource $0.005 (Space: Read) | Get Spaces by ID |
| `/2/spaces/{id}/buyers` | GET | oauth2-user | per resource $0.005 (Space: Read) | Get Space ticket buyers |

### ⑪ Community

| path | M | 鉴权 | 计费 | summary |
|---|---|---|---|---|
| `/2/communities/{id}` | GET | app-only+oauth2-user+oauth1 | per resource $0.005 (Community: Read) | Get Communities by ID |

### ⑫ 其他

| path | M | 鉴权 | 计费 | summary |
|---|---|---|---|---|
| `/2/account` | GET | oauth2-user | 按 resource 分类（未逐一核实） | Get developer account |
| `/2/account` | POST | oauth2-user | per request $0.005–0.015（按 write 分类） | Ensure developer account |
| `/2/articles/draft` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Create draft Article |
| `/2/articles/{article_id}/publish` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Publish Article |
| `/2/bots` | GET | app-only | 按 resource 分类（未逐一核实） | Get Bots |
| `/2/bots` | POST | app-only | per request $0.005–0.015（按 write 分类） | Create a bot |
| `/2/bots/{id}` | DELETE | app-only | per request $0.005–0.015（按 write 分类） | Delete Bot |
| `/2/bots/{id}` | PUT | app-only | per request $0.005–0.015（按 write 分类） | Update Bot |
| `/2/bots/{id}/token` | DELETE | app-only | per request $0.005–0.015（按 write 分类） | Revoke Bot Token |
| `/2/bots/{id}/token` | POST | app-only | per request $0.005–0.015（按 write 分类） | Rotate Bot Token |
| `/2/broadcasts` | GET | oauth2-user+oauth1 | 按 resource 分类（未逐一核实） | List broadcasts |
| `/2/broadcasts/scheduled` | GET | oauth2-user+oauth1 | 按 resource 分类（未逐一核实） | List scheduled broadcasts |
| `/2/broadcasts/scheduled` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Create a scheduled broadcast |
| `/2/broadcasts/scheduled/{id}` | DELETE | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Delete a scheduled broadcast |
| `/2/broadcasts/scheduled/{id}` | GET | oauth2-user+oauth1 | 按 resource 分类（未逐一核实） | Get a scheduled broadcast |
| `/2/broadcasts/scheduled/{id}` | PUT | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Update a scheduled broadcast |
| `/2/broadcasts/scheduled/{id}/live` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Go live on a scheduled broadcast |
| `/2/broadcasts/{id}` | GET | oauth2-user+oauth1 | 按 resource 分类（未逐一核实） | Get a broadcast |
| `/2/broadcasts/{id}/chat` | GET | oauth2-user+oauth1 | 按 resource 分类（未逐一核实） | Get broadcast chat history |
| `/2/broadcasts/{id}/chat` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Send a chat message to a live broadcast |
| `/2/broadcasts/{id}/chat/mutes` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Mute or time out a user in a broadcast chat |
| `/2/broadcasts/{id}/chat/mutes/{user_id}` | DELETE | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Unmute a user in a broadcast chat |
| `/2/broadcasts/{id}/chat/{message_id}` | DELETE | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Remove a chat message from a live broadcast |
| `/2/chat/conversations` | GET | oauth2-user+oauth1 | 按 resource 分类（未逐一核实） | Get Chat Conversations |
| `/2/chat/conversations/group` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Create Chat Group Conversation |
| `/2/chat/conversations/group/initialize` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Initialize Chat Group |
| `/2/chat/conversations/{id}` | GET | oauth2-user+oauth1 | 按 resource 分类（未逐一核实） | Get Chat Conversation |
| `/2/chat/conversations/{id}/events` | GET | oauth2-user+oauth1 | 按 resource 分类（未逐一核实） | Get Chat Conversation Events |
| `/2/chat/conversations/{id}/keys` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Add Conversation Keys |
| `/2/chat/conversations/{id}/members` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Add members to a Chat group conversation |
| `/2/chat/conversations/{id}/messages` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Send Chat Message |
| `/2/chat/conversations/{id}/messages/delete` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Delete Chat messages |
| `/2/chat/conversations/{id}/read` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Mark Conversation as Read |
| `/2/chat/conversations/{id}/typing` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Send Typing Indicator |
| `/2/chat/media/upload/initialize` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Initialize Chat Media Upload |
| `/2/chat/media/upload/{id}/append` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Append Chat Media Upload |
| `/2/chat/media/upload/{id}/finalize` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Finalize Chat Media Upload |
| `/2/chat/media/{id}/{media_hash_key}` | GET | oauth2-user+oauth1 | per resource $0.010 (User: Read) | Download Chat Media |
| `/2/connections` | DELETE | app-only | per request $0.005–0.015（按 write 分类） | Terminate multiple connections |
| `/2/connections` | GET | app-only | 按 resource 分类（未逐一核实） | Get Connection History |
| `/2/connections/all` | DELETE | app-only | per request $0.005–0.015（按 write 分类） | Terminate all connections |
| `/2/connections/{endpoint_id}` | DELETE | app-only | per request $0.005–0.015（按 write 分类） | Terminate connections by endpoint |
| `/2/media` | GET | app-only+oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Media by media keys |
| `/2/media/analytics` | GET | oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Media analytics |
| `/2/media/metadata` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Create Media metadata |
| `/2/media/subtitles` | DELETE | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Delete Media subtitles |
| `/2/media/subtitles` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Create Media subtitles |
| `/2/media/upload` | GET | oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Media upload status |
| `/2/media/upload` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Upload media |
| `/2/media/upload/initialize` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Initialize media upload |
| `/2/media/upload/{id}/append` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Append Media Upload |
| `/2/media/upload/{id}/finalize` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Finalize Media upload |
| `/2/media/{media_key}` | GET | app-only+oauth2-user+oauth1 | per resource $0.010 (User: Read) | Get Media by media key |
| `/2/news/{id}` | GET | app-only+oauth2-user+oauth1 | 按 resource 分类（未逐一核实） | Get news stories by ID |
| `/2/notes` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Create Community Notes |
| `/2/notes/evaluate` | POST | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Evaluate Community Notes |
| `/2/notes/{id}` | DELETE | oauth2-user+oauth1 | per request $0.005–0.015（按 write 分类） | Delete a Community Note |
| `/2/openapi.json` | GET | none | 未见计费 | Get OpenAPI Spec. |


## 二、twitterapi.io（76 paths）

统一 `X-API-Key` 头。价格空白 = description 未标价，按品类基准计：**tweet 15 credits ($0.00015) / profile 18 credits ($0.00018) / followers 1–3 credits per item**。

### ① 流式 / 实时（webhook + websocket）

| path | M | 必填 | 全部参数 | 计费 | 说明 |
|---|---|---|---|---|---|
| `/oapi/tweet_filter/add_rule` | POST | — | — |  | Add a tweet filter rule. Default rule is not activated.You must call update_rule |
| `/oapi/tweet_filter/delete_rule` | DELETE | — | — |  | Delete a tweet filter rule. You must set all parameters. |
| `/oapi/tweet_filter/get_rules` | GET | — | — |  | Get all tweet filter rules.Rule can be used in webhook and websocket.You can als |
| `/oapi/tweet_filter/update_rule` | POST | — | — |  | Update a tweet filter rule. You must set all parameters. |
| `/oapi/x_user_stream/add_user_to_monitor_tweet` | POST | — | — |  | Add a user to monitor real-time tweets.Monitor tweets from specified accounts, i |
| `/oapi/x_user_stream/get_user_to_monitor_tweet` | GET | — | — |  | Get the list of users being monitored for real-time tweets. Returns all users th |
| `/oapi/x_user_stream/remove_user_to_monitor_tweet` | POST | — | — |  | Remove a user from monitor real-time tweets.Please ref:https://twitterapi.io/twi |

### ② 账户与计量

| path | M | 必填 | 全部参数 | 计费 | 说明 |
|---|---|---|---|---|---|
| `/oapi/my/info` | GET | — | — |  | Get my info |
| `/twitter/trends` | GET | woeid | woeid, count |  | Get trends by woeid |

### ③ 搜索

| path | M | 必填 | 全部参数 | 计费 | 说明 |
|---|---|---|---|---|---|
| `/twitter/community/get_tweets_from_all_community` | GET | query, queryType | query, queryType, cursor |  | get tweets from all communities,each page returns up to 20 tweets. Use cursor fo |
| `/twitter/tweet/advanced_search` | GET | query, queryType | query, queryType, cursor |  | Advanced search for tweets.Each page returns up to 20 replies(Sometimes less tha |
| `/twitter/user/search` | GET | — | query, cursor |  | Search user by keyword |

### ④ 用户

| path | M | 必填 | 全部参数 | 计费 | 说明 |
|---|---|---|---|---|---|
| `/twitter/user/batch_info_by_ids` | GET | userIds | userIds | 18 credits ($0.00018) /user | Batch get user info by user ids. Pricing:  - Single user request: 18 credits per |
| `/twitter/user/info` | GET | — | userName |  | Get user info by screen name |
| `/twitter/user_about` | GET | — | userName |  | Get user profile about by screen name |

### ⑤ 关系图谱

| path | M | 必填 | 全部参数 | 计费 | 说明 |
|---|---|---|---|---|---|
| `/twitter/list/followers` | GET | list_id | list_id, cursor |  | Get followers of a list. Page size is 20. |
| `/twitter/user/check_follow_relationship` | GET | source_user_name | source_user_name, target_user_name | 100 credits ($0.00100) /call | Check if the user is following/followed by the target user. Trial operation pric |
| `/twitter/user/followers` | GET | userName | userName, cursor, pageSize |  | Get user followers (with full profile metadata) in reverse chronological order ( |
| `/twitter/user/followers_ids` | GET | — | userName, userId, count, cursor |  | Get a user's follower IDs in bulk — **lightweight, IDs only, no profile metadata |
| `/twitter/user/followings` | GET | userName | userName, cursor, pageSize |  | Get user followings (with full profile metadata). Sorted by follow date — most r |
| `/twitter/user/verifiedFollowers` | GET | user_id | user_id, cursor | $0.3/1000 | Get user verified followers in reverse chronological order (newest first). Retur |

### ⑥ 推文

| path | M | 必填 | 全部参数 | 计费 | 说明 |
|---|---|---|---|---|---|
| `/twitter/community/tweets` | GET | community_id | community_id, cursor |  | Get tweets of a community. Page size is 20. Order by creation time desc.  |
| `/twitter/list/tweets` | GET | listId | listId, sinceTime, untilTime, includeReplies, cursor |  | get tweets by list id.Each page returns exactly 20 tweets. Use cursor for pagina |
| `/twitter/list/tweets_timeline` | GET | listId | listId, cursor |  | Get timeline tweets  from list. Use cursor for pagination. |
| `/twitter/tweet/quotes` | GET | tweetId | tweetId, sinceTime, untilTime, includeReplies, cursor |  | get tweet quotes by tweet id.Each page returns exactly 20 quotes. Use cursor for |
| `/twitter/tweet/replies` | GET | tweetId | tweetId, sinceTime, untilTime, cursor |  | get tweet replies by tweet id.Each page returns up to 20 replies(Sometimes less  |
| `/twitter/tweet/replies/v2` | GET | tweetId | tweetId, cursor, queryType |  | Get tweet replies by tweet id (V2). Each page returns up to 20 replies. Use curs |
| `/twitter/tweet/retweeters` | GET | tweetId | tweetId, cursor |  | get tweet retweeters by tweet id.Each page returns about 100 retweeters. Use cur |
| `/twitter/tweet/thread_context` | GET | tweetId | tweetId, cursor |  | Get the thread context of a tweet.Suppose a tweet thread consists of t1, t2 (rep |
| `/twitter/tweets` | GET | tweet_ids | tweet_ids |  | get tweet by tweet ids |
| `/twitter/user/last_tweets` | GET | — | userId, userName, cursor, includeReplies |  | Retrieve tweets by user name.Sort by created_at. Results are paginated, with eac |
| `/twitter/user/tweet_timeline` | GET | — | userId, includeReplies, includeParentTweet, cursor |  | Retrieve tweets by user id.Sort by created_at. Results are paginated, with each  |

### ⑨ 列表

| path | M | 必填 | 全部参数 | 计费 | 说明 |
|---|---|---|---|---|---|
| `/twitter/list/add_member` | POST | — | — | $0.001/call | add member to a list.Need to login first. Trial operation price: $0.001 per call |
| `/twitter/list/members` | GET | list_id | list_id, cursor |  | Get members of a list. Page size is 20. |
| `/twitter/list/remove_member` | POST | — | — | $0.001/call | remove member from a list.Need to login first. Trial operation price: $0.001 per |

### ⑩ Spaces

| path | M | 必填 | 全部参数 | 计费 | 说明 |
|---|---|---|---|---|---|
| `/twitter/spaces/detail` | GET | — | space_id |  | Get spaces detail by space id |

### ⑪ Community

| path | M | 必填 | 全部参数 | 计费 | 说明 |
|---|---|---|---|---|---|
| `/twitter/community/info` | GET | community_id | community_id | 20 credits ($0.00020) /call | Get community info by community id. Price: 20 credits per call. Note: This API i |
| `/twitter/community/members` | GET | community_id | community_id, cursor |  | Get members of a community. Page size is 20. |
| `/twitter/community/moderators` | GET | community_id | community_id, cursor |  | Get moderators of a community. Page size is 20. |

### ⑫ 其他

| path | M | 必填 | 全部参数 | 计费 | 说明 |
|---|---|---|---|---|---|
| `/twitter/article` | GET | tweet_id | tweet_id | 100 credits ($0.00100) /article | get article by tweet id. cost 100 credit per article |
| `/twitter/user/mentions` | GET | userName | userName, sinceTime, untilTime, cursor |  | get tweet mentions by user screen name.Each page returns exactly 20 mentions. Us |

### ⑬ 写操作（需 login cookie）

| path | M | 必填 | 全部参数 | 计费 | 说明 |
|---|---|---|---|---|---|
| `/twitter/bookmark_tweet_v2` | POST | — | — | $0.002/call | Bookmark a tweet. You must set the login_cookie. You can get the login_cookie fr |
| `/twitter/bookmarks_v2` | POST | — | — |  | Get the bookmarks list of the logged-in user. You must set the login_cookie. You |
| `/twitter/create_community_v2` | POST | — | — | $0.003/call | Create a community.You must set the login_cookies.You can get the login_cookies  |
| `/twitter/create_tweet` | POST | — | — | $0.001/call | Create a tweet.Need to login first.Trial operation price: $0.001 per call. |
| `/twitter/create_tweet_v2` | POST | — | — | $0.003/call | Create a tweet.You must set the login_cookie.You can get the login_cookie from / |
| `/twitter/delete_community_v2` | POST | — | — | $0.003/call | Delete a community.You must set the login_cookie.You can get the login_cookie fr |
| `/twitter/delete_my_x_account_v3` | DELETE | — | — |  | Remove your X account cookie from the system. This will delete the account data  |
| `/twitter/delete_tweet_v2` | POST | — | — | $0.002/call | Delete a tweet.You must set the login_cookie.You can get the login_cookie from / |
| `/twitter/follow_user_v2` | POST | — | — | $0.002/call | Follow a user.You must set the login_cookie.You can get the login_cookie from /t |
| `/twitter/get_dm_history_by_user_id` | GET | login_cookies, user_id | login_cookies, user_id, proxy |  | Get the direct message history with a user. |
| `/twitter/get_my_x_account_detail_v3` | GET | user_name | user_name |  | V3 Get Account Detail API - Get the details of your X account that was logged in |
| `/twitter/join_community_v2` | POST | — | — | $0.003/call | Join a community.You must set the login_cookie.You can get the login_cookie from |
| `/twitter/leave_community_v2` | POST | — | — | $0.003/call | Leave a community.You must set the login_cookie.You can get the login_cookie fro |
| `/twitter/like_tweet` | POST | — | — | $0.001/call | Like a tweet.Need to login first. Trial operation price: $0.001 per call. |
| `/twitter/like_tweet_v2` | POST | — | — | $0.002/call | Like a tweet.You must set the login_cookie.You can get the login_cookie from /tw |
| `/twitter/like_tweet_v3` | POST | — | — | $0.002/call | V3 Like Tweet API - Like a tweet using your username. You must have logged in vi |
| `/twitter/login_by_2fa` | POST | — | — | $0.003/call | Deprecated soon. Please use login V2 instead, as it is more stable.Login Step 2: |
| `/twitter/login_by_email_or_username` | POST | — | — | $0.003/call | Login Step 1: by email or username.Recommend to use email.Trial operation price: |
| `/twitter/retweet_tweet` | POST | — | — | $0.001/call | Retweet a tweet.Need to login first. Trial operation price: $0.001 per call. |
| `/twitter/retweet_tweet_v2` | POST | — | — | $0.002/call | Retweet a tweet.You must set the login_cookie.You can get the login_cookie from  |
| `/twitter/retweet_v3` | POST | — | — | $0.002/call | V3 Retweet API - Retweet a tweet using your username. You must have logged in vi |
| `/twitter/send_dm_to_user` | POST | — | — | $0.003/call | Send a direct message to a user.You must set the login_cookie..You can get the l |
| `/twitter/send_tweet_v3` | POST | — | — | $0.003/call | V3 Send Tweet API - Send a tweet using your username. This is an asynchronous me |
| `/twitter/unbookmark_tweet_v2` | POST | — | — | $0.002/call | Remove a tweet from bookmarks. You must set the login_cookie. You can get the lo |
| `/twitter/unfollow_user_v2` | POST | — | — | $0.002/call | Unfollow a user.You must set the login_cookie.You can get the login_cookie from  |
| `/twitter/unlike_tweet_v2` | POST | — | — | $0.002/call | Unlike a tweet.You must set the login_cookie.You can get the login_cookie from / |
| `/twitter/update_profile_v3` | PUT | — | — |  | V3 Update Profile API - Update your X profile information. Only non-empty fields |
| `/twitter/upload_image` | POST | — | — | $0.001/call | upload image to twitter.Need to login first. Trial operation price: $0.001 per c |
| `/twitter/upload_media_v2` | POST | — | — | $0.003/call | Upload media to twitter.You must set the login_cookie.You can get the login_cook |
| `/twitter/user_login_v2` | POST | — | — | $0.005/call | Log in directly using your email, username, password, and 2FA secret key. And ob |
| `/twitter/user_login_v3` | POST | — | — | $0.003/call | V3 Login API - Log in using your email, username, password, and 2FA code. This i |
