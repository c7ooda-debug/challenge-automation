// أتمتة Challenge Academy على خطة Spark (بدون Cloud Functions)
// 1) تحويل طلب المتجر للبائع التالي عند التأخر أو عدم التوفر
// 2) حذف طلبات المتجر غير المسددة بعد 24 ساعة من الموافقة
// 3) إلغاء الحجوزات غير المسددة بعد المهلة المضبوطة في إعدادات الأكاديمية + تذكير عند نصف المهلة
// 4) نظام التقييد (المخالفات)  5) الدورة الشهرية: تثبيت / تجديد / تذكير سداد / إلغاء + إشعار تغيّر المرحلة
// 6) نظام البدلاء: بناء المرشحين، فتح الموعد بعد المهلة، تنفيذ القبول/الرفض، إبلاغ قائمة الانتظار
// 7) إشعار جدول المدرب اليومي الساعة 6 صباحًا (يُسجَّل لكل مدرب على حدة)
// 8) تذكير اللاعبين/أولياء الأمور بحصص اليوم: إشعار صباحي + تذكير قبل الحصة بساعتين
// 9) حذف حسابات الدخول نهائياً بعد حذف العضو من التطبيق   10) فحص الحسابات عند الطلب (حسابات بلا ملف / ملفات بلا حساب)
// 11) تذكير الأدمن باعتماد جداول المدربين لغد (من 6 م، ومتابعة 9 م)   12) فريق كل مدرب (coach_players) بعد أن صارت القواعد تحجب غير الأيام المعتمدة
//
// v86 — توفير قراءات Firestore حتى تكفي الحصة اليومية (50 ألف قراءة) حتى موعد تجددها (10 ص بتوقيت القاهرة):
//  • كاش لكل تشغيل: إعدادات الأكاديمية / server_state / قائمة الأدمن / قائمة المدربين تُقرأ مرة واحدة بدل عدة مرات.
//  • الحجوزات بانتظار السداد كانت تُقرأ كاملة مرتين كل تشغيل (أكبر مستهلك آخر الشهر). الآن تُقرأ مرة واحدة،
//    وفقط عند وجود تغيير (عدّاد count = قراءة واحدة) أو حلول موعد إلغاء/تذكير/مخالفة، ومع فحص كامل احتياطي كل ساعة.
//  • كنس مواعيد الشهر المتحرَّرة لا يعيد قراءة كل الحجوزات الملغاة إلا لو زاد عددها.
//  • إشعار المدرب الصباحي: بعد انتهائه لا تُقرأ قائمة المدربين كل 5 دقائق.
//  • تذكير الحصص: يفحص عند حلول موعد تذكير أو كل 20 دقيقة كحد أقصى (بدل كل 10 دقائق دائمًا).
//  • فريق المدرب: مرة يوميًا بعد تجدد الحصة (بدل مرتين).
//  • وضع الفحص (MODE=check) يستخدم count بدل قراءة كل الوثائق.

const admin = require("firebase-admin");
const FieldValue = admin.firestore.FieldValue;
const Timestamp = admin.firestore.Timestamp;

let serviceAccount;
try {
  serviceAccount = JSON.parse(process.env.FIREBASE_KEY);
} catch (e) {
  console.error("❌ السر FIREBASE_KEY غير موجود أو ليس JSON صالحًا. انسخ محتوى ملف الـ Service Account كاملًا.");
  process.exit(1);
}
admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
const db = admin.firestore();

// ===== الإعدادات (مطابقة لما في التطبيق) =====
const TZ = "Africa/Cairo";
const VENDOR_TIMEOUT_MIN = 180;          // مهلة رد البائع (دقائق عمل فعلية)
const DAY_START = 10, DAY_END = 22;      // ساعات العمل المحتسبة (10ص - 10م بتوقيت القاهرة)
const SHOP_PAY_WINDOW_MS = 24 * 3600 * 1000; // مهلة سداد المتجر
// ==============================================

// ===== v86: كاش لكل تشغيل — الوثيقة/الاستعلام المشترك يُقرأ مرة واحدة فقط في التشغيل =====
// يُمسح تلقائيًا عند فشل أي مهمة (withRetry) حتى تعيد المحاولة القراءة من جديد.
const _runCache = new Map();
function once(key, fn) {
  if (!_runCache.has(key)) {
    _runCache.set(key, Promise.resolve().then(fn).catch((e) => { _runCache.delete(key); throw e; }));
  }
  return _runCache.get(key);
}
const academyConfig = () => once("academy_config", async () => (await db.collection("system_settings").doc("academy_config").get()).data() || {});
const serverStateRef = () => db.collection("system_settings").doc("server_state");
const serverState = () => once("server_state", async () => (await serverStateRef().get()).data() || {});
const coachUsers = () => once("coach_users", () => db.collection("users").where("role", "==", "coach").get());
// عدّاد count: يُحسب قراءة واحدة لكل 1000 وثيقة مطابقة (بدل قراءة كل وثيقة)
async function countOf(q) { return (await q.count().get()).data().count; }

const pad = (n) => String(n).padStart(2, "0");
// تاريخ "حائط" بتوقيت القاهرة (للحسابات فقط)
const cairo = (d = new Date()) => new Date(d.toLocaleString("en-US", { timeZone: TZ }));

function activeMinutes(fromReal, toReal) {
  const from = cairo(fromReal), to = cairo(toReal);
  if (!(to > from)) return 0;
  let total = 0;
  let day = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  while (day <= to) {
    const ws = new Date(day.getFullYear(), day.getMonth(), day.getDate(), DAY_START);
    const we = new Date(day.getFullYear(), day.getMonth(), day.getDate(), DAY_END);
    const st = from > ws ? from : ws;
    const en = to < we ? to : we;
    if (en > st) total += Math.floor((en - st) / 60000);
    day = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1);
  }
  return total;
}

// ---------- الإشعارات (إشعار داخل التطبيق + Push عبر OneSignal) ----------
async function pushTo(target, n, nid) {
  const appId = process.env.ONESIGNAL_APP_ID, key = process.env.ONESIGNAL_REST_KEY;
  if (!appId || !key) return { skipped: true, ok: false, invalid: [] };
  const res = await fetch("https://api.onesignal.com/notifications?c=push", {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8", Authorization: `Key ${key}` },
    body: JSON.stringify({
      app_id: appId,
      target_channel: "push",
      ...target,
      headings: { en: n.titleEn || n.title, ar: n.title },
      contents: { en: n.bodyEn || n.body || " ", ar: n.body || " " },
      data: { nid: nid || "", type: n.type || "general", rid: n.relatedId || "", action: n.action || "" },
      android_sound: "crsa_alert",
      ios_sound: "crsa_alert.wav",
      priority: 10,
    }),
  });
  if (!res.ok) {
    console.log("OneSignal", res.status, (await res.text()).slice(0, 200));
    return { ok: false, invalid: [], error: "OneSignal " + res.status };
  }
  // OneSignal lists the recipients it could not reach (no subscribed device).
  let j = {};
  try { j = await res.json(); } catch (_) {}
  let invalid = [];
  try {
    const v = j && j.errors && j.errors.invalid_aliases && j.errors.invalid_aliases.external_id;
    if (Array.isArray(v)) invalid = v.map(String);
  } catch (_) {}
  return { ok: true, invalid, noneSent: !(j && j.id) };
}

// ---------- سجل الإشعارات: من وصله ومن لم يصله (يظهر للأدمن في التطبيق) ----------
function statusFor(uid, r) {
  if (!r || r.skipped || !r.ok) return "failed";
  if (r.noneSent || r.invalid.includes(uid)) return "nodevice";
  return "sent";
}

async function logPush(batchId, kind, n, result, error) {
  try {
    const ids = Object.keys(result);
    if (!ids.length) return;
    const counts = {};
    for (const st of Object.values(result)) counts[st] = (counts[st] || 0) + 1;
    await db.collection("push_log").doc(batchId).set({
      kind,
      origin: "auto",
      title: String(n.title || "").slice(0, 300),
      body: String(n.body || "").slice(0, 1000),
      ...(n.titleEn ? { titleEn: String(n.titleEn).slice(0, 300) } : {}),
      ...(n.bodyEn ? { bodyEn: String(n.bodyEn).slice(0, 1000) } : {}),
      type: n.type || "general",
      result,
      counts,
      total: ids.length,
      ...(error ? { error: String(error).slice(0, 300) } : {}),
      createdBy: "automation",
      createdAt: FieldValue.serverTimestamp(),
    });
  } catch (e) {
    console.log("push_log failed", e.message);
  }
}

// known: بيانات ملف المستخدم لو كانت مقروءة مسبقًا (توفّر قراءة)
async function notify(uid, n, known) {
  if (!uid) return;
  try {
    const u = known || (await db.collection("users").doc(uid).get()).data();
    if (u && u.notificationsMuted === true) {
      await logPush(db.collection("push_log").doc().id, "single", n, { [uid]: "muted" });
      return;
    }
    const ref = await db.collection("notifications").add({
      userId: uid,
      title: n.title,
      body: n.body,
      ...(n.titleEn ? { titleEn: n.titleEn } : {}),
      ...(n.bodyEn ? { bodyEn: n.bodyEn } : {}),
      type: n.type || "general",
      relatedId: n.relatedId || null,
      ...(n.action ? { action: n.action } : {}),
      viaRelay: true, // يمنع الإرسال المزدوج لو نُشرت Functions لاحقًا
      isRead: false,
      createdAt: FieldValue.serverTimestamp(),
    });
    let r;
    try {
      r = await pushTo({ include_aliases: { external_id: [uid] } }, n, ref.id);
    } catch (e) {
      await logPush(ref.id, "single", n, { [uid]: "failed" }, e.message);
      throw e;
    }
    await logPush(ref.id, "single", n, { [uid]: statusFor(uid, r) }, r && r.skipped ? "missing-onesignal-secrets" : r && r.error);
  } catch (e) {
    console.log("notify failed", String(uid).slice(0, 4) + "…", e.message);
  }
}

// v86: قائمة الأدمن تُقرأ مرة واحدة في التشغيل (كانت تُقرأ مع كل تنبيه للأدمن)
async function notifyAdmins(n) {
  const admins = await once("admins", async () =>
    (await db.collection("users").where("role", "in", ["admin", "technicalManager"]).get()).docs.map((d) => ({ id: d.id, data: d.data() })));
  for (const a of admins) await notify(a.id, n, a.data);
}

// ---------- 1) طابور البائعين ----------
async function advanceVendor(ref, reason, expectedAtMs) {
  const r = await db.runTransaction(async (tx) => {
    const o = (await tx.get(ref)).data();
    if (!o || o.fwdState !== "active") return null;
    const st = o.vendorStatus || "new";
    if (reason === "timeout") {
      if (st !== "new") return null;
      if ((o.fwdAssignedAt?.toMillis() || 0) !== expectedAtMs) return null; // تغيّر الإسناد
    }
    if (reason === "unavailable" && st !== "unavailable") return null;

    const queue = (o.fwdQueue || []).map(String);
    const idx = Number(o.fwdIndex || 0);
    const prev = queue[idx] || "";
    const log = [...(o.fwdLog || []), { vendorId: prev, reason, at: Timestamp.now() }];
    const next = idx + 1;

    if (next >= queue.length) {
      tx.update(ref, { fwdState: "needsAdmin", fwdLog: log, forwardedVendorIds: [], vendorStatus: FieldValue.delete() });
      return { o, prev, next: null };
    }
    tx.update(ref, {
      fwdIndex: next, fwdState: "active", fwdAssignedAt: FieldValue.serverTimestamp(),
      fwdLog: log, forwardedVendorIds: [queue[next]], vendorStatus: "new",
    });
    return { o, prev, next: queue[next] };
  });
  if (!r) return false;

  const buyer = r.o.buyerName || "";
  if (r.prev && reason === "timeout") {
    await notify(r.prev, {
      title: "حُوّل الطلب لبائع آخر", titleEn: "Order moved to another vendor",
      body: `تأخر الرد على طلب ${buyer} فتم تحويله وإلغاؤه من عندك.`,
      bodyEn: `No response in time for ${buyer}'s order; it was moved and removed from your list.`,
      type: "payment", relatedId: ref.id,
    });
  }
  if (r.next) {
    await notify(r.next, {
      title: "طلب جديد للتجهيز", titleEn: "New order to prepare",
      body: `${buyer} — يرجى الرد خلال 3 ساعات (من 10ص حتى 10م).`,
      bodyEn: `${buyer} — please respond within 3 hours (10am–10pm).`,
      type: "payment", relatedId: ref.id,
    });
  } else {
    await notifyAdmins({
      title: "الطلب بلا بائع متاح", titleEn: "Order has no available vendor",
      body: `لم يرد أي من البائعين المحددين أو لم يتوفر المنتج لديهم (${buyer}). حوّله لبائع آخر أو اعتذر.`,
      bodyEn: `No vendor responded or had the product (${buyer}). Forward it elsewhere or apologize.`,
      type: "payment", relatedId: ref.id,
    });
  }
  return true;
}

async function sweepVendorQueue() {
  const snap = await db.collection("shop_orders").where("fwdState", "==", "active").get();
  let n = 0;
  for (const doc of snap.docs) {
    const o = doc.data();
    const st = o.vendorStatus || "new";
    if (st === "unavailable") { if (await advanceVendor(doc.ref, "unavailable")) n++; continue; }
    if (st !== "new" || !o.fwdAssignedAt) continue;
    if (activeMinutes(o.fwdAssignedAt.toDate(), new Date()) >= VENDOR_TIMEOUT_MIN) {
      if (await advanceVendor(doc.ref, "timeout", o.fwdAssignedAt.toMillis())) n++;
    }
  }
  console.log("vendor queue advanced:", n);
}

// ---------- 2) طلبات المتجر غير المسددة ----------
async function deleteUnpaidShopOrders() {
  const snap = await db.collection("shop_orders").where("status", "==", "approvedAwaitingPayment").get();
  let n = 0;
  for (const doc of snap.docs) {
    const o = doc.data();
    const ts = o.approvedAt || o.createdAt;
    if (!ts || Date.now() - ts.toMillis() < SHOP_PAY_WINDOW_MS) continue;
    const ok = await db.runTransaction(async (tx) => {
      const cur = (await tx.get(doc.ref)).data();
      if (!cur || cur.status !== "approvedAwaitingPayment") return false;
      tx.delete(doc.ref);
      return true;
    });
    if (!ok) continue;
    n++;
    await notify(String(o.parentId || ""), {
      title: "أُلغي طلبك من المتجر",
      body: "تم حذف طلبك تلقائياً لعدم السداد خلال 24 ساعة من الموافقة. يمكنك تقديم طلب جديد في أي وقت.",
      type: "payment", relatedId: doc.id,
    });
  }
  console.log("unpaid shop orders deleted:", n);
}

