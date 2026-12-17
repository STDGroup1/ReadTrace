"use strict";
/* ============================================================================
   阅迹 ReadTrace · 后端云函数 rt-api
   ----------------------------------------------------------------------------
   一个函数收全部：账号、邀请码、恢复码、数据同步。
   为什么不做「安全规则 + 客户端直连数据库」？三条实测约束：
     ① 体验版套餐不支持添加安全域名，Capacitor 的 https://localhost 进不了白名单；
     ② 平台无纯密码注册路径（signUp 强制验证码），注册必须走管理端；
     ③ 自定义登录的 auth.uid 语义依赖密钥装载，链路更长更脆。
   故：客户端只用 js-sdk 建立一条匿名会话作为传输通道，所有读写都过本函数，
   由本函数用管理员权限落库、并用自签 HMAC token 做鉴权。
   ----------------------------------------------------------------------------
   action 一览（全部返回 { ok, ... }，失败为 { ok:false, err, msg }）：
     info                                             → {latest:{versionCode,versionName,apkUrl,notes}}  ← 公开
     register      {email, password, inviteCode, remember} → {uid, token, recoveryCode, nickname, deviceToken?}
     login         {email, password, remember}        → {uid, token, nickname, deviceToken?}
     resetPwd      {email, recoveryCode, newPassword, remember} → {token, recoveryCode, deviceToken?}
     deviceLogin   {deviceToken}                      → {uid, token, nickname, deviceToken}  ← 本机免密（#171）
     revokeDevice  {deviceToken}                      → {revoked}                            ← 不需要会话
     changePwd     {token, oldPassword, newPassword}  → {}
     rotateRc      {token, password}                  → {recoveryCode}                       ← #171
     makeDevice    {token}                            → {deviceToken}                        ← #171
     deleteAccount {token}                            → {removed}
     session       {token}                            → {uid, email, nickname}
     pull          {token, since}                     → {notes, books, booklists, prefs, serverTime}
     push          {token, notes, books, booklists, prefs} → {written, serverTime}
     genInvites    {key, count, days}                 → {codes}
     feedback      {text, mail, images, ver, platform} → {id, mailed}     ← 公开（#193）
     feedbacks     {key, limit}                       → {items}          ← 管理员看反馈
     aiBookInfo    {token, title, author}             → {cached, info}   ← 登录态 AI 解读（DeepSeek）
     doubanSearch  {q}                                → {items}          ← 公开（版本搜索，带限流重试）
     doubanBook    {id}                               → {rating,img,…}   ← 公开
     doubanIsbn    {isbn}                             → {title,rating,…} ← 公开（网页版 ISBN 精确链）
     wereadSearch  {q}                                → {items}          ← 公开
     cloudCoverImg {isbn, title}                      → {cover}          ← 公开（外部书库兜底）
     coverProxy    {url}                              → {dataUrl}        ← 公开（图床白名单）
     coverProxyMany{urls[]}                           → {dataUrls[]}     ← 公开（候选封面批量，≤8）
   ----------------------------------------------------------------------------
   反馈（#193）：App 的「帮助与反馈 → 问题反馈」把 文字 + 最多 3 张图 + 反馈人邮箱
   交到这里，落进 rt_feedback，再由 mail.js 用 SMTP 发到 **RT_MAIL_TO 指定的邮箱**（环境变量）。
   **不强制登录**（很多人还没账号就要吐槽），登录了就把 uid 记上，方便对着账号查问题。
   ⚠️ 发信失败**不算提交失败**：反馈已经在库里了，回包里 mailed=false 而已 ——
      绝不能让「授权码还没配」这种事把用户写的东西弄丢。
   ----------------------------------------------------------------------------
   本机免密（#171）：登录成功时若带 remember，除会话 token 外另发一枚 **设备凭据**
   （365 天、payload 带设备号 d）。客户端退出登录只清会话、留着它 —— 下次点一下
   「一键进入」就回来了，不必再输密码。服务端只存凭据的 sha256（rt_users.devices），
   所以每枚都能单独撤销（关开关 / 注销账号 / 凭据换代后又被拿出来用）。
   ⚠️ 会话 token 仍然 60 天，但**剩余不足 30 天时每次调用顺手续期**（见 renewSession）——
     常用设备于是碰不到"突然要重新输密码"那一幕。
   ----------------------------------------------------------------------------
   邀请码两种形态：
     · 普通码 —— genInvites 批量生成，一码一人、用过即废、默认 30 天过期；
     · 通用码 —— 数据库里手放一条带 reusable:true 的记录，同一串可反复注册，
                 不占用不记名，只累加 useCount（由管理员自己在库里放）。
   ========================================================================== */

const crypto = require("crypto");
const https = require("https");
const tcb = require("@cloudbase/node-sdk");
/* 反馈信投递（#193）：零依赖 SMTP，密钥只吃环境变量 —— 没配就只落库、不发信 */
const mail = require("./mail");

/* 环境 ID 由平台的 TCB_ENV / SCF_NAMESPACE 自动注入 —— 不留兜底常量（v1.94 起） */
const ENV = process.env.TCB_ENV || process.env.SCF_NAMESPACE;
const app = tcb.init({ env: ENV });
const db = app.database();
const _ = db.command;

const C = {
  users: "rt_users",
  invites: "rt_invites",
  notes: "rt_notes",
  letters: "rt_letters",
  books: "rt_books",
  booklists: "rt_booklists",
  prefs: "rt_prefs",
  feedback: "rt_feedback",
  aiBooks: "ai_books",     /* 「AI 懂这本」的按书缓存（书名|作者 → 解读结果） */
  dbSearch: "rt_db_search",/* 豆瓣搜索结果 24h 缓存（书名 → 候选版本），削减限流暴露 */
  rtConfig: "rt_config"    /* 运行时配置（如 AI Key 的库内插槽） */
};

/* token 签名密钥。**必须通过环境变量 RT_TOKEN_SECRET 配置**，没有兜底值 ——
   硬编码兜底等于把全站 HMAC 鉴权交给任何读过源码的人（v1.94 修掉）。
   未配置时所有需要签发/校验 token 的 action 一律拒绝（main 入口统一拦），
   宁可整体拒绝服务也不悄悄退化到公开密钥。
   轮换（v1.94 引入）：换新密钥时把旧值放进 RT_TOKEN_SECRET_PREV，验签先试新密钥
   再试旧密钥 —— 在途的老 token（会话与设备凭据）自然过期，无人被踢下线；
   签发一律用新密钥。两把都用完后 PREV 键可删。 */
const SECRET = String(process.env.RT_TOKEN_SECRET || "");
const SECRET_PREV = String(process.env.RT_TOKEN_SECRET_PREV || "");
const ADMIN_KEY = String(process.env.RT_ADMIN_KEY || "");
const TOKEN_DAYS = 60;
/* 本机免密（#171）。DEVICE_DAYS 比会话长得多：它是"这台机器不用再输密码"的全部依据。
   RENEW_BELOW_MS：会话剩余不足 30 天时，任何一次带 token 的调用都顺手换一枚新的回来
   （客户端自动换掉）—— 常用设备因此永远遇不到"60 天被踢出去"。 */
const DEVICE_DAYS = 365;
const DEVICE_MAX = 5;                  /* 每人最多留 5 台设备，超了挤掉最老的 */
const RENEW_BELOW_MS = 30 * 86400000;
const PAGE = 100;          /* 云开发单次查询上限 100 条，必须分页 */

/* --- 豆瓣书目 -------------------------------------------------------------
   App 端优先 CapacitorHttp 原生直连；网页版走本函数的 doubanSearch /
   doubanBook 公开动作。版本搜索解析 subject_search 内嵌 JSON 并翻完所有页，
   每个条目 id 都作为独立版本保留。cleanDoc 的 isbn 白名单字段继续随书上行。
   -------------------------------------------------------------------------- */

/* 最新版本信息。数字由构建脚本/* 最新版本信息。数字由构建脚本 build_apk.py 在出包时自动回写，
   apkUrl / notes 由人维护 —— 两边都写死必然漂移，所以版本号只有一个来源。
   用 try 包住：version.json 缺失或格式坏了也只是「查不到更新」，不能让整个函数起不来。 */
let VERSION = { versionCode: 0, versionName: "", apkUrl: "", releasedAt: "", notes: [] };
try {
  const v = require("./version.json");
  VERSION = {
    versionCode: Number(v.versionCode) || 0,
    versionName: String(v.versionName || ""),
    apkUrl: String(v.apkUrl || ""),
    releasedAt: String(v.releasedAt || ""),
    notes: Array.isArray(v.notes) ? v.notes.slice(0, 20) : []
  };
} catch (e) {
  console.error("[rt-api] version.json 读取失败：", e && e.message);
}

const ok = (d) => Object.assign({ ok: true }, d || {});
const fail = (err, msg) => ({ ok: false, err: err, msg: msg || "" });

/* 常数时间比较（v1.94）：管理 key 不再 !== 明文比。长度不齐直接不等（长度本身不算秘密）。 */
function safeEqual(a, b) {
  const sa = Buffer.from(String(a == null ? "" : a));
  const sb = Buffer.from(String(b == null ? "" : b));
  if (sa.length !== sb.length || sa.length === 0) return false;
  return crypto.timingSafeEqual(sa, sb);
}

/* ---------------------------------------------------------------- 基础工具 */

function normEmail(v) {
  return String(v == null ? "" : v).trim().toLowerCase();
}
function isEmail(v) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
}

function scrypt(pwd, salt) {
  return crypto.scryptSync(String(pwd), salt, 64).toString("hex");
}
function makePwd(pwd) {
  const salt = crypto.randomBytes(16).toString("hex");
  return { salt: salt, hash: scrypt(pwd, salt) };
}
function checkPwd(pwd, salt, hash) {
  const h = scrypt(pwd, salt);
  if (h.length !== String(hash).length) return false;
  return crypto.timingSafeEqual(Buffer.from(h, "hex"), Buffer.from(hash, "hex"));
}

/* 避开 0/O、1/I 这类易混字符 —— 邀请码与恢复码都要靠人眼抄写 */
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
function randCode(len) {
  const bytes = crypto.randomBytes(len);
  let s = "";
  for (let i = 0; i < len; i++) s += ALPHABET[bytes[i] % ALPHABET.length];
  return s;
}
const newInviteCode = () => "RT-" + randCode(4) + "-" + randCode(4);
const newRecoveryCode = () => "RT-RC-" + randCode(4) + "-" + randCode(4) + "-" + randCode(4);

