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
  shopee: { label: "每日 2 檔｜蝦皮衝首單直連分潤 (shopee)", weekdays: ["一", "二", "三", "四", "五", "六", "日"] },
  guide: { label: "每日避雷｜反業配家電＆3C 避雷 (guide)", weekdays: ["一", "二", "三", "四", "五", "六", "日"] },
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
  // 最高優先：有真實 s.shopee.tw 直連分潤的「衝首單 (shopee)」軌道優先發佈！
  const shopeePending = pending.filter((p) => getPostTrack(p) === "shopee");
  if (shopeePending.length > 0 && (!requestedTrack || requestedTrack === "auto" || requestedTrack === "shopee")) {
    const hot = shopeePending.find((p) => p.priority === "hot");
    return { post: hot || shopeePending[0], resolvedTrack: "shopee", fallback: false, todayInfo };
  }

  // 若佇列為單一每日主線（如 buying-guide 的 "guide" 軌），直接依順序每日發佈下一篇！
  const guidePending = pending.filter((p) => getPostTrack(p) === "guide");
  if (guidePending.length > 0 && (!requestedTrack || requestedTrack === "auto" || requestedTrack === "guide")) {
    return { post: guidePending[0], resolvedTrack: "guide", fallback: false, todayInfo };
  }

  const desiredTrack = requestedTrack && requestedTrack !== "auto" ? requestedTrack : todayInfo.track;

  // 優先在目標軌道中挑選：若有 priority="hot"（例：當週即時新聞）優先發佈
  const sameTrack = pending.filter((p) => getPostTrack(p) === desiredTrack);
  if (sameTrack.length > 0) {
    const hot = sameTrack.find((p) => p.priority === "hot");
    return { post: hot || sameTrack[0], resolvedTrack: desiredTrack, fallback: false, todayInfo };
  }

  // 防開天窗備援：若該軌已發完，自動順延從其他待發軌道補位
  const fallbackOrder = ["shopee", "guide", "news", "thu", "sat", "b2b"].filter((t) => t !== desiredTrack);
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

// 取得該篇貼文的所有本機圖檔（優先讀取 cards/<ID>/01.jpg..NN.jpg 多頁輪播；否則退回單張 cards/<ID>.jpg）
function getLocalSlidePaths(post) {
  const slideDir = path.join(CARDS_DIR, post.id);
  if (fs.existsSync(slideDir) && fs.statSync(slideDir).isDirectory()) {
    const files = fs
      .readdirSync(slideDir)
      .filter((f) => /\.(jpe?g|png)$/i.test(f))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .map((f) => path.join(slideDir, f));
    if (files.length > 0) return files;
  }
  const single = getLocalCardPath(post);
  return single ? [single] : [];
}

async function uploadToImgbb(localPath, nameTag) {
  const base64Img = fs.readFileSync(localPath).toString("base64");
  const params = new URLSearchParams({
    key: process.env.IMGBB_API_KEY,
    image: base64Img,
    name: nameTag,
  });
  const res = await fetch("https://api.imgbb.com/1/upload", {
    method: "POST",
    body: params,
  });
  const json = await res.json();
  if (!res.ok || !json.success || !json.data?.url) {
    throw new Error(`ImgBB 上傳失敗：${json.error?.message || JSON.stringify(json)}`);
  }
  return json.data.url;
}

