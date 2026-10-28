#!/usr/bin/env bun
/**
 * One-off: post VC hiring / Agent-native compounding tweet with the YC framework image.
 */
import { WriterClient } from "../src/clients/writer.js";
import { loadConfig } from "../src/config.js";
import path from "path";

const config = loadConfig("/Users/aaron/.twitter-mcp/config.json");
const writer = new WriterClient(config.writer);

const TEXT = `朋友是个 VC，最近在挑团队成员，问我意见。

候选两个，背景都挺漂亮。一个是斯坦福大二的本科生，一个是新加坡国立出身、在一个创业团队里做垂直技术的工程师。后者不是联创，是 IC，但十年深耕同一块 stack。VC 朋友倾向后者，理由很合理：技术功底扎实，少走弯路。

我推荐了大二那个。

不是因为他更聪明，两个都是顶级筛选过的样本。
真正让我倾斜的，是这两个人现在每天在干什么。

大二每天泡在 Claude、Codex、各种 Agent 工具里，把 LLM 嵌进自己写代码、做研究、整理思路的每一个环节。他不是"会用"，是热爱。
NUS 那个工程师，深耕的是 pre-AI 时代的某个垂直 stack。AI 他用得不多。他的牛逼是真的牛逼，但那个 stack 的牛逼，正在被一波更大的浪挤压。

这有点像 2005 年你面前站两个人：
一个做了十年 Flash 动画的高手，技术扎实，作品集漂亮。
一个大二在玩 HTML5 + JS、热爱浏览器原生那套的小孩，啥也没出过。
你押谁？

不是说 Flash 那个人不优秀。是他优秀的那个东西的市场，正在以肉眼可见的速度缩。而他的优秀本身，恰恰是阻止他切换的最大动力。你怎么放下花了十年练成的肌肉？

回到这两个候选人。

垂直技术的深度仍然有价值，但前提是这个深度跟新范式能产生杠杆。一个会用 Claude Code 重写自己工作流的资深工程师，深度会被放大十倍。一个还在用 pre-AI 范式做活的同样资深的工程师，深度可能反而成了拖累，越熟越不愿意换路径。

大二的代价是没经验、没 track record。
但他每天在做的事，是在新范式里 compounding。
老兵每天在做的事，是在旧范式里精进。

VC 看的不是这个人现在多牛，是这个人三年后变成什么样。
两条 compounding 曲线，方向不一样。`;

const IMAGE_PATHS = [
  "/Users/aaron/Downloads/ChatGPT Image May 22, 2026, 05_10_58 PM.png",
];

const DELETE_TWEET_ID = "2057770737797394651";

async function main() {
  if (DELETE_TWEET_ID) {
    console.log(`Deleting old tweet ${DELETE_TWEET_ID}...`);
    const delResult = await writer.deleteTweet(DELETE_TWEET_ID);
    console.log("  Deleted:", JSON.stringify(delResult));
  }
  console.log(`Text length: ${TEXT.length} chars`);
  console.log("Uploading image...");
  const mediaIds: string[] = [];
  for (const imgPath of IMAGE_PATHS) {
    console.log(`  Uploading ${imgPath.split("/").pop()}...`);
    const id = await writer.uploadMedia(imgPath);
    console.log(`  → media_id: ${id}`);
    mediaIds.push(id);
  }

  console.log("Posting tweet with image...");
  const result = await writer.postTweet({
    text: TEXT,
    media_ids: mediaIds,
  });

  console.log("Done!", JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error("Failed:", err.message);
  process.exit(1);
});