function b64u(input) {
  return Buffer.from(input).toString("base64")
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64uDecode(s) {
  return Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
}
function hmac(payload, secret) {
  return b64u(crypto.createHmac("sha256", secret).update(payload).digest());
}
function signToken(uid, days, extra) {
  const body = { u: uid, exp: Date.now() + (days || TOKEN_DAYS) * 86400000 };
  if (extra) {
    const ks = Object.keys(extra);
    for (let i = 0; i < ks.length; i++) body[ks[i]] = extra[ks[i]];
  }
  const payload = b64u(JSON.stringify(body));
  return payload + "." + hmac(payload, SECRET);
}
function verifyToken(token) {
  if (typeof token !== "string") return null;
  const i = token.indexOf(".");
  if (i < 1) return null;
  const payload = token.slice(0, i);
  const sig = token.slice(i + 1);
  /* 先试当前密钥，再试轮换前的旧密钥 —— 轮换期里两代 token 并存（v1.94） */
  const expect = hmac(payload, SECRET);
  if (sig.length !== expect.length ||
      !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) {
    if (!SECRET_PREV) return null;
    const expectOld = hmac(payload, SECRET_PREV);
    if (sig.length !== expectOld.length ||
        !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectOld))) return null;
  }
  let obj = null;
  try { obj = JSON.parse(b64uDecode(payload)); } catch (e) { return null; }
  if (!obj || !obj.u || !obj.exp || obj.exp < Date.now()) return null;
  return obj;
}

/* 取调用者 uid：只认自签 token，不依赖平台会话身份 */
async function caller(event) {
  const t = verifyToken(event && event.token);
  if (!t) return null;
  const r = await db.collection(C.users).doc(t.u).get().catch(() => null);
  const u = r && r.data && r.data[0];
  return u ? u : null;
}

/* ------------------------------------------------------------ 登录限流（v1.94）
   公开的 login / resetPwd 原先不限次 —— 可无限爆破密码与恢复码。
   云函数实例可能被回收/多开，内存计数只是「尽力而为」的第一道闸：实例重启清零、
   多实例各记各的，但抬高了爆破成本（每次失败都在同一实例内撞墙）。
   反馈的落库限流是第二道独立的闸，两条路不混用。 */
const RATE = new Map();   /* key -> { n, until } */
const RATE_WIN = 600000;  /* 10 分钟窗口 */
const RATE_MAX = 8;       /* 窗口内最多 8 次失败尝试（成功不清窗口，只清计数） */

function rateHit(key) {
  const now = Date.now();
  const r = RATE.get(key);
  if (!r || now > r.until) return 0;
  return r.n;
}
function rateFail(key) {
  const now = Date.now();
  const r = RATE.get(key);
  if (!r || now > r.until) { RATE.set(key, { n: 1, until: now + RATE_WIN }); return; }
  r.n++;
}
function rateClear(key) { RATE.delete(key); }
/* Map 只增不减会被长期运行的实例慢慢吃掉内存：写入时顺手清一批过期的 */
setInterval(() => {
  const now = Date.now();
  for (const k of RATE.keys()) {
    const r = RATE.get(k);
    if (r && now > r.until) RATE.delete(k);
  }
}, 300000).unref();

function publicUser(u) {
  return {
    uid: u._id, email: u.email, nickname: u.nickname || String(u.email).split("@")[0],
    profile: profileOf(u)
  };
}

const uid32 = () => crypto.randomUUID().replace(/-/g, "");

/* ------------------------------------------------------- 本机免密（#171）

   「退出登录之后别再让我输密码」的落地件。**不存密码**：登录成功时另发一枚长期
   设备凭据（365 天，payload 里带设备号 `d`），客户端存在本机。退出登录只清会话，
   留着它 —— 下次进 App 点一下「一键进入」就回来了。
   服务端只留凭据的 sha256（rt_users.devices），于是每枚都能单独撤销：注销账号随
   文档一起消失、设置里关开关时删掉、凭据换代后又被拿出来用也删掉。
   用一次换一枚（rotation）：换过代的那枚立刻作废，再拿旧的来换即视为泄露，
   只作废**这一条**设备记录，不影响同一账号的其他设备。 */
const hashToken = (t) => crypto.createHash("sha256").update(String(t)).digest("hex");

/* 发一枚新设备凭据并入账。u 只要带 _id 与 devices（注册时刚建的文档还没这个字段） */
async function issueDevice(u) {
  const id = crypto.randomBytes(8).toString("hex");
  const token = signToken(u._id, DEVICE_DAYS, { d: id });
  const list = (u.devices || []).filter(d => d && d.id !== id);
  list.unshift({ id: id, th: hashToken(token), at: new Date() });
  await db.collection(C.users).doc(u._id).update({ devices: list.slice(0, DEVICE_MAX) });
  return token;
}

/* 会话临近到期就顺手续一枚新的。返回 null = 还早，不必换。
   注意它只签一枚同 uid 的会话 token，不碰设备凭据。 */
function renewSession(event) {
  const t = verifyToken(event && event.token);
  if (!t) return null;
  return (t.exp - Date.now() < RENEW_BELOW_MS) ? signToken(t.u) : null;
}

/* -------------------------------------------------------------- 个人资料（#122）

   资料只有两个字段，直接挂在 rt_users 的用户文档上（不开新集合）：
     · signature ≤ 40 字（客户端输入框 maxlength 同值，这里再截一次防绕过）
     · avatar     dataURL（客户端压成的 JPEG，边长随客户端，≤ 400000 字符）或 emoji（≤ 16 字符）
   profileAt 是 LWW 印章（客户端写上来的 epoch ms）：多端同时改资料，新者胜；
   印章存在用户文档里，caller() 每次都把文档带回来，读它零额外开销。
   avatar 上限**拒绝**而不截断 —— dataURL 截一半就是坏图，不如让客户端
   明确收到错误。emoji 截到 16 字符即可（截了也还是个能显示的文本）。
   #141：20000 → 400000 —— 用户拍板「头像不压缩，体积大没事」。400K 字符 ≈ 300KB JPEG
   ≈ 1280px 边长（主流 3x 屏满宽 1:1），连头像整文档 ~405KB，仍低于云数据库的单文档限制；
   客户端自留线 380000（AVA_MAX_CHARS）先降质兜底，这里只挡绕过客户端的直呼。 */
function profileOf(u) {
  return {
    signature: String(u.signature || ""),
    avatar: String(u.avatar || ""),
    nickname: String(u.nickname || ""),
    profileAt: (u.profileAt && new Date(u.profileAt).getTime()) || 0
  };
}

function cleanAvatar(a) {
  let s = String(a || "");
  if (!s) return "";
  /* dataURL 原样收（上限内）；其余按 emoji / 短文本处理 */
  if (s.lastIndexOf("data:image/", 0) !== 0) return s.slice(0, 16);
  if (s.length > 400000) return null;     /* null = 超限，由调用方拒绝（#141 起 400000） */
  return s;
}

/* event.profile 缺省 = 只读（顺便给调试用）；带了才走 LWW 写入。
   昵称（#130）随同一条 LWW 印章走：首启引导取的称呼落 rt_users.nickname。
   空串不落库 —— 昵称没有「清空」语义（渲染端空值落到邮箱前缀），
   老客户端不传该字段（undefined）也绝不能动它，向后兼容。 */
async function setProfile(event, u) {
  const p = event.profile;
  if (!p || typeof p !== "object") return ok({ profile: profileOf(u) });
  const at = Number(event.updatedAt) || Date.now();
  const cur = profileOf(u);
  if (cur.profileAt > at) return ok({ profile: cur });
  const avatar = cleanAvatar(p.avatar);
  if (avatar === null) return fail("avatar_too_large", "头像图片太大，请换一张小的");
  const signature = String(p.signature || "").slice(0, 40);
  const nickname = p.nickname === undefined ? "" : String(p.nickname || "").trim().slice(0, 12);
  const patch = { signature: signature, avatar: avatar, profileAt: new Date(at) };
  if (nickname) patch.nickname = nickname;
  await db.collection(C.users).doc(u._id).update(patch);
  return ok({ profile: { signature: signature, avatar: avatar, nickname: nickname || cur.nickname, profileAt: at } });
}

/* ------------------------------------------------------------------ 版本 */

/* 公开动作：查最新版本不需要登录 —— 还没注册的人也得能升级 */
async function info() {
  return ok({ latest: VERSION, serverTime: Date.now() });
}

/* 微信读书公开搜索（#229 网页版兜底）：weread.qq.com 不带 CORS 头，浏览器直连
   被拦，故由云函数代抓 —— 腾讯云机房 → 腾讯自家服务，可达且稳。
   只拿书名/作者/出版社/封面/评分，不碰正文与付费内容。豆瓣在云函数出口被拒成空
   响应体，微信读书是目前网页版唯一可用的书目源。 */
const DB_UA = "Mozilla/5.0 (Linux; Android 13; Pixel 6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36";

/* 豆瓣代抓的会话态（2026-12-13 实测）：机房 IP 直连时豆瓣按匿名 cookie 判频 ——
   不带 cookie 的连续 6 次 subject_search 里有 3 次返回一页没有 window.__DATA__
   的空壳（200/空内容），客户端看到的就是「搜不到 / 只搜到微信读书的杂项」。
   这里在模块级记住匿名 bid 一类的 cookie，并在空结果时退避重试一次。
   **只留匿名统计 cookie，不存任何登录态**（我们从不登录豆瓣）。 */