// 解析該篇貼文的所有公開 HTTPS 圖片網址（支援單張新聞大圖與多頁輪播）
async function resolvePublicImageUrls(post, allowUpload = true) {
  if (Array.isArray(post.image_urls) && post.image_urls.length > 0) {
    const valid = post.image_urls.filter((u) => /^https?:\/\//i.test(u));
    if (valid.length > 0) return valid;
  }
  const localFiles = getLocalSlidePaths(post);
  if (localFiles.length === 0) {
    if (post.image_url && /^https?:\/\//i.test(post.image_url)) return [post.image_url];
    return [];
  }
  if (localFiles.length === 1 && post.image_url && /^https?:\/\//i.test(post.image_url)) {
    return [post.image_url];
  }

  if (process.env.PUBLIC_IMAGE_BASE_URL) {
    const base = process.env.PUBLIC_IMAGE_BASE_URL.replace(/\/+$/, "");
    return localFiles.map((fp) => {
      const rel = path.relative(CARDS_DIR, fp).split(path.sep).map(encodeURIComponent).join("/");
      return `${base}/${rel}`;
    });
  }

  if (allowUpload && process.env.IMGBB_API_KEY) {
    const urls = [];
    console.log(`☁️ 正在上傳 ${localFiles.length} 張圖卡至免費圖床 ImgBB 供 IG / FB 讀取...`);
    for (let i = 0; i < localFiles.length; i++) {
      const fp = localFiles[i];
      const tag = localFiles.length > 1 ? `humanproxy_${post.id}_${String(i + 1).padStart(2, "0")}` : `humanproxy_${post.id}`;
      const url = await uploadToImgbb(fp, tag);
      console.log(`   ✅ [${i + 1}/${localFiles.length}] ${path.basename(fp)} → ${url}`);
      urls.push(url);
      if (i < localFiles.length - 1) await sleep(400);
    }
    return urls;
  }

  return [];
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
      const slideCount = getLocalSlidePaths(nextItem).length;
      const mediaBadge = slideCount > 1 ? `🖼️輪播 ${slideCount} 張` : slideCount === 1 ? "🖼️單張大圖" : "📝純文";
      console.log(`         下一篇 → [${nextItem.id}] ${mediaBadge} ${nextItem.title}`);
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

  // 若貼文設有 threads_reply（例如留言區補放 ?cat=... 避雷選品庫連結），自動發出第 1 則留言！
  let replyId = null;
  if (post.threads_reply && post.threads_reply.trim()) {
    try {
      await sleep(2500);
      let replyText = post.threads_reply.trim();
      if (replyText.length > 495) replyText = replyText.slice(0, 492) + "...";
      const rcRes = await fetch(`https://graph.threads.net/v1.0/${encodeURIComponent(userId)}/threads`, {
        method: "POST",
        body: new URLSearchParams({
          media_type: "TEXT",
          text: replyText,
          reply_to_id: pubJson.id,
          access_token: token,
        }),
      });
      const rcJson = await rcRes.json();
      if (rcRes.ok && rcJson.id) {
        await sleep(2500);
        const rpRes = await fetch(`https://graph.threads.net/v1.0/${encodeURIComponent(userId)}/threads_publish`, {
          method: "POST",
          body: new URLSearchParams({ creation_id: rcJson.id, access_token: token }),
        });
        const rpJson = await rpRes.json();
        if (rpRes.ok && rpJson.id) replyId = rpJson.id;
      }
    } catch (e) {
      console.warn("   ⚠️ Threads 自動留言失敗（主文已發佈）：", e.message);
    }
  }

  return { ok: true, id: pubJson.id, ...(replyId ? { reply_id: replyId } : {}) };
}

async function waitForIgContainer(containerId, token, maxAttempts = 8) {
  for (let i = 0; i < maxAttempts; i++) {
    await sleep(3000);
    try {
      const res = await fetch(
        `https://graph.facebook.com/v21.0/${encodeURIComponent(containerId)}?fields=status_code&access_token=${encodeURIComponent(token)}`
      );
      const data = await res.json();
      if (data.status_code === "FINISHED") return;
      if (data.status_code === "ERROR" || data.status_code === "EXPIRED") {
        throw new Error(`IG 媒體容器處理失敗 (${data.status_code})`);
      }
    } catch (e) {
      if (i === maxAttempts - 1) throw e;
    }
  }
}

async function postFacebookFirstComment(postId, commentText, token) {
  if (!postId || !commentText || !commentText.trim()) return null;
  try {
    await sleep(2500);
    const res = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(postId)}/comments`, {
      method: "POST",
      body: new URLSearchParams({
        message: commentText.trim(),
        access_token: token,
      }),
    });
    const json = await res.json();
    if (res.ok && json.id) return json.id;
    console.warn("   ⚠️ FB 自動首則留言失敗（主文已發佈）：", json.error?.message || JSON.stringify(json));
    return null;
  } catch (e) {
    console.warn("   ⚠️ FB 自動首則留言例外（主文已發佈）：", e.message);
    return null;
  }
}

async function publishToFacebook(post, publicImgUrls) {
  const pageId = process.env.FB_PAGE_ID;
  const token = process.env.FB_PAGE_ACCESS_TOKEN;
  if (!pageId || !token) return { skipped: true, reason: "未設定 FB 粉專 Token" };

  const attachCard = (process.env.FB_ATTACH_CARD ?? "true") !== "false";
  const urls = attachCard ? publicImgUrls : [];
  const message = post.facebook_text.trim();

  // 多圖輪播相簿貼文（官方 Graph API：先上傳未公開照片取得 media_fbid，再合併發至 /feed）
  if (urls.length > 1) {
    const mediaFbids = [];
    for (const imgUrl of urls) {
      const p = new URLSearchParams({
        url: imgUrl,
        published: "false",
        access_token: token,
      });
      const r = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(pageId)}/photos`, {
        method: "POST",
        body: p,
      });
      const j = await r.json();
      if (!r.ok || j.error || !j.id) {
        throw new Error(`FB 多圖上傳失敗：${j.error?.message || JSON.stringify(j)}`);
      }
      mediaFbids.push(j.id);
    }

    const feedParams = new URLSearchParams({ message, access_token: token });
    mediaFbids.forEach((fid, idx) => {
      feedParams.set(`attached_media[${idx}]`, JSON.stringify({ media_fbid: fid }));
    });
    const res = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(pageId)}/feed`, {
      method: "POST",
      body: feedParams,
    });
    const json = await res.json();
    if (!res.ok || json.error || !json.id) {
      throw new Error(`FB 多圖粉專發佈失敗：${json.error?.message || JSON.stringify(json)}`);
    }
    const commentId = await postFacebookFirstComment(json.id, post.facebook_reply, token);
    return { ok: true, id: json.id, with_image: true, image_count: mediaFbids.length, ...(commentId ? { comment_id: commentId } : {}) };
  }

  // 單圖或純文字貼文
  const useImage = urls.length === 1;
  const endpoint = useImage
    ? `https://graph.facebook.com/v21.0/${encodeURIComponent(pageId)}/photos`
    : `https://graph.facebook.com/v21.0/${encodeURIComponent(pageId)}/feed`;

  const params = new URLSearchParams({ access_token: token });
  if (useImage) {
    params.set("url", urls[0]);
    params.set("caption", message);
  } else {
    params.set("message", message);
  }

  const res = await fetch(endpoint, { method: "POST", body: params });
  const json = await res.json();
  if (!res.ok || json.error || !json.id) {
    throw new Error(`FB 粉專發佈失敗：${json.error?.message || JSON.stringify(json)}`);
  }
  const targetPostId = json.post_id || json.id;
  const commentId = await postFacebookFirstComment(targetPostId, post.facebook_reply, token);
  return { ok: true, id: targetPostId, with_image: useImage, image_count: useImage ? 1 : 0, ...(commentId ? { comment_id: commentId } : {}) };
}