// ---------- 3) الحجوزات غير المسددة ----------
function selectionsOf(b) {
  if (Array.isArray(b.selections) && b.selections.length) return b.selections;
  if (!b.date) return [];
  return [{ slotId: b.slotId }];
}

async function releaseSlot(slotId, bookingId) {
  if (!slotId) return;
  const ref = db.collection("available_slots").doc(slotId);
  await db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    if (!s.exists) return;
    const d = s.data();
    let players = Array.isArray(d.bookedPlayers) ? [...d.bookedPlayers] : [];
    let freed = 1;
    for (const p of players) {
      if (p.bookingId === bookingId && typeof p.seats === "number" && p.seats > 0) freed = p.seats;
    }
    players = players.filter((p) => p.bookingId !== bookingId);
    const left = Math.max((d.bookedCount || 0) - freed, 0);
    tx.update(ref, { bookedCount: left, bookedPlayers: players, isOpen: true, ...(left === 0 ? { holdPending: false } : {}) });
  });
}

// فهرس مواعيد المستقبل (bookingId -> معرّفات المواعيد). يُبنى مرة واحدة فقط في كل تشغيل وعند الحاجة،
// بدل مسح كل المواعيد لكل حجز ملغى (كان يستنزف حد القراءات اليومي على Spark).
let futureSlotsIndex = null;
async function slotsOfBooking(bookingId) {
  if (!futureSlotsIndex) {
    futureSlotsIndex = new Map();
    const n = cairo();
    const today = `${n.getFullYear()}-${pad(n.getMonth() + 1)}-${pad(n.getDate())}`;
    const snap = await db.collection("available_slots").where("date", ">=", today).get();
    for (const d of snap.docs) {
      for (const p of d.data().bookedPlayers || []) {
        if (!p.bookingId) continue;
        if (!futureSlotsIndex.has(p.bookingId)) futureSlotsIndex.set(p.bookingId, []);
        futureSlotsIndex.get(p.bookingId).push(d.id);
      }
    }
    console.log("future slots indexed:", snap.size);
  }
  return futureSlotsIndex.get(bookingId) || [];
}

// ---------- v80: مواعيد "تُحجز بقرار الإدارة بعد التثبيت" (slot_policies) ----------
// مفتاح الموعد الأسبوعي = الفرع_المدرب_اليوم_دقائق البداية (نفس slot_policy_service.dart في التطبيق، ويوم الأسبوع: الاثنين=1 .. الأحد=7)
function slotPolicyKey(branch, coachId, weekday, startTime) {
  const b = String(branch || "").trim() || "sixth";
  const c = String(coachId || "").trim() || "none";
  return `${b}_${c}_${weekday}_${minutesOf(startTime)}`;
}

// عند إلغاء حجز "ثبّت موعدك" لم يُثبَّت: كل موعد أسبوعي عليه "بقرار الإدارة بعد التثبيت" يبقى محجوزًا لهذا الشهر
// (يظهر للأعضاء محجوز) حتى تتيحه الإدارة أو تحجزه لعضو معيّن. يعيد عدد المواعيد الأسبوعية التي حُجزت للإدارة.
async function holdManualSlots(b, month) {
  if (!month || !Array.isArray(b.selections)) return 0;
  const seen = new Set();
  let n = 0;
  for (const s of b.selections) {
    if (!s) continue;
    // المفتاح يُقرأ من وثيقة الموعد أولًا (تعرف المدرب الأصلي لو كان بديل يغطي اليوم) ثم من الاختيار نفسه
    const candidates = [];
    if (s.slotId) {
      try {
        const d = (await db.collection("available_slots").doc(String(s.slotId)).get()).data();
        const dt = d ? parseYmd(d.date) : null;
        if (d && dt) candidates.push(slotPolicyKey(d.branch || b.branch, d.origCoachId || d.coachId, dt.getDay() || 7, d.startTime));
      } catch (e) { /* نكمل بمفتاح الاختيار */ }
    }
    if (typeof s.dayOfWeek === "number") candidates.push(slotPolicyKey(s.branch || b.branch, s.coachId, s.dayOfWeek, s.startTime));
    for (const key of candidates) {
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        const ref = db.collection("slot_policies").doc(key);
        const snap = await ref.get();
        if (!snap.exists || snap.data().manualRelease !== true) continue;
        await ref.update({ heldMonths: FieldValue.arrayUnion(month), heldAt: FieldValue.serverTimestamp() });
        n++;
        break;
      } catch (e) { console.log("manual hold failed:", key, e.message); }
    }
  }
  return n;
}

async function releaseAllSlots(b, bookingId) {
  const done = new Set();
  for (const s of selectionsOf(b)) {
    if (s.slotId && !done.has(s.slotId)) { done.add(s.slotId); await releaseSlot(s.slotId, bookingId); }
  }
  if (b.category === "monthly") {
    for (const id of await slotsOfBooking(bookingId)) {
      if (!done.has(id)) { done.add(id); await releaseSlot(id, bookingId); }
    }
    // v85: المتحرَّر لحجز الشهر القادم يُتاح للشهر كله (لا لأسبوعه الأول فقط)
    await materializeAndMark(b, bookingId);
  }
}

// ---------- v86: بوابة فحص الحجوزات بانتظار السداد ----------
// كانت كل الحجوزات بانتظار السداد تُقرأ كاملة مرتين في كل تشغيل (كل 5 دقائق). آخر الشهر يكون فيها كل الاشتراكات الشهرية
// للشهر القادم، فتستهلك وحدها عشرات الآلاف من القراءات يوميًا. الآن تُقرأ مرة واحدة فقط وعند الحاجة:
//   - تغيّر عددها (count = قراءة واحدة)، أو وصلت موافقة جديدة (count على approvedAt = قراءة واحدة)،
//   - أو حلّ موعد إلغاء / تذكير نصف المهلة / انتهاء مهلة إعادة رفع الإيصال / مخالفة الـ 48 ساعة،
//   - أو تغيّرت مهلات السداد في الإعدادات أو بدأ شهر جديد، أو مرّت ساعة على آخر فحص كامل (احتياط).
const PAY_MAX_STALE_MS = 60 * 60000;

function payWindows(cfg) {
  const clamp = (v, def) => (typeof v === "number" ? Math.min(Math.max(Math.round(v), 5), 10080) : def);
  return {
    training: clamp(cfg.payMinutesTraining, 60),
    court: clamp(cfg.payMinutesCourt, 60),
    monthlyMid: clamp(cfg.payMinutesMonthlyMid, 240),
  };
}

function awaitingPaymentScan() {
  return once("pay_scan", async () => {
    const w = payWindows(await academyConfig());
    const month = ym(cairo());
    const cfgSig = `${month}|${w.training}|${w.court}|${w.monthlyMid}`;
    const stRef = db.collection("automation_state").doc("pay_scan");
    const st = (await stRef.get()).data() || {};
    const awaitingQ = db.collection("bookings").where("status", "==", "approvedAwaitingPayment");
    const count = await countOf(awaitingQ);
    const now = Date.now();
    let reason = "";
    if (typeof st.scanAt !== "number") reason = "first";
    else if (st.cfgSig !== cfgSig) reason = "config/month";
    else if (st.count !== count) reason = "count";
    else if (now >= Number(st.nextDueMs || 0)) reason = "due";
    else if (now - st.scanAt >= PAY_MAX_STALE_MS) reason = "hourly";
    else {
      try {
        const since = Timestamp.fromMillis(st.scanAt - 2 * 60000);
        if ((await countOf(db.collection("bookings").where("approvedAt", ">", since))) > 0) reason = "new-approval";
        // رفض إيصال جديد (يضبط receiptRetryUntil) حتى لو لم تتغير حالة الحجز ولا عدد الحجوزات → فحص فوري
        // فتبقى مهلة إعادة رفع الإيصال دقيقة بلا تأخير
        else {
          const retryBase = Timestamp.fromMillis(Math.max(Number(st.maxRetryMs || 0), st.scanAt));
          if ((await countOf(db.collection("bookings").where("receiptRetryUntil", ">", retryBase))) > 0) reason = "receipt-rejected";
        }
      } catch (e) { reason = "check-failed"; }
    }
    if (!reason) return null;
    const snap = await awaitingQ.get();
    console.log("awaiting-payment scan:", reason, snap.size, "docs");
    let maxRetryMs = now;
    for (const d of snap.docs) {
      const u = d.data().receiptRetryUntil;
      if (u && typeof u.toMillis === "function") maxRetryMs = Math.max(maxRetryMs, u.toMillis());
    }
    return {
      maxRetryMs,
      docs: snap.docs, stRef, cfgSig, w, month, count, startedAt: now,
      cancelled: new Set(),
      nextDue: now + PAY_MAX_STALE_MS,
      due(ms) { if (Number.isFinite(ms) && ms < this.nextDue) this.nextDue = ms; },
    };
  });
}

async function savePayScan(scan) {
  await scan.stRef.set({
    scanAt: scan.startedAt,
    count: Math.max(scan.count - scan.cancelled.size, 0),
    cfgSig: scan.cfgSig,
    nextDueMs: scan.nextDue,
    maxRetryMs: scan.maxRetryMs,
    updatedAt: FieldValue.serverTimestamp(),
  });
}

async function expireUnpaidBookings() {
  const scan = await awaitingPaymentScan();
  if (!scan) { console.log("bookings awaiting payment: no change, scan skipped"); return; }
  const { training, court, monthlyMid } = scan.w;
  const curMonth = scan.month;

  const windowMin = (b) => {
    if (b.category === "monthly") return b.cycleMonth === curMonth ? monthlyMid : null;
    return String(b.type || "") === "courtBooking" ? court : training;
  };

  let cancelled = 0, reminded = 0;
  for (const doc of scan.docs) {
    const b = doc.data();
    const parent = String(b.parentId || "");
    // رُفض إيصاله: فرصة واحدة (receiptRetryUntil) ثم يُلغى ويتحرر الموعد — دون مخالفة لأن العضو حاول السداد
    if (b.receiptRetryUntil && typeof b.receiptRetryUntil.toMillis === "function") {
      const until = b.receiptRetryUntil.toMillis();
      if (Date.now() >= until) {
        const ok = await db.runTransaction(async (tx) => {
          const cur = (await tx.get(doc.ref)).data();
          if (!cur || cur.status !== "approvedAwaitingPayment") return false;
          tx.update(doc.ref, {
            status: "cancelled", cancelledAt: FieldValue.serverTimestamp(),
            cancellationReason: "لم يُرفع إيصال صحيح خلال 30 دقيقة من رفض الإيصال",
            cancellationKind: "receipt_retry_timeout", penaltyApplied: false,
          });
          return true;
        });
        if (ok) {
          scan.cancelled.add(doc.id);
          await releaseAllSlots(b, doc.id);
          // v81: الحجز الشهري غير المؤكد (لم يُسدَّد) على موعد معلَّم «بقرار الإدارة» يبقى محجوزًا حتى تقرر الإدارة
          if (b.category === "monthly") { try { await holdManualSlots(b, b.cycleMonth || ""); } catch (e) { console.log("holdManualSlots failed", doc.id, e.message); } }
          cancelled++;
          await notify(parent, {
            title: "❌ تم إلغاء حجزك", body: `تم إلغاء حجز ${b.sport || ""} لأنه لم يُرفع إيصال صحيح خلال المهلة بعد رفض الإيصال، وأُتيح الموعد للآخرين.`,
            type: "cancellation", relatedId: doc.id,
          });
        }
      } else {
        scan.due(until);
      }
      continue;
    }
    if (!b.approvedAt) continue;
    const win = windowMin(b);
    if (win == null) continue;
    const approvedMs = b.approvedAt.toMillis();
    const elapsed = (Date.now() - approvedMs) / 60000;

    if (elapsed >= win) {
      const ok = await db.runTransaction(async (tx) => {
        const cur = (await tx.get(doc.ref)).data();
        if (!cur || cur.status !== "approvedAwaitingPayment") return false;
        tx.update(doc.ref, {
          status: "cancelled", cancelledAt: FieldValue.serverTimestamp(),
          cancellationReason: "لم يتم السداد خلال المهلة المحددة بعد الموافقة",
          cancellationKind: "unpaid_timeout", penaltyApplied: false,
        });
        return true;
      });
      if (!ok) continue;
      scan.cancelled.add(doc.id);
      await releaseAllSlots(b, doc.id);
      // v81: الحجز الشهري غير المؤكد (لم يُسدَّد) على موعد معلَّم «بقرار الإدارة» يبقى محجوزًا حتى تقرر الإدارة
      if (b.category === "monthly") { try { await holdManualSlots(b, b.cycleMonth || ""); } catch (e) { console.log("holdManualSlots failed", doc.id, e.message); } }
      cancelled++;
      await notify(parent, {
        title: "❌ تم إلغاء حجزك", body: `تم إلغاء حجز ${b.sport || ""} لعدم السداد خلال المهلة المحددة.`,
        type: "cancellation", relatedId: doc.id,
      });
      continue;
    }
    // لم تنتهِ المهلة: نسجّل موعد الإلغاء (وموعد التذكير إن لم يُرسل) ليُفحص الحجز في وقته بالضبط
    scan.due(approvedMs + win * 60000);
    if (b.paymentReminderSent === true) continue;
    if (elapsed * 2 >= win) {
      await doc.ref.update({ paymentReminderSent: true });
      reminded++;
      await notify(parent, {
        title: "💳 تذكير بالدفع",
        body: `تذكير بموعد استحقاق الدفع لـ ${b.playerName || "عضو"}. تبقى أقل من نصف مهلة السداد لحجز ${b.sport || ""}، وبعدها سيُلغى تلقائياً!`,
        type: "payment", relatedId: doc.id,
      });
    } else {
      scan.due(approvedMs + win * 30000);
    }
  }
  console.log("bookings cancelled:", cancelled, "reminders:", reminded);
}


// ---------- 4) نظام التقييد (المخالفات) ----------
function hoursFor(kind, level) {
  const base = kind === "monthly" ? 168 : 48;
  const l = Math.min(Math.max(level, 1), 4);
  return base * (1 << (l - 1));
}