let dbCookie = "";
function dbCookieHeader() {
  return dbCookie ? { "Cookie": dbCookie } : {};
}
function dbRememberCookie(setCookie) {
  if (!setCookie) return;
  const arr = Array.isArray(setCookie) ? setCookie : [setCookie];
  const keep = [];
  arr.forEach((line) => {
    const kv = String(line || "").split(";")[0].trim();
    if (!kv || kv.indexOf("=") <= 0) return;
    const name = kv.split("=")[0].trim();
    if (!/^(bid|douban-fav-remind|ll|__utma|__utmc|__utmz|__utmt|ap_v)$/.test(name)) return;
    keep.push(kv);
  });
  if (keep.length) dbCookie = keep.join("; ").slice(0, 512);
}
/* 跟随 3xx（只跟豆瓣域内的跳转，别把自己变成开放重定向）。 */
function doubanGetText(url, opts) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch (e) { resolve(""); return; }
    const req = https.get(u, {
      headers: Object.assign({
        "User-Agent": DB_UA,
        "Accept": "text/html,application/json,application/xhtml+xml",
        "Accept-Language": "zh-CN,zh;q=0.9",
        "Referer": "https://book.douban.com/"
      }, dbCookieHeader(), (opts && opts.headers) || {})
    }, (res) => {
      dbRememberCookie(res.headers && res.headers["set-cookie"]);
      const code = res.statusCode || 0;
      if (opts && opts.follow && code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        const hop = (opts.hop || 0) + 1;
        if (hop > 4) { resolve(""); return; }
        let next;
        try { next = new URL(res.headers.location, u); } catch (e) { resolve(""); return; }
        if (!/(^|\.)douban\.com$/i.test(next.hostname)) { resolve(""); return; }
        resolve(doubanGetText(next.toString(), Object.assign({}, opts, { hop: hop })));
        return;
      }
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => {
        data += c;
        if (data.length > 1500000) { req.destroy(); resolve(""); }
      });
      res.on("end", () => resolve(data));
    });
    req.on("error", () => resolve(""));
    req.setTimeout(opts && opts.timeout ? opts.timeout : 8000, () => { req.destroy(); resolve(""); });
  });
}

/* 版本搜索的 abstract 是「作者 / 译者 / 出版社 / 出版年 / 定价」用 / 切开的扁平行；
   m 站条目页的 sub-meta 可能是「作者: … / 译者: … / 出版社: …」带标签的形态。
   两种都认：带标签的按标签归位，不带标签的按顺序认（第一段作者、之后的人名段译者）。 */
function doubanSplitSeg(raw) {
  const m = String(raw || "").match(
    /^(作者|译者|出版社|出版公司|出版年|出版日期|原作名|副标题|页数|定价|装帧|ISBN)\s*[:：]\s*([\s\S]*)$/);
  return m ? { label: m[1], text: m[2].trim() } : { label: "", text: String(raw || "").trim() };
}

function doubanParseAbstract(abstract) {
  const segs = String(abstract || "").split("/").map((s) => s.trim()).filter(Boolean);
  let author = "", translator = "", publisher = "", year = "";
  for (const raw of segs) {
    const sp = doubanSplitSeg(raw);
    const seg = sp.text;
    if (!seg) continue;
    if (sp.label === "作者") { if (!author) author = seg.slice(0, 80); continue; }
    if (sp.label === "译者") { if (!translator) translator = seg.slice(0, 60); continue; }
    if (sp.label === "出版社" || sp.label === "出版公司") {
      if (!publisher) publisher = seg.slice(0, 60);
      continue;
    }
    if (sp.label === "出版年" || sp.label === "出版日期") {
      const y = seg.match(/(\d{4})/);
      if (y && !year) year = y[1];
      continue;
    }
    if (sp.label) continue;
    const ym = seg.match(/^(?:19|20)\d{2}/);
    if (ym && !year) { year = ym[0]; continue; }
    if (/(出版社|出版公司|书局|书店|出版集团)$/.test(seg)) {
      if (!publisher) publisher = seg;
      continue;
    }
    const price = /^\d+(?:\.\d+)?\s*元?$/.test(seg);
    if (!author && !price) { author = seg; continue; }
    /* 作者之后、出版社之前的人名段就是译者（译者通常只有 1–2 位）。 */
    if (!translator && !price && !/\d/.test(seg) && seg.length <= 40) translator = seg;
  }
  return {
    author: author.slice(0, 80), translator: translator.slice(0, 60),
    publisher: publisher.slice(0, 60), year: year.slice(0, 4)
  };
}

/* 豆瓣版本搜索：subject_search 的 HTML 内嵌 window.__DATA__，每页 15 条。
   按 total 翻完所有页；同名不同出版社/年份/条目都保留，不能按书名去重。
   ⚠️ 机房 IP 会被限流成「200 + 没有 __DATA__ 的空壳」—— 空结果先清 cookie
   重试一轮，还没东西就退到 subject_suggest（老联想接口，只给书名/作者/年份/小图，
   足够让用户看到候选；点「填充」后再由 doubanBook 补出版社/评分/大图）。 */
async function doubanSearchPages(keyword, deadline) {
  const items = [];
  let start = 0, total = Infinity;
  while (start < total && start < 150) {
    if (deadline && Date.now() > deadline) break;
    const url = "https://search.douban.com/book/subject_search?search_text=" +
      encodeURIComponent(keyword) + "&start=" + start;
    const html = await doubanGetText(url);
    const match = html.match(/window\.__DATA__\s*=\s*(\{[\s\S]*?\})\s*;\s*(?:window\.__USER__|<\/script>)/);
    if (!match) break;
    let data;
    try { data = JSON.parse(match[1]); } catch (e) { break; }
    const page = Array.isArray(data.items) ? data.items : [];
    total = Number(data.total) || page.length;
    for (const it of page) {
      if (!it || !it.id || !it.title) continue;
      const meta = doubanParseAbstract(it.abstract);
      const rating = it.rating || {};
      items.push({
        src: "douban", id: String(it.id).replace(/\D/g, "").slice(0, 12),
        title: String(it.title).slice(0, 120),
        author: meta.author, translator: meta.translator,
        publisher: meta.publisher, year: meta.year,
        rating: Number(rating.value) || null,
        votes: Number(rating.count) || null,
        pic: String(it.cover_url || "")
      });
    }
    if (!page.length) break;
    start += page.length;
  }
  return items;
}

async function doubanSuggest(keyword) {
  const txt = await doubanGetText(
    "https://book.douban.com/j/subject_suggest?q=" + encodeURIComponent(keyword));
  let arr;
  try { arr = JSON.parse(txt); } catch (e) { return []; }
  return (Array.isArray(arr) ? arr : []).filter(function (it) {
    return it && it.type === "b" && it.id && it.title;
  }).map(function (it) {
    return {
      src: "douban", id: String(it.id).replace(/\D/g, "").slice(0, 12),
      title: String(it.title).slice(0, 120),
      author: String(it.author_name || "").slice(0, 80),
      publisher: "", year: String(it.year || "").slice(0, 4),
      rating: null, votes: null,
      pic: String(it.pic || "")
    };
  });
}

/* 搜索缓存（#239）：热门书名被反复输入时，不让每次都真的打豆瓣。
   只缓存非空结果 —— 空结果可能是限流/网页改版造成的假阴性，缓存它会把故障放大。
   TTL 24h；过期文档偶尔顺手清理，避免集合无限长。 */
const DB_SEARCH_TTL_MS = 24 * 60 * 60 * 1000;
function dbSearchKey(q) {
  return crypto.createHash("sha256")
    .update(String(q || "").trim().replace(/\s+/g, " ").toLowerCase())
    .digest("hex").slice(0, 32);
}
async function readDbSearchCache(key) {
  try {
    const r = await db.collection(C.dbSearch).doc(key).get();
    const d = r && r.data && r.data[0];
    if (d && Array.isArray(d.items) && Number(d.at) > Date.now() - DB_SEARCH_TTL_MS) {
      console.log("[rt-api] doubanSearch cache hit:", d.keyword || "");
      return d.items;
    }
  } catch (e) { /* 集合不存在 / 单条读坏 = 未命中，继续实抓 */ }
  return null;
}
async function pruneDbSearchCache() {
  try {
    const cutoff = new Date(Date.now() - DB_SEARCH_TTL_MS * 7);
    const r = await db.collection(C.dbSearch).where({ at: _.lt(cutoff) }).limit(100).get();
    const docs = (r && r.data) || [];
    await Promise.all(docs.map(function (d) {
      return db.collection(C.dbSearch).doc(d._id).remove();
    }));
  } catch (e) { /* 清理失败不影响主流程 */ }
}
async function writeDbSearchCache(key, keyword, items) {
  if (!items.length) return;
  try {
    await db.collection(C.dbSearch).doc(key).set({ key: key, keyword: keyword, items: items, at: new Date() });
  } catch (e) {
    if (/not exist|ResourceNotFound/i.test(String((e && e.message) || ""))) {
      try {
        if (typeof db.createCollection === "function") await db.createCollection(C.dbSearch);
        await db.collection(C.dbSearch).doc(key).set({ key: key, keyword: keyword, items: items, at: new Date() });
      } catch (e2) {
        console.warn("[rt-api] rt_db_search 缓存写入失败：", e2 && e2.message);
      }
    } else {
      console.warn("[rt-api] rt_db_search 缓存写入失败：", e && e.message);
    }
  }
  if (Math.random() < 0.05) pruneDbSearchCache().catch(function () {});
}

async function doubanSearch(q, fresh) {
  const keyword = String(q || "").trim().slice(0, 80);
  if (!keyword) return [];
  const cacheKey = dbSearchKey(keyword);
  /* fresh=1：用户主动「重新搜索最新数据」/ 存量书补资料 —— 跳过 24h 缓存，
     新上架的书才不会因为昨天搜过就永远查不到。 */
  if (!fresh) {
    const cached = await readDbSearchCache(cacheKey);
    if (cached) return cached;
  }
  /* 整个 action 给 9 秒预算：限流重试 + suggest 兜底都在这笔预算里跑，
     不能让一次联想把云函数拖到超时（客户端那边微信读书是并行的，早就有候选了）。 */
  const deadline = Date.now() + 9000;
  let items = await doubanSearchPages(keyword, deadline);
  if (!items.length && Date.now() < deadline - 2500) {
    dbCookie = "";                             /* 换一枚匿名 cookie 再试 */
    items = await doubanSearchPages(keyword, deadline);
  }
  if (!items.length && Date.now() < deadline) items = await doubanSuggest(keyword);
  await writeDbSearchCache(cacheKey, keyword, items);
  return items;
}

