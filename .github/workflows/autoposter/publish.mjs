#!/usr/bin/env node
/**
 * 肉身代理人 — 官方 API 全自動定期定量發文機（Threads ＋ FB 粉專 ＋ Instagram 三平台齊發）
 * 零外部套件依賴（使用 Node.js 內建 fetch），支援：
 *  - Threads Official API (graph.threads.net/v1.0)
 *  - Facebook Page Graph API (graph.facebook.com/v21.0)
 *  - Instagram Graph API (graph.facebook.com/v21.0，自動搭配 autoposter/cards/<ID>.jpg 大字報圖卡！)
 *
 * 常用指令：
 *   node autoposter/publish.mjs --status          查看四軌佇列狀態與今日排程預定貼文
 *   node autoposter/publish.mjs --check-tokens    驗證 Threads / FB / IG Token 是否有效
 *   node autoposter/publish.mjs --dry-run         安全演練（依台灣星期自動選軌預覽，不實際發佈）
 *   node autoposter/publish.mjs                   正式發佈今日對應軌道的下一篇 pending 貼文
 *   node autoposter/publish.mjs --track=sat       強制發佈指定軌道（b2b / news / thu / sat）
 *   node autoposter/publish.mjs --id=SAT-01       指定發出某一篇貼文
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const QUEUE_PATH = path.join(__dirname, "posts-queue.json");
const CARDS_DIR = path.join(__dirname, "cards");
const ENV_PATH = path.join(__dirname, ".env");

function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  }
}

loadDotEnv(ENV_PATH);

const args = process.argv.slice(2);
const FLAG_STATUS = args.includes("--status");
const FLAG_CHECK = args.includes("--check-tokens");
const FLAG_DRY = args.includes("--dry-run") || process.env.DRY_RUN === "true";
const ID_ARG = args.find((a) => a.startsWith("--id="))?.split("=")[1];
const TRACK_ARG = (
  args.find((a) => a.startsWith("--track="))?.split("=")[1] ||
  process.env.POST_TRACK ||
  ""
)
  .trim()
  .toLowerCase();

const TRACK_META = {
  b2b: { label: "一三五日｜企業實戰 (b2b)", weekdays: ["一", "三", "五", "日"] },
  news: { label: "週二｜AI 科技前線 (news)", weekdays: ["二"] },
  thu: { label: "週四｜原來 AI 能解這問題 (thu)", weekdays: ["四"] },
  sat: { label: "週六｜週末 AI 神器實測 (sat)", weekdays: ["六"] },
};

const WEEKDAY_TO_TRACK = {
  Mon: { track: "b2b", zh: "週一" },
  Tue: { track: "news", zh: "週二" },
  Wed: { track: "b2b", zh: "週三" },
  Thu: { track: "thu", zh: "週四" },
  Fri: { track: "b2b", zh: "週五" },
  Sat: { track: "sat", zh: "週六" },
  Sun: { track: "b2b", zh: "週日" },
};

function getPostTrack(post) {
  return (post.track || "b2b").toLowerCase();
}

function getTaipeiWeekdayInfo(date = new Date()) {
  const shortEn = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Taipei",
    weekday: "short",
  }).format(date);
  return WEEKDAY_TO_TRACK[shortEn] || { track: "b2b", zh: shortEn };
}

function pickNextPost(queue, requestedTrack = "") {
  const pending = queue.posts.filter((p) => p.status === "pending");
  if (pending.length === 0) return { post: null, resolvedTrack: "", fallback: false };

  const todayInfo = getTaipeiWeekdayInfo();
  const desiredTrack = requestedTrack && requestedTrack !== "auto" ? requestedTrack : todayInfo.track;

  // 優先在目標軌道中挑選：若有 priority="hot"（例：當週即時新聞）優先發佈
  const sameTrack = pending.filter((p) => getPostTrack(p) === desiredTrack);
  if (sameTrack.length > 0) {
    const hot = sameTrack.find((p) => p.priority === "hot");
    return { post: hot || sameTrack[0], resolvedTrack: desiredTrack, fallback: false, todayInfo };
  }

  // 防開天窗備援：若該軌已發完，自動順延從其他待發軌道補位
  const fallbackOrder = ["news", "thu", "sat", "b2b"].filter((t) => t !== desiredTrack);
  for (const fbTrack of fallbackOrder) {
    const candidate = pending.find((p) => getPostTrack(p) === fbTrack);
    if (candidate) {
      return { post: candidate, resolvedTrack: fbTrack, desiredTrack, fallback: true, todayInfo };
    }
  }
  return { post: pending[0], resolvedTrack: getPostTrack(pending[0]), desiredTrack, fallback: true, todayInfo };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadQueue() {
  if (!fs.existsSync(QUEUE_PATH)) throw new Error(`找不到發文佇列檔案：${QUEUE_PATH}`);
  return JSON.parse(fs.readFileSync(QUEUE_PATH, "utf8"));
}

function saveQueue(queue) {
  fs.writeFileSync(QUEUE_PATH, JSON.stringify(queue, null, 2) + "\n", "utf8");
}

function getLocalCardPath(post) {
  const file = post.card_file || `${post.id}.jpg`;
  const full = path.join(CARDS_DIR, file);
  return fs.existsSync(full) ? full : null;
}

// 解析該篇貼文的公開 HTTPS 圖卡網址（給 IG / FB 官方 API 抓取用）
async function resolvePublicImageUrl(post, allowUpload = true) {
  if (post.image_url && /^https?:\/\//i.test(post.image_url)) {
    return post.image_url;
  }
  const cardPath = getLocalCardPath(post);
  if (!cardPath) {
    return "";
  }
  const fileName = post.card_file || `${post.id}.jpg`;

  if (process.env.PUBLIC_IMAGE_BASE_URL) {
    const base = process.env.PUBLIC_IMAGE_BASE_URL.replace(/\/+$/, "");
    return `${base}/${encodeURIComponent(fileName)}`;
  }

  if (allowUpload && cardPath && process.env.IMGBB_API_KEY) {
    console.log(`☁️ 正在將本機大字報圖卡 (${fileName}) 上傳至免費圖床 ImgBB 供 IG 讀取...`);
    const base64Img = fs.readFileSync(cardPath).toString("base64");
    const params = new URLSearchParams({
      key: process.env.IMGBB_API_KEY,
      image: base64Img,
      name: `humanproxy_${post.id}`,
    });
    const res = await fetch("https://api.imgbb.com/1/upload", {
      method: "POST",
      body: params,
    });
    const json = await res.json();
    if (!res.ok || !json.success || !json.data?.url) {
      throw new Error(`ImgBB 上傳失敗：${json.error?.message || JSON.stringify(json)}`);
    }
    console.log(`✅ 圖卡公開網址已取得：${json.data.url}`);
    return json.data.url;
  }

  return "";
}

function printStatus(queue) {
  const pending = queue.posts.filter((p) => p.status === "pending");
  const published = queue.posts.filter((p) => p.status === "published");
  const partial = queue.posts.filter((p) => p.status === "partial");
  const picked = pickNextPost(queue, TRACK_ARG);

  console.log("==================================================");
  console.log("🤖 肉身代理人 — 日更四軌全自動發文機佇列狀態");
  console.log("==================================================");
  console.log(`排程設定：${queue.schedule_note}`);
  console.log(`台灣今日：${picked.todayInfo.zh}（預設軌道：${picked.todayInfo.track}）`);
  console.log(`總貼文數：${queue.posts.length} 篇（✅ 已發 ${published.length}｜⏳ 待發 ${pending.length}${partial.length ? `｜⚠️ 部分失敗 ${partial.length}` : ""}）`);
  console.log("--------------------------------------------------");
  console.log("各軌道庫存狀態：");
  for (const [trackKey, meta] of Object.entries(TRACK_META)) {
    const trackPending = pending.filter((p) => getPostTrack(p) === trackKey);
    const nextItem = trackPending.find((p) => p.priority === "hot") || trackPending[0];
    const warn = trackPending.length <= 1 ? " ⚠️快沒庫存" : "";
    console.log(`  [${trackKey.padEnd(4)}] ${meta.label}：剩 ${trackPending.length} 篇${warn}`);
    if (nextItem) {
      const hasCard = getLocalCardPath(nextItem) ? "🖼️有圖卡" : "📝純文";
      console.log(`         下一篇 → [${nextItem.id}] ${hasCard} ${nextItem.title}`);
    }
  }
  console.log("--------------------------------------------------");

  if (!picked.post) {
    console.log("⚠️ 所有軌道待發佇列已清空！請通知 AI 補充新貼文到 posts-queue.json。");
  } else {
    const fbNote = picked.fallback ? `（原 ${picked.desiredTrack} 軌無庫存，自動備援改發 ${picked.resolvedTrack} 軌）` : "";
    console.log(`👉 今日執行發文將發佈：[${picked.post.id}] (${picked.resolvedTrack}) ${picked.post.title}${fbNote}`);
  }
  console.log("==================================================");
}

async function checkTokens() {
  console.log("🔍 正在檢查各平台官方 API Token 狀態...\n");
  let anyConfigured = false;

  if (process.env.THREADS_ACCESS_TOKEN && process.env.THREADS_USER_ID) {
    anyConfigured = true;
    try {
      const url = `https://graph.threads.net/v1.0/${encodeURIComponent(process.env.THREADS_USER_ID)}?fields=id,username,name&access_token=${encodeURIComponent(process.env.THREADS_ACCESS_TOKEN)}`;
      const res = await fetch(url);
      const data = await res.json();
      if (!res.ok || data.error) {
        console.error("❌ Threads Token 驗證失敗：", data.error?.message || res.status);
      } else {
        console.log(`✅ Threads 連線成功！帳號：@${data.username || data.id} (${data.name || ""})`);
      }
    } catch (e) {
      console.error("❌ Threads 網路請求失敗：", e.message);
    }
  } else {
    console.log("⚪ Threads：尚未設定 THREADS_USER_ID / THREADS_ACCESS_TOKEN");
  }

  if (process.env.FB_PAGE_ACCESS_TOKEN && process.env.FB_PAGE_ID) {
    anyConfigured = true;
    try {
      const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(process.env.FB_PAGE_ID)}?fields=id,name&access_token=${encodeURIComponent(process.env.FB_PAGE_ACCESS_TOKEN)}`;
      const res = await fetch(url);
      const data = await res.json();
      if (!res.ok || data.error) {
        console.error("❌ Facebook 粉專 Token 驗證失敗：", data.error?.message || res.status);
      } else {
        console.log(`✅ Facebook 粉專連線成功！粉專名稱：${data.name} (ID: ${data.id})`);
      }
    } catch (e) {
      console.error("❌ Facebook 網路請求失敗：", e.message);
    }
  } else {
    console.log("⚪ Facebook 粉專：尚未設定 FB_PAGE_ID / FB_PAGE_ACCESS_TOKEN");
  }

  const igToken = process.env.IG_ACCESS_TOKEN || process.env.FB_PAGE_ACCESS_TOKEN;
  if (igToken && process.env.IG_USER_ID) {
    anyConfigured = true;
    try {
      const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(process.env.IG_USER_ID)}?fields=id,username,name&access_token=${encodeURIComponent(igToken)}`;
      const res = await fetch(url);
      const data = await res.json();
      if (!res.ok || data.error) {
        console.error("❌ Instagram Token 驗證失敗：", data.error?.message || res.status);
      } else {
        console.log(`✅ Instagram 連線成功！帳號：@${data.username || data.id} (${data.name || ""})`);
      }
    } catch (e) {
      console.error("❌ Instagram 網路請求失敗：", e.message);
    }
    if (!process.env.IMGBB_API_KEY && !process.env.PUBLIC_IMAGE_BASE_URL) {
      console.log("⚠️ Instagram 圖卡提醒：尚未設定 IMGBB_API_KEY 或 PUBLIC_IMAGE_BASE_URL，發佈時 IG 需要公開圖片網址才能自動發圖文喔！");
    } else {
      console.log(`✅ Instagram 圖床就緒：${process.env.PUBLIC_IMAGE_BASE_URL ? "PUBLIC_IMAGE_BASE_URL" : "ImgBB 自動上傳"}`);
    }
  } else {
    console.log("⚪ Instagram：尚未設定 IG_USER_ID（可執行 node autoposter/check-ig-link.mjs 自動查詢）");
  }

  if (!anyConfigured) {
    console.log("\n👉 請先參考 autoposter/SETUP-GUIDE.md，把 Token 填進 autoposter/.env！");
  }
}

async function publishToThreads(post) {
  const userId = process.env.THREADS_USER_ID;
  const token = process.env.THREADS_ACCESS_TOKEN;
  if (!userId || !token) return { skipped: true, reason: "未設定 Threads Token" };

  let text = post.threads_text.trim();
  if (text.length > 495) text = text.slice(0, 492) + "...";

  const createParams = new URLSearchParams({
    media_type: "TEXT",
    text,
    access_token: token,
  });

  const createRes = await fetch(`https://graph.threads.net/v1.0/${encodeURIComponent(userId)}/threads`, {
    method: "POST",
    body: createParams,
  });
  const createJson = await createRes.json();
  if (!createRes.ok || createJson.error || !createJson.id) {
    throw new Error(`Threads 建立貼文失敗：${createJson.error?.message || JSON.stringify(createJson)}`);
  }

  await sleep(2500);

  const pubParams = new URLSearchParams({
    creation_id: createJson.id,
    access_token: token,
  });
  const pubRes = await fetch(`https://graph.threads.net/v1.0/${encodeURIComponent(userId)}/threads_publish`, {
    method: "POST",
    body: pubParams,
  });
  const pubJson = await pubRes.json();
  if (!pubRes.ok || pubJson.error || !pubJson.id) {
    throw new Error(`Threads 發佈失敗：${pubJson.error?.message || JSON.stringify(pubJson)}`);
  }
  return { ok: true, id: pubJson.id };
}

async function publishToFacebook(post, publicImgUrl) {
  const pageId = process.env.FB_PAGE_ID;
  const token = process.env.FB_PAGE_ACCESS_TOKEN;
  if (!pageId || !token) return { skipped: true, reason: "未設定 FB 粉專 Token" };

  const attachCard = (process.env.FB_ATTACH_CARD ?? "true") !== "false";
  const useImage = attachCard && Boolean(publicImgUrl);
  const message = post.facebook_text.trim();

  const endpoint = useImage
    ? `https://graph.facebook.com/v21.0/${encodeURIComponent(pageId)}/photos`
    : `https://graph.facebook.com/v21.0/${encodeURIComponent(pageId)}/feed`;

  const params = new URLSearchParams({ access_token: token });
  if (useImage) {
    params.set("url", publicImgUrl);
    params.set("caption", message);
  } else {
    params.set("message", message);
  }

  const res = await fetch(endpoint, { method: "POST", body: params });
  const json = await res.json();
  if (!res.ok || json.error || !json.id) {
    throw new Error(`FB 粉專發佈失敗：${json.error?.message || JSON.stringify(json)}`);
  }
  return { ok: true, id: json.id, with_image: useImage };
}

async function publishToInstagram(post, publicImgUrl) {
  const igUserId = process.env.IG_USER_ID;
  const token = process.env.IG_ACCESS_TOKEN || process.env.FB_PAGE_ACCESS_TOKEN;
  if (!igUserId || !token) return { skipped: true, reason: "未設定 IG_USER_ID" };
  if (!publicImgUrl) {
    const hasCard = Boolean(getLocalCardPath(post));
    return {
      skipped: true,
      reason: hasCard
        ? "缺少公開圖卡網址（請在 .env 填入免費 IMGBB_API_KEY 或 PUBLIC_IMAGE_BASE_URL）"
        : "尚無對應圖卡（純文模式略過 IG，待圖卡產出後即可自動同步 IG）",
    };
  }

  const createParams = new URLSearchParams({
    image_url: publicImgUrl,
    caption: post.facebook_text.trim(),
    access_token: token,
  });
  const createRes = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}/media`, {
    method: "POST",
    body: createParams,
  });
  const createJson = await createRes.json();
  if (!createRes.ok || createJson.error || !createJson.id) {
    throw new Error(`IG 建立圖文失敗：${createJson.error?.message || JSON.stringify(createJson)}`);
  }

  // 等待 IG 伺服器下載並處理圖片容器
  await sleep(6000);

  const pubParams = new URLSearchParams({
    creation_id: createJson.id,
    access_token: token,
  });
  const pubRes = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}/media_publish`, {
    method: "POST",
    body: pubParams,
  });
  const pubJson = await pubRes.json();
  if (!pubRes.ok || pubJson.error || !pubJson.id) {
    throw new Error(`IG 發佈失敗：${pubJson.error?.message || JSON.stringify(pubJson)}`);
  }
  return { ok: true, id: pubJson.id, image_url: publicImgUrl };
}

async function main() {
  const queue = loadQueue();

  if (FLAG_STATUS) {
    printStatus(queue);
    return;
  }
  if (FLAG_CHECK) {
    await checkTokens();
    return;
  }

  let target = null;
  let routeNote = "";
  if (ID_ARG) {
    target = queue.posts.find((p) => p.id === ID_ARG);
    routeNote = `指定 ID=${ID_ARG}`;
  } else {
    const picked = pickNextPost(queue, TRACK_ARG);
    target = picked.post;
    routeNote = picked.fallback
      ? `${picked.todayInfo.zh}（原 ${picked.desiredTrack} 軌無庫存 → 自動備援 ${picked.resolvedTrack} 軌）`
      : `${picked.todayInfo.zh} → 軌道 ${picked.resolvedTrack}`;
  }

  if (!target) {
    console.log("ℹ️ 佇列中目前沒有待發佈的貼文（全部已發完或找不到指定 ID）。請補充新貼文到 posts-queue.json！");
    return;
  }

  const localCard = getLocalCardPath(target);
  console.log("==================================================");
  console.log(`🚀 準備${FLAG_DRY ? "【安全演練 DRY-RUN】" : "【正式發佈】"}：[${target.id}] ${target.title}`);
  console.log(`選軌結果：${routeNote}`);
  console.log(`分類：${target.category_label}｜圖卡：${localCard ? path.basename(localCard) : "無"}`);
  console.log("==================================================\n");

  if (FLAG_DRY) {
    console.log("----- [Threads 版本預覽] -----");
    console.log(target.threads_text);
    console.log("\n----- [Facebook / Instagram 版本預覽] -----");
    console.log(target.facebook_text);
    console.log("\n--------------------------------------------------");
    console.log(`設定狀態：Threads=${Boolean(process.env.THREADS_ACCESS_TOKEN)} | FB=${Boolean(process.env.FB_PAGE_ACCESS_TOKEN)} | IG=${Boolean(process.env.IG_USER_ID)} | 圖床=${Boolean(process.env.IMGBB_API_KEY || process.env.PUBLIC_IMAGE_BASE_URL)}`);
    console.log("✅ 演練完成（未發送任何貼文、未修改佇列狀態）。");
    return;
  }

  const hasAnyToken = Boolean(
    (process.env.THREADS_USER_ID && process.env.THREADS_ACCESS_TOKEN) ||
    (process.env.FB_PAGE_ID && process.env.FB_PAGE_ACCESS_TOKEN) ||
    process.env.IG_USER_ID
  );
  if (!hasAnyToken) {
    console.error("❌ 尚未設定任何社群平台的官方 Token！請先參考 autoposter/SETUP-GUIDE.md 完成設定。");
    process.exit(1);
  }

  let publicImgUrl = "";
  const needsImg = Boolean(process.env.IG_USER_ID || (process.env.FB_PAGE_ID && (process.env.FB_ATTACH_CARD ?? "true") !== "false"));
  if (needsImg) {
    try {
      publicImgUrl = await resolvePublicImageUrl(target, true);
    } catch (err) {
      console.error(`⚠️ 圖卡上傳失敗（將改以純文字發佈 Threads/FB，並略過 IG）：${err.message}`);
    }
  }

  const results = { ...(target.results || {}) };
  let successCount = 0;
  let errorCount = 0;

  for (const [name, fn] of [
    ["threads", () => publishToThreads(target)],
    ["facebook", () => publishToFacebook(target, publicImgUrl)],
    ["instagram", () => publishToInstagram(target, publicImgUrl)],
  ]) {
    if (target.results?.[name]?.ok) {
      successCount++;
      console.log(`⏭️ ${name}: 先前已發佈成功（Post ID = ${target.results[name].id}），自動略過避免重複發文`);
      continue;
    }
    try {
      const r = await fn();
      results[name] = r;
      if (r.skipped) {
        console.log(`⚪ ${name}: 略過（${r.reason}）`);
      } else {
        successCount++;
        console.log(`✅ ${name}: 發佈成功！Post ID = ${r.id}`);
      }
    } catch (err) {
      errorCount++;
      results[name] = { ok: false, error: err.message };
      console.error(`❌ ${name}: ${err.message}`);
    }
  }

  if (successCount > 0) {
    target.status = errorCount === 0 ? "published" : "partial";
    target.published_at = new Date().toISOString();
    target.results = results;
    if (publicImgUrl) target.image_url = publicImgUrl;
    saveQueue(queue);
    console.log(`\n💾 已更新 posts-queue.json 狀態為 "${target.status}"（避免重複發文）。`);
  } else {
    console.error("\n❌ 本次發佈未成功送出至任何平台，保留 pending 狀態以便修正後重試。");
    process.exit(1);
  }

  const remaining = queue.posts.filter((p) => p.status === "pending").length;
  console.log(`📊 剩餘待發貼文：${remaining} 篇`);
  if (remaining <= 4) {
    console.log("🔔 提醒：待發貼文剩餘不到 1 週份量，記得請 AI 補充下個月文案！");
  }
}

main().catch((err) => {
  console.error("❌ 執行發生未預期錯誤：", err);
  process.exit(1);
});