// ---- قيود الحجز على جهاز الهاتف (تُنسخ مع قيد الحساب حتى لا يمحوها حذف الحساب أو فتح حساب جديد) ----
async function mirrorRestrictionToDevices(parentId, fields, extraDeviceId) {
  try {
    const ids = new Set();
    if (extraDeviceId) ids.add(String(extraDeviceId));
    const cur = (await db.collection("restrictions").doc(parentId).get()).data() || {};
    (cur.deviceIds || []).forEach((x) => ids.add(String(x)));
    const bs = await db.collection("bookings").where("parentId", "==", parentId).get();
    bs.forEach((d) => { const v = d.data().deviceId; if (v) ids.add(String(v)); });
    if (!ids.size) return;
    for (const id of ids) {
      await db.collection("device_restrictions").doc(id).set(
        { deviceId: id, parentIds: FieldValue.arrayUnion(parentId), ...fields, updatedAt: FieldValue.serverTimestamp() },
        { merge: true });
    }
    await db.collection("restrictions").doc(parentId).set({ deviceIds: FieldValue.arrayUnion(...ids) }, { merge: true });
  } catch (e) { console.log("device restriction mirror failed:", e.message); }
}

async function addStrike(b) {
  const parentId = String(b.parentId || "");
  if (!parentId) return 0;
  const isMonthly = b.category === "monthly";
  const kind = isMonthly ? "monthly" : "individual";
  const created = b.createdAt ? cairo(b.createdAt.toDate()) : cairo();
  const key = isMonthly
    ? `mon_${created.getFullYear()}-${pad(created.getMonth() + 1)}`
    : `ind_${created.getFullYear()}-${pad(created.getMonth() + 1)}-${pad(created.getDate())}`;

  const ref = db.collection("restrictions").doc(parentId);
  const cur = (await ref.get()).data() || {};
  const strikes = { ...(cur.strikes || {}) };
  const n = (Number(strikes[key]) || 0) + 1;

  if (n >= 2) {
    const level = (Number(cur[`${kind}Level`]) || 0) + 1;
    const hours = hoursFor(kind, level);
    await ref.set({ parentId }, { merge: true });
    await ref.update({ // update() (not set+merge) so the used-up strike key is really removed
      [`strikes.${key}`]: FieldValue.delete(),
      [`${kind}Level`]: level,
      [`${kind}Until`]: Timestamp.fromDate(new Date(Date.now() + hours * 3600000)),
      [`${kind}Auto`]: true,
      updatedAt: FieldValue.serverTimestamp(),
    });
    await mirrorRestrictionToDevices(parentId, {
      [`${kind}Level`]: level,
      [`${kind}Until`]: Timestamp.fromDate(new Date(Date.now() + hours * 3600000)),
      [`${kind}Auto`]: true,
    }, b.deviceId);
    const days = hours >= 48 ? `${Math.round(hours / 24)} يوم` : `${hours} ساعة`;
    const daysEn = hours >= 48 ? `${Math.round(hours / 24)} days` : `${hours} hours`;
    await notify(parentId, {
      title: "⛔ تقييد مؤقت للحجز", titleEn: "⛔ Temporary booking restriction",
      body: isMonthly
        ? `لعدم سداد الاشتراكين الشهريين خلال المهلة قُيِّد حسابك عن الاشتراك الشهري لمدة ${days}.`
        : `لعدم تأكيد/سداد الحجزين خلال المهلة قُيِّد حسابك عن الحجز الفردي وحجز الملاعب لمدة ${days}.`,
      bodyEn: isMonthly
        ? `Because two monthly subscriptions were not paid in time, you are restricted from monthly subscriptions for ${daysEn}.`
        : `Because two bookings were not confirmed/paid in time, you are restricted from individual and court bookings for ${daysEn}.`,
      type: "general",
    });
    return 1;
  }
  await ref.set({ parentId }, { merge: true });
  await ref.update({ [`strikes.${key}`]: n, updatedAt: FieldValue.serverTimestamp() });
  return 0;
}

async function processPenalties() {
  const snap = await db.collection("bookings").where("penaltyApplied", "==", false).get();
  let applied = 0;
  for (const d of snap.docs) {
    const b = d.data();
    await d.ref.update({ penaltyApplied: true }); // نعلّم أولًا: لا تُحسب المخالفة مرتين أبدًا
    if (b.cancellationKind === "unpaid_timeout" && b.parentId) applied += await addStrike(b);
  }
  console.log("penalties applied:", applied);
}

// v86: يستخدم نفس قراءة expireUnpaidBookings (كان يعيد قراءة كل الحجوزات بانتظار السداد مرة ثانية)
async function processMonthlyOverdue() {
  const scan = await awaitingPaymentScan();
  if (!scan) return;
  let applied = 0;
  for (const d of scan.docs) {
    if (scan.cancelled.has(d.id)) continue; // أُلغي في هذا التشغيل
    const b = d.data();
    if (b.category !== "monthly" || b.strike48Counted === true || !b.approvedAt) continue;
    const dueAt = b.approvedAt.toMillis() + 48 * 3600000;
    if (Date.now() < dueAt) { scan.due(dueAt); continue; }
    // القائمة مقروءة في بداية التشغيل: نتأكد ذريًا أنه ما زال بانتظار السداد ولم يُحتسب
    const ok = await db.runTransaction(async (tx) => {
      const cur = (await tx.get(d.ref)).data();
      if (!cur || cur.status !== "approvedAwaitingPayment" || cur.strike48Counted === true) return false;
      tx.update(d.ref, { strike48Counted: true });
      return true;
    });
    if (!ok) continue;
    applied += await addStrike(b);
  }
  console.log("monthly overdue strikes:", applied);
  await savePayScan(scan);
}

// ---------- 5) الدورة الشهرية (التثبيت / التجديد / السداد) ----------
const DAY_AR = { 1: "الاثنين", 2: "الثلاثاء", 3: "الأربعاء", 4: "الخميس", 5: "الجمعة", 6: "السبت", 7: "الأحد" };
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const ym = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;

// منتصف الليل بتوقيت القاهرة لتاريخ معيّن (مكوّناته من تاريخ "حائط")
function cairoMidnight(t) {
  const probe = Date.UTC(t.getFullYear(), t.getMonth(), t.getDate());
  const offset = cairo(new Date(probe)).getTime() - probe;
  return new Date(probe - offset);
}

function cycleSelections(b) {
  if (Array.isArray(b.selections) && b.selections.length) return b.selections;
  if (!b.date) return [];
  return [{ startTime: b.startTime, endTime: b.endTime, coachId: b.coachId, coachName: b.coachName, court: b.court, slotId: b.slotId, firstDate: b.date }];
}

function summaryOf(b) {
  const sels = Array.isArray(b.selections) && b.selections.length ? b.selections : cycleSelections(b);
  return sels.map((s) => `${DAY_AR[s.dayOfWeek] || ""} ${s.startTime || ""}`.trim()).join("، ");
}

// تبديل المدربين (coach_swaps): المدرب البديل يحل مكان الأصلي ليوم بتاريخ أو يوم أسبوعي باستمرار
let _swapCache = null;
async function activeSwapRules() {
  if (_swapCache && Date.now() - _swapCache.t < 60000) return _swapCache.v;
  let v = [];
  try {
    const s = await db.collection("coach_swaps").where("active", "==", true).get();
    v = s.docs.map((d) => ({ ...d.data(), id: d.id }));
  } catch (e) {
    console.log("coach_swaps read failed:", e.message);
  }
  _swapCache = { t: Date.now(), v };
  return v;
}
function swapFor(rules, coachId, dateStr, branch) {
  if (!coachId) return null;
  const wd = new Date(dateStr + "T00:00:00Z").getUTCDay() || 7; // 1=الإثنين .. 7=الأحد (مثل Dart)
  const b = branch || "sixth";
  for (const r of rules) {
    if (r.fromCoachId !== coachId) continue;
    const rb = r.branch || "all";
    if (rb !== "all" && rb !== b) continue;
    if ((r.scope || "date") === "date") { if (r.date === dateStr) return r; continue; }
    if (Number(r.weekday) !== wd) continue;
    if (r.startDate && dateStr < r.startDate) continue;
    return r;
  }
  return null;
}

// هل هذا الموعد لنفس المدرب؟ (قد يحمل مدرباً بديلاً ليوم واحد وعندها يبقى المدرب الأصلي في origCoachId)
function sameCoachSlot(d, coachId, coachName) {
  const id = String(coachId || "").trim();
  const name = String(coachName || "").trim();
  if (!id && !name) return true;
  if (id) {
    const sid = String(d.coachId || "");
    const oid = String(d.origCoachId || "");
    if (sid === id || oid === id) return true;
    return !sid && !!name && String(d.coachName || "") === name;
  }
  return String(d.coachName || "") === name || String(d.origCoachName || "") === name;
}

async function reserveOrCreateSlot(p) {
  // كان يأخذ أول موعد بنفس الوقت أياً كان مدربه (فيقع اللاعب عند مدرب آخر أو يُتخطّى الأسبوع بصمت)
  const snap = await db.collection("available_slots")
    .where("date", "==", p.date).where("startTime", "==", p.startTime).get();
  // الفرع يُقارن هنا: المواعيد القديمة بلا حقل فرع تتبع الفرع الافتراضي
  const all = snap.docs.filter((d) => (d.data().branch || "sixth") === p.branch);
  for (const d of all) {
    if ((d.data().bookedPlayers || []).some((x) => x && x.bookingId === p.bookingId)) return d.id; // محجوز لنفس الحجز
  }
  const mine = all.filter((d) => sameCoachSlot(d.data(), p.coachId, p.coachName));
  if (!mine.length) {
    const sw = swapFor(await activeSwapRules(), p.coachId, p.date, p.branch);
    const ref = await db.collection("available_slots").add({
      sport: p.sport, bookingType: p.bookingType, branch: p.branch, date: p.date,
      startTime: p.startTime, endTime: p.endTime,
      coachId: sw ? sw.toCoachId : (p.coachId ?? null), coachName: sw ? sw.toCoachName : (p.coachName ?? null),
      ...(sw ? { swapId: sw.id, origCoachId: p.coachId, origCoachName: p.coachName ?? sw.fromCoachName ?? null } : {}),
      court: p.court ?? "", capacity: 1, bookedCount: 1,
      bookedPlayers: [{ playerId: p.playerId ?? null, playerName: p.playerName ?? null, bookingId: p.bookingId, category: "monthly" }],
      isOpen: false, reservedByMonthly: true, createdAt: FieldValue.serverTimestamp(),
    });
    return ref.id;
  }
  for (const doc of mine) {
    try {
      await db.runTransaction(async (tx) => {
        const d = (await tx.get(doc.ref)).data();
        const cap = d.capacity ?? 1, booked = d.bookedCount ?? 0;
        if (booked >= cap) throw new Error("slot-full");
        const players = [...(d.bookedPlayers || []), { playerId: p.playerId ?? null, playerName: p.playerName ?? null, bookingId: p.bookingId, category: "monthly" }];
        tx.update(doc.ref, { bookedCount: booked + 1, bookedPlayers: players, ...(booked + 1 >= cap ? { isOpen: false } : {}) });
      });
      return doc.id;
    } catch (e) {
      if (e.message !== "slot-full") throw e;
    }
  }
  throw new Error("slot-full");
}

// ===== v85 materialize begin =====
// المتحرَّر من الدورة الشهرية يُتاح للشهر القادم كاملاً.
// حجز "ثبّت موعدك" يحجز/ينشئ موعد الأسبوع الأول فقط من الشهر القادم، فعند تحريره (لم يثبّت / لم يسدد / ألغاه) كان يبقى
// للشهر القادم أسبوع واحد فقط ولا يجد من يحجزه بقية الأسابيع. هذه الدالة تنشئ (إن لم تكن موجودة) أسابيع الشهر الناقصة
// لكل موعد في الحجز: مفتوحة وفارغة وبنفس المدرب والفرع والمدة والسعة، فيُحجز الموعد للشهر كله. آمنة التكرار (لا تلمس موجوداً).
const _matCache = new Set();
let _matFailed = false; // v86: هل فشل إنشاء أسابيع حجز ما في هذا الكنس؟ (فيُعاد الكنس الكامل في المرة القادمة)

function weekdayDatesInMonth(month, dayOfWeek, fromYmd) { // dayOfWeek: 1=الإثنين .. 7=الأحد
  const [y, m] = String(month).split("-").map(Number);
  const out = [];
  const last = new Date(y, m, 0).getDate();
  for (let d = 1; d <= last; d++) {
    const dt = new Date(y, m - 1, d);
    if ((dt.getDay() || 7) !== dayOfWeek) continue;
    const str = `${y}-${pad(m)}-${pad(d)}`;
    if (fromYmd && str < fromYmd) continue;
    out.push(str);
  }
  return out;
}

async function materializeMonthSlots(b) {
  if (!b || b.category !== "monthly") return 0;
  const month = String(b.cycleMonth || "");
  if (!/^\d{4}-\d{2}$/.test(month) || month <= ym(cairo())) return 0; // الشهر القادم وما بعده فقط؛ الشهر الحالي لا يُلمس
  const today = ymd(cairo());
  const rules = await activeSwapRules();
  let created = 0;
  for (const s of cycleSelections(b)) {
    if (!s.startTime || !s.endTime) continue;
    const branch = s.branch || b.branch || "sixth";
    let dow = Number(s.dayOfWeek) || 0;
    if (!dow && s.firstDate && typeof s.firstDate.toDate === "function") dow = cairo(s.firstDate.toDate()).getDay() || 7;
    if (!dow) continue;
    let src = null; // موعد الأسبوع الأول: منه نأخذ المدرب الأصلي والسعة والمدة
    if (s.slotId) { try { src = (await db.collection("available_slots").doc(String(s.slotId)).get()).data() || null; } catch (e) { src = null; } }
    const coachId = (src && src.origCoachId) || s.coachId || null;
    const coachName = (src && src.origCoachName) || s.coachName || null;
    const court = s.court ?? (src && src.court) ?? "";
    const capacity = src && Number(src.capacity) > 0 ? Number(src.capacity) : 1;
    for (const date of weekdayDatesInMonth(month, dow, today)) {
      const key = [branch, date, s.startTime, coachId || coachName || "", court].join("|");
      if (_matCache.has(key)) continue;
      const snap = await db.collection("available_slots").where("date", "==", date).where("startTime", "==", s.startTime).get();
      const same = snap.docs.filter((d) => (d.data().branch || "sixth") === branch && sameCoachSlot(d.data(), coachId, coachName));
      if (same.length) { _matCache.add(key); continue; } // موجود (مفتوح أو محجوز): لا نغيّره
      const sw = swapFor(rules, coachId, date, branch);
      await db.collection("available_slots").add({
        sport: b.sport || "Squash", bookingType: (src && src.bookingType) || b.type || "program", branch, date,
        startTime: s.startTime, endTime: s.endTime,
        ...(src && typeof src.durationMinutes === "number" ? { durationMinutes: src.durationMinutes } : {}),
        coachId: sw ? sw.toCoachId : coachId, coachName: sw ? sw.toCoachName : coachName,
        ...(sw ? { swapId: sw.id, origCoachId: coachId, origCoachName: coachName ?? sw.fromCoachName ?? null } : {}),
        court, capacity, bookedCount: 0, bookedPlayers: [], isOpen: true,
        openedByCycleRelease: true, createdAt: FieldValue.serverTimestamp(),
      });
      _matCache.add(key);
      created++;
    }
  }
  return created;
}