/* m 站条目页 / isbn 重定向终点页共用一套解析（meta + sub-meta）。 */
function doubanParseBookHTML(html, cleanId) {
  const out = { rating: null, votes: null, title: "", img: "", author: "", translator: "",
                publisher: "", year: "", dbId: cleanId || "" };
  const mv = html.match(/itemprop="ratingValue"[^>]*content="([\d.]+)"/) ||
             html.match(/content="([\d.]+)"[^>]*itemprop="ratingValue"/);
  const mc = html.match(/itemprop="reviewCount"[^>]*content="(\d+)"/) ||
             html.match(/content="(\d+)"[^>]*itemprop="reviewCount"/);
  const mt = html.match(/property="og:title" content="([^"]+)"/);
  const mi = html.match(/(img\d\.doubanio\.com\/view\/subject\/[msl]\/public\/[a-z0-9]+\.(?:jpg|png|webp))/);
  if (mv) out.rating = Math.max(0, Math.min(10, Number(mv[1])));
  if (mc) out.votes = Math.min(99999999, parseInt(mc[1], 10));
  if (mt) out.title = String(mt[1]).replace(/\s*-\s*图书\s*$/, "").slice(0, 120);
  if (mi) out.img = "https://" + mi[1];
  const msm = html.match(/class="sub-meta">\s*([^<]{1,240})</);
  if (msm) {
    const segs = String(msm[1] || "").split("/").map((s) => s.trim()).filter(Boolean);
    for (const raw of segs) {
      const sp = doubanSplitSeg(raw);
      const seg = sp.text;
      if (!seg) continue;
      if (sp.label === "作者") { if (!out.author) out.author = seg.slice(0, 80); continue; }
      if (sp.label === "译者") { if (!out.translator) out.translator = seg.slice(0, 60); continue; }
      if (sp.label === "出版社" || sp.label === "出版公司") {
        if (!out.publisher) out.publisher = seg.slice(0, 60);
        continue;
      }
      if (sp.label === "出版年" || sp.label === "出版日期") {
        const y = seg.match(/(\d{4})/);
        if (y && !out.year) out.year = y[1];
        continue;
      }
      if (sp.label) continue;
      const ym = seg.match(/^(\d{4})(?:[-./年]\d{1,2}){0,2}\s*(?:月)?\s*出版?$/);
      if (ym) { if (!out.year) out.year = ym[1]; continue; }
      if (/^\d{4}[-./年]/.test(seg)) { if (!out.year) out.year = seg.slice(0, 4); continue; }
      if (/(出版社|出版公司|书局|书店|出版集团)$/.test(seg)) {
        if (!out.publisher) out.publisher = seg.slice(0, 60);
        continue;
      }
      if (!out.author) { out.author = seg.slice(0, 80); continue; }
      if (!out.translator && !/\d/.test(seg) && seg.length <= 40) out.translator = seg.slice(0, 60);
    }
  }
  if (!out.dbId) {
    const mid = html.match(/subject\/(\d{6,12})/);
    if (mid) out.dbId = mid[1];
  }
  return out;
}

async function doubanBook(id) {
  const cleanId = String(id || "").replace(/\D/g, "").slice(0, 12);
  if (!cleanId) return null;
  const html = await doubanGetText("https://m.douban.com/book/subject/" + cleanId + "/");
  if (!html) return null;
  return doubanParseBookHTML(html, cleanId);
}

/* ISBN → 条目：book.douban.com/isbn/<isbn>/ 会 301 → 桌面 subject → 302 → m 页，
   整条链在服务端跟完（客户端网页版此前压根没有这个 action，ISBN 栏形同虚设）。 */
async function doubanIsbn(isbn) {
  const clean = String(isbn || "").replace(/[^0-9Xx]/g, "").toUpperCase();
  if (!(clean.length === 13 || clean.length === 10)) return null;
  const html = await doubanGetText(
    "https://book.douban.com/isbn/" + encodeURIComponent(clean) + "/", { follow: true });
  if (!html) return null;
  const out = doubanParseBookHTML(html, "");
  if (!out.title && !out.img && !out.rating) return null;
  return out;
}

function wereadSearch(q) {
  const keyword = String(q || "").trim();
  if (!keyword) return Promise.resolve([]);
  const url = "https://weread.qq.com/web/search/global?keyword=" + encodeURIComponent(keyword);
  return new Promise((resolve) => {
    const req = https.get(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Linux; Android 13; Pixel 6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36",
        "Accept": "application/json",
        "Referer": "https://weread.qq.com/"
      }
    }, (res) => {
      let data = "";
      res.on("data", (c) => data += c);
      res.on("end", () => {
        try {
          const obj = JSON.parse(data);
          const items = ((obj && obj.books) || []).map((b) => {
            const bi = (b && b.bookInfo) || {};
            if (!bi.title) return null;
            const rt = Number(bi.newRating || 0);
            return {
              src: "weread", id: String(bi.bookId || ""),
              title: String(bi.title).slice(0, 120),
              author: String(bi.author || "").slice(0, 80),
              translator: String(bi.translator || "").slice(0, 60),
              publisher: String(bi.publisher || "").slice(0, 60),
              year: "",
              rating: rt > 0 ? Math.round(rt) / 100 : null,
              votes: Number(bi.newRatingCount || 0) || null,
              intro: String(bi.intro || "").slice(0, 160),
              pic: String(bi.cover || "")
            };
          }).filter(Boolean);
          resolve(items);
        } catch (e) { resolve([]); }
      });
    });
    req.on("error", () => resolve([]));
    req.setTimeout(8000, () => { req.destroy(); resolve([]); });
  });
}

/* ---- 封面兜底（#232）：豆瓣/微信读书都拿不到图时，按 ISBN → 书名去
   OpenLibrary / Google Books 查一张真实封面，只回 URL、不代下图片字节。
   两个站都在境外，客户端直连会超时，所以放云函数出口（同 wereadSearch）。 */
function httpGetJson(url, timeout) {
  return new Promise((resolve) => {
    const req = https.get(url, {
      headers: {
        "User-Agent": "ReadTrace/2.34",
        "Accept": "application/json"
      }
    }, (res) => {
      let data = "";
      res.on("data", (c) => data += c);
      res.on("end", () => { try { resolve(JSON.parse(data)); } catch (e) { resolve(null); } });
    });
    req.on("error", () => resolve(null));
    req.setTimeout(timeout || 8000, () => { req.destroy(); resolve(null); });
  });
}
function httpHeadOk(url, timeout) {
  return new Promise((resolve) => {
    const req = https.request(url, {
      method: "HEAD",
      headers: { "User-Agent": "ReadTrace/2.34" }
    }, (res) => {
      const ct = String(res.headers["content-type"] || "");
      resolve(res.statusCode >= 200 && res.statusCode < 300 && !/text\/html/i.test(ct));
      res.resume();
    });
    req.on("error", () => resolve(false));
    req.setTimeout(timeout || 6000, () => { req.destroy(); resolve(false); });
  });
}
function pickGoogleCover(obj) {
  const items = (obj && obj.items) || [];
  for (let i = 0; i < items.length; i++) {
    const l = items[i] && items[i].volumeInfo && items[i].volumeInfo.imageLinks;
    if (l && (l.thumbnail || l.smallThumbnail))
      return String(l.thumbnail || l.smallThumbnail).replace(/^http:/, "https:");
  }
  return "";
}
async function cloudCoverImg(event) {
  const isbn = String((event && event.isbn) || "").replace(/[^0-9Xx]/g, "").slice(0, 13);
  const title = String((event && event.title) || "").trim().slice(0, 80);
  /* 三条线并行、4 秒短超时：OL/Google 从云函数出口经常连不上，串行等待会
     把一次补封面拖到十几秒。谁先拿到用谁，全空就老实回空。 */
  const tasks = [];
  if (isbn) {
    const ol = "https://covers.openlibrary.org/b/isbn/" + isbn + "-L.jpg?default=false";
    tasks.push(httpHeadOk(ol, 4000).then(function (okd) { return okd ? ol : ""; }));
    tasks.push(httpGetJson("https://www.googleapis.com/books/v1/volumes?q=isbn:" + isbn, 4000)
      .then(function (j) { return pickGoogleCover(j); }));
  }
  if (title) {
    tasks.push(httpGetJson(
      "https://www.googleapis.com/books/v1/volumes?q=intitle:" + encodeURIComponent(title) + "&maxResults=5", 4000)
      .then(function (j) { return pickGoogleCover(j); }));
  }
  if (!tasks.length) return ok({ cover: "" });
  try {
    const res = await Promise.all(tasks);
    for (let i = 0; i < res.length; i++) if (res[i]) return ok({ cover: res[i] });
  } catch (e) { /* 全失败走空 */ }
  return ok({ cover: "" });
}

/* 封面字节代理：只允许豆瓣/微信读书图片域名，避免变成开放 SSRF。
   网页版直连豆瓣图偶发 403/空响应，由云函数取回真实图片字节再转 dataURL。 */
function cloudCoverData(rawUrl) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(String(rawUrl || "")); } catch (e) { resolve(""); return; }
    const host = String(u.hostname || "").toLowerCase();
    if (u.protocol !== "https:" ||
        !/(^|\.)(doubanio\.com|weread\.qq\.com|qpic\.cn|image\.myqcloud\.com)$/.test(host)) {
      resolve(""); return;
    }
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const req = https.get(u, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Linux; Android 13; Pixel 6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36",
        "Accept": "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
        "Referer": /(^|\.)doubanio\.com$/.test(host) ? "https://book.douban.com/" : "https://weread.qq.com/"
      }
    }, (res) => {
      const type = String(res.headers["content-type"] || "").split(";")[0].toLowerCase();
      if (res.statusCode < 200 || res.statusCode >= 300 || !/^image\//.test(type)) {
        res.resume(); finish(""); return;
      }
      const chunks = [];
      let size = 0;
      res.on("data", (c) => {
        size += c.length;
        if (size > 4 * 1024 * 1024) { req.destroy(); finish(""); return; }
        chunks.push(c);
      });
      res.on("end", () => {
        if (done) return;
        try {
          const b64 = Buffer.concat(chunks).toString("base64");
          finish(b64 ? "data:" + type + ";base64," + b64 : "");
        } catch (e) { finish(""); }
      });
    });
    req.on("error", () => finish(""));
    req.setTimeout(8000, () => { req.destroy(); finish(""); });
  });
}

/* 批量封面代理（2026-12-13）：候选列表一屏有好几张封面，逐张打一次云函数
   又慢又费调用 —— 一次最多取 8 张，并行抓、按入参顺序回 dataURL。
   URL 白名单同 cloudCoverData（只认豆瓣 / 微信读书图床）。 */
