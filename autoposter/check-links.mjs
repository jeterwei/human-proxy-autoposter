#!/usr/bin/env node
/**
 * 肉身代理人 — 蝦皮分潤連結覆蓋率與存活健康檢查器
 * 功能：
 *   1. 掃描 site/products-config.js、products/shopee-picks.json、autoposter/posts-queue.json
 *   2. 統計「已接 s.shopee.tw 分潤」vs「無分潤搜尋頁」比例，列出漏網商品
 *   3. 實際發送 HTTP 檢查確認每個 s.shopee.tw 短網址都能正常 301/302 跳轉（防止斷鏈白導流）
 *
 * 使用方式：
 *   node autoposter/check-links.mjs
 *   node autoposter/check-links.mjs --offline   （僅檢查格式與覆蓋率，不發 HTTP）
 */

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SITE_CONFIG_PATH = path.join(ROOT, "site", "products-config.js");
const PICKS_PATH = path.join(ROOT, "products", "shopee-picks.json");
const QUEUE_PATH = path.join(__dirname, "posts-queue.json");
const OFFLINE = process.argv.includes("--offline");

function isAffShortUrl(u) {
  return /^https:\/\/(s\.shopee\.tw|shp\.ee)\//i.test(String(u || "").trim());
}

async function probeUrl(u) {
  if (OFFLINE) return { ok: true, status: "OFFLINE" };
  try {
    const res = await fetch(u, {
      method: "GET",
      redirect: "manual",
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
    });
    const loc = res.headers.get("location") || "";
    const ok = res.status >= 200 && res.status < 400;
    return { ok, status: res.status, redirectTo: loc };
  } catch (err) {
    return { ok: false, status: "ERR", error: err.message };
  }
}

async function main() {
  console.log("==================================================");
  console.log("🔗 肉身代理人 — 蝦皮分潤覆蓋率＆連結存活體檢");
  console.log("==================================================\n");

  const code = fs.readFileSync(SITE_CONFIG_PATH, "utf8");
  const sandbox = { window: {} };
  vm.runInNewContext(code, sandbox);
  const products = sandbox.window.BUYING_GUIDE_CONFIG?.products || [];

  const affProducts = products.filter((p) => p.isShopeeAff && isAffShortUrl(p.shopeeUrl));
  const nonAffProducts = products.filter((p) => !p.isShopeeAff || !isAffShortUrl(p.shopeeUrl));

  console.log(`📊 選物店商品總數：${products.length} 款`);
  console.log(`   ✅ 已接蝦皮分潤 (s.shopee.tw)：${affProducts.length} 款 (${Math.round((affProducts.length / Math.max(1, products.length)) * 100)}%)`);
  console.log(`   ⚠️ 尚未接蝦皮分潤（買了無佣金）：${nonAffProducts.length} 款\n`);

  let deadCount = 0;
  const checkedUrls = new Map();

  async function checkCached(u) {
    if (!checkedUrls.has(u)) {
      checkedUrls.set(u, await probeUrl(u));
    }
    return checkedUrls.get(u);
  }

  console.log("🔍 檢查所有 s.shopee.tw 短連結存活狀態：");
  const allUrls = new Set();
  for (const p of affProducts) allUrls.add(p.shopeeUrl);

  if (fs.existsSync(PICKS_PATH)) {
    const picks = JSON.parse(fs.readFileSync(PICKS_PATH, "utf8")).picks || [];
    for (const pk of picks) {
      if (isAffShortUrl(pk.shopeeUrl)) allUrls.add(pk.shopeeUrl);
    }
  }

  if (fs.existsSync(QUEUE_PATH)) {
    const posts = JSON.parse(fs.readFileSync(QUEUE_PATH, "utf8")).posts || [];
    for (const post of posts) {
      if (isAffShortUrl(post.shopee_url)) allUrls.add(post.shopee_url);
      for (const field of [post.threads_reply, post.facebook_reply]) {
        const matches = String(field || "").match(/https:\/\/(?:s\.shopee\.tw|shp\.ee)\/[A-Za-z0-9_-]+/gi) || [];
        matches.forEach((m) => allUrls.add(m));
      }
    }
  }

  for (const u of allUrls) {
    const r = await checkCached(u);
    if (r.ok) {
      console.log(`   ✅ [${r.status}] ${u}`);
    } else {
      deadCount++;
      console.log(`   ❌ [${r.status}] ${u} (${r.error || "異常狀態"})`);
    }
  }

  if (nonAffProducts.length > 0) {
    console.log("\n⚠️ 尚未接上蝦皮分潤短網址的選物店商品（可用本機選品台一鍵補貼）：");
    for (const p of nonAffProducts) {
      console.log(`   - [${p.id}] ${p.brand} ${p.model} (${p.priceText})`);
    }
  }

  // Check pending posts in queue for affiliate links
  if (fs.existsSync(QUEUE_PATH)) {
    const queue = JSON.parse(fs.readFileSync(QUEUE_PATH, "utf8"));
    const pending = (queue.posts || []).filter((p) => p.status === "pending");
    const withDirectShopee = pending.filter((p) =>
      /s\.shopee\.tw|shp\.ee/i.test(`${p.threads_reply || ""} ${p.facebook_reply || ""} ${p.shopee_url || ""}`)
    );
    console.log(`\n📮 待發排程貼文檢查：共 ${pending.length} 篇待發，其中 ${withDirectShopee.length} 篇在 B1 留言直放 s.shopee.tw 搶種 7 天 Cookie！`);
  }

  console.log("\n==================================================");
  if (deadCount > 0) {
    console.error(`❌ 發現 ${deadCount} 個失效或異常的蝦皮短網址，請盡速更新！`);
    process.exit(1);
  }
  console.log("✅ 所有已啟用之蝦皮分潤短連結皆健康可正常跳轉！");
}

main().catch((err) => {
  console.error("❌ 檢查過程發生錯誤：", err);
  process.exit(1);
});