// يُنشئ أسابيع الشهر لحجز ملغى/محرَّر ويعلّمه (slotsMaterialized) فلا يُعاد عليه. لا يرمي أبداً.
async function materializeAndMark(b, bookingId) {
  try {
    const n = await materializeMonthSlots(b);
    if (bookingId) await db.collection("bookings").doc(bookingId).update({ slotsMaterialized: true });
    return n;
  } catch (e) {
    _matFailed = true;
    console.log("materializeMonthSlots failed", bookingId || "", e.message);
    return 0;
  }
}

// كنس: كل حجز شهري ملغى للشهر القادم لم تُنشأ له الأسابيع (ألغاه العضو/الأدمن، أو أُلغي قبل هذا الإصدار)
// v86: لا تُعاد قراءة كل الحجوزات الملغاة إلا لو تغيّر عددها (count = قراءة واحدة) أو فشل كنس سابق
async function sweepFreedCycleSlots(nextMonth, state = {}) {
  const cancelledQ = db.collection("bookings").where("cycleMonth", "==", nextMonth).where("status", "==", "cancelled");
  let key = "";
  try { key = `${nextMonth}:${await countOf(cancelledQ)}`; } catch (e) { key = ""; }
  let bookings = 0, slots = 0;
  _matFailed = false;
  if (!key || state.freedSweepKey !== key || state.freedSweepRetry === true) {
    const snap = await cancelledQ.get();
    for (const d of snap.docs) {
      const b = d.data();
      if (b.category !== "monthly" || b.slotsMaterialized === true) continue;
      slots += await materializeAndMark(b, d.id);
      bookings++;
    }
  }
  // المواعيد التي تركها أعضاء بالتبديل (من تطبيق العضو): يحدّدها الحجز بـ needsMaterialize + swapFreed
  const sw = await db.collection("bookings").where("needsMaterialize", "==", true).get();
  for (const d of sw.docs) {
    const b = d.data();
    try {
      const freed = Array.isArray(b.swapFreed) ? b.swapFreed : [];
      if (freed.length && b.category === "monthly") {
        slots += await materializeMonthSlots({ ...b, selections: freed });
      }
      await d.ref.update({ needsMaterialize: false, swapFreed: FieldValue.delete() });
      bookings++;
    } catch (e) { console.log("swap materialize failed", d.id, e.message); }
  }
  return { bookings, slots, key, retry: _matFailed };
}
// ===== v85 materialize end =====

async function createNextCycleBooking(doc, anchor, nextMonth, holdEnd) { // يعيد true لو أنشأ حجزًا جديدًا
  const b = doc.data();
  const dup = await db.collection("bookings").where("cycleSourceId", "==", doc.id).where("cycleMonth", "==", nextMonth).limit(1).get();
  if (!dup.empty) return false; // أُنشئ من قبل
  const ref = db.collection("bookings").doc();
  const out = [];
  for (const s of cycleSelections(b)) {
    if (!s.firstDate) continue;
    const orig = cairo(s.firstDate.toDate());
    let t = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
    while (t.getDay() !== orig.getDay()) t = new Date(t.getFullYear(), t.getMonth(), t.getDate() + 1);
    // الاشتراك الواحد قد يجمع مواعيد من أكثر من فرع: لكل موعد فرعه، وإلا فرع الحجز
    const sBranch = s.branch || b.branch || "sixth";
    try {
      const slotId = await reserveOrCreateSlot({
        date: ymd(t), startTime: s.startTime || "", endTime: s.endTime || "",
        sport: b.sport || "Squash", bookingType: b.type || "program", branch: sBranch,
        coachId: s.coachId, coachName: s.coachName, court: s.court,
        playerId: b.playerId, playerName: b.playerName, bookingId: ref.id,
      });
      out.push({
        dayOfWeek: t.getDay() || 7, startTime: s.startTime ?? null, endTime: s.endTime ?? null,
        coachId: s.coachId ?? null, coachName: s.coachName ?? null, court: s.court ?? null,
        branch: sBranch,
        slotId, firstDate: Timestamp.fromDate(cairoMidnight(t)),
      });
    } catch (e) { console.log("slot skipped:", doc.id, e.message); }
  }
  if (!out.length) return false;
  await ref.set({
    playerId: b.playerId ?? null, playerName: b.playerName ?? null, parentId: b.parentId ?? null,
    sport: b.sport ?? null, branch: b.branch || "sixth", type: b.type ?? null,
    category: "monthly", isGroupBooking: true, selections: out,
    programId: b.programId ?? null, programName: b.programName ?? null,
    ...(b.isExtra === true ? { isExtra: true } : {}),
    status: "awaitingConfirmation", isAdminApproved: false,
    cycleMonth: nextMonth, cycleSourceId: doc.id, createdAt: FieldValue.serverTimestamp(),
  });
  await notify(String(b.parentId || ""), {
    title: "📌 ثبّت موعدك الشهري الآن",
    body: `حان وقت تثبيت موعدك المعتاد (${b.sport || "Session"} - ${summaryOf({ selections: out })}) للشهر القادم. لديك حتى نهاية يوم ${holdEnd} قبل أن يُفتح الموعد لغيرك.`,
    type: "schedule", relatedId: ref.id,
  });
  return true;
}

// إلغاء حجز لو حالته ما زالت ضمن المتوقع (يمنع التعارض مع التطبيق)
async function cancelIfStatus(ref, statuses, reason) {
  return db.runTransaction(async (tx) => {
    const cur = (await tx.get(ref)).data();
    if (!cur || !statuses.includes(cur.status)) return null;
    tx.update(ref, { status: "cancelled", cancellationReason: reason, cancelledAt: FieldValue.serverTimestamp() });
    return cur;
  });
}

async function broadcastAll(n) {
  const users = await db.collection("users").get();
  const ids = users.docs.filter((d) => d.data().notificationsMuted !== true).map((d) => d.id);
  const batchId = db.collection("push_log").doc().id;
  const result = {};
  for (const d of users.docs) if (d.data().notificationsMuted === true) result[d.id] = "muted";
  let firstError = "";
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    const batch = db.batch();
    for (const id of chunk) {
      batch.set(db.collection("notifications").doc(), {
        userId: id, batchId, title: n.title, body: n.body, titleEn: n.titleEn, bodyEn: n.bodyEn,
        type: n.type || "general", relatedId: null, viaRelay: true, isRead: false,
        createdAt: FieldValue.serverTimestamp(),
      });
    }
    await batch.commit();
    let r;
    try {
      r = await pushTo({ include_aliases: { external_id: chunk } }, n, "");
    } catch (e) {
      for (const id of chunk) result[id] = "failed";
      await logPush(batchId, "group", n, result, e.message);
      throw e;
    }
    for (const id of chunk) result[id] = statusFor(id, r);
    if (!firstError && r && (r.skipped || r.error)) firstError = r.skipped ? "missing-onesignal-secrets" : r.error;
  }
  await logPush(batchId, "group", n, result, firstError);
}

const PHASE_MSG = {
  hold: { title: "📌 بدأت فترة التثبيت", titleEn: "Hold period started",
    body: 'يمكن للأعضاء الحاليين الاحتفاظ بأماكنهم في الجدول الشهري من تبويب "جدولي".',
    bodyEn: 'Current members can keep their places in the monthly schedule from the "Schedule" tab.' },
  existingEdit: { title: "✏️ فُتح تعديل الجدول للأعضاء الحاليين", titleEn: "Schedule edit opened for members",
    body: "انتهت فترة التثبيت. يمكن للأعضاء الحاليين تعديل مواعيدهم اليوم حسب المتاح.",
    bodyEn: "The hold period ended. Current members can edit their slots today based on availability." },
  openToAll: { title: "✅ فُتح الحجز للجميع", titleEn: "Booking is open to everyone",
    body: "الحجز متاح الآن للأعضاء الجدد والحاليين.", bodyEn: "Booking is now open to new and current members." },
  regular: { title: "📅 بداية دورة جديدة", titleEn: "New cycle started",
    body: "الحجز متاح بشكل عادي.", bodyEn: "Booking is available as usual." },
};

async function runMonthlyCycle() {
  futureSlotsIndex = null; // قد تُنشأ مواعيد جديدة أثناء هذا التشغيل
  const raw = await academyConfig();
  const dayCfg = (v, f) => {
    const n = typeof v === "number" ? Math.trunc(v) : parseInt(v, 10);
    return Number.isNaN(n) ? f : Math.min(Math.max(n, 1), 28);
  };
  const febShift = typeof raw.februaryShiftDays === "number" ? Math.min(Math.max(Math.trunc(raw.februaryShiftDays), 0), 10) : 3;
  const editWindow = dayCfg(raw.editWindowDays, 1);
  const bookingOpen = raw.bookingOpen !== false;

  const now = cairo();
  const shift = now.getMonth() === 1 ? febShift : 0;
  const eff = (d) => Math.min(Math.max(d - shift, 1), 28);
  const holdStart = eff(dayCfg(raw.holdStartDay, 23));
  const holdEnd = eff(dayCfg(raw.holdEndDay, 24));
  const payDeadline = eff(dayCfg(raw.paymentDeadlineDay, 28));
  const openToAll = holdEnd + editWindow + 1;

  const stateRef = db.collection("system_settings").doc("monthly_cycle_state");
  const state = (await stateRef.get()).data() || {};
  const day = now.getDate();
  const currentMonth = ym(now);
  const anchor = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  const nextMonth = ym(anchor);
  const todayStr = ymd(now);

  // أ) إنشاء حجوزات "ثبّت موعدك" للشهر القادم
  if (day >= holdStart && day <= holdEnd && state.lastHoldsCreatedMonth !== nextMonth) {
    const snap = await db.collection("bookings")
      .where("category", "==", "monthly").where("cycleMonth", "==", currentMonth).where("status", "==", "confirmed").get();
    let n = 0;
    for (const doc of snap.docs) {
      try { if (await createNextCycleBooking(doc, anchor, nextMonth, holdEnd)) n++; }
      catch (e) { console.log("hold failed", doc.id, e.message); }
    }
    await stateRef.set({ lastHoldsCreatedMonth: nextMonth }, { merge: true });
    console.log("cycle holds created:", n);
  }

  // ب) إلغاء غير المثبّت بعد انتهاء فترة التثبيت
  if (day > holdEnd && state.lastExpiredMonth !== currentMonth) {
    const snap = await db.collection("bookings").where("status", "==", "awaitingConfirmation").get();
    let n = 0;
    let heldForAdmin = 0;
    for (const doc of snap.docs) {
      const cur = await cancelIfStatus(doc.ref, ["awaitingConfirmation"], `لم يتم التثبيت خلال المهلة المحددة (${holdStart}-${holdEnd})`);
      if (!cur) continue;
      n++;
      await releaseAllSlots(cur, doc.id);
      // v80: المواعيد المعلَّمة "بقرار الإدارة بعد التثبيت" لا تُفتح للجميع؛ تبقى محجوزة حتى تقرر الإدارة
      let held = 0;
      try { held = await holdManualSlots(cur, cur.cycleMonth || nextMonth); } catch (e) { console.log("holdManualSlots failed", doc.id, e.message); }
      heldForAdmin += held;
      await notify(String(cur.parentId || ""), {
        title: "❌ انتهت مهلة تثبيت موعدك",
        // v84: اشتراكه الحالي يستمر حتى نهاية الشهر، وبلا برنامج أساسي للشهر القادم؛ يحجز أساسياً عند فتح الحجز للجميع
        body: (held > 0
          ? `لم يتم تثبيت موعدك الشهري (${cur.sport || ""} - ${summaryOf(cur)}) في الوقت المحدد، وتم تحويل التصرف فيه إلى الإدارة.`
          : `لم يتم تثبيت موعدك الشهري (${cur.sport || ""} - ${summaryOf(cur)}) في الوقت المحدد، وأصبح متاحاً لغيرك.`)
          + ` اشتراكك الحالي يستمر حتى نهاية الشهر. يمكنك حجز برنامج أساسي للشهر القادم من «اشتراك شهري» عند فتح الحجز للجميع (يوم ${openToAll} من الشهر)، حسب مستواك والمتاح.`,
        type: "cancellation", relatedId: doc.id,
      });
    }
    await stateRef.set({ lastExpiredMonth: currentMonth }, { merge: true });
    console.log("unconfirmed holds cancelled:", n, "| held for admin:", heldForAdmin);
    if (heldForAdmin > 0) {
      try {
        await notifyAdmins({
          title: "📌 مواعيد بانتظار قرار الإدارة",
          body: `انتهت فترة التثبيت وبقي ${heldForAdmin} موعد محجوزًا بانتظار قرارك (إتاحته للأعضاء أو حجزه لعضو معيّن). تجده في: لوحة الإدارة ← شروط المواعيد.`,
          type: "schedule",
        });
      } catch (e) { console.log("notifyAdmins failed", e.message); }
    }
  }

  // ب-2) v85: كنس المتحرَّر: كل ما أُلغي للشهر القادم (بغير الأتمتة أو قبل هذا الإصدار) يُتاح كاملاً. مرة كل نصف ساعة من أول يوم تثبيت.
  if (day >= holdStart && Date.now() - Number(state.lastFreedSweepMs || 0) > 30 * 60 * 1000) {
    let extra = {};
    try {
      const r = await sweepFreedCycleSlots(nextMonth, state);
      console.log("freed cycle slots swept:", r.bookings, "bookings,", r.slots, "slots created");
      extra = { freedSweepKey: r.key, freedSweepRetry: r.retry };
    } catch (e) { console.log("sweepFreedCycleSlots failed", e.message); }
    await stateRef.set({ lastFreedSweepMs: Date.now(), ...extra }, { merge: true });
  }

  // ج) تذكير السداد قبل آخر موعد بيوم وفي يومه (بعد التاسعة صباحًا)
  if ((day === payDeadline - 1 || day === payDeadline) && now.getHours() >= 9 && state.lastPaymentReminderDate !== todayStr) {
    const snap = await db.collection("bookings")
      .where("status", "==", "approvedAwaitingPayment").where("category", "==", "monthly").get();
    const last = day === payDeadline;
    for (const doc of snap.docs) {
      const b = doc.data();
      await notify(String(b.parentId || ""), {
        title: "💳 تذكير بالدفع",
        body: `تذكير بموعد استحقاق الدفع لـ ${b.playerName || "عضو"}. ` + (last
          ? `اليوم آخر موعد لسداد ورفع إيصال حجز ${b.sport || ""} الشهري!`
          : `برجاء سداد ورفع إيصال حجز ${b.sport || ""} الشهري قبل نهاية الشهر.`),
        type: "payment", relatedId: doc.id,
      });
    }
    await stateRef.set({ lastPaymentReminderDate: todayStr }, { merge: true });
    console.log("payment reminders sent:", snap.size);
  }

  // د) إلغاء غير المسدد بعد آخر موعد للسداد
  if (day > payDeadline && state.lastMonthlyPaymentExpiredMonth !== currentMonth) {
    let n = 0;
    // ملاحظة: الحجز الذي رُفع له إيصال (paymentSubmitted) لا يُلغى أبدًا بسبب تأخر مراجعة الأدمن.
    // يُلغى فقط ما لم يُرفع له إيصال (approvedAwaitingPayment). ورفض الإيصال يغيّر الحالة إلى rejected.
    for (const st of ["approvedAwaitingPayment"]) {
      const snap = await db.collection("bookings").where("status", "==", st).where("category", "==", "monthly").get();
      for (const doc of snap.docs) {
        const cur = await cancelIfStatus(doc.ref, [st], `لم يتم استكمال السداد قبل نهاية يوم ${payDeadline}`);
        if (!cur) continue;
        n++;
        await releaseAllSlots(cur, doc.id);
        await notify(String(cur.parentId || ""), {
          title: "❌ تم إلغاء حجزك",
          body: `تم إلغاء حجزك الشهري (${cur.sport || ""} - ${summaryOf(cur)}) لعدم استكمال السداد قبل نهاية يوم ${payDeadline}.`,
          type: "cancellation", relatedId: doc.id,
        });
      }
    }
    await stateRef.set({ lastMonthlyPaymentExpiredMonth: currentMonth }, { merge: true });
    console.log("monthly unpaid cancelled:", n);
  }

  // هـ) إشعار عام عند تغيّر مرحلة الدورة
  const phase = day < holdStart ? "regular" : day <= holdEnd ? "hold" : day < openToAll ? "existingEdit" : "openToAll";
  const phaseKey = `${currentMonth}:${phase}`;
  if (state.lastPhaseKey !== phaseKey) {
    await stateRef.set({ lastPhaseKey: phaseKey }, { merge: true });
    if (state.lastPhaseKey != null && bookingOpen) {
      await broadcastAll({ ...PHASE_MSG[phase], type: "schedule" });
      console.log("phase broadcast:", phase);
    }
  }
}