async function coverProxyMany(event) {
  const urls = (Array.isArray(event && event.urls) ? event.urls : [])
    .map((u) => String(u || ""))
    .filter((u) => /^https:\/\//i.test(u))
    .slice(0, 8);
  if (!urls.length) return ok({ dataUrls: [] });
  const dataUrls = await Promise.all(urls.map((u) => cloudCoverData(u)));
  return ok({ dataUrls: dataUrls });
}

/* ------------------------------------------------------------------ 账号 */

async function register(event) {
  const email = normEmail(event.email);
  const password = String(event.password || "");
  const code = String(event.inviteCode || "").trim().toUpperCase();

  if (!isEmail(email)) return fail("bad_email", "邮箱格式不正确");
  if (password.length < 6) return fail("weak_pwd", "密码至少 6 位");
  if (!code) return fail("need_invite", "需要邀请码");

  const inv = await db.collection(C.invites).where({ code: code }).limit(1).get();
  const iv = inv.data && inv.data[0];
  if (!iv) return fail("bad_invite", "邀请码无效");
  /* reusable = 通用码：同一串可反复用、不被占用（管理员自己在库里放一条 reusable:true）。
     不带这个标记的是普通码，仍然「一码一人」，用过即废。 */
  if (iv.usedBy && !iv.reusable) return fail("invite_used", "邀请码已被使用");
  if (iv.expireAt && new Date(iv.expireAt).getTime() < Date.now()) {
    return fail("invite_expired", "邀请码已过期");
  }

  const dup = await db.collection(C.users).where({ email: email }).limit(1).get();
  if (dup.data && dup.data.length) return fail("email_taken", "该邮箱已注册");

  const uid = uid32();
  const now = new Date();
  const p = makePwd(password);
  const recoveryCode = newRecoveryCode();
  const rp = makePwd(recoveryCode);

  /* 注意：doc(id).set() 里**不能**再带 _id —— SDK 会报「不能更新_id的值」 */
  await db.collection(C.users).doc(uid).set({
    email: email,
    pwdSalt: p.salt,
    pwdHash: p.hash,
    rcSalt: rp.salt,
    rcHash: rp.hash,
    nickname: email.split("@")[0].slice(0, 20),
    createdAt: now,
    updatedAt: now
  });
  /* 普通码标记占用；通用码只累加计数，不能写 usedBy，否则第二次就被自己挡住。
     普通码用**条件更新**（where usedBy 为空才写）：原先的先读后写有竞态 ——
     两路并发注册同一码都能读到 usedBy 为空，一码进两人（v1.94 收紧）。 */
  if (iv.reusable) {
    await db.collection(C.invites).doc(iv._id).update({
      useCount: (Number(iv.useCount) || 0) + 1, lastUsedBy: uid, lastUsedAt: now
    });
  } else {
    const took = await db.collection(C.invites)
      .where({ code: code, usedBy: null }).update({ usedBy: uid, usedAt: now })
      .catch(() => null);
    const n = took && (took.updated || took.updatedCount);
    if (n === 0) {
      /* 条件更新没写到 = 就在这一瞬被别人占了；刚建的用户文档撤掉（尽力而为） */
      await db.collection(C.users).doc(uid).remove().catch(() => {});
      return fail("invite_used", "邀请码已被使用");
    }
  }

  const out = {
    uid: uid,
    email: email,
    nickname: email.split("@")[0].slice(0, 20),
    token: signToken(uid),
    recoveryCode: recoveryCode
  };
  /* remember：客户端「本机免密登录」开着才会有这一枚（见 issueDevice） */
  if (event.remember) {
    out.deviceToken = await issueDevice({ _id: uid, devices: [] });
  }
  return ok(out);
}

async function login(event) {
  const email = normEmail(event.email);
  /* 登录限流（v1.94）：失败按邮箱计数，超了先拒 —— 别给爆破密码的人无限机会 */
  const rk = "L:" + email;
  if (rateHit(rk) >= RATE_MAX) return fail("too_many", "尝试太频繁了，请 10 分钟后再试");
  const r = await db.collection(C.users).where({ email: email }).limit(1).get();
  const u = r.data && r.data[0];
  /* 不区分「邮箱未注册」与「密码错误」，避免枚举账号 */
  if (!u) { rateFail(rk); return fail("bad_credential", "邮箱或密码不正确"); }
  if (!checkPwd(event.password, u.pwdSalt, u.pwdHash)) {
    rateFail(rk);
    return fail("bad_credential", "邮箱或密码不正确");
  }
  rateClear(rk);
  const out = Object.assign({ token: signToken(u._id) }, publicUser(u));
  if (event.remember) out.deviceToken = await issueDevice(u);
  return ok(out);
}

/* 本机免密：拿设备凭据换一枚新会话。不需要密码、不需要恢复码 —— 这正是它的用处：
   退出登录 / 会话过期之后，同一台设备点一下就回来。凭据无效（撤销 / 换代 / 过期）
   一律拒，客户端据此退回密码登录。 */
async function deviceLogin(event) {
  const raw = String(event.deviceToken || "");
  const t = verifyToken(raw);
  if (!t || !t.d) return fail("bad_device", "本机免密已失效，请用密码登录");
  const r = await db.collection(C.users).doc(t.u).get().catch(() => null);
  const u = r && r.data && r.data[0];
  const list = (u && u.devices) || [];
  const hit = list.filter(d => d && d.id === t.d)[0];
  if (!u || !hit) return fail("bad_device", "本机免密已失效，请用密码登录");
  /* 换代之前的那一枚（客户端没把新凭据存住时会再拿出来用）就是失效而已 —— **不删记录**。
     单设备单凭据的模型里，"旧凭据又出现"和"凭据被盗"根本区分不开，而误判的代价是把
     用户自己锁在门外（只能回去输密码）。真被盗用时的出口是设置里那个开关（撤销）。
     ⚠️ 这条是 #171 线上自检逮到的：原先把旧凭据当泄露、顺手删了这台设备的记录，
        结果手上那枚**新的**也跟着失效（deviceLogin 随后的合法调用被拒）。 */
  if (hit.th !== hashToken(raw)) {
    return fail("bad_device", "本机免密已失效，请用密码登录");
  }
  const token = signToken(u._id, DEVICE_DAYS, { d: t.d });   /* 用一次换一枚 */
  await db.collection(C.users).doc(u._id).update({
    devices: [{ id: t.d, th: hashToken(token), at: hit.at }]
      .concat(list.filter(d => d && d.id !== t.d)).slice(0, DEVICE_MAX)
  });
  return ok(Object.assign({ token: signToken(u._id), deviceToken: token }, publicUser(u)));
}

/* 设置里「本机免密登录」开关：
   · 开 → 现在这台机器补发一枚凭据（会话还在，正大光明）；
   · 关 → 撤掉手上这一枚。撤销**只认凭据本身、不要会话** —— 会话可能正好过期了，
          那一刻也应当允许把免密关掉。 */
async function revokeDevice(event) {
  const raw = String(event.deviceToken || "");
  const t = verifyToken(raw);
  if (!t || !t.d) return ok({ revoked: 0 });
  const r = await db.collection(C.users).doc(t.u).get().catch(() => null);
  const u = r && r.data && r.data[0];
  if (!u) return ok({ revoked: 0 });
  const list = (u.devices || []).filter(d => d && d.id !== t.d);
  await db.collection(C.users).doc(u._id).update({ devices: list });
  return ok({ revoked: 1 });
}

async function resetPwd(event) {
  const email = normEmail(event.email);
  const rc = String(event.recoveryCode || "").trim().toUpperCase();
  const np = String(event.newPassword || "");
  if (np.length < 6) return fail("weak_pwd", "新密码至少 6 位");
  /* 恢复码同样值得护着：它就是「绕过密码的钥匙」（v1.94 补限流） */
  const rk = "R:" + email;
  if (rateHit(rk) >= RATE_MAX) return fail("too_many", "尝试太频繁了，请 10 分钟后再试");

  const r = await db.collection(C.users).where({ email: email }).limit(1).get();
  const u = r.data && r.data[0];
  if (!u || !u.rcSalt || !u.rcHash) { rateFail(rk); return fail("bad_recovery", "邮箱或恢复码不正确"); }
  if (!checkPwd(rc, u.rcSalt, u.rcHash)) { rateFail(rk); return fail("bad_recovery", "邮箱或恢复码不正确"); }
  rateClear(rk);

  /* 恢复码一次性：用后即换，旧的立刻作废 */
  const p = makePwd(np);
  const nextRc = newRecoveryCode();
  const rp = makePwd(nextRc);
  await db.collection(C.users).doc(u._id).update({
    pwdSalt: p.salt, pwdHash: p.hash,
    rcSalt: rp.salt, rcHash: rp.hash,
    updatedAt: new Date()
  });
  const out = Object.assign({ token: signToken(u._id), recoveryCode: nextRc }, publicUser(u));
  if (event.remember) out.deviceToken = await issueDevice(u);
  return ok(out);
}

/* 重签恢复码（#171）：恢复码原先只在注册那一刻露一次，之后设置页看不到 —— 丢了就锁死
   （合规页「关于密码」自己写着"无法找回"）。这里拿当前密码换一枚新的，旧的立刻作废。 */
async function rotateRc(event, u) {
  if (!checkPwd(event.password, u.pwdSalt, u.pwdHash)) return fail("bad_pwd", "密码不正确");
  const rc = newRecoveryCode();
  const rp = makePwd(rc);
  await db.collection(C.users).doc(u._id).update({
    rcSalt: rp.salt, rcHash: rp.hash, updatedAt: new Date()
  });
  return ok({ recoveryCode: rc });
}

/* 设置里把「本机免密登录」重新打开：会话在手，补发一枚凭据即可 */
async function makeDevice(u) {
  return ok({ deviceToken: await issueDevice(u) });
}

async function changePwd(event, u) {
  const np = String(event.newPassword || "");
  if (np.length < 6) return fail("weak_pwd", "新密码至少 6 位");
  if (!checkPwd(event.oldPassword, u.pwdSalt, u.pwdHash)) {
    return fail("bad_pwd", "原密码不正确");
  }
  const p = makePwd(np);
  await db.collection(C.users).doc(u._id).update({
    pwdSalt: p.salt, pwdHash: p.hash, updatedAt: new Date()
  });
  return ok({});
}

async function deleteAccount(u) {
  let removed = 0;
  const cols = [C.notes, C.letters, C.books, C.booklists];
  for (let i = 0; i < cols.length; i++) {
    for (;;) {
      /* 分批删，避免一次删太多超时 */
      const r = await db.collection(cols[i]).where({ _uid: u._id }).limit(100).get();
      const rows = r.data || [];
      if (!rows.length) break;
      for (let k = 0; k < rows.length; k++) {
        await db.collection(cols[i]).doc(rows[k]._id).remove();
        removed++;
      }
      if (rows.length < 100) break;
    }
  }
  await db.collection(C.prefs).doc(u._id).remove().catch(() => {});
  await db.collection(C.users).doc(u._id).remove().catch(() => {});
  return ok({ removed: removed });
}

/* ------------------------------------------------------------------ 同步 */

/* 落库前统一补齐/清洗字段，防止客户端塞入控制字段。
   注意日期字段叫 **ts** 而不是 date：客户端一直把"算哪一天"存在 ts 里
   （绝对写法字符串如 "2026.09.14"），时间线的 noteDate() 只认它。
   曾经按 date 落库，结果日期全空、拉回来全被兜底成"今天"。 */
function cleanDoc(raw, uid, kind) {
  const id = String((raw && raw.id) || "").trim();
  if (!id) return null;
  const d = {
    _id: id,
    _uid: uid,
    updatedAt: raw.updatedAt ? new Date(raw.updatedAt) : new Date(),
    deletedAt: raw.deletedAt ? new Date(raw.deletedAt) : null,
    kind: kind
  };
  if (kind === "note") {
    d.ts = String(raw.ts || "");
    d.text = String(raw.text || "");
    if (raw.bookId) d.bookId = String(raw.bookId);
    if (raw.seed) d.seed = true;
  } else if (kind === "book") {
    /* 书目（#57 起由用户自己上传）。cover 是压缩后的 dataURL，**原样透传**
       （不截断 —— 截了图就废了）；其余字段都截一个上限，防止客户端塞脏。
       set() 是整文档替换：这次没带 cover 就等于把封面删掉，正是「移除封面」的语义。
       阅迹是读书记录、不再有阅读线：页面 pages / 进度 progress / 类别 cat /
       正文 body 四个字段已从客户端整体摘掉，云函数也不再收。 */
    d.title = String(raw.title || "").slice(0, 120);
    d.author = String(raw.author || "").slice(0, 80);
    /* 译者（译作才有，缺省不落库 —— 与 shelf/dbScore 同一条口径）。 */
    if (raw.translator) d.translator = String(raw.translator).slice(0, 60);
    d.publisher = String(raw.publisher || "").slice(0, 60);
    d.year = String(raw.year || "").replace(/[^\d]/g, "").slice(0, 4);
    d.status = String(raw.status || "reading").slice(0, 16);
    d.rate = Math.max(0, Math.min(5, Math.round(Number(raw.rate) || 0)));
    /* 摆在第几层（#167）：1..5 = 用户钉住的层；缺省/0 = 自动（按书架空隙排）。
       **没钉就不写字段** —— 与客户端「老书一律自动」的口径一致，也省文档体积。 */
    if (raw.shelf) d.shelf = Math.max(1, Math.min(5, Math.round(Number(raw.shelf) || 0)));
    d.c1 = String(raw.c1 || "").slice(0, 16);
    d.c2 = String(raw.c2 || "").slice(0, 16);
    if (raw.cover) d.cover = String(raw.cover);
    /* 豆瓣（#229）：评分/人数/条目 id 随书上行。**没抓到就不写字段** ——
       与 shelf 同一条「缺省不落库」的口径，省文档体积。 */
    if (raw.dbScore) d.dbScore = Math.max(0, Math.min(10, Math.round(Number(raw.dbScore) * 10) / 10));
    if (raw.dbVotes) d.dbVotes = Math.max(0, Math.min(99999999, Math.round(Number(raw.dbVotes) || 0)));
    if (raw.dbId) d.dbId = String(raw.dbId).replace(/\D/g, "").slice(0, 12);
    /* 微信读书评分单独存，不能冒充豆瓣分（#232）。 */
    if (raw.wrScore) d.wrScore = Math.max(0, Math.min(10, Math.round(Number(raw.wrScore) * 10) / 10));
    if (raw.wrVotes) d.wrVotes = Math.max(0, Math.min(99999999, Math.round(Number(raw.wrVotes) || 0)));
    if (raw.wrId) d.wrId = String(raw.wrId).replace(/\D/g, "").slice(0, 20);
    if (raw.isbn) d.isbn = String(raw.isbn).replace(/[^0-9Xx]/g, "").slice(0, 13);
  } else if (kind === "list") {
    /* 书单（#57 起由用户自建）。装的是**书的 rid 数组**（rids），不是书的副本 ——
       书有它自己的文档，书单只做引用，改一次名字或挪一本书不必顺带上行封面。
       rids 逐条截到 64 字符（uuid 形态）并去重，上限 500 条，防止客户端塞爆文档。 */
    d.name = String(raw.name || "").slice(0, 24);
    d.desc = String(raw.desc || "").slice(0, 60);
    d.ts = String(raw.ts || "").slice(0, 32);
    const seen = {};
    d.rids = [];
    const src = Array.isArray(raw.rids) ? raw.rids : [];
    for (let i = 0; i < src.length && d.rids.length < 500; i++) {
      const r = String(src[i] || "").slice(0, 64);
      if (r && !seen[r]) { seen[r] = 1; d.rids.push(r); }
    }
  }
  return d;
}

async function pullAll(u, since) {
  const uid = u._id;
  const out = { notes: [], books: [], booklists: [], prefs: null, serverTime: Date.now() };
  /* 资料随每一轮 pull 顺带回去（#122）：caller() 已经读过用户文档，这里零额外开销；
     另一台设备改了签名/头像，本机最多等一轮同步就能看到。 */
  out.profile = profileOf(u);
  const sinceDate = since ? new Date(Number(since)) : null;
  const cols = [["notes", C.notes], ["books", C.books],
                ["booklists", C.booklists]];

  for (let c = 0; c < cols.length; c++) {
    const key = cols[c][0];
    const col = cols[c][1];
    let skip = 0;
    for (;;) {
      const where = sinceDate
        ? { _uid: uid, updatedAt: _.gt(sinceDate) }
        : { _uid: uid };
      const r = await db.collection(col).where(where)
        .orderBy("updatedAt", "asc").skip(skip).limit(PAGE).get();
      const rows = r.data || [];
      out[key] = out[key].concat(rows);
      if (rows.length < PAGE) break;
      skip += PAGE;
    }
  }

  const pr = await db.collection(C.prefs).doc(uid).get().catch(() => null);
  const p = pr && pr.data && pr.data[0];
  if (p) out.prefs = p;
  return ok(out);
}

async function pushAll(uid, event) {
  const now = Date.now();
  let written = 0;

  const jobs = [
    ["notes", C.notes, "note"],
    ["books", C.books, "book"],
    ["booklists", C.booklists, "list"]
  ];
  for (let j = 0; j < jobs.length; j++) {
    const list = Array.isArray(event[jobs[j][0]]) ? event[jobs[j][0]] : [];
    for (let i = 0; i < list.length; i++) {
      const d = cleanDoc(list[i], uid, jobs[j][2]);
      if (!d) continue;
      /* LWW：远端更新则跳过本地这次写入 */
      const cur = await db.collection(jobs[j][1]).doc(d._id).get().catch(() => null);
      const c = cur && cur.data && cur.data[0];
      /* 归属校验（v1.94）：文档已存在但不是这个用户的，绝不覆盖 ——
         id 虽是 uuid 派生、撞车概率趋近于零，但客户端给什么 id 就写什么文档，
         这道闸该在服务端（也挡住手搓请求乱写别人的 _id）。 */
      if (c && c._uid && c._uid !== uid) {
        console.warn("[rt-api] push 越权写入被拒:", jobs[j][0], d._id);
        continue;
      }
      if (c && c.updatedAt && new Date(c.updatedAt).getTime() > d.updatedAt.getTime()) continue;
      const body = Object.assign({}, d);
      delete body._id;
      await db.collection(jobs[j][1]).doc(d._id).set(body);
      written++;
    }
  }

  if (event.prefs && typeof event.prefs === "object") {
    const cur = await db.collection(C.prefs).doc(uid).get().catch(() => null);
    const c = cur && cur.data && cur.data[0];
    if (!c || !c.updatedAt ||
        new Date(c.updatedAt).getTime() <= new Date(event.prefs.updatedAt || now).getTime()) {
      /* prefs 白名单清洗（v1.94）：原先 Object.assign 整包落库 —— 客户端塞什么
         字段就存什么字段，文档可以被撑大。白名单之外一律不收。 */
      const pd = {};
      const src = event.prefs;
      if (typeof src.theme === "string") pd.theme = src.theme.slice(0, 16);
      if (typeof src.sound === "boolean") pd.sound = src.sound;
      if (typeof src.haptic === "boolean") pd.haptic = src.haptic;
      if (src.miss && typeof src.miss === "object" &&
          JSON.stringify(src.miss).length <= 20000) pd.miss = src.miss;
      if (typeof src.hero === "string" && src.hero.length <= 2000000) pd.hero = src.hero;
      if (Number.isFinite(Number(src.listSeq))) pd.listSeq = Math.max(0, Math.round(Number(src.listSeq)));
      pd._uid = uid;
      pd.updatedAt = new Date(event.prefs.updatedAt || now);
      await db.collection(C.prefs).doc(uid).set(pd);
      written++;
    }
  }

  return ok({ written: written, serverTime: Date.now() });
}

/* -------------------------------------------------------------- 邀请码 */

async function genInvites(event) {
  if (!ADMIN_KEY || !safeEqual(event.key, ADMIN_KEY)) return fail("forbidden", "无权限");
  const count = Math.max(1, Math.min(50, Number(event.count) || 5));
  const days = Math.max(1, Math.min(365, Number(event.days) || 30));
  const expireAt = new Date(Date.now() + days * 86400000);
  const codes = [];
  for (let i = 0; i < count; i++) {
    const code = newInviteCode();
    await db.collection(C.invites).add({
      code: code, usedBy: null, usedAt: null,
      expireAt: expireAt, createdAt: new Date()
    });
    codes.push(code);
  }
  return ok({ codes: codes, expireAt: expireAt.toISOString() });
}

/* ---------------------------------------------------------------- 反馈（#193） */

const FB = {
  text: 2000,          /* 正文上限（客户端 1000，这里留一倍余量） */
  pics: 3,             /* 最多 3 张图 */
  one: 700000,         /* 单张 dataURL 字符数上限（≈525 KB 的图） */
  total: 1500000,      /* 三张合计上限 —— 别去顶网关的请求体限制 */
  per10min: 5          /* 同一个邮箱 10 分钟内最多几条（防脚本刷爆开发者邮箱） */
};

/* 时间是给开发者看的，一律写清时区（云函数跑在 UTC，直接 toISOString 会差 8 小时） */
function bjTime(d) {
  return new Date(d.getTime() + 8 * 3600000).toISOString()
    .replace("T", " ").slice(0, 19) + " (+08:00)";
}
function short(s, n) {
  s = String(s || "").replace(/\s+/g, " ").trim();
  return s.length > n ? s.slice(0, n) + "…" : s;
}

/* 信的内容：开发者第一眼要看到「谁、什么时候、什么版本、说了什么」。 */
function fbMailText(o, doc) {
  const line = "─────────────────────────────";
  const who = doc.uid ? (doc.account || doc.uid) : "未登录";
  return [
    "收到一条新反馈（阅迹 ReadTrace）",
    "",
    "时间：" + bjTime(doc.at),
    "版本：" + (doc.ver || "未知") + "（" + (doc.platform || "未知端") + "）",
    "账号：" + who,
    "联系邮箱：" + doc.mail + "（回这封信就能回到他手上）",
    "附图：" + (doc.imgCount || 0) + " 张" + (doc.imgCount ? "（见附件）" : ""),
    "",
    line,
    "反馈内容：",
    "",
    doc.text,
    line
  ].join("\n");
}

async function feedbackAction(event) {
  const text = String(event.text == null ? "" : event.text).trim();
  const m = normEmail(event.mail);
  const raw = Array.isArray(event.images) ? event.images.slice(0, FB.pics + 3) : [];

  if (text.length < 5) return fail("fb_short", "反馈内容太短了，多写两句吧");
  if (text.length > FB.text) return fail("fb_long", "反馈太长了，请精简到 " + FB.text + " 字以内");
  if (!isEmail(m)) return fail("fb_mail", "请填一个能收到回复的邮箱");

  const imgs = [];
  let chars = 0;
  for (let i = 0; i < raw.length; i++) {
    const mm = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(raw[i] || ""));
    if (!mm) return fail("fb_image", "有张图读不出来，重新选一次试试");
    if (imgs.length >= FB.pics) return fail("fb_many", "最多只能传 " + FB.pics + " 张图");
    const sub = mm[1] === "jpg" ? "jpeg" : mm[1];
    chars += mm[2].length;
    if (mm[2].length > FB.one) return fail("fb_image_big", "有张图太大了，换一张小一点的");
    if (chars > FB.total) return fail("fb_images_big", "图片加起来太大了，少传一张");
    imgs.push({ mime: "image/" + sub, ext: sub === "png" ? "png" : (sub === "webp" ? "webp" : "jpg"),
                data: mm[2] });
  }

  /* 同一个邮箱一段时间内只收几条：撞上就婉拒，别让脚本把开发者邮箱刷爆 */
  try {
    const r = await db.collection(C.feedback)
      .where({ mail: m, at: _.gt(new Date(Date.now() - 600000)) }).count();
    if ((r && r.total) >= FB.per10min) {
      return fail("fb_flood", "刚收到你的反馈了，稍等一会儿再提新的吧");
    }
    /* 全局软上限（v1.94）：邮箱限流按客户端自报的邮箱计数，换邮箱就能绕 ——
       再给整个集合加一道总闸（10 分钟 30 条），拦住换着邮箱灌的脚本。 */
    const g = await db.collection(C.feedback)
      .where({ at: _.gt(new Date(Date.now() - 600000)) }).count();
    if ((g && g.total) >= 30) {
      return fail("fb_flood", "反馈通道有点忙，过一会儿再来吧");
    }
  } catch (e) { console.warn("[rt-api] feedback 频次检查跳过：", e && e.message); }

  const u = await caller(event).catch(() => null);
  const doc = {
    uid: u ? u._id : "",
    account: u ? u.email : "",
    mail: m,
    text: text,
    ver: String(event.ver || "").slice(0, 40),
    platform: String(event.platform || "").slice(0, 40),
    imgCount: imgs.length,
    /* 存**完整 data URL**（不是裸 base64）：自描述 —— check_feedback.py 直接落盘、
       控制台里一眼看得出是 png 还是 jpg，不用再猜。（发信那一路仍用裸 base64，
       那是 MIME 附件本身要的形态。） */
    imgData: imgs.map(x => "data:" + x.mime + ";base64," + x.data),
    at: new Date(),
    mailed: false,
    mailErr: "",
    mailVia: ""
  };

  /* 先落库：授权码还没配 / 发信正巧失败时，这条反馈也不会丢（开发者能在控制台与
     `feedbacks` 里看到）。落库失败也不拦人，照样试着发信。 */
  let id = "";
  let storeErr = "";
  try {
    const r = await db.collection(C.feedback).add(Object.assign({}, doc));
    id = (r && (r.id || r._id)) || "";
  } catch (e) {
    storeErr = String((e && e.message) || e);
    /* ⚠️ 云开发的集合默认要人去控制台手建 —— `rt_feedback` 是 #193 新加的，
       上线后**第一条真反馈就是拿它当试金石**（实测报 `Db or Table not exist:
       rt_feedback`）。这里让首条反馈自己把表建出来，省掉一步人工操作、也免掉
       「上线了但没人知道要先建表」这种坑。建完再写一次，仍失败就认命记日志。 */
    if (/not exist|ResourceNotFound/i.test(storeErr)) {
      try {
        if (typeof db.createCollection === "function") await db.createCollection(C.feedback);
        const r2 = await db.collection(C.feedback).add(Object.assign({}, doc));
        id = (r2 && (r2.id || r2._id)) || "";
        if (id) storeErr = "";
      } catch (e2) {
        storeErr = String((e2 && e2.message) || e2);
      }
    }
    if (!id) console.error("[rt-api] feedback 落库失败：", storeErr);
  }

  let via = "";
  try {
    const res = await mail.send({
      subject: "【阅迹反馈】" + short(text, 24),
      fromName: "阅迹反馈",
      replyTo: m,
      text: fbMailText(null, doc),
      attachments: imgs.map((x, i) => ({ name: "fb-" + (i + 1) + "." + x.ext,
                                         mime: x.mime, data: x.data }))
    });
    via = (res && res.via) || "";
  } catch (e) {
    doc.mailErr = String((e && e.message) || e);
    console.warn("[rt-api] feedback 发信失败：", doc.mailErr,
                 "| smtp 已配置 =", mail.ready(), "| 已入库 =", !!id);
  }
  doc.mailed = !!via;
  doc.mailVia = via;

  if (id) {
    await db.collection(C.feedback).doc(id)
      .update({ mailed: doc.mailed, mailErr: doc.mailErr, mailVia: doc.mailVia })
      .catch(() => null);
  }

  if (!id && !doc.mailed) {
    /* 不回传 storeErr / mailErr 原话 —— 那是数据库与 SMTP 服务器的内部细节
       （v1.94 修复），细节已经在 console.error / console.warn 里留给日志。 */
    return fail("fb_failed", "反馈没送出去，稍后再试");
  }
  return ok({ id: id, mailed: doc.mailed });
}