async function publishToInstagram(post, publicImgUrls) {
  const igUserId = process.env.IG_USER_ID;
  const token = process.env.IG_ACCESS_TOKEN || process.env.FB_PAGE_ACCESS_TOKEN;
  if (!igUserId || !token) return { skipped: true, reason: "未設定 IG_USER_ID" };
  if (!publicImgUrls || publicImgUrls.length === 0) {
    const hasCard = getLocalSlidePaths(post).length > 0;
    return {
      skipped: true,
      reason: hasCard
        ? "缺少公開圖卡網址（請在 .env 填入免費 IMGBB_API_KEY 或 PUBLIC_IMAGE_BASE_URL）"
        : "尚無對應圖卡（純文模式略過 IG，待圖卡產出後即可自動同步 IG）",
    };
  }

  const caption = post.facebook_text.trim();

  // 多頁輪播（Instagram Graph API Carousel：上限 10 張）
  if (publicImgUrls.length > 1) {
    const sliceUrls = publicImgUrls.slice(0, 10);
    const childIds = [];
    for (const imgUrl of sliceUrls) {
      const childParams = new URLSearchParams({
        image_url: imgUrl,
        is_carousel_item: "true",
        access_token: token,
      });
      const childRes = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}/media`, {
        method: "POST",
        body: childParams,
      });
      const childJson = await childRes.json();
      if (!childRes.ok || childJson.error || !childJson.id) {
        throw new Error(`IG 建立輪播子頁失敗：${childJson.error?.message || JSON.stringify(childJson)}`);
      }
      childIds.push(childJson.id);
    }

    for (const cid of childIds) {
      await waitForIgContainer(cid, token);
    }

    const carouselParams = new URLSearchParams({
      media_type: "CAROUSEL",
      children: childIds.join(","),
      caption,
      access_token: token,
    });
    const carouselRes = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}/media`, {
      method: "POST",
      body: carouselParams,
    });
    const carouselJson = await carouselRes.json();
    if (!carouselRes.ok || carouselJson.error || !carouselJson.id) {
      throw new Error(`IG 建立輪播容器失敗：${carouselJson.error?.message || JSON.stringify(carouselJson)}`);
    }

    await waitForIgContainer(carouselJson.id, token);

    const pubParams = new URLSearchParams({
      creation_id: carouselJson.id,
      access_token: token,
    });
    const pubRes = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}/media_publish`, {
      method: "POST",
      body: pubParams,
    });
    const pubJson = await pubRes.json();
    if (!pubRes.ok || pubJson.error || !pubJson.id) {
      // Meta 偶發回傳 2207051 但實際已成功上線：等待 4 秒反查最新貼文確認避免誤判
      if (pubJson?.error?.error_subcode === 2207051) {
        await sleep(4000);
        const chk = await fetch(
          `https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}/media?fields=id,timestamp,media_type&limit=1&access_token=${encodeURIComponent(token)}`
        );
        const chkJson = await chk.json();
        const latest = chkJson?.data?.[0];
        if (latest?.timestamp && Date.now() - new Date(latest.timestamp).getTime() < 120_000) {
          return { ok: true, id: latest.id, carousel: true, image_count: childIds.length, image_urls: sliceUrls, verified_after_2207051: true };
        }
      }
      throw new Error(`IG 輪播發佈失敗：${pubJson.error?.message || JSON.stringify(pubJson)}`);
    }
    return { ok: true, id: pubJson.id, carousel: true, image_count: childIds.length, image_urls: sliceUrls };
  }

  // 單張大圖（週二新聞快訊等）
  const createParams = new URLSearchParams({
    image_url: publicImgUrls[0],
    caption,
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

  await waitForIgContainer(createJson.id, token);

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
  return { ok: true, id: pubJson.id, carousel: false, image_count: 1, image_url: publicImgUrls[0] };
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

  const localSlides = getLocalSlidePaths(target);
  const slideSummary =
    localSlides.length > 1
      ? `多圖輪播 ${localSlides.length} 張 (${target.id}/01.jpg..${String(localSlides.length).padStart(2, "0")}.jpg)`
      : localSlides.length === 1
      ? `單張大圖 (${path.basename(localSlides[0])})`
      : "無";
  console.log("==================================================");
  console.log(`🚀 準備${FLAG_DRY ? "【安全演練 DRY-RUN】" : "【正式發佈】"}：[${target.id}] ${target.title}`);
  console.log(`選軌結果：${routeNote}`);
  console.log(`分類：${target.category_label}｜媒體：${slideSummary}`);
  console.log("==================================================\n");

  // 分潤安全護欄：shopee 衝首單軌道必須帶有真實 s.shopee.tw / shp.ee 分潤連結！
  const hasDirectShopeeLink = /https:\/\/(?:s\.shopee\.tw|shp\.ee)\//i.test(
    `${target.shopee_url || ""} ${target.threads_reply || ""} ${target.facebook_reply || ""}`
  );
  if (getPostTrack(target) === "shopee" && !hasDirectShopeeLink && !args.includes("--allow-no-aff")) {
    console.error(`❌ 分潤護欄攔截：[${target.id}] 為 shopee 衝首單軌道，但找不到任何 s.shopee.tw / shp.ee 分潤連結！請補上連結後再發佈。`);
    process.exit(1);
  }

  if (FLAG_DRY) {
    console.log("----- [Threads 主文預覽（純文字・零網址防限流）] -----");
    console.log(target.threads_text);
    if (target.threads_reply) {
      console.log("\n----- [Threads B1 自動首則留言（直放 s.shopee.tw 種 7 天 Cookie）] -----");
      console.log(target.threads_reply);
    }
    console.log(`\n----- [Facebook / Instagram 主文預覽（${slideSummary}）] -----`);
    console.log(target.facebook_text);
    if (target.facebook_reply) {
      console.log("\n----- [Facebook B1 自動首則留言（直放 s.shopee.tw）] -----");
      console.log(target.facebook_reply);
    }
    console.log("\n--------------------------------------------------");
    console.log(`分潤連結檢查：${hasDirectShopeeLink ? "✅ B1 留言已含 s.shopee.tw 直連分潤！" : "ℹ️ 本篇導流至選品庫"}`);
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

  let publicImgUrls = [];
  const needsImg = Boolean(process.env.IG_USER_ID || (process.env.FB_PAGE_ID && (process.env.FB_ATTACH_CARD ?? "true") !== "false"));
  if (needsImg) {
    try {
      publicImgUrls = await resolvePublicImageUrls(target, true);
    } catch (err) {
      console.error(`⚠️ 圖卡上傳失敗（將改以純文字發佈 Threads/FB，並略過 IG）：${err.message}`);
    }
  }

  const results = { ...(target.results || {}) };
  let successCount = 0;
  let errorCount = 0;

  for (const [name, fn] of [
    ["threads", () => publishToThreads(target)],
    ["facebook", () => publishToFacebook(target, publicImgUrls)],
    ["instagram", () => publishToInstagram(target, publicImgUrls)],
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
    if (publicImgUrls.length > 0) {
      target.image_url = publicImgUrls[0];
      target.image_urls = publicImgUrls;
    }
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