// ---------- 6) نظام البدلاء (الاعتذار والتبديل) ----------
const OFFERS = "replacement_offers";
const SPORT_AR = { Squash: "اسكواش", "Table Tennis": "تنس الطاولة", Fitness: "لياقة بدنية" };
const PERIODS = { morning: [0, 720], afternoon: [720, 1020], evening: [1020, 1440] };

function minutesOf(t) {
  const m = /(\d{1,2}):(\d{2})\s*([AaPp][Mm])?/.exec(String(t || ""));
  if (!m) return 0;
  let h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  const ap = m[3] ? m[3].toLowerCase() : null;
  if (ap === "pm" && h < 12) h += 12;
  if (ap === "am" && h === 12) h = 0;
  return h * 60 + min;
}

function parseYmd(s) {
  const p = String(s || "").split("-");
  if (p.length !== 3) return null;
  const [y, m, d] = p.map((x) => parseInt(x, 10));
  if ([y, m, d].some(Number.isNaN)) return null;
  return new Date(y, m - 1, d);
}

// عدد الأيام بين اليوم (بتوقيت القاهرة) وتاريخ التمرينة، أو null لو التاريخ غير صالح
function daysFromToday(dateStr) {
  const d = parseYmd(dateStr);
  if (!d) return null;
  const n = cairo();
  return Math.round((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(n.getFullYear(), n.getMonth(), n.getDate())) / 86400000);
}

async function notifyCoach(coachDocId, title, body) {
  if (!coachDocId) return;
  try {
    const c = await db.collection("coaches").doc(coachDocId).get();
    const uid = String((c.data() || {}).userId || "");
    if (uid) await notify(uid, { title, body, type: "schedule" });
  } catch (e) { console.log("notifyCoach failed", e.message); }
}

// تغيير حالة العرض بشكل ذرّي فقط لو ما زالت الحالة المتوقعة (يمنع التنفيذ المزدوج)
async function claimOffer(ref, expected, updates) {
  return db.runTransaction(async (tx) => {
    const cur = (await tx.get(ref)).data();
    if (!cur || cur.status !== expected) return false;
    tx.update(ref, updates);
    return true;
  });
}

// إشعار قائمة الانتظار بموعد شاغر مطابق لتفضيلاتهم
async function notifyWaitlistMatches(slots) {
  if (!slots.length) return 0;
  const sport = String(slots[0].sport || "");
  const snap = await db.collection("waitlist").where("sport", "==", sport).get();
  let sent = 0;
  for (const d of snap.docs) {
    const w = d.data();
    if (w.status !== "waiting") continue;
    const wBranch = String(w.branch || ""), wType = String(w.bookingType || ""), wCoach = String(w.coachId || "");
    const wDays = (w.weekdays || []).map(Number);
    const wPeriods = (w.periods || []).map(String);
    let hit = null;
    for (const s of slots) {
      if (wBranch && String(s.branch || "") !== wBranch) continue;
      if (wType && String(s.bookingType || "") !== wType) continue;
      if (wCoach && String(s.coachId || "") !== wCoach) continue;
      const dt = parseYmd(s.date);
      if (!dt) continue;
      if (wDays.length && !wDays.includes(dt.getDay() || 7)) continue;
      if (wPeriods.length) {
        const m = minutesOf(s.startTime);
        if (!wPeriods.some((p) => PERIODS[p] && m >= PERIODS[p][0] && m < PERIODS[p][1])) continue;
      }
      hit = s;
      break;
    }
    if (!hit) continue;
    const claimed = await db.runTransaction(async (tx) => {
      const c = (await tx.get(d.ref)).data();
      if (!c || c.status !== "waiting") return false;
      tx.update(d.ref, { status: "notified", notifiedAt: FieldValue.serverTimestamp() });
      return true;
    });
    if (!claimed) continue;
    const summary = `${hit.date} ${hit.startTime || ""}`;
    const name = String(w.playerName || "");
    await notify(String(w.parentId || ""), {
      title: "⭐ توفّر موعدك المفضل", titleEn: "Your preferred slot is available",
      body: `توفّر موعد مناسب لتفضيلاتك (${SPORT_AR[sport] || "اسكواش"} - ${name}): ${summary}. اضغط لإضافته وحجزه قبل أن يُحجز.`,
      bodyEn: `A slot matching your preferences is now available (${sport} - ${name}): ${summary}. Tap to add and book it before it is taken.`,
      type: "schedule", action: "book",
      relatedId: `${sport}|${hit.date || ""}|${hit.bookingType || "individualTraining"}|${hit.branch || ""}`,
    });
    sent++;
  }
  return sent;
}

// إنهاء حجز الموعد المؤقت للتبديل وإبلاغ قائمة الانتظار
async function publishSlot(o) {
  const sid = String(o.slotId || "");
  if (!sid) return;
  const ref = db.collection("available_slots").doc(sid);
  const sd = (await ref.get()).data();
  if (!sd) return;
  if (sd.swapHoldUntil != null) await ref.update({ swapHoldUntil: FieldValue.delete() });
  const cap = Number(sd.capacity ?? 1), booked = Number(sd.bookedCount ?? 0);
  if (booked < cap && sd.isOpen !== false) await notifyWaitlistMatches([{ ...sd, id: sid }]);
}

async function rankedCandidates(sport, excludeParentId, excludePlayerId, pts) {
  const snap = sport ? await db.collection("players").where("sport", "==", sport).get() : await db.collection("players").get();
  const list = [];
  for (const d of snap.docs) {
    const m = d.data();
    const parent = String(m.parentId || "");
    if (!parent || d.id === excludePlayerId || (excludeParentId && parent === excludeParentId && !excludePlayerId)) continue;
    list.push({
      playerId: d.id, parentId: parent,
      playerName: `${m.firstName || ""} ${m.lastName || ""}`.trim(),
      points: pts[parent] || 0,
    });
  }
  list.sort((a, b) => b.points - a.points);
  return list.slice(0, 30);
}

async function pointsByParent() {
  const snap = await db.collection("apology_points").get();
  const out = {};
  for (const d of snap.docs) {
    const m = d.data();
    const pid = String(m.parentId || "");
    if (pid) out[pid] = (out[pid] || 0) + (Number(m.points) || 0);
  }
  return out;
}

// المرشح الذي يقترحه النظام الآن: أعلى المرتّبين نقاطًا ممن لم يعتذروا ولم يتجاوزهم الأدمن (-1 = لا أحد)
function suggestedIndexOf(o) {
  const queue = Array.isArray(o.queue) ? o.queue : [];
  const declined = new Set((o.declinedIds || []).map(String));
  const skipped = new Set((o.skippedIds || []).map(String));
  for (let k = 0; k < queue.length; k++) {
    const id = String(queue[k].playerId);
    if (!declined.has(id) && !skipped.has(id)) return k;
  }
  return -1;
}

// إشعار اقتراح البديل للأدمن. relatedId = رقم العرض، فيفتح الضغط عليه شاشة «البدلاء بالنقاط» للموافقة وإرسال العرض للعضو.
// declinedName: اسم من اعتذر للتو (عند اقتراح بديل آخر بعد الرفض)
function suggestionNotice(o, cand, offerId, declinedName) {
  const when = `${o.date} ${o.startTime || ""}`.trim();
  const next = !!declinedName;
  return {
    title: next ? "اقتراح بديل آخر" : "اقتراح بديل لموعد شاغر",
    titleEn: next ? "Another replacement suggested" : "Replacement suggestion for a free slot",
    body: next
      ? `رفض ${declinedName} موعد ${when}. يقترح النظام الآن ${cand.playerName} (${cand.points} نقطة). اضغط للموافقة وإرسال العرض له.`
      : `اعتذر ${o.apologizerName} عن تمرينة ${when}. يقترح النظام ${cand.playerName} (${cand.points} نقطة) بديلاً. اضغط للموافقة وإرسال العرض له.`,
    bodyEn: next
      ? `${declinedName} declined ${when}. The system now suggests ${cand.playerName} (${cand.points} pts). Tap to approve and send the offer.`
      : `${o.apologizerName} apologized for ${when}. The system suggests ${cand.playerName} (${cand.points} pts) as a replacement. Tap to approve and send the offer.`,
    type: "booking",
    relatedId: offerId,
  };
}

// أ) عروض جديدة: بناء قائمة المرشحين بالنقاط وإبلاغ الأدمن
async function buildPendingOffers() {
  const snap = await db.collection(OFFERS).where("status", "==", "pending").get();
  if (snap.empty) return;
  const pts = await pointsByParent();
  for (const doc of snap.docs) {
    const o = doc.data();
    const queue = await rankedCandidates(String(o.sport || ""), String(o.apologizerParentId || ""), String(o.apologizerPlayerId || ""), pts);
    if (!queue.length) {
      if (await claimOffer(doc.ref, "pending", { status: "closed", publicOpened: true })) await publishSlot(o);
      continue;
    }
    if (!(await claimOffer(doc.ref, "pending", { status: "open", queue }))) continue;
    await notifyAdmins(suggestionNotice(o, queue[0], doc.id, ""));
  }
}

// ب) انتهاء مهلة التبديل: الموعد يُفتح للحجز الفردي وتُبلَّغ قائمة الانتظار (مرة واحدة)
async function openExpiredHolds() {
  const ACTIVE = ["pending", "open", "offered", "accepted", "rejected"];
  const snap = await db.collection(OFFERS).where("status", "in", ACTIVE).get();
  for (const doc of snap.docs) {
    const o0 = doc.data();
    if (o0.publicOpened === true) continue;
    if (o0.openAt && o0.openAt.toMillis && o0.openAt.toMillis() > Date.now()) continue;
    const o = await db.runTransaction(async (tx) => {
      const c = (await tx.get(doc.ref)).data();
      if (!c || c.publicOpened === true || !ACTIVE.includes(c.status)) return null;
      if (c.openAt && c.openAt.toMillis && c.openAt.toMillis() > Date.now()) return null;
      tx.update(doc.ref, { publicOpened: true });
      return c;
    });
    if (!o) continue;
    try {
      const sid = String(o.slotId || "");
      if (!sid) continue;
      const sd = (await db.collection("available_slots").doc(sid).get()).data();
      if (!sd) continue;
      const cap = Number(sd.capacity ?? 1), booked = Number(sd.bookedCount ?? 0);
      if (booked >= cap || sd.isOpen === false) continue;
      await notifyWaitlistMatches([{ ...sd, id: sid }]);
      if (o.status !== "accepted") {
        await notifyAdmins({
          title: "فُتح الموعد للحجز الفردي", titleEn: "Slot opened for individual booking",
          body: `انتهت مهلة التبديل لموعد ${o.date} ${o.startTime}؛ أصبح متاحاً للحجز الفردي بالتوازي مع الترشيح.`,
          bodyEn: `The swap window for ${o.date} ${o.startTime} ended; the slot is now open for individual booking in parallel with the nomination.`,
          type: "booking",
        });
      }
    } catch (e) { console.log("open hold failed", doc.id, e.message); }
  }
}

// ج) تنفيذ ردود المرشحين (قبول / رفض)
async function applyReplacementDecisions() {
  const snap = await db.collection(OFFERS).where("status", "in", ["accepted", "rejected"]).get();
  for (const doc of snap.docs) {
    try { await applyDecision(doc); } catch (e) { console.log("decision failed", doc.id, e.message); }
  }
}