/* 管理员看反馈：授权码没配的那几天，反馈只躺在库里 —— 用这个把最近的捞出来。
   （客户端不调它；check_feedback.py 是它的调用方。）
   带 id 时只回这一条，并且**把附图一起带回来**（列表里不带 —— 一条最多 1.5 MB 的 base64，
   20 条一起回会顶爆回包）。 */
async function feedbacksAction(event) {
  if (!ADMIN_KEY || !safeEqual(event.key, ADMIN_KEY)) return fail("forbidden", "无权限");
  const one = String(event.id || "");
  if (one) {
    const r = await db.collection(C.feedback).doc(one).get().catch(() => null);
    const d = r && r.data && r.data[0];
    if (!d) return fail("not_found", "没有这条反馈");
    return ok({ item: { id: d._id, at: d.at, mail: d.mail, account: d.account || "",
                        text: d.text, ver: d.ver, platform: d.platform,
                        imgCount: d.imgCount || 0, mailed: !!d.mailed,
                        mailErr: d.mailErr || "", mailVia: d.mailVia || "",
                        images: d.imgData || [] } });
  }
  const limit = Math.max(1, Math.min(50, Number(event.limit) || 20));
  const r = await db.collection(C.feedback).orderBy("at", "desc").limit(limit).get();
  const items = (r && r.data ? r.data : []).map(d => ({
    id: d._id, at: d.at, mail: d.mail, account: d.account || "", text: d.text,
    ver: d.ver, platform: d.platform, imgCount: d.imgCount || 0,
    mailed: !!d.mailed, mailErr: d.mailErr || "", mailVia: d.mailVia || ""
  }));
  return ok({ items: items });
}

