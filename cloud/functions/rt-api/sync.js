"use strict";

module.exports = function createSync({ db, command: _, collections: C, profileOf, ok }) {
  const PAGE = 100;          /* 云开发单次查询上限 100 条，必须分页 */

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

  return { pullAll, pushAll };
};