async function applyDecision(doc) {
  const o = doc.data();
  const queue = Array.isArray(o.queue) ? o.queue : [];
  const idx = Number.isFinite(Number(o.index)) ? Math.trunc(Number(o.index)) : 0;
  if (idx < 0 || idx >= queue.length) { await claimOffer(doc.ref, o.status, { status: "closed" }); return; }
  const c = queue[idx];
  const cName = String(c.playerName), cParent = String(c.parentId), cPlayer = String(c.playerId);

  // الرفض: يقترح النظام المرشح التالي (الأعلى نقاطًا ممن لم يعتذروا ولم يتجاوزهم الأدمن)،
  // ويرجع القرار للأدمن ليوافق ويُرسَل العرض للمرشح الجديد. لو اعتذر الجميع يُفتح الموعد للحجز الفردي.
  if (o.status === "rejected") {
    const declined = [...new Set([...(o.declinedIds || []).map(String), cPlayer])];
    if (!queue.some((q) => !declined.includes(String(q.playerId)))) {
      if (!(await claimOffer(doc.ref, "rejected", { status: "closed", currentParentId: "", declinedIds: declined, publicOpened: true, closedReason: "all_declined" }))) return;
      if (o.publicOpened !== true) await publishSlot(o);
      await notifyAdmins({
        title: "اعتذر كل المرشحين", titleEn: "All candidates declined",
        body: `رفض ${cName} موعد ${o.date} ${o.startTime} ولم يبقَ مرشحون؛ فُتح الموعد للحجز الفردي.`,
        bodyEn: `${cName} declined ${o.date} ${o.startTime} and no candidates are left; the slot is now open for individual booking.`,
        type: "booking", relatedId: doc.id,
      });
      return;
    }
    if (!(await claimOffer(doc.ref, "rejected", { status: "open", currentParentId: "", declinedIds: declined }))) return;
    const sIdx = suggestedIndexOf({ ...o, declinedIds: declined });
    if (sIdx >= 0) {
      await notifyAdmins(suggestionNotice(o, queue[sIdx], doc.id, cName));
    } else {
      await notifyAdmins({
        title: "اعتذر المرشح عن البديل", titleEn: "Candidate declined the replacement",
        body: `رفض ${cName} موعد ${o.date} ${o.startTime}. لا يوجد اقتراح تلقائي متبقٍ (المتبقون تجاوزتهم)؛ اختر يدوياً من "البدلاء بالنقاط" أو ألغِ التبديل.`,
        bodyEn: `${cName} declined ${o.date} ${o.startTime}. No automatic suggestion is left (the rest were skipped); choose manually in "Replacements" or cancel the swap.`,
        type: "booking", relatedId: doc.id,
      });
    }
    return;
  }

  // القبول: نافذة تعديل الجدول الثابت = يوم التدريب أو قبله بيوم واحد فقط
  const diff = daysFromToday(String(o.date || ""));
  if (diff === null || diff < 0) {
    if (await claimOffer(doc.ref, "accepted", { status: "closed", currentParentId: "", closedReason: "date_passed" })) {
      await notifyAdmins({
        title: "تعذّر التبديل", titleEn: "Swap could not be completed",
        body: `قبل ${cName} الترشيح لكن موعد ${o.date} ${o.startTime} مضى قبل تنفيذ التبديل.`,
        bodyEn: `${cName} accepted but the ${o.date} ${o.startTime} session had already passed.`,
        type: "booking",
      });
    }
    return;
  }
  if (diff > 1) return; // لم تفتح نافذة التعديل بعد، يُعاد الفحص في التشغيل القادم

  const sid = String(o.slotId || "");
  const bookingId = `repl_${doc.id}`;

  // 1) حجز المقعد + علامة reserved في عملية ذرّية واحدة (لا يُحجز مرتين أبدًا)
  const reserved = await db.runTransaction(async (tx) => {
    const cur = (await tx.get(doc.ref)).data();
    if (!cur || cur.status !== "accepted") return "skip";
    if (!sid || cur.reserved === true) return "ok";
    const slotRef = db.collection("available_slots").doc(sid);
    const ss = await tx.get(slotRef);
    if (!ss.exists) return "taken";
    const sd = ss.data();
    const cap = Number(sd.capacity ?? 1), booked = Number(sd.bookedCount ?? 0);
    if (sd.isOpen === false || booked >= cap) return "taken";
    const players = [...(sd.bookedPlayers || []), { playerId: cPlayer, playerName: cName, bookingId }];
    tx.update(slotRef, {
      bookedCount: booked + 1, bookedPlayers: players, swapHoldUntil: FieldValue.delete(),
      ...(booked + 1 >= cap ? { isOpen: false } : {}),
    });
    tx.update(doc.ref, { reserved: true });
    return "ok";
  });
  if (reserved === "skip") return;

  if (reserved === "taken") {
    if (!(await claimOffer(doc.ref, "accepted", { status: "closed", currentParentId: "", closedReason: "slot_taken" }))) return;
    await notify(cParent, {
      title: "الموعد لم يعد متاحاً", titleEn: "The slot is no longer available",
      body: `عذراً، حُجز موعد ${o.date} ${o.startTime} من لاعب آخر قبل إتمام التبديل.`,
      bodyEn: `Sorry, the ${o.date} ${o.startTime} slot was booked by someone else before the swap was completed.`,
      type: "booking",
    });
    await notifyAdmins({
      title: "تعذّر التبديل", titleEn: "Swap could not be completed",
      body: `قبل ${cName} الترشيح لكن الموعد ${o.date} ${o.startTime} حُجز فردياً قبل التنفيذ.`,
      bodyEn: `${cName} accepted but the ${o.date} ${o.startTime} slot was booked individually first.`,
      type: "booking",
    });
    return;
  }

  // 2) إضافة اللاعب لجدول ذلك اليوم فقط + إنهاء العرض (ذرّيًا، ومعرّف ثابت يمنع التكرار)
  const ovRef = db.collection("daily_overrides").doc(bookingId);
  const done = await db.runTransaction(async (tx) => {
    const cur = (await tx.get(doc.ref)).data();
    if (!cur || cur.status !== "accepted") return false;
    tx.set(ovRef, {
      type: "add", date: String(o.date || ""), createdBy: "admin",
      bookingId: null, slotId: null,
      playerId: cPlayer, playerName: cName, parentId: cParent,
      sport: String(o.sport || ""), branch: String(o.branch || ""),
      coachDocId: String(o.coachDocId || ""), coachName: String(o.coachName || ""),
      startTime: String(o.startTime || ""), endTime: String(o.endTime || ""),
      toDate: String(o.date || ""), toStartTime: String(o.startTime || ""), toEndTime: String(o.endTime || ""),
      toCoachDocId: String(o.coachDocId || ""), toCoachName: String(o.coachName || ""),
      note: "بديل بالنقاط", inParentId: "", createdAt: FieldValue.serverTimestamp(),
    });
    tx.update(doc.ref, { status: "done", doneAt: FieldValue.serverTimestamp() });
    return true;
  });
  if (!done) return;

  const text = `تمت إضافة ${cName} إلى تدريب يوم ${o.date} الساعة ${o.startTime || ""} ليوم واحد.\nملاحظة: بديل بالنقاط`;
  await notify(cParent, { title: "تعديل في موعد تدريب", body: text, type: "schedule" });
  // للمدرب: من حلّ مكان من (بدون أي قراءات إضافية — الأسماء موجودة في العرض نفسه)
  {
    const date = String(o.date || "");
    const dayWord = daysFromToday(date) === 0 ? "جدول اليوم" : `جدول يوم ${date}`;
    const outName = String(o.apologizerName || "").trim() || "المعتذر";
    await notifyCoach(String(o.coachDocId || ""), "تعديل في جدول التدريب",
      `حل اللاعب (${cName}) مكان اللاعب (${outName}) في ${dayWord}${o.startTime ? ` الساعة ${o.startTime}` : ""}.`);
  }
  await notifyAdmins({
    title: "تم قبول الترشيح", titleEn: "Nomination accepted",
    body: `${cName} قبل التمرينة وأُضيف لجدول ${o.date} فقط.`,
    bodyEn: `${cName} accepted and was added to ${o.date} only.`,
    type: "booking",
  });
}

async function sweepReplacements() {
  await buildPendingOffers();
  await openExpiredHolds();
  await applyReplacementDecisions();
}

// ---------- 7) إشعار جدول المدرب اليومي (6 صباحًا بتوقيت القاهرة، مرة واحدة يوميًا لكل مدرب) ----------
async function coachDailyNotice() {
  const now = cairo();
  if (now.getHours() < 6) return;
  const today = ymd(now);
  const ref = serverStateRef();
  const st = await serverState();
  // v86: بعد أن يُعالَج كل المدربين اليوم لا نعيد قراءة قائمة المدربين في كل تشغيل
  if (st.coachNoticeDate === today && st.coachNoticeAllDone === true) return;
  const fresh = st.coachNoticeDate !== today;
  const done = new Set(fresh ? [] : (st.coachNoticeDone || []));
  const coaches = await coachUsers();
  if (coaches.docs.every((u) => done.has(u.id))) {
    await ref.set({ coachNoticeDate: today, coachNoticeAllDone: true }, { merge: true });
    return;
  }
  if (fresh) await ref.set({ coachNoticeDate: today, coachNoticeDone: [], coachNoticeAllDone: false }, { merge: true });
  let sent = 0;
  for (const u of coaches.docs) {
    if (done.has(u.id)) continue;
    const coachDocId = u.data().coachDocId;
    if (!coachDocId) { await ref.update({ coachNoticeDone: FieldValue.arrayUnion(u.id) }); continue; }
    // v71: المدرب لا يرى يومًا إلا بعد اعتماد الإدارة له (coach_day_release/{التاريخ}_{coachDocId}).
    // لو لم يُعتمد اليوم لا نرسل ملخصًا؛ وعند الاعتماد لاحقًا يصله إشعار الاعتماد من التطبيق مباشرة.
    const released = await db.collection("coach_day_release").doc(`${today}_${coachDocId}`).get();
    if (!released.exists) { await ref.update({ coachNoticeDone: FieldValue.arrayUnion(u.id) }); continue; }
    const lines = [];
    (await db.collection("available_slots").where("coachId", "==", coachDocId).where("date", "==", today).get())
      .forEach((s) => { const d = s.data(); (d.bookedPlayers || []).forEach((p) => lines.push({ start: d.startTime, player: p.playerName, playerId: p.playerId })); });
    const dropped = new Set(), extra = [];
    let changes = 0;
    (await db.collection("daily_overrides").where("coachDocId", "==", coachDocId).where("date", "==", today).get()).forEach((o) => {
      const d = o.data();
      if (["excuse", "cancel", "move", "replace"].includes(d.type)) { dropped.add(`${d.playerId}|${d.startTime}`); changes++; }
      if (d.type === "replace" && d.inPlayerName) extra.push({ start: d.startTime, player: d.inPlayerName });
    });
    (await db.collection("daily_overrides").where("toCoachDocId", "==", coachDocId).where("toDate", "==", today).get()).forEach((o) => {
      const d = o.data();
      if (["move", "add"].includes(d.type)) { extra.push({ start: d.toStartTime || d.startTime, player: d.playerName }); changes++; }
    });
    const active = [...lines.filter((l) => !dropped.has(`${l.playerId}|${l.start}`)), ...extra]
      .sort((a, b) => minutesOf(a.start) - minutesOf(b.start));
    await ref.update({ coachNoticeDone: FieldValue.arrayUnion(u.id) }); // نعلّم هذا المدرب فقط قبل الإرسال
    if (!active.length) continue;
    const summary = active.slice(0, 6).map((l) => `${l.start} - ${l.player}`).join("\n");
    await notify(u.id, {
      title: "جدول تدريب اليوم متاح",
      body: `لديك ${active.length} حصة اليوم (${today}).\n${summary}${changes ? `\n(يتضمن ${changes} تعديل لهذا اليوم)` : ""}`,
      type: "schedule",
    }, u.data());
    sent++;
  }
  await ref.set({ coachNoticeAllDone: true }, { merge: true });
  console.log("coach daily notices sent:", sent);
}

// ---------- 8) تذكير اللاعبين / أولياء الأمور بحصص اليوم ----------
const REMIND_FROM_HOUR = 7;      // أول إشعار صباحي (7 ص بتوقيت القاهرة)
const REMIND_UNTIL_HOUR = 22;
const REMIND_BEFORE_MIN = 120;   // تذكير قبل الحصة بساعتين
const REMIND_SKIP_IF_MORNING_WITHIN_MIN = 150; // لا تذكير ثانٍ لو وصل الصباحي قبل أقل من ساعتين ونصف
const REMIND_SCAN_EVERY_MIN = 10; // لا يُمسح جدول اليوم أكثر من مرة كل 10 دقائق (توفير قراءات Firestore)
// v86: بين موعدي تذكير لا يُمسح الجدول إلا كل 20 دقيقة (لالتقاط حصص أُضيفت اليوم)؛ وعند حلول موعد تذكير يُمسح فورًا
const REMIND_MAX_STALE_MIN = 20;
const safeKey = (k) => String(k).replace(/[^A-Za-z0-9_]/g, "_");
const fmtClock = (mins) => `${pad(Math.floor(mins / 60) % 24)}:${pad(mins % 60)}`;

