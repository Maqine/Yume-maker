/* YUME Maker — service worker
 * - ใช้ชื่อแคชขึ้นต้นด้วย "yume-" และลบเฉพาะแคชของตัวเอง (GitHub Pages ใช้ origin เดียวกันทุก repo
 *   ถ้าลบทุกแคชที่ชื่อไม่ตรง จะไปล้างแคชของแอพอื่นด้วย)
 * - แคชไฟล์ทีละไฟล์ ไฟล์ไหนขาดก็ข้าม ไม่ทำให้ติดตั้งล้มทั้งชุด
 * - ไม่แตะคำขอไป Supabase (ล็อกอิน/ซิงก์) เด็ดขาด
 * แก้ไฟล์แอพแล้วอัปโหลดทับ: หน้าเว็บเป็น network-first จึงเห็นของใหม่ทันทีเมื่อออนไลน์
 * เปลี่ยน VERSION เมื่อแก้ SHELL หรือ sw.js นี้ */
const VERSION = "yume-v1";
const FONTS = "yume-fonts-v1";
const SHELL = ["./", "index.html", "manifest.webmanifest", "favicon.png",
  "apple-touch-icon.png", "icon-192.png", "icon-512.png"];
const FONT_HOST = /(^|\.)(fonts\.googleapis\.com|fonts\.gstatic\.com)$/;

self.addEventListener("install", e => {
  e.waitUntil(
    caches.open(VERSION)
      .then(c => Promise.all(SHELL.map(u => c.add(u).catch(() => {}))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys()
      .then(ks => Promise.all(ks
        .filter(k => k.indexOf("yume-") === 0 && k !== VERSION && k !== FONTS)
        .map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function put(cacheName, req, res) {
  if (res && res.ok) { const copy = res.clone(); caches.open(cacheName).then(c => c.put(req, copy)); }
  return res;
}

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.hostname.endsWith(".supabase.co")) return;          // ข้อมูลผู้ใช้/ล็อกอิน: ไม่แคช

  if (FONT_HOST.test(url.hostname)) {                         // ฟอนต์: cache-first
    e.respondWith(
      caches.open(FONTS).then(c => c.match(req).then(hit =>
        hit || fetch(req).then(r => put(FONTS, req, r)).catch(() => hit)))
    );
    return;
  }

  if (url.origin !== self.location.origin) return;            // โดเมนอื่น (รูป/วิดีโอ): ปล่อยผ่าน

  if (req.mode === "navigate") {                              // หน้าเว็บ: network-first, ออฟไลน์ใช้ของที่แคชไว้
    e.respondWith(
      fetch(req).then(r => put(VERSION, "index.html", r.clone()) && r)
        .catch(() => caches.open(VERSION).then(c => c.match("index.html").then(r => r || c.match("./"))))
    );
    return;
  }

  e.respondWith(                                              // ไอคอน/manifest: แสดงของแคชก่อน แล้วอัปเดตเงียบๆ
    caches.open(VERSION).then(c => c.match(req, { ignoreSearch: true }).then(hit => {
      const net = fetch(req).then(r => put(VERSION, req, r)).catch(() => hit);
      return hit || net;
    }))
  );
});
