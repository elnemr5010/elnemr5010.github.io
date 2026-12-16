// Manarat attendance service worker (2026-12-08): network-first for the app
// page so online behavior is always live, with the last-seen copy as an
// offline fallback — a teacher with no signal can still open the site and
// mark attendance (saves queue on the device and sync when he is back).
var CACHE = "manarat-shell-v2";
self.addEventListener("install", function () { self.skipWaiting(); });
self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (k) { if (k !== CACHE) return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});
self.addEventListener("fetch", function (event) {
  var req = event.request;
  if (req.method !== "GET") return;
  var url = new URL(req.url);
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req).then(function (res) {
        var copy = res.clone();
        caches.open(CACHE).then(function (c) { c.put("index.html", copy); });
        return res;
      }).catch(function () { return caches.match("index.html"); })
    );
    return;
  }
  if (url.hostname === "cdnjs.cloudflare.com") {
    event.respondWith(
      caches.match(req).then(function (hit) {
        return hit || fetch(req).then(function (res) {
          var copy = res.clone();
          caches.open(CACHE).then(function (c) { c.put(req, copy); });
          return res;
        });
      })
    );
  }
});

// Background Sync (2026-12-16): send marking saved on the device when the
// connection returns, even if the site/app is closed. The page mirrors its
// offline queue into IndexedDB ("manarat-oq"); this handler replays the same
// save chain (lesson_marks -> subject_marks summary -> shared attendance).
function oqIdbGet() {
  return new Promise(function (resolve, reject) {
    var req = indexedDB.open("manarat-oq", 1);
    req.onupgradeneeded = function () { req.result.createObjectStore("kv"); };
    req.onsuccess = function () {
      var db = req.result;
      var get = db.transaction("kv", "readonly").objectStore("kv").get("state");
      get.onsuccess = function () { db.close(); resolve(get.result || null); };
      get.onerror = function () { db.close(); reject(get.error); };
    };
    req.onerror = function () { reject(req.error); };
  });
}
function oqIdbPut(state) {
  return new Promise(function (resolve, reject) {
    var req = indexedDB.open("manarat-oq", 1);
    req.onupgradeneeded = function () { req.result.createObjectStore("kv"); };
    req.onsuccess = function () {
      var db = req.result;
      var tx = db.transaction("kv", "readwrite");
      tx.objectStore("kv").put(state, "state");
      tx.oncomplete = function () { db.close(); resolve(); };
      tx.onerror = function () { db.close(); reject(tx.error); };
    };
    req.onerror = function () { reject(req.error); };
  });
}
function oqApi(state, path, opts) {
  opts = opts || {};
  var headers = { apikey: state.key, Authorization: "Bearer " + state.key, "Content-Type": "application/json" };
  if (opts.prefer) headers.Prefer = opts.prefer;
  return fetch(state.url + path, {
    method: opts.method || "GET",
    headers: headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined
  }).then(function (res) {
    if (!res.ok) throw new Error("HTTP " + res.status);
    return res.text().then(function (t) { return t ? JSON.parse(t) : []; });
  });
}
function oqSendJob(state, job) {
  if (job.type !== "lesson") return Promise.resolve(); // day jobs replay on next open
  var names = job.roster && job.roster.length ? job.roster : Object.keys(job.marks || {});
  var rows = names.map(function (n) {
    return { day: job.day, student_name: n, section: job.sec, teacher_name: job.teacher, period: job.period, subject: job.subject, status: (job.marks || {})[n] || "غايب" };
  });
  if (!rows.length) return Promise.resolve();
  return oqApi(state, "lesson_marks?on_conflict=day,student_name,teacher_name,period", {
    method: "POST", body: rows, prefer: "resolution=merge-duplicates,return=minimal"
  }).then(function () {
    return oqApi(state, "lesson_marks?select=student_name,section,status&teacher_name=eq." + encodeURIComponent(job.teacher) + "&day=eq." + job.day + "&limit=2000");
  }).then(function (all) {
    var sum = {};
    (all || []).forEach(function (r) {
      if (!sum[r.student_name]) sum[r.student_name] = { day: job.day, student_name: r.student_name, section: r.section, teacher_name: job.teacher, status: r.status };
      else if (r.status === "غايب") sum[r.student_name].status = "غايب";
    });
    var srows = Object.keys(sum).map(function (k) { return sum[k]; });
    if (!srows.length) return null;
    return oqApi(state, "subject_marks?on_conflict=day,student_name,teacher_name", {
      method: "POST", body: srows, prefer: "resolution=merge-duplicates,return=minimal"
    });
  }).then(function () {
    return oqApi(state, "subject_marks?select=student_name,status&day=eq." + job.day + "&section=eq." + encodeURIComponent(job.sec) + "&limit=2000");
  }).then(function (all) {
    var agg = {};
    (all || []).forEach(function (r) {
      if (!agg[r.student_name]) agg[r.student_name] = r.status;
      else if (r.status === "غايب") agg[r.student_name] = "غايب";
    });
    var arows = Object.keys(agg).map(function (n) {
      return { day: job.day, kind: "student", person_name: n, section: job.sec, status: agg[n] };
    });
    if (!arows.length) return null;
    return oqApi(state, "attendance?on_conflict=day,kind,person_name,section", {
      method: "POST", body: arows, prefer: "resolution=merge-duplicates,return=minimal"
    });
  });
}
self.addEventListener("sync", function (event) {
  if (event.tag !== "manarat-oq-sync") return;
  event.waitUntil(
    oqIdbGet().then(function (state) {
      if (!state || !state.queue || !state.queue.length) return;
      var remaining = state.queue.slice();
      var chain = Promise.resolve();
      state.queue.forEach(function (job) {
        chain = chain.then(function () {
          return oqSendJob(state, job).then(function () {
            remaining = remaining.filter(function (j) { return j.id !== job.id; });
          });
        });
      });
      return chain.then(function () {
        state.queue = remaining;
        return oqIdbPut(state);
      });
    })
  );
});

// Web Push wake-up (2026-12-16): notification brings the teacher back;
// opening the site flushes the saved queue. Also try flushing right away.
self.addEventListener("push", function (event) {
  var title = "تحضير لسه ما اتبعتش";
  var body = "عندك تحضير محفوظ على الجهاز — اضغط هنا عشان يتبعت دلوقتي.";
  try {
    if (event.data) {
      var d = event.data.json();
      if (d.title) title = d.title;
      if (d.body) body = d.body;
    }
  } catch (e) {}
  event.waitUntil(
    self.registration.showNotification(title, { body: body, icon: "/icon-192.png", dir: "rtl", lang: "ar" })
  );
});
self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  event.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {
      for (var i = 0; i < list.length; i++) {
        if ("focus" in list[i]) return list[i].focus();
      }
      return clients.openWindow("/");
    })
  );
});
