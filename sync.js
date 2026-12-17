/* Writer's Desk — ซิงค์ข้อมูลกับ Supabase (ไม่ต้องใช้ไลบรารี) + ลงทะเบียน PWA
 * หลักการ: ตัวแอพยังบันทึกลง localStorage ตามเดิม ไฟล์นี้ดักการเขียนแล้วอัปโหลดขึ้น Supabase
 * (แถวเดียวต่อผู้ใช้) และดึงข้อมูลลงมาเมื่อเปิดแอพ/กลับมาที่แอพ */
(function () {
  "use strict";

  /* ---------- PWA ---------- */
  if ("serviceWorker" in navigator && location.protocol.indexOf("http") === 0) {
    addEventListener("load", function () {
      navigator.serviceWorker.register("sw.js").catch(function () {});
    });
  }

  if (document.readyState === "loading") document.write('<script src="mobile.js"><\/script>');

  var CFG = window.WD_CONFIG || {};
  if (!CFG.url || !CFG.anonKey || /YOUR-/.test(CFG.url + CFG.anonKey)) return; // ยังไม่ตั้งค่า → ใช้แบบในเครื่องอย่างเดียว

  var KEYS = ["writerdesk.v1", "writerdesk.chibi.v1", "maqine_bank_v1"]; // maqine_bank_v1 = ข้อมูลบัญชีธนาคารในหน้าใบเสนอราคา
  var AUTH_K = "wd.sync.auth", META_K = "wd.sync.meta";
  var proto = Storage.prototype;
  var rawSet = proto.setItem, rawGet = proto.getItem, rawRemove = proto.removeItem;

  function lget(k) { try { return rawGet.call(localStorage, k); } catch (e) { return null; } }
  function lset(k, v) { try { rawSet.call(localStorage, k, v); } catch (e) {} }
  function ldel(k) { try { rawRemove.call(localStorage, k); } catch (e) {} }
  function jget(k, d) { try { var v = lget(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }

  var meta = jget(META_K, { remoteTs: null, dirty: false });
  var session = jget(AUTH_K, null);
  var hadLocalAtBoot = KEYS.some(function (k) { return lget(k) !== null; });
  var applying = false;
  var version = 0, pushTimer = null, lastPull = 0, lastOk = null, state = "idle", stateMsg = "";

  function saveMeta() { lset(META_K, JSON.stringify(meta)); }

  /* ---------- ดักการบันทึกของแอพ ---------- */
  proto.setItem = function (k, v) {
    if (this === localStorage && KEYS.indexOf(k) > -1) {
      if (applying) return;               // กำลังรับข้อมูลจากคลาวด์: ห้ามแอพเขียนข้อมูลเก่าทับ
      var old = lget(k);
      rawSet.call(this, k, v);
      if (old !== String(v)) { version++; meta.dirty = true; saveMeta(); setState("pending"); schedulePush(); }
      return;
    }
    return rawSet.apply(this, arguments);
  };

  function snapshot() {
    var d = {};
    KEYS.forEach(function (k) { var v = lget(k); if (v !== null) d[k] = v; });
    return d;
  }

  /* ---------- Auth ---------- */
  function setSession(j) {
    session = {
      access_token: j.access_token,
      refresh_token: j.refresh_token,
      expires_at: j.expires_at || Math.floor(Date.now() / 1000) + (j.expires_in || 3600),
      user_id: (j.user && j.user.id) || (session && session.user_id)
    };
    lset(AUTH_K, JSON.stringify(session));
  }
  function authPost(grant, body) {
    return fetch(CFG.url + "/auth/v1/token?grant_type=" + grant, {
      method: "POST",
      headers: { apikey: CFG.anonKey, "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
  }
  function login(email, password) {
    return authPost("password", { email: email, password: password }).then(function (r) {
      return r.json().then(function (j) {
        if (!r.ok) throw new Error(j.msg || j.error_description || j.error || "เข้าสู่ระบบไม่สำเร็จ");
        setSession(j);
      });
    });
  }
  function refresh() {
    return authPost("refresh_token", { refresh_token: session.refresh_token }).then(function (r) {
      if (r.status === 400 || r.status === 401 || r.status === 403) { session = null; ldel(AUTH_K); throw { auth: true }; }
      if (!r.ok) throw new Error("refresh " + r.status);
      return r.json().then(setSession);
    });
  }
  function ensureToken() {
    if (!session) return Promise.reject({ auth: true });
    if (session.expires_at - 60 > Date.now() / 1000) return Promise.resolve();
    return refresh();
  }

  /* ---------- REST ---------- */
  function rest(method, query, body, prefer, retried) {
    return ensureToken().then(function () {
      var h = { apikey: CFG.anonKey, Authorization: "Bearer " + session.access_token, "Content-Type": "application/json" };
      if (prefer) h.Prefer = prefer;
      return fetch(CFG.url + "/rest/v1/writer_desk" + query, {
        method: method, headers: h, body: body ? JSON.stringify(body) : undefined
      });
    }).then(function (r) {
      if (r.status === 401) {
        if (!retried && session) { session.expires_at = 0; return rest(method, query, body, prefer, true); }
        session = null; ldel(AUTH_K); throw { auth: true };
      }
      return r;
    });
  }

  /* ---------- Sync logic ---------- */
  var chain = Promise.resolve();
  function enqueue(fn) { chain = chain.then(fn).catch(handleErr); return chain; }

  function handleErr(e) {
    if (e && e.auth) { setState("login"); showLogin(); return; }
    if (!navigator.onLine) setState("offline");
    else setState("error", (e && e.message) || String(e));
  }

  function commit(row, startVer) {
    meta.remoteTs = row.updated_at;
    if (version === startVer) meta.dirty = false;
    saveMeta();
    lastOk = new Date();
    if (version !== startVer) { setState("pending"); schedulePush(); } else setState("ok");
  }

  function applyRemote(row) {
    var d = row.data || {};
    applying = true;                      // แอพจะพยายามบันทึกข้อมูลเก่าตอนปิดหน้า (pagehide) → ต้องกันไว้
    var old = lget(KEYS[0]);
    if (old && old !== d[KEYS[0]]) lset("wd.sync.bak", JSON.stringify({ at: new Date().toISOString(), v: old }));
    KEYS.forEach(function (k) { if (typeof d[k] === "string") lset(k, d[k]); });
    meta.remoteTs = row.updated_at; meta.dirty = false; saveMeta();
    location.reload();
    return new Promise(function () {}); // รอรีโหลด
  }

  function handleRemote(row) {
    if (meta.remoteTs === row.updated_at) return meta.dirty ? push() : (setState("ok"), lastOk = new Date());
    var conflict = (meta.dirty && meta.remoteTs) || (hadLocalAtBoot && !meta.remoteTs);
    if (!conflict) return applyRemote(row);
    return askConflict(row).then(function (choice) {
      if (choice === "cloud") return applyRemote(row);
      meta.remoteTs = row.updated_at; meta.dirty = true; saveMeta();
      return push();
    });
  }

  function pull() {
    setState("syncing");
    lastPull = Date.now();
    return rest("GET", "?select=data,updated_at&limit=1").then(function (r) {
      if (!r.ok) throw new Error("ดึงข้อมูลไม่สำเร็จ (" + r.status + ")");
      return r.json();
    }).then(function (rows) {
      if (!rows.length) return push();
      return handleRemote(rows[0]);
    });
  }

  function push() {
    setState("syncing");
    var startVer = version, data = snapshot();
    if (!meta.remoteTs) {
      return rest("POST", "", { data: data }, "return=representation").then(function (r) {
        if (r.status === 409) return rest("GET", "?select=data,updated_at&limit=1").then(function (g) { return g.json(); }).then(function (rows) { return rows.length ? handleRemote(rows[0]) : null; });
        if (!r.ok) throw new Error("อัปโหลดไม่สำเร็จ (" + r.status + ")");
        return r.json().then(function (rows) { commit(rows[0], startVer); });
      });
    }
    return rest("PATCH", "?updated_at=eq." + encodeURIComponent(meta.remoteTs), { data: data }, "return=representation").then(function (r) {
      if (!r.ok) throw new Error("อัปโหลดไม่สำเร็จ (" + r.status + ")");
      return r.json();
    }).then(function (rows) {
      if (rows.length) return commit(rows[0], startVer);
      // ไม่มีแถวที่ตรงเงื่อนไข: อาจมีเครื่องอื่นแก้ไปก่อน → ดึงมาเทียบ
      return rest("GET", "?select=data,updated_at&limit=1").then(function (g) { return g.json(); }).then(function (cur) {
        if (!cur.length || cur[0].updated_at !== meta.remoteTs) return cur.length ? handleRemote(cur[0]) : null;
        return rest("PATCH", "?user_id=eq." + encodeURIComponent(session.user_id), { data: data }, "return=representation")
          .then(function (r2) { return r2.json(); }).then(function (r2rows) { if (r2rows.length) commit(r2rows[0], startVer); });
      });
    });
  }

  function forceUp() {
    return enqueue(function () {
      setState("syncing");
      var startVer = version, data = snapshot();
      return rest("GET", "?select=updated_at&limit=1").then(function (r) { return r.json(); }).then(function (rows) {
        if (!rows.length) { meta.remoteTs = null; return push(); }
        return rest("PATCH", "?user_id=eq." + encodeURIComponent(session.user_id), { data: data }, "return=representation")
          .then(function (r) { if (!r.ok) throw new Error("อัปโหลดไม่สำเร็จ (" + r.status + ")"); return r.json(); })
          .then(function (rows2) { commit(rows2[0], startVer); });
      });
    });
  }
  function forceDown() {
    return enqueue(function () {
      setState("syncing");
      return rest("GET", "?select=data,updated_at&limit=1").then(function (r) { return r.json(); }).then(function (rows) {
        if (!rows.length) throw new Error("ยังไม่มีข้อมูลบนคลาวด์");
        return applyRemote(rows[0]);
      });
    });
  }
  function ask(title, text, yes) {
    return new Promise(function (resolve) {
      var box = el("div", { "class": "m" }, "<h2>" + title + "</h2><p class='h'>" + text + "</p>" +
        "<div class='r'><button class='wdb pri' data-c='1'>" + yes + "</button><button class='wdb' data-c='0'>ยกเลิก</button></div>");
      box.onclick = function (ev) {
        var c = ev.target.getAttribute && ev.target.getAttribute("data-c");
        if (c !== null && c !== undefined) { hideOv(); resolve(c === "1"); }
      };
      ui.ov.className = "show"; ui.ov.innerHTML = ""; ui.ov.appendChild(box);
    });
  }
  if (window.WD_TEST) window.__wd = { forceUp: forceUp, forceDown: forceDown, pull: function () { return enqueue(pull); } };

  function schedulePush() {
    clearTimeout(pushTimer);
    pushTimer = setTimeout(function () {
      if (session) enqueue(function () { return meta.dirty ? push() : null; });
    }, 4000);
  }
  function syncNow() { if (session) return enqueue(pull); showLogin(); }

  /* ---------- UI ---------- */
  var ui = {};
  var css = "#wdSync{position:fixed;left:10px;bottom:calc(10px + env(safe-area-inset-bottom,0px));z-index:44;width:30px;height:30px;border-radius:50%;border:2px solid #66517E;background:#9DC094;color:#3A2C4C;font:600 14px Prompt,sans-serif;display:flex;align-items:center;justify-content:center;cursor:pointer;padding:0;box-shadow:2px 2px 0 #66517E;opacity:.9}" +
    "#wdSync[data-s=pending],#wdSync[data-s=syncing]{background:#F6DF8E}#wdSync[data-s=error]{background:#E8A0A0}#wdSync[data-s=offline],#wdSync[data-s=login],#wdSync[data-s=idle]{background:#d9d2e3}" +
    "#wdMenu{position:fixed;left:10px;bottom:calc(48px + env(safe-area-inset-bottom,0px));z-index:44;min-width:210px;max-width:80vw;background:#FBF9FE;border:2px solid #66517E;border-radius:14px;box-shadow:4px 4px 0 #66517E;padding:10px;display:none;font:13px 'Noto Sans Thai',sans-serif;color:#3A2C4C}" +
    "#wdMenu.show{display:block}#wdMenu p{margin:0 0 8px}#wdMenu .r{display:flex;gap:6px;flex-wrap:wrap}" +
    ".wdb{border:2px solid #66517E;background:#FBF9FE;border-radius:10px;padding:4px 10px;font:600 13px 'Noto Sans Thai',sans-serif;color:#3A2C4C;box-shadow:2px 2px 0 #66517E;cursor:pointer}.wdb:active{transform:translate(2px,2px);box-shadow:none}.wdb.pri{background:#66517E;color:#FBF9FE}.wdb.go{background:#DCE8D8}" +
    "#wdOv{position:fixed;inset:0;z-index:9999;background:rgba(58,44,76,.5);display:none;align-items:center;justify-content:center;padding:16px}#wdOv.show{display:flex}" +
    "#wdOv .m{width:100%;max-width:360px;background:#FBF9FE;border:2px solid #66517E;border-radius:18px;box-shadow:6px 6px 0 #66517E;padding:18px;color:#3A2C4C;font:14px 'Noto Sans Thai',sans-serif}" +
    "#wdOv h2{margin:0 0 4px;font:700 18px Prompt,sans-serif;color:#66517E}#wdOv .h{margin:0 0 12px;font-size:12px;color:#66517E}" +
    "#wdOv input{width:100%;box-sizing:border-box;border:2px solid #AC91D0;border-radius:10px;background:#fff;padding:7px 10px;margin:0 0 8px;font:inherit;color:inherit}#wdOv input:focus{outline:3px solid rgba(172,145,208,.4);border-color:#66517E}" +
    "#wdOv .e{color:#b04646;font-size:12px;min-height:16px;margin:0 0 6px}#wdOv .r{display:flex;gap:8px;flex-wrap:wrap;align-items:center}#wdOv a{font-size:12px;color:#66517E;cursor:pointer;text-decoration:underline}";

  function el(tag, attrs, html) {
    var e = document.createElement(tag);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    if (html) e.innerHTML = html;
    return e;
  }
  function pad(n) { return (n < 10 ? "0" : "") + n; }

  function setState(s, msg) {
    state = s; stateMsg = msg || "";
    if (!ui.btn) return;
    ui.btn.setAttribute("data-s", s);
    ui.btn.textContent = s === "error" ? "!" : s === "syncing" ? "…" : "☁";
    var t = {
      ok: "ซิงค์แล้ว" + (lastOk ? " • " + pad(lastOk.getHours()) + ":" + pad(lastOk.getMinutes()) : ""),
      syncing: "กำลังซิงค์…",
      pending: "มีการเปลี่ยนแปลงที่ยังไม่ได้ซิงค์",
      offline: "ออฟไลน์ — จะซิงค์เมื่อกลับมาออนไลน์",
      error: "ซิงค์ไม่สำเร็จ: " + stateMsg,
      login: "ยังไม่ได้เข้าสู่ระบบ",
      idle: "ยังไม่ได้ซิงค์"
    }[s] || "";
    ui.status.textContent = t;
  }

  function showLogin() { if (ui.ov) { ui.ov.className = "show"; ui.ov.innerHTML = ""; ui.ov.appendChild(loginBox()); } }
  function hideOv() { if (ui.ov) ui.ov.className = ""; }

  function loginBox() {
    var box = el("div", { "class": "m" },
      "<h2>Writer\u2019s Desk</h2><p class='h'>เข้าสู่ระบบเพื่อซิงค์ข้อมูลระหว่างเครื่อง</p>" +
      "<form><input type='email' name='email' autocomplete='username' placeholder='อีเมล' required>" +
      "<input type='password' name='password' autocomplete='current-password' placeholder='รหัสผ่าน' required>" +
      "<p class='e'></p><div class='r'><button class='wdb pri' type='submit'>เข้าสู่ระบบ</button><a>ใช้โดยไม่ซิงค์ (รอบนี้)</a></div></form>");
    var form = box.querySelector("form"), err = box.querySelector(".e");
    box.querySelector("a").onclick = hideOv;
    form.onsubmit = function (ev) {
      ev.preventDefault();
      err.textContent = "";
      var btn = form.querySelector("button"); btn.disabled = true;
      login(form.email.value.trim(), form.password.value).then(function () {
        hideOv(); enqueue(pull);
      }).catch(function (e) {
        err.textContent = (e && e.message) || "เข้าสู่ระบบไม่สำเร็จ";
        if (!navigator.onLine) err.textContent = "ออฟไลน์อยู่ — ต้องต่ออินเทอร์เน็ตเพื่อเข้าสู่ระบบครั้งแรก";
      }).then(function () { btn.disabled = false; });
    };
    return box;
  }

  function askConflict(row) {
    return new Promise(function (resolve) {
      var box = el("div", { "class": "m" },
        "<h2>ข้อมูลไม่ตรงกัน</h2><p class='h'>ข้อมูลในเครื่องนี้กับบนคลาวด์ต่างกัน เลือกว่าจะใช้ชุดไหน (อีกชุดจะถูกเขียนทับ)</p>" +
        "<div class='r'><button class='wdb go' data-c='cloud'>ใช้ข้อมูลบนคลาวด์</button><button class='wdb' data-c='local'>ใช้ข้อมูลเครื่องนี้</button></div>");
      box.onclick = function (ev) {
        var c = ev.target.getAttribute && ev.target.getAttribute("data-c");
        if (c) { hideOv(); resolve(c); }
      };
      ui.ov.className = "show"; ui.ov.innerHTML = ""; ui.ov.appendChild(box);
    });
  }

  function signOut() {
    var tok = session && session.access_token;
    if (tok) fetch(CFG.url + "/auth/v1/logout", { method: "POST", headers: { apikey: CFG.anonKey, Authorization: "Bearer " + tok } }).catch(function () {});
    session = null; ldel(AUTH_K); setState("login"); ui.menu.className = ""; showLogin();
  }

  function buildUI() {
    document.head.appendChild(el("style", {}, css));
    ui.btn = el("button", { id: "wdSync", type: "button", title: "สถานะการซิงค์", "aria-label": "สถานะการซิงค์" }, "☁");
    ui.menu = el("div", { id: "wdMenu" }, "<p class='s'></p><div class='r'><button class='wdb go' data-a='sync'>ซิงค์ตอนนี้</button></div>" +
      "<p style='margin:10px 0 4px;font-size:11px;color:#66517E'>แก้ข้อมูลไม่ตรงกัน</p><div class='r'>" +
      "<button class='wdb' data-a='up'>⬆ ใช้ข้อมูลเครื่องนี้เป็นหลัก</button><button class='wdb' data-a='down'>⬇ ดึงจากคลาวด์ทับเครื่องนี้</button></div>" +
      "<div class='r' style='margin-top:10px'><button class='wdb' data-a='out'>ออกจากระบบ</button></div>");
    ui.status = ui.menu.querySelector(".s");
    ui.ov = el("div", { id: "wdOv" });
    document.body.appendChild(ui.btn); document.body.appendChild(ui.menu); document.body.appendChild(ui.ov);
    ui.btn.onclick = function () { ui.menu.classList.toggle("show"); };
    ui.menu.onclick = function (ev) {
      var a = ev.target.getAttribute && ev.target.getAttribute("data-a");
      if (a === "sync") { ui.menu.className = ""; syncNow(); }
      if (a === "out") signOut();
      if (a === "up") { ui.menu.className = ""; ask("ใช้ข้อมูลเครื่องนี้เป็นหลัก?", "ข้อมูลบนคลาวด์จะถูกแทนที่ด้วยข้อมูลในเครื่องนี้ (ใช้กับเครื่องที่มีข้อมูลครบและถูกต้อง)", "อัปโหลดทับ").then(function (y) { if (y) forceUp(); }); }
      if (a === "down") { ui.menu.className = ""; ask("ดึงข้อมูลจากคลาวด์?", "ข้อมูลในเครื่องนี้จะถูกแทนที่ด้วยข้อมูลบนคลาวด์ (ข้อมูลเดิมในเครื่องสำรองไว้ให้ 1 ชุด)", "ดึงทับ").then(function (y) { if (y) forceDown(); }); }
    };
    setState(session ? (meta.dirty ? "pending" : "idle") : "login");
  }

  function start() {
    buildUI();
    if (!session) { showLogin(); return; }
    if (navigator.onLine) enqueue(pull); else setState("offline");
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();

  document.addEventListener("visibilitychange", function () {
    if (!session) return;
    if (document.visibilityState === "hidden") {
      clearTimeout(pushTimer);
      setTimeout(flush, 0);               // รอให้แอพบันทึกของมันก่อน (listener ของแอพทำงานหลังเรา)
    } else if (Date.now() - lastPull > 15000 && navigator.onLine) {
      enqueue(pull);
    }
  });
  function flush() { if (session && meta.dirty && navigator.onLine) enqueue(push); }
  window.addEventListener("pagehide", function () { setTimeout(flush, 0); });
  window.addEventListener("online", function () { if (session) enqueue(pull); });
  window.addEventListener("offline", function () { setState("offline"); });
})();
