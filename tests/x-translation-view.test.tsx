import { test, expect } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import XPostCard from "../client/src/x/XPostCard";
import XPostDetail from "../client/src/x/XPostDetail";
import type { XFeedItem } from "../client/src/x/types";

const item:XFeedItem={postId:"123",handle:"WHO",authorName:"WHO",authorVerified:true,text:"Checking your blood pressure is important.",url:"https://x.com/WHO/status/123",lang:"en",createdAt:"2026-12-24T06:00:00Z",collectedAt:"2026-12-24T06:10:00Z",ingestLagMs:600_000,tier:1,tierLabel:"T1",countries:[],countryConfidence:"none",metrics:{likes:null,retweets:null,replies:null,views:null},flags:{isRetweet:false,isReply:false,isQuote:false},analysis:null,analysisState:"pending"};
test("timeline and reader clearly show pending summary and separate translation without hiding source",()=>{
 const card=renderToStaticMarkup(<XPostCard item={item} targetLang="zh-Hans" unread onOpen={()=>{}}/>);
 const detail=renderToStaticMarkup(<XPostDetail item={item} targetLang="zh-Hans" bookmarked={false} onToggleBookmark={()=>{}} onBack={()=>{}}/>);
 for(const html of [card,detail]){
  expect(html).toContain("Checking your blood pressure is important.");
  expect(html).toContain("AI 中文摘要");expect(html).toContain("翻译原帖 · 中文");
  expect(html).toContain("未核验原帖");
 }
 expect(card).toContain("等待后台生成");expect(detail).toContain("待后台处理");
});
test("existing successful AI summary appears separately from translation, source remains visible",()=>{
 const ready={...item,analysisState:"ready" as const,analysis:{summaryZh:"世卫组织帖文称，测量血压很重要。",nature:"事实陈述",basis:item.text,model:"fixture-model",analyzedAt:item.createdAt}};
 const html=renderToStaticMarkup(<XPostDetail item={ready} targetLang="zh-Hans" bookmarked={false} onToggleBookmark={()=>{}} onBack={()=>{}}/>);
 expect(html).toContain(ready.analysis.summaryZh);expect(html).toContain("原文依据");expect(html).toContain("翻译原帖 · 中文");expect(html).toContain(item.text);
 const en=renderToStaticMarkup(<XPostCard item={ready} targetLang="en" unread onOpen={()=>{}}/>);expect(en).not.toContain("翻译原帖");
});