async function memberSessionReminders() {
  const now = cairo();
  const hour = now.getHours();
  if (hour < REMIND_FROM_HOUR || hour >= REMIND_UNTIL_HOUR) return;
  const nowMin = hour * 60 + now.getMinutes();
  const today = ymd(now);
  const stRef = db.collection("automation_state").doc(`reminders_${today}`);
  const st = (await stRef.get()).data() || {};
  if (st.scanAt && Date.now() - st.scanAt < REMIND_SCAN_EVERY_MIN * 60000) return;
  if (typeof st.lastStart === "number" && nowMin > st.lastStart) return; // انتهت كل حصص اليوم
  if (st.scanAt && typeof st.nextDueMin === "number" && nowMin < st.nextDueMin
      && Date.now() - st.scanAt < REMIND_MAX_STALE_MIN * 60000) return; // لا تذكير مستحق الآن
  const sent = st.sent || {};

  const entries = new Map(); // `${playerId}|${startMin}` -> حصة
  const dropped = new Set();
  const ovs = new Map();
  for (const snap of [
    await db.collection("daily_overrides").where("date", "==", today).get(),
    await db.collection("daily_overrides").where("toDate", "==", today).get(),
  ]) snap.forEach((d) => ovs.set(d.id, d.data()));

  for (const o of ovs.values()) {
    if (o.date === today && o.playerId && ["excuse", "cancel", "move", "replace"].includes(o.type)) {
      dropped.add(`${o.playerId}|${minutesOf(o.startTime)}`);
    }
  }

  const slots = await db.collection("available_slots").where("date", "==", today).get();
  for (const s of slots.docs) {
    const d = s.data();
    const start = minutesOf(d.startTime);
    for (const p of d.bookedPlayers || []) {
      if (!p.playerId) continue;
      const k = `${p.playerId}|${start}`;
      if (dropped.has(k) || entries.has(k)) continue;
      entries.set(k, {
        playerId: String(p.playerId), playerName: p.playerName || "", bookingId: String(p.bookingId || ""),
        start, startTime: d.startTime || "", sport: d.sport || "", coachName: d.coachName || "", parentId: "",
      });
    }
  }
  // حصص أُضيفت/نُقلت/استُبدلت لهذا اليوم (لها parentId جاهز)
  for (const o of ovs.values()) {
    const isReplace = o.type === "replace";
    const targetDate = o.toDate || (o.type === "add" || isReplace ? o.date : "");
    if (targetDate !== today || !["add", "move", "replace"].includes(o.type)) continue;
    const pid = String((isReplace ? o.inPlayerId : o.playerId) || "");
    if (!pid) continue;
    const st0 = o.toStartTime || o.startTime || "";
    const start = minutesOf(st0);
    const k = `${pid}|${start}`;
    if (entries.has(k)) continue;
    entries.set(k, {
      playerId: pid, playerName: (isReplace ? o.inPlayerName : o.playerName) || "", bookingId: "",
      start, startTime: st0, sport: o.sport || "", coachName: o.toCoachName || o.coachName || "",
      parentId: String((isReplace ? o.inParentId : o.parentId) || ""),
    });
  }

  const upcoming = [...entries.values()].filter((e) => e.start > nowMin);
  const lastStart = Math.max(0, ...[...entries.values()].map((e) => e.start));
  const wantMorning = (e) => !sent[safeKey(`m_${e.playerId}_${e.start}`)];
  const wantBefore = (e) => !sent[safeKey(`r_${e.playerId}_${e.start}`)] && e.start - nowMin <= REMIND_BEFORE_MIN;
  const todo = upcoming.filter((e) => wantMorning(e) || wantBefore(e));
  const marks = {};

  if (todo.length) {
    // 1) parentId للحصص القادمة من الجدول الثابت (من ملف اللاعب)
    const needParent = [...new Set(todo.filter((e) => !e.parentId).map((e) => e.playerId))];
    const parentOf = new Map();
    for (let i = 0; i < needParent.length; i += 30) {
      const refs = needParent.slice(i, i + 30).map((id) => db.collection("players").doc(id));
      for (const d of await db.getAll(...refs)) if (d.exists) parentOf.set(d.id, String(d.data().parentId || ""));
    }
    // 2) لا تذكير إلا لحجز مؤكد (أو إيصاله قيد المراجعة)؛ المعلّق/الملغى يُستبعد
    const bookingIds = [...new Set(todo.map((e) => e.bookingId).filter((id) => id && !id.startsWith("repl_")))];
    const okBooking = new Set();
    for (let i = 0; i < bookingIds.length; i += 30) {
      const refs = bookingIds.slice(i, i + 30).map((id) => db.collection("bookings").doc(id));
      for (const d of await db.getAll(...refs)) {
        if (d.exists && ["confirmed", "paymentSubmitted"].includes(d.data().status)) okBooking.add(d.id);
      }
    }
    const valid = todo.filter((e) => {
      if (!e.parentId) e.parentId = parentOf.get(e.playerId) || "";
      if (!e.parentId) return false;
      return !e.bookingId || e.bookingId.startsWith("repl_") || okBooking.has(e.bookingId);
    });

    // سجّل أولًا ثم أرسل: لا يتكرر الإشعار أبدًا
    const byParentMorning = new Map();
    for (const e of valid) {
      if (wantMorning(e)) {
        marks[safeKey(`m_${e.playerId}_${e.start}`)] = Date.now();
        if (!byParentMorning.has(e.parentId)) byParentMorning.set(e.parentId, []);
        byParentMorning.get(e.parentId).push(e);
      }
    }
    const before = [];
    for (const e of valid) {
      if (!wantBefore(e)) continue;
      marks[safeKey(`r_${e.playerId}_${e.start}`)] = Date.now();
      const morningAt = sent[safeKey(`pm_${e.parentId}`)];
      const justToldMorning = byParentMorning.has(e.parentId) || (morningAt && Date.now() - morningAt < REMIND_SKIP_IF_MORNING_WITHIN_MIN * 60000);
      if (!justToldMorning && e.start - nowMin >= 15) before.push(e);
    }
    for (const pid of byParentMorning.keys()) marks[safeKey(`pm_${pid}`)] = Date.now();
    // الحصص التي فات وقت إشعارها تُعلَّم أيضًا فلا تُعاد قراءتها كل مرة
    for (const e of entries.values()) {
      if (e.start <= nowMin) { marks[safeKey(`m_${e.playerId}_${e.start}`)] = 1; marks[safeKey(`r_${e.playerId}_${e.start}`)] = 1; }
    }
    if (Object.keys(marks).length) await stRef.set({ sent: marks }, { merge: true });

    for (const [parent, list] of byParentMorning) {
      list.sort((a, b) => a.start - b.start);
      const ar = list.map((e) => `• ${e.playerName || "اللاعب"} — ${fmtClock(e.start)}${e.sport ? ` (${SPORT_AR[e.sport] || e.sport})` : ""}${e.coachName ? ` مع ${e.coachName}` : ""}`).join("\n");
      const en = list.map((e) => `• ${e.playerName || "Player"} — ${fmtClock(e.start)}${e.sport ? ` (${e.sport})` : ""}${e.coachName ? ` with ${e.coachName}` : ""}`).join("\n");
      await notify(parent, {
        title: list.length > 1 ? `📅 لديك ${list.length} حصص تدريب اليوم` : "📅 لديك حصة تدريب اليوم",
        titleEn: list.length > 1 ? `📅 You have ${list.length} training sessions today` : "📅 You have a training session today",
        body: `${ar}\nنراك في الموعد، وإذا تعذّر الحضور فاعتذر مبكرًا من التطبيق.`,
        bodyEn: `${en}\nSee you there — if you cannot attend, please apologize early from the app.`,
        type: "schedule",
      });
    }
    for (const e of before) {
      const diff = e.start - nowMin;
      const whenAr = diff >= 100 ? "بعد ساعتين تقريبًا" : `بعد ${diff} دقيقة`;
      const whenEn = diff >= 100 ? "in about 2 hours" : `in ${diff} minutes`;
      await notify(e.parentId, {
        title: "⏰ تذكير بحصة التدريب", titleEn: "⏰ Training reminder",
        body: `تبدأ حصة ${e.playerName || "اللاعب"} الساعة ${fmtClock(e.start)} (${whenAr})${e.coachName ? ` مع ${e.coachName}` : ""}.`,
        bodyEn: `${e.playerName || "Player"}'s session starts at ${fmtClock(e.start)} (${whenEn})${e.coachName ? ` with ${e.coachName}` : ""}.`,
        type: "schedule",
      });
    }
    console.log("session reminders — morning:", byParentMorning.size, "before:", before.length);
  }
  // v86: أقرب موعد "تذكير قبل الحصة" قادم؛ حتى يحين لا داعي لمسح الجدول (إلا الفحص الاحتياطي كل 20 دقيقة)
  const allSent = { ...sent, ...marks };
  let nextDueMin = 1e9;
  for (const e of upcoming) {
    if (allSent[safeKey(`r_${e.playerId}_${e.start}`)]) continue;
    const t = e.start - REMIND_BEFORE_MIN;
    if (t > nowMin && t < nextDueMin) nextDueMin = t;
  }
  await stRef.set({ scanAt: Date.now(), lastStart, nextDueMin }, { merge: true });
}

// ---------- حذف حسابات الدخول نهائياً ----------
// الأدمن يحذف العضو من التطبيق فيُكتب طلب في deleted_accounts؛ هنا يُحذف حساب الدخول نفسه (Firebase Authentication) ثم يُمسح الطلب،
// فلا يبقى أي أثر ويمكن تسجيل نفس الرقم من جديد. (التطبيق نفسه لا يستطيع حذف حساب دخول شخص آخر.)
async function purgeDeletedAuthUsers() {
  const snap = await db.collection("deleted_accounts").limit(50).get();
  if (snap.empty) return;
  let done = 0;
  for (const d of snap.docs) {
    const uid = d.id;
    try {
      // أمان: لا يُحذف حساب أدمن أبداً حتى لو وصل طلب بالخطأ
      const prof = await db.collection("users").doc(uid).get();
      if (prof.exists && prof.data().role === "admin") { await d.ref.delete(); continue; }
    } catch (_) {}
    let ok = true;
    try { await admin.auth().deleteUser(uid); }
    catch (e) {
      if (e.code !== "auth/user-not-found") { ok = false; console.error("auth purge failed:", uid, e.code || e.message); }
    }
    if (ok) { await d.ref.delete(); done++; }
  }
  console.log("auth accounts purged:", done);
}

// ---------- فحص الحسابات (عند الطلب فقط) ----------
// يقارن حسابات الدخول (Authentication) بملفات الأعضاء في التطبيق ويكتب التقرير في admin_tools/auth_audit_report.
// يعمل فقط عندما يضغط الأدمن «فحص الآن» حتى لا يستهلك قراءات Firestore كل 5 دقائق.
async function auditAuthUsers() {
  const reqRef = db.collection("admin_tools").doc("auth_audit_request");
  const req = await reqRef.get();
  if (!req.exists || req.data().status !== "pending") return;

  const authUsers = [];
  let token;
  do {
    const page = await admin.auth().listUsers(1000, token);
    authUsers.push(...page.users);
    token = page.pageToken;
  } while (token);

  const profSnap = await db.collection("users").select("fullName", "name", "phone", "role", "email").get();
  const profiles = new Map(profSnap.docs.map((d) => [d.id, d.data()]));
  const authIds = new Set(authUsers.map((u) => u.uid));
  const GRACE_MS = 2 * 3600 * 1000; // من أنشأ حسابه قبل ساعتين فقط قد يكون يكمل التسجيل الآن
  const now = Date.now();
  const ms = (t) => (t ? new Date(t).getTime() : 0);

  const authOnlyAll = authUsers
    .filter((u) => !profiles.has(u.uid) && now - ms(u.metadata.creationTime) > GRACE_MS)
    .map((u) => ({ uid: u.uid, email: u.email || "", phone: u.phoneNumber || "", createdAt: ms(u.metadata.creationTime), lastSignInAt: ms(u.metadata.lastSignInTime) }))
    .sort((a, b) => a.createdAt - b.createdAt);
  const appOnlyAll = [...profiles.entries()]
    .filter(([id]) => !authIds.has(id))
    .map(([id, p]) => ({ uid: id, name: p.fullName || p.name || "", phone: p.phone || "", role: p.role || "", email: p.email || "" }));

  const LIMIT = 300;
  await db.collection("admin_tools").doc("auth_audit_report").set({
    generatedAt: FieldValue.serverTimestamp(),
    authCount: authUsers.length,
    usersCount: profiles.size,
    authOnly: authOnlyAll.slice(0, LIMIT),
    appOnly: appOnlyAll.slice(0, LIMIT),
    truncated: authOnlyAll.length > LIMIT || appOnlyAll.length > LIMIT,
  });
  await reqRef.set({ status: "done", doneAt: FieldValue.serverTimestamp() }, { merge: true });
  console.log("auth audit:", authUsers.length, "auth accounts,", profiles.size, "profiles,", authOnlyAll.length, "without profile,", appOnlyAll.length, "without sign-in");
}

async function withRetry(job, tries = 3) {
  for (let i = 1; i <= tries; i++) {
    try { await job(); return null; }
    catch (e) {
      console.error(`${job.name} attempt ${i}/${tries} failed:`, e.message);
      _runCache.clear(); // المحاولة التالية (والمهام التالية) تقرأ بيانات حديثة
      if (i === tries) return e;
      await new Promise((r) => setTimeout(r, 3000 * i));
    }
  }
}

// وضع الفحص: يقرأ فقط ويطبع تقريرًا، بدون أي تعديل على البيانات ولا إرسال إشعارات
// v86: يستخدم count (قراءة واحدة لكل 1000 وثيقة) بدل قراءة كل الوثائق
async function checkMode() {
  console.log("=== وضع الفحص (لا يتم تعديل أي بيانات) ===");
  const cnt = async (col, f, op, v) => countOf(db.collection(col).where(f, op, v));
  const cfg = await db.collection("system_settings").doc("academy_config").get();
  console.log("إعدادات الأكاديمية (academy_config):", cfg.exists ? "موجودة ✅" : "غير موجودة (ستُستخدم القيم الافتراضية) ⚠️");
  console.log("أسرار OneSignal:", process.env.ONESIGNAL_APP_ID && process.env.ONESIGNAL_REST_KEY ? "موجودة ✅" : "ناقصة ⚠️ (لن تصل إشعارات Push، وستظهر داخل التطبيق فقط)");
  console.log("عدد الأدمن المستلمين للتنبيهات:", await cnt("users", "role", "in", ["admin", "technicalManager"]));
  console.log("طلبات متجر في طابور البائعين:", await cnt("shop_orders", "fwdState", "==", "active"));
  console.log("طلبات متجر بانتظار السداد:", await cnt("shop_orders", "status", "==", "approvedAwaitingPayment"));
  console.log("حجوزات بانتظار السداد:", await cnt("bookings", "status", "==", "approvedAwaitingPayment"));
  console.log("حجوزات بانتظار التثبيت:", await cnt("bookings", "status", "==", "awaitingConfirmation"));
  console.log("حجوزات إيصالها بانتظار مراجعة الأدمن (لن تُلغى):", await cnt("bookings", "status", "==", "paymentSubmitted"));
  for (const st of ["pending", "open", "accepted", "rejected"]) console.log(`عروض بدلاء بحالة ${st}:`, await cnt("replacement_offers", "status", "==", st));
  console.log("قائمة الانتظار (waiting):", await cnt("waitlist", "status", "==", "waiting"));
  console.log("=== انتهى الفحص بنجاح ✅ ===");
}