/* ------------------------------------------------ AI 懂这本（DeepSeek）

   详情页点一下「让 AI 聊聊这本书」，对书名生成 简介 / 一句话点评 / 适合谁读 /
   三本相似书 / 类型标签。三条硬约束写在最前面：
     · 只有登录态可用（action 放在 token 区里）；
     · 点击才触发，不自动请求 —— 每一次调用都是真金白银的 token；
     · 服务端按 书名|作者 缓存（ai_books 集合），同一本书全世界只花一次钱。
   Key 双插槽（都不进代码、不进 git）：
     · 插槽一（正式）：云函数环境变量 DEEPSEEK_API_KEY —— 控制台里配上就生效；
     · 插槽二（调试）：数据库 rt_config 集合里 id 为 deepseek 的文档的 key 字段。
   两处都没有 → 返回 no_key，客户端显示「AI 服务还没配置好」。 */
const DS_API = "https://api.deepseek.com/chat/completions";
const DS_MODEL = "deepseek-chat";
const DS_TIMEOUT = 25000;   /* 大模型偶发慢：等满 25 秒再认输，别让点击者白等 */

const DS_SYSTEM = "你是读书栏目的编辑。根据用户给的书名与作者，只输出一个严格的 JSON 对象，" +
  "禁止输出 markdown 代码块或任何额外文字。格式：" +
  '{"intro":"80字以内的内容简介","comment":"30字以内的一句话点评","fit":"40字以内的适合谁读",' +
  '"similar":[{"title":"相似书名","author":"作者"},{"title":"相似书名","author":"作者"},{"title":"相似书名","author":"作者"}],' +
  '"tags":["题材或风格标签，最多5个，每个6字以内"]}。' +
  "similar 必须给 3 本真实存在且确实相关的书；全部用简体中文；不要任何注释或解释。";

async function aiKey() {
  /* 插槽一：环境变量优先 —— 正式环境就靠它，改 Key 不用动库 */
  const env = String(process.env.DEEPSEEK_API_KEY || "").trim();
  if (env) return env;
  /* 插槽二：库里 rt_config/deepseek.key —— 没配就当没有，别抛错 */
  try {
    const r = await db.collection(C.rtConfig).doc("deepseek").get();
    const d = r && r.data && r.data[0];
    const k = String((d && d.key) || "").trim();
    if (k) return k;
  } catch (e) { /* 集合/文档不存在 = 没配 */ }
  return "";
}

function dsChat(key, messages) {
  return new Promise((resolve) => {
    const body = JSON.stringify({
      model: DS_MODEL,
      messages: messages,
      temperature: 0.3,
      max_tokens: 600,
      stream: false
    });
    const req = https.request(DS_API, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + key,
        "Content-Length": Buffer.byteLength(body)
      }
    }, (res) => {
      let data = "";
      res.on("data", (c) => {
        data += c;
        if (data.length > 200000) { req.destroy(); resolve(""); }
      });
      res.on("end", () => {
        try {
          const obj = JSON.parse(data);
          const txt = obj && obj.choices && obj.choices[0] &&
                      obj.choices[0].message && obj.choices[0].message.content;
          resolve(typeof txt === "string" ? txt : "");
        } catch (e) { resolve(""); }
      });
    });
    req.on("error", () => resolve(""));
    req.setTimeout(DS_TIMEOUT, () => { req.destroy(); resolve(""); });
  });
}

/* 模型偶尔会包一层 ```json 围栏或前后缀闲话：剥围栏、取最外层大括号再解析。
   解不出 JSON 就返回 null —— 调用方把原文当简介兜底，总得给用户看点东西。 */
function dsParseJSON(text) {
  let t = String(text || "").trim();
  t = t.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  const i = t.indexOf("{");
  const j = t.lastIndexOf("}");
  if (i >= 0 && j > i) t = t.slice(i, j + 1);
  try { return JSON.parse(t); } catch (e) { return null; }
}

function cleanAiInfo(raw, fallbackText) {
  const str = (v, n) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n);
  const sim = (Array.isArray(raw && raw.similar) ? raw.similar : [])
    .map(s => ({ title: str(s && s.title, 120), author: str(s && s.author, 80) }))
    .filter(s => s.title).slice(0, 3);
  const tags = (Array.isArray(raw && raw.tags) ? raw.tags : [])
    .map(t => str(t, 12)).filter(Boolean).slice(0, 5);
  const info = {
    intro: str(raw && raw.intro, 300),
    comment: str(raw && raw.comment, 120),
    fit: str(raw && raw.fit, 120),
    similar: sim,
    tags: tags
  };
  /* JSON 解析失败时的兜底：把模型原话裁一段当简介，至少不空手而回 */
  if (!info.intro && !info.comment && !info.similar.length) {
    info.intro = String(fallbackText || "").replace(/\s+/g, " ").trim().slice(0, 200);
  }
  return info;
}

async function aiBookInfo(event) {
  const title = String(event.title || "").replace(/\s+/g, " ").trim().slice(0, 120);
  const author = String(event.author || "").replace(/\s+/g, " ").trim().slice(0, 80);
  if (!title) return fail("bad_title", "这本书还没有书名");
  const ck = crypto.createHash("sha256").update(title + "|" + author).digest("hex").slice(0, 32);

  /* 缓存命中直接回：集合没建过、单条读坏了，都当未命中继续走 */
  try {
    const r = await db.collection(C.aiBooks).doc(ck).get();
    const d = r && r.data && r.data[0];
    if (d && d.info && (d.info.intro || d.info.comment || (d.info.similar || []).length)) {
      return ok({ cached: true, info: d.info });
    }
  } catch (e) { /* 未命中继续 */ }

  const key = await aiKey();
  if (!key) return fail("no_key", "AI 服务还没配置好");

  const text = await dsChat(key, [
    { role: "system", content: DS_SYSTEM },
    { role: "user", content: "书名：" + title + (author ? "\n作者：" + author : "") }
  ]);
  if (!text) return fail("ai_failed", "AI 没能读完这本书，稍后再试");
  const info = cleanAiInfo(dsParseJSON(text), text);
  if (!info.intro && !info.comment && !info.similar.length) {
    return fail("ai_failed", "AI 没能读完这本书，稍后再试");
  }

  /* 结果入缓存。集合不存在就先建再写（首条反馈同款兜底）；写失败只记日志 ——
     结果已经拿到手，不能因为缓存写不进让这一次调用作废。 */
  const doc = { key: ck, title: title, author: author, info: info, at: new Date() };
  try {
    await db.collection(C.aiBooks).doc(ck).set(doc);
  } catch (e) {
    if (/not exist|ResourceNotFound/i.test(String((e && e.message) || e))) {
      try {
        if (typeof db.createCollection === "function") await db.createCollection(C.aiBooks);
        await db.collection(C.aiBooks).doc(ck).set(doc);
      } catch (e2) { console.warn("[rt-api] ai_books 缓存写入失败：", e2 && e2.message); }
    } else {
      console.warn("[rt-api] ai_books 缓存写入失败：", e && e.message);
    }
  }
  return ok({ cached: false, info: info });
}

/* ------------------------------------------------------------------ 入口 */

exports.main = async (event) => {
  event = event || {};
  const action = event.action;

  /* 密钥没配 = 全站鉴权是空谈（v1.94 起不再有硬编码兜底）。info 与 feedback
     不走 token，照常服务；其余一律拒绝 —— 拒绝服务好过悄悄退化成公开密钥。 */
  if (!SECRET && action !== "info" && action !== "feedback") {
    console.error("[rt-api] RT_TOKEN_SECRET 未配置 —— 已拒绝 action:", action);
    return fail("server_config", "服务端密钥未配置，请联系开发者");
  }

  try {
    if (action === "info") return await info();          /* 公开：不需要 token */
    if (action === "doubanSearch") {                      /* 公开：豆瓣版本搜索 */
      const items = await doubanSearch(event.q, event.fresh);
      return ok({ items, total: items.length });
    }
    if (action === "doubanBook") {                        /* 公开：豆瓣条目详情 */
      return ok(await doubanBook(event.id));
    }
    if (action === "doubanIsbn") {                        /* 公开：ISBN → 条目（网页版） */
      return ok(await doubanIsbn(event.isbn));
    }
    if (action === "wereadSearch") {                      /* 公开：微信读书代抓（#229） */
      const items = await wereadSearch(event.q);
      return ok({ items: items });
    }
    if (action === "cloudCoverImg") {                     /* 公开：封面兜底（#232） */
      return await cloudCoverImg(event);
    }
    if (action === "coverProxy") {                        /* 公开：受allowlist限制的封面字节代理 */
      return ok({ dataUrl: await cloudCoverData(event.url) });
    }
    if (action === "coverProxyMany") {                    /* 公开：候选封面批量代理（最多 8 张） */
      return await coverProxyMany(event);
    }
    if (action === "register") return await register(event);
    if (action === "login") return await login(event);
    if (action === "resetPwd") return await resetPwd(event);
    /* 本机免密（#171）：这两条**故意不要会话 token** —— 要的就是"会话没了也能进来"，
       以及"会话过期了也能把免密关掉"。它们要凭的是设备凭据本身。 */
    if (action === "deviceLogin") return await deviceLogin(event);
    if (action === "revokeDevice") return await revokeDevice(event);
    if (action === "genInvites") return await genInvites(event);
    /* 反馈（#193）**故意不要 token**：还没账号 / 登录已过期的人也要能吐槽。
       带了 token 就顺手记下 uid（内部自己试 caller，失败当匿名）。 */
    if (action === "feedback") return await feedbackAction(event);
    if (action === "feedbacks") return await feedbacksAction(event);

    /* 以下都需要有效 token */
    const u = await caller(event);
    if (!u) return fail("unauthorized", "登录状态已失效，请重新登录");
    const fresh = renewSession(event);   /* 会话剩余不足 30 天 → 顺手换一枚 */

    let out;
    if (action === "session") out = ok(publicUser(u));
    else if (action === "changePwd") out = await changePwd(event, u);
    else if (action === "rotateRc") out = await rotateRc(event, u);
    else if (action === "makeDevice") out = await makeDevice(u);
    else if (action === "deleteAccount") out = await deleteAccount(u);
    else if (action === "profile") out = await setProfile(event, u);
    else if (action === "pull") out = await pullAll(u, event.since);
    else if (action === "push") out = await pushAll(u._id, event);
    /* AI 懂这本：登录态才可用（成本原因不开放给未登录），见文件头部约束 */
    else if (action === "aiBookInfo") out = await aiBookInfo(event);
    else {
      return fail("unknown_action", "未知操作");
    }

    /* 续期只在回包上多带一枚 token，客户端 call() 自动换掉，调用方无感 */
    if (fresh && !out.token) out.token = fresh;
    return out;
  } catch (e) {
    console.error("[rt-api]", action, e && e.message, e && e.stack);
    /* 内部错误的原话不回给客户端 —— 云 SDK / 数据库的报错细节可能带出集合名、
       内网路径（v1.94 修复），细节留在上面的 console.error 里。 */
    return fail("internal", "服务异常，请稍后再试");
  }
};