// ---------- 9) تقييم الحصص: إشعار للمدرب بعد كل حصة + تذكير نهاية اليوم ----------
// المفتاح نفسه في التطبيق (EvalGate.keyOf) — لا تغيّر الصيغة في أحد الطرفين فقط.
const EVAL_EOD_GRACE_MIN = 30;   // نهاية اليوم = بعد آخر حصة للمدرب بنصف ساعة (نفس ثابت التطبيق)
const EVAL_RESCAN_MIN = 60;      // إعادة فحص دورية لالتقاط تعديلات الجدول المتأخرة
const evalKey = (date, start, playerId) => {
  const t = minutesOf(start);
  return `${date}_${pad(Math.floor(t / 60))}${pad(t % 60)}_${String(playerId).replace(/[^A-Za-z0-9]/g, "_")}`;
};

// حصص المدرب الفعلية لهذا اليوم بعد التعديلات (اعتذار/إلغاء/نقل/استبدال لاعب لهذا اليوم)
async function coachTodaySessions(coachDocId, today) {
  const ovs = new Map();
  for (const snap of [
    await db.collection("daily_overrides").where("coachDocId", "==", coachDocId).where("date", "==", today).get(),
    await db.collection("daily_overrides").where("toCoachDocId", "==", coachDocId).where("toDate", "==", today).get(),
    await db.collection("daily_overrides").where("coachDocId", "==", coachDocId).where("toDate", "==", today).get(),
  ]) snap.forEach((d) => ovs.set(d.id, d.data()));

  const dropped = new Set();
  for (const o of ovs.values()) {
    if (o.date === today && o.playerId && ["excuse", "cancel", "move", "replace"].includes(o.type)) {
      dropped.add(`${o.playerId}|${minutesOf(o.startTime)}`);
    }
  }
  const out = new Map();
  const add = (s) => {
    const startMin = minutesOf(s.startTime);
    let endMin = s.endTime ? minutesOf(s.endTime) : 0;
    if (endMin <= startMin) endMin = startMin + 60;
    const key = evalKey(today, s.startTime, s.playerId);
    if (!out.has(key)) out.set(key, { ...s, startMin, endMin, key });
  };
  const slots = await db.collection("available_slots").where("coachId", "==", coachDocId).where("date", "==", today).get();
  for (const sl of slots.docs) {
    const d = sl.data();
    for (const p of d.bookedPlayers || []) {
      if (!p.playerId) continue;
      if (dropped.has(`${p.playerId}|${minutesOf(d.startTime)}`)) continue;
      add({ playerId: String(p.playerId), playerName: p.playerName || "", startTime: d.startTime || "", endTime: d.endTime || "", sport: d.sport || "" });
    }
  }
  // حصص نُقلت/أُضيفت/حلّ فيها لاعب بديل لهذا اليوم → اللاعب الذي يتدرب فعلًا هو من يُقيَّم
  for (const o of ovs.values()) {
    if (!["add", "move", "replace"].includes(o.type)) continue;
    const isRepl = o.type === "replace";
    const target = o.toDate || (o.type === "add" || isRepl ? o.date : "");
    if (target !== today) continue;
    if (o.toCoachDocId && o.toCoachDocId !== coachDocId) continue; // نُقلت لمدرب آخر
    const pid = String((isRepl ? o.inPlayerId : o.playerId) || "");
    if (!pid) continue;
    add({
      playerId: pid, playerName: (isRepl ? o.inPlayerName : o.playerName) || "",
      startTime: o.toStartTime || o.startTime || "", endTime: o.toEndTime || o.endTime || "", sport: o.sport || "",
    });
  }
  return [...out.values()].sort((a, b) => a.startMin - b.startMin);
}

async function coachEvaluationPrompts() {
  const now = cairo();
  const hour = now.getHours();
  if (hour < 7) return;
  const nowMin = hour * 60 + now.getMinutes();
  const today = ymd(now);
  const stRef = db.collection("automation_state").doc(`evalprompts_${today}`);
  const st = (await stRef.get()).data() || {};
  // لا فحص إلا عند انتهاء حصة (أو نهاية اليوم) أو كل ساعة كحد أقصى
  if (st.scanAt && Date.now() - st.scanAt < EVAL_RESCAN_MIN * 60000 && typeof st.nextEndMin === "number" && nowMin < st.nextEndMin) return;
  const cfg = await academyConfig();
  if (cfg.evalMandatory === false) return;

  const sent = st.sent || {};
  const coaches = await coachUsers();
  let nextEnd = Infinity;
  const jobs = [];
  for (const u of coaches.docs) {
    const coachDocId = u.data().coachDocId;
    if (!coachDocId) continue;
    // v72: المدرب لا يرى جدول اليوم (ولا تسمح له القواعد بقراءته) قبل اعتماد الإدارة، فلا نطلب منه تقييمًا
    if (!(await db.collection("coach_day_release").doc(`${today}_${coachDocId}`).get()).exists) continue;
    const sessions = await coachTodaySessions(coachDocId, today);
    if (!sessions.length) continue;
    const ledger = ((await db.collection("coach_eval_state").doc(u.id).get()).data() || {}).done || {};
    const eodAt = Math.max(...sessions.map((s) => s.endMin)) + EVAL_EOD_GRACE_MIN;
    for (const s of sessions) if (s.endMin > nowMin) nextEnd = Math.min(nextEnd, s.endMin);
    if (eodAt > nowMin) nextEnd = Math.min(nextEnd, eodAt);

    const ended = sessions.filter((s) => s.endMin <= nowMin);
    const unevaluated = ended.filter((s) => !ledger[s.key]);
    const fresh = unevaluated.filter((s) => !sent[safeKey(`p_${s.key}`)]);
    if (!fresh.length) {
      // نهاية اليوم والتقييمات ما زالت ناقصة → تذكير واحد
      if (nowMin >= eodAt && unevaluated.length && !sent[safeKey(`eod_${u.id}`)]) {
        jobs.push({ uid: u.id, data: u.data(), marks: { [safeKey(`eod_${u.id}`)]: Date.now() }, msg: eodMessage(unevaluated, today) });
      }
      continue;
    }
    const marks = {};
    for (const s of fresh) marks[safeKey(`p_${s.key}`)] = Date.now();
    if (nowMin >= eodAt) {
      marks[safeKey(`eod_${u.id}`)] = Date.now();
      jobs.push({ uid: u.id, data: u.data(), marks, msg: eodMessage(unevaluated, today) });
      continue;
    }
    const groups = new Map(); // حصة واحدة (نفس الوقت) = إشعار واحد
    for (const s of fresh) { if (!groups.has(s.startMin)) groups.set(s.startMin, []); groups.get(s.startMin).push(s); }
    const list = [...groups.values()];
    if (list.length > 3) {
      jobs.push({ uid: u.id, data: u.data(), marks, msg: eodMessage(fresh, today, true) });
    } else {
      list.forEach((g, i) => jobs.push({ uid: u.id, data: u.data(), marks: i === 0 ? marks : {}, msg: sessionMessage(g) }));
    }
  }
  // سجّل أولًا ثم أرسل: لا يتكرر الإشعار أبدًا
  const allMarks = {};
  for (const j of jobs) Object.assign(allMarks, j.marks);
  await stRef.set({ sent: allMarks, scanAt: Date.now(), nextEndMin: Number.isFinite(nextEnd) ? nextEnd : 1e9 }, { merge: true });
  for (const j of jobs) await notify(j.uid, j.msg, j.data);
  console.log("coach evaluation prompts sent:", jobs.length);
}

function sessionMessage(group) {
  const first = group[0];
  const sport = SPORT_AR[first.sport] || first.sport || "";
  if (group.length === 1) {
    return {
      title: `قيّم اللاعب: ${first.playerName}`, titleEn: `Evaluate player: ${first.playerName}`,
      body: `انتهت حصة ${first.startTime}${sport ? ` (${sport})` : ""}. اضغط لتقييمه الآن.`,
      bodyEn: `The ${first.startTime} session has ended. Tap to evaluate now.`,
      type: "evaluation", relatedId: first.key, action: "evaluate",
    };
  }
  const names = group.slice(0, 4).map((s) => s.playerName).join("، ");
  return {
    title: `قيّم لاعبي حصة ${first.startTime} (${group.length})`, titleEn: `Evaluate the ${first.startTime} session (${group.length})`,
    body: `انتهت الحصة. اللاعبون: ${names}. اضغط للتقييم الآن.`,
    bodyEn: `The session has ended. Tap to evaluate your players now.`,
    type: "evaluation", relatedId: first.key, action: "evaluate",
  };
}

function eodMessage(list, today, soft) {
  const n = list.length;
  return {
    title: soft ? `لديك ${n} تقييمات جديدة` : "أكمل تقييمات اليوم",
    titleEn: soft ? `You have ${n} new evaluations` : "Finish today's evaluations",
    body: soft
      ? `انتهت عدة حصص. اضغط لتقييم اللاعبين.`
      : `بقي ${n} تقييم لحصص انتهت. أكملها الآن، وإلا يُحجب جدولك حتى تكتمل.`,
    bodyEn: soft
      ? `Several sessions have ended. Tap to evaluate your players.`
      : `${n} evaluation(s) left for finished sessions. Finish them now or your schedule stays hidden until done.`,
    type: "evaluation", relatedId: list[0].key, action: "evaluate",
  };
}

// ---------- 11) تذكير الأدمن باعتماد جداول المدربين لغد ----------
// كل يوم مستقل بذاته: المدرب لا يرى يومًا إلا بعد اعتماد الإدارة له (coach_day_release/{التاريخ}_{coachDocId}).
// الاعتماد لغد يبدأ من 6 م. أول تذكير 6 م، ثم متابعة 9 م إن بقي من لم يُعتمد جدوله.
const APPROVAL_REMIND_HOURS = [18, 21];
async function adminApprovalReminder() {
  const now = cairo();
  const hour = now.getHours();
  const slot = APPROVAL_REMIND_HOURS.filter((h) => hour >= h).pop();
  if (slot === undefined) return;
  const target = ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
  const ref = serverStateRef();
  const key = `${target}|${slot}`;
  if ((await serverState()).approvalRemindKey === key) return;
  // مدربو الغد الذين لديهم لاعبون محجوزون
  const byCoach = new Map();
  (await db.collection("available_slots").where("date", "==", target).get()).forEach((s) => {
    const d = s.data();
    if (d.coachId && (d.bookedPlayers || []).length) byCoach.set(String(d.coachId), d.coachName || "");
  });
  const released = new Set();
  (await db.collection("coach_day_release").where("date", "==", target).get()).forEach((r) => released.add(String(r.data().coachDocId || "")));
  const pending = [...byCoach.entries()].filter(([id]) => !released.has(id));
  await ref.set({ approvalRemindKey: key }, { merge: true }); // سجّل أولًا: لا يتكرر الإشعار
  if (!pending.length) return;
  const names = pending.map(([, n]) => n).filter(Boolean).slice(0, 4).join("، ");
  await notifyAdmins({
    title: "اعتمد جداول المدربين لغد",
    titleEn: "Approve tomorrow's coach schedules",
    body: `${pending.length} مدرب بانتظار الاعتماد (${target})${names ? `: ${names}` : ""}. افتح «اعتماد جدول المدربين».`,
    bodyEn: `${pending.length} coach(es) are waiting for approval (${target}).`,
    type: "schedule",
    action: "coachRelease",
  });
  console.log("approval reminder sent:", pending.length);
}

// ---------- 12) فريق كل مدرب (coach_players) ----------
// القواعد صارت تحجب عن المدرب غير الأيام المعتمدة، فلم يعد التطبيق يقدر على حساب قائمة لاعبيه من كل الحصص.
// نحسبها هنا من حصص آخر 60 يومًا وما بعدها.
// v86: مرة واحدة يوميًا (كانت مرتين) وبعد تجدد حصة Firestore (منتصف ليل كاليفورنيا = 10 ص بتوقيت القاهرة)،
// لأنها أثقل مهمة (تقرأ حصص شهرين كاملين).
const TEAM_SYNC_FROM_HOUR = 10;
async function syncCoachTeams() {
  const now = cairo();
  if (now.getHours() < TEAM_SYNC_FROM_HOUR) return;
  const today = ymd(now);
  const ref = serverStateRef();
  if ((await serverState()).teamSyncDay === today) return;
  await ref.set({ teamSyncDay: today, teamSyncAt: Date.now() }, { merge: true });
  const from = ymd(new Date(now.getTime() - 60 * 24 * 3600 * 1000));
  const byCoach = new Map();
  (await db.collection("available_slots").where("date", ">=", from).get()).forEach((s) => {
    const d = s.data();
    if (!d.coachId) return;
    const key = String(d.coachId);
    if (!byCoach.has(key)) byCoach.set(key, new Set());
    for (const p of d.bookedPlayers || []) if (p && p.playerId) byCoach.get(key).add(String(p.playerId));
  });
  const coaches = await coachUsers();
  let changed = 0;
  for (const u of coaches.docs) {
    const coachDocId = u.data().coachDocId;
    if (!coachDocId) continue;
    const list = [...(byCoach.get(String(coachDocId)) || [])].sort();
    const tRef = db.collection("coach_players").doc(u.id);
    const cur = (await tRef.get()).data() || {};
    if ([...(cur.playerIds || [])].map(String).sort().join(",") === list.join(",")) continue;
    await tRef.set({ coachDocId, coachName: u.data().fullName || u.data().name || "", playerIds: list, updatedAt: FieldValue.serverTimestamp() });
    changed++;
  }
  console.log("coach teams synced:", changed);
}

(async () => {
  if (process.env.MODE === "check") { await checkMode(); return; }
  const jobs = [purgeDeletedAuthUsers, auditAuthUsers, sweepVendorQueue, deleteUnpaidShopOrders, expireUnpaidBookings, processPenalties, processMonthlyOverdue, runMonthlyCycle, sweepReplacements, coachDailyNotice, memberSessionReminders, coachEvaluationPrompts, adminApprovalReminder, syncCoachTeams];
  const failed = [];
  for (const job of jobs) {
    const err = await withRetry(job);
    if (err) failed.push(`${job.name}: ${err.message}`.slice(0, 200));
  }
  // نبض التشغيل: تقدر تراجع system_settings/automation_status لتتأكد أن السكربت يعمل
  try {
    await db.collection("system_settings").doc("automation_status").set({
      lastRunAt: FieldValue.serverTimestamp(), ok: failed.length === 0, failedJobs: failed,
      ...(failed.length === 0 ? { lastSuccessAt: FieldValue.serverTimestamp() } : {}),
    }, { merge: true });
  } catch (e) { console.error("heartbeat failed:", e.message); }
  if (failed.length) { console.error("FAILED JOBS:", failed); process.exitCode = 1; }
})();
