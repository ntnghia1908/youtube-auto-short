/* Auto Short web UI (CP8.3; CP8.5 delete / restore, "Đã đăng", episode delete; CP8.6 storage tab, archived
   episodes, low-disk banner; CP9 "Thêm Short" + "Sửa đầu/cuối"). Plain JS, no build step. */
"use strict";

const AutoShort = (() => {
  const STAGE_LABELS = {
    ingest: "Tải video",
    transcript: "Phụ đề",
    analysis: "Phân tích cảnh / khoảng lặng",
    selection: "Chọn clip (AI)",
    titling: "Đặt tiêu đề (AI)",
    render: "Dựng Short",
  };
  const STATUS_LABELS = {
    pending: "chờ", running: "đang chạy", done: "xong", failed: "lỗi", stale: "cần chạy lại",
    queued: "đang đợi", interrupted: "bị ngắt", cancelled: "đã hủy",
  };
  const TITLE_SOURCE_LABELS = { ai: "AI", manual: "sửa tay", alternative: "phương án AI khác" };
  const POLL_MS = 2500;

  const $ = (sel) => document.querySelector(sel);

  // CP8.21 D5: UI flags from the server (``[web] show_advanced``): "Sửa đầu/cuối" and "Từ điển sửa lỗi" are hidden
  // by default (code and API stay).
  let uiFlags = { advanced: false };
  async function loadUi() {
    try { uiFlags = await fetch("/api/ui", { credentials: "same-origin" }).then((r) => (r.ok ? r.json() : uiFlags)); }
    catch (_) { /* keep the default: hidden */ }
  }

  // CP8.21 D6: inline SVG icons (no dependency); the button carries ``title`` + ``aria-label``.
  const ICONS = {
    download: ["M12 3v12", "M7 10l5 5 5-5", "M5 20h14"],
    trash: ["M4 7h16", "M9 7V4h6v3", "M6 7l1 13h10l1-13", "M10 11v6", "M14 11v6"],
    zip: ["M4 7l8-4 8 4v10l-8 4-8-4z", "M4 7l8 4 8-4", "M12 11v10"],
    doc: ["M7 3h8l4 4v14H7z", "M15 3v4h4", "M10 12h6", "M10 16h6"],
    phone: ["M8 2h8a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z", "M11 18h2"],
    loop: ["M4 11V9a3 3 0 0 1 3-3h11", "M15 3l3 3-3 3", "M20 13v2a3 3 0 0 1-3 3H6", "M9 21l-3-3 3-3"],
  };
  function icon(name) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    for (const [k, v] of Object.entries({ viewBox: "0 0 24 24", width: "22", height: "22", fill: "none",
      stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round",
      "aria-hidden": "true", focusable: "false" })) svg.setAttribute(k, v);
    for (const d of ICONS[name]) {
      const path = document.createElementNS(ns, "path");
      path.setAttribute("d", d);
      svg.append(path);
    }
    return svg;
  }

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = v;
      else node.setAttribute(k, v === true ? "" : v);
    }
    for (const c of children) if (c !== null && c !== undefined) node.append(c);
    return node;
  }

  async function api(path, options = {}) {
    const res = await fetch(path, { credentials: "same-origin", ...options });
    if (res.status === 401) {
      location.href = "/login?next=" + encodeURIComponent(location.pathname);
      throw new Error("chưa đăng nhập");
    }
    let data = null;
    try { data = await res.json(); } catch (_) { /* empty body */ }
    if (!res.ok) {
      let msg = data && data.detail;
      if (Array.isArray(msg)) msg = msg.map((d) => d.msg).join("; ");
      const err = new Error(msg || `HTTP ${res.status}`);
      err.status = res.status; // CP8.12 U4: the episode page tells a missing episode (404) from other errors
      throw err;
    }
    return data;
  }

  function fmtSeconds(s) {
    if (s === null || s === undefined) return "";
    s = Math.round(s);
    const m = Math.floor(s / 60);
    return m ? `${m} ph ${String(s % 60).padStart(2, "0")} s` : `${s} s`;
  }

  function fmtTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    return isNaN(d) ? iso : d.toLocaleString("vi-VN");
  }

  function jobActive(job) { return job && (job.status === "queued" || job.status === "running"); }

  // CP8.10 queue lanes: "đang tải trước" (prepare lane running), "đợi GPU" / "đợi render" (waiting between lanes).
  function laneLabel(job) {
    if (job && job.status === "running" && job.hd_wait) return "đợi HD"; // CP13.1b: parked after titling, holds no lane
    if (!job || job.status !== "running" || !job.lane) return null;
    const pos = job.queue_position ? ` (vị trí ${job.queue_position})` : "";
    if (job.waiting && job.lane === "prepare" && job.yt_wait) return "đợi YouTube (tạm chặn tải)";
    if (job.waiting && job.lane === "ai") return (job.gpu_wait ? "đợi GPU (mất kết nối)" : "đợi GPU") + pos;
    if (job.waiting && job.lane === "render") return "đợi render" + pos;
    if (!job.waiting && job.lane === "prepare") return "đang tải trước";
    return null;
  }

  // Human-readable size, binary units like the OS (648 MB = 678 949 583 bytes); GB with 1 decimal.
  function fmtBytes(n) {
    if (n === null || n === undefined) return "";
    const KB = 1024, MB = KB * 1024, GB = MB * 1024;
    if (n >= GB) return `${(n / GB).toFixed(1).replace(".", ",")} GB`;
    if (n >= MB) return `${Math.round(n / MB)} MB`;
    if (n >= KB) return `${Math.round(n / KB)} kB`;
    return `${n} B`;
  }

  // S4: red banner on every page when the disk is low (and new URLs are refused below 3 GB).
  async function checkDisk() {
    const box = $("#disk-banner");
    if (!box) return;
    let st;
    try { st = await api("/api/storage/status"); } catch (_) { return; }
    box.hidden = !st.warn;
    if (!st.warn) return;
    box.replaceChildren(
      document.createTextNode(`Ổ đĩa server sắp đầy: còn ${fmtBytes(st.free)} trống. ` +
        (st.block ? "Đang CHẶN gửi video mới (dưới 3 GB). " : "") + "Xem gợi ý dọn ở "),
      el("a", { href: "/storage", text: "tab Bộ nhớ" }), document.createTextNode("."));
  }

  // FIX-ollama-wait O7: warning strip under the disk banner while the ai lane cannot reach Ollama (``gpu`` of the
  // list / episode / bộ kinh API; the pages poll while a job is active, so it also disappears by itself).
  function showGpu(gpu) {
    const anchor = $("#disk-banner");
    if (!anchor) return;
    let box = $("#gpu-banner");
    if (!gpu || gpu.state !== "down") { if (box) box.hidden = true; return; }
    if (!box) {
      box = el("div", { id: "gpu-banner", class: "disk-banner gpu-banner" });
      anchor.after(box);
    }
    const t = gpu.since ? new Date(gpu.since) : null;
    const hhmm = t && !isNaN(t) ? t.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" }) : "?";
    box.textContent = `Mất kết nối GPU (Ollama) từ ${hhmm} — tập vẫn được tải / chuẩn bị, phần AI tự chạy tiếp khi GPU có lại (kiểm lại mỗi 60 s).`;
    box.hidden = false;
  }

  // FIX-youtube-botcheck-wait Y3: strip while YouTube blocks the downloads (``youtube`` of the same API views).
  function showYoutube(yt) {
    const anchor = $("#disk-banner");
    if (!anchor) return;
    let box = $("#yt-banner");
    if (!yt || !yt.blocked) { if (box) box.hidden = true; return; }
    if (!box) {
      box = el("div", { id: "yt-banner", class: "disk-banner gpu-banner" });
      anchor.after(box);
    }
    const hhmm = (iso) => {
      const t = iso ? new Date(iso) : null;
      return t && !isNaN(t) ? t.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" }) : "?";
    };
    box.textContent = `YouTube tạm chặn tải từ ${hhmm(yt.since)} — thử lại lúc ${hhmm(yt.next_check)}; ` +
      "các tập đã có video nguồn vẫn chạy tiếp, việc tải tự chạy lại khi hết chặn.";
    box.hidden = false;
  }

  // ``opts`` (CP8.9 A1.1): {kinds: ["short", "khaithi"] (absent = both), min, max (khai thị minutes)}.
  async function submitUrl(url, series, episode, mode, opts) {
    const body = { url, series: series || null, episode: episode || null, mode: mode || null };
    if (opts && opts.kinds) body.kinds = opts.kinds;
    if (opts && opts.min !== undefined) Object.assign(body, { min_minutes: opts.min, max_minutes: opts.max });
    if (opts && opts.vertical) body.vertical = true; // CP8.35 D3: absent = false (old behaviour)
    return api("/api/episodes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  // --- CP8.9 khai thị -----------------------------------------------------------------------------

  // Video id of a single-video YouTube URL (mirror of the server's parser, only to look up <id>.kt first).
  function videoIdOf(url) {
    const m = String(url || "").match(/(?:youtu\.be\/|[?&]v=|\/(?:shorts|embed|live|v)\/)([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/);
    return m ? m[1] : null;
  }

  function ktLabel(d) {
    return d.min_minutes && d.max_minutes ? `Khai thị ${d.min_minutes}–${d.max_minutes} phút` : "Khai thị";
  }

  // Minutes typed in two number inputs (the server re-checks: whole numbers, 1 ≤ min < max ≤ 15).
  function ktMinutes(minSel, maxSel) {
    const read = (sel) => { const v = $(sel).value.trim(); return /^\d+$/.test(v) ? Number(v) : v; };
    return { min: read(minSel), max: read(maxSel) };
  }

  // K7: an existing khai thị episode with other minutes is replaced (re-run from analysis): ask first.
  async function confirmKhaithi(videoId, kt) {
    if (!videoId) return true;
    let cur;
    try { cur = await api("/api/episodes/" + encodeURIComponent(videoId + ".kt")); } catch (_) { return true; }
    if (cur.kind !== "khaithi" || (cur.min_minutes === kt.min && cur.max_minutes === kt.max)) return true;
    return confirm(`Video này đã có video khai thị ${cur.min_minutes}–${cur.max_minutes} phút.\n\n` +
      `Chạy lại với ${kt.min}–${kt.max} phút sẽ THAY TOÀN BỘ video khai thị cũ (AI chọn lại đoạn, đặt lại tiêu đề); ` +
      "các tick \"Đã đăng\" cũ thành \"đã đăng bản cũ\". Tiếp tục?");
  }

  function gotoResult(data) {
    if (data.kind === "playlist") location.href = "/playlists/" + encodeURIComponent(data.playlist_id);
    else location.href = "/episodes/" + encodeURIComponent(data.episode_id);
  }

  // --- index page -------------------------------------------------------------------------------

  function initIndex() {
    const form = $("#submit-form"), btn = $("#submit-btn"), err = $("#submit-error");
    // A1.3: two boxes "Short" / "Khai thị", both ticked by default; khai thị minutes 4–7
    const kindsOf = () => [...document.querySelectorAll('input[name="kind"]:checked')].map((b) => b.value);
    document.querySelectorAll('input[name="kind"]').forEach((r) => r.addEventListener("change", () => {
      $("#kt-minutes").hidden = !kindsOf().includes("khaithi");
    }));
    // CP8.35 D1: "Bản dọc" (default on, remembered; a missing key = on); not a kind
    const vbox = $("#idx-vertical");
    vbox.checked = store("autoShort.idxVertical") !== "0";
    vbox.addEventListener("change", () => store("autoShort.idxVertical", vbox.checked ? "1" : "0"));
    async function send(mode) {
      err.hidden = true;
      const url = $("#url").value;
      const isPlaylist = mode === "playlist" || /\/playlist\?/.test(url);
      const kinds = kindsOf();
      if (!isPlaylist && !kinds.length) {
        err.textContent = "Chọn ít nhất một loại: Short hoặc Khai thị.";
        err.hidden = false;
        return;
      }
      const opts = { kinds, vertical: vbox.checked };
      if (kinds.includes("khaithi")) Object.assign(opts, ktMinutes("#kt-min", "#kt-max"));
      const maybeAsk = mode === null && /[?&]list=/.test(url); // the server first asks "tập lẻ / cả bộ kinh"
      if (!isPlaylist && !maybeAsk && kinds.includes("khaithi") && !(await confirmKhaithi(videoIdOf(url), opts))) return;
      btn.disabled = true;
      btn.textContent = isPlaylist || /[?&]list=/.test(url) ? "Đang lấy danh sách…" : "Đang kiểm tra…";
      try {
        const data = await submitUrl(url, $("#series").value.trim(), $("#episode").value.trim(), mode,
          isPlaylist ? null : opts);
        if (data.kind === "ask") { $("#ask-box").hidden = false; return; }
        gotoResult(data);
      } catch (e) {
        err.textContent = e.message;
        err.hidden = false;
      } finally {
        btn.disabled = false;
        btn.textContent = "Bắt đầu";
      }
    }
    form.addEventListener("submit", (ev) => { ev.preventDefault(); $("#ask-box").hidden = true; send(null); });
    $("#ask-video").addEventListener("click", () => { $("#ask-box").hidden = true; send("video"); });
    $("#ask-playlist").addEventListener("click", () => { $("#ask-box").hidden = true; send("playlist"); });
    document.querySelectorAll("#ep-filters [data-filter]").forEach((b) => b.addEventListener("click", () => {
      epFilter = b.dataset.filter;
      applyEpisodeFilter();
    }));
    loadEpisodes();
    loadPlaylists();
    loadDeleted();
    loadKeptPosts();
    checkDisk();
  }

  // Deleted single episodes (tombstones, bổ sung HUMAN LEAD 2026-09-27): collapsed, "Xóa khỏi lịch sử".
  async function loadDeleted() {
    const box = $("#deleted-box");
    let data;
    try { data = await api("/api/deleted"); } catch (_) { return; }
    box.hidden = !data.episodes.length;
    $("#deleted-count").textContent = data.episodes.length;
    $("#deleted").replaceChildren(...data.episodes.map((t) => {
      const btn = el("button", { class: "btn small", type: "button", text: "Xóa khỏi lịch sử" });
      btn.addEventListener("click", async () => {
        if (!confirm(`Xóa "${t.title || t.episode_id}" khỏi lịch sử? (Chỉ xóa dòng ghi nhớ này.)`)) return;
        btn.disabled = true;
        try { await api(`/api/deleted/${encodeURIComponent(t.episode_id)}`, { method: "DELETE" }); loadDeleted(); }
        catch (e) { btn.disabled = false; alert(e.message); }
      });
      return el("li", { class: "deleted-item" },
        el("span", { class: "ep-name clamp2", text: t.title || t.episode_id }),
        el("span", { class: "ep-state muted", text: `${t.episode_id} · ${t.complete ? "✔ Xong · " : "chưa xong · "}` +
          `${t.shorts} Short, đã đăng ${t.published}/${t.shorts} · xóa lúc ${fmtTime(t.deleted_at)}` }),
        btn);
    }));
  }

  // CP8.38: independent of tombstones and of any newly recreated workspace.
  async function loadKeptPosts() {
    const box = $("#kept-posts-box");
    let data;
    try { data = await api("/api/kept-posts"); } catch (_) { return; }
    box.hidden = !data.episodes.length;
    const updateCount = () => {
      $("#kept-posts-count").textContent = data.episodes.reduce((n, ep) =>
        n + ep.posts.filter((p) => !p.posted_at).length, 0);
    };
    updateCount();
    $("#kept-posts").replaceChildren(...data.episodes.map((ep) => {
      const group = el("section", { style: "min-width:0;display:grid;gap:.6rem" });
      const name = ep.title || ep.episode_id;
      const remove = el("button", { class: "btn", type: "button", text: "Bỏ khỏi danh sách",
        style: "min-height:40px;white-space:normal" });
      remove.addEventListener("click", async () => {
        const n = ep.posts.filter((p) => !p.posted_at).length;
        if (!confirm(`Bỏ mọi bài giữ lại của "${name}" (${ep.episode_id}) khỏi danh sách?\n` +
          `Sẽ mất ${n} bài chưa đăng. KHÔNG khôi phục được.`)) return;
        remove.disabled = true;
        try {
          await api(`/api/kept-posts/${encodeURIComponent(ep.episode_id)}`, { method: "DELETE" });
          await loadKeptPosts();
        } catch (e) { remove.disabled = false; alert(e.message); }
      });
      group.append(el("h3", { text: `${name} (${ep.episode_id})` }), remove);
      ep.posts.forEach((p, index) => {
        const card = el("article", { class: "post-card", style: "min-width:0;grid-template-columns:minmax(0,1fr)" });
        const text = el("textarea", { class: "post-textarea", readonly: true,
          "aria-label": `Bài đăng ${p.clip_id}` });
        text.value = p.copy_text;
        const tick = el("input", { type: "checkbox", checked: p.posted_at !== null });
        const label = el("label", { class: "publish-label", style: "min-height:40px" }, tick, " Đã đăng bài");
        // POSTCOPY1: a successful copy ticks "Đã đăng bài" (an already ticked post is left alone).
        const copy = copyTitleButton(p.copy_text, () => { if (!tick.checked) { tick.checked = true; setPosted(); } });
        copy.querySelector("button").style.minHeight = "40px";
        copy.querySelector("button").title = "Copy bài đăng";
        const setPosted = async () => {
          const value = tick.checked;
          tick.disabled = true;
          try {
            const result = await api(`/api/kept-posts/${encodeURIComponent(ep.episode_id)}/` +
              `${encodeURIComponent(p.clip_id)}/posted?index=${index}`, {
                method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ value }),
              });
            p.posted_at = result.posted_at;
            updateCount();
          } catch (e) { tick.checked = p.posted_at !== null; alert(e.message); }
          finally { tick.disabled = false; }
        };
        tick.addEventListener("change", setPosted);
        card.append(el("strong", { text: `${p.clip_id} · ${p.short_title || "Bài đăng"}` }), text);
        if (p.image && !p.image_missing) {
          const image = el("img", { src: `/files/post-images/${encodeURIComponent(p.image)}`, alt: "Ảnh bài đăng",
            loading: "lazy", style: "max-width:100%;max-height:240px;object-fit:contain" });
          const missing = el("span", { class: "muted small", text: "Không có ảnh", hidden: true });
          image.addEventListener("error", () => { image.hidden = true; missing.hidden = false; });
          card.append(image, missing, el("a", { class: "btn", text: "Tải ảnh", style: "min-height:40px",
            href: `/files/post-images/${encodeURIComponent(p.image)}?download=1` }));
        } else {
          card.append(el("span", { class: "muted small", text: "Không có ảnh" }));
        }
        if (p.link) card.append(/^https?:\/\//i.test(p.link)
          ? el("a", { href: p.link, text: p.link, target: "_blank", rel: "noopener noreferrer" })
          : el("span", { text: p.link }));
        card.append(el("div", { class: "edit-actions" }, copy, label));
        group.append(card);
      });
      return group;
    }));
  }

  async function loadPlaylists() {
    const list = $("#playlists");
    let data;
    try { data = await api("/api/playlists"); } catch (e) {
      list.replaceChildren(el("li", { class: "error", text: e.message }));
      return;
    }
    if (!data.playlists.length) {
      list.replaceChildren(el("li", { class: "muted", text: "Chưa có bộ kinh nào — dán link playlist ở trên." }));
      return;
    }
    const nextButtons = [];
    list.replaceChildren(...data.playlists.map((p) => {
      const next = el("button", { class: "btn small", type: "button", text: "Bài đăng tiếp →" });
      next.addEventListener("click", () => openNextPost(p.id, next));
      const listen = el("button", { class: "btn small", type: "button", text: "Nghe tiếp →" });
      listen.addEventListener("click", () => openListenResume(p.id));
      nextButtons.push({ id: p.id, next, listen });
      return el("li", {}, el("a", { href: "/playlists/" + encodeURIComponent(p.id) },
        el("span", { class: "ep-name", text: p.title || p.id }),
        playlistBadges(p)), next, listen);
    }));
    for (const { id, next, listen } of nextButtons) {
      loadNextLabel(id, "post", next);
      loadNextLabel(id, "listen", listen);
    }
  }

  async function loadNextLabel(id, kind, button) {
    const listening = kind === "listen";
    try {
      const result = await api(`/api/playlists/${encodeURIComponent(id)}/next-${kind}`);
      const item = result[listening ? "item" : "post"];
      button.textContent = item ? `${listening ? "Nghe" : "Bài đăng"} tiếp${item.code ? " " + item.code : ""} →`
        : result.next_unprocessed ? `Chưa xử lý ${result.next_unprocessed.label} →`
          : listening ? "Đã nghe hết" : "Hết bài đăng";
      button.disabled = !item && !result.next_unprocessed;
    } catch (_) { /* Keep the default label and let a click retry. */ }
  }

  async function openNextPost(id, button) {
    button.disabled = true;
    try {
      const result = await api(`/api/playlists/${encodeURIComponent(id)}/next-post`);
      if (result.post) location.href = `/episodes/${encodeURIComponent(result.post.episode_id)}/posts#post-${encodeURIComponent(result.post.clip_id)}`;
      else if (result.next_unprocessed) location.href = `/episodes/${encodeURIComponent(result.next_unprocessed.episode_id)}`;
      else alert("Hết bài cần đăng");
    } catch (e) { alert(e.message); }
    finally { button.disabled = false; }
  }

  async function openListenResume(id) {
    try {
      const result = await api(`/api/playlists/${encodeURIComponent(id)}/next-listen`);
      if (result.item) location.href = `/episodes/${encodeURIComponent(result.item.episode_id)}?resume=1&clip=${encodeURIComponent(result.item.clip_id)}`;
      else if (result.next_unprocessed) location.href = `/episodes/${encodeURIComponent(result.next_unprocessed.episode_id)}`;
      else alert("Đã nghe hết bộ này");
    } catch (e) { alert(e.message); }
  }

  // CP8.31 A3 (was CP8.13 G3 text): coloured badges, same style as the A2 row badges (text + colour). Only
  // "Đã xử lý a/N" is always shown; the other badges with 0 are left out.
  function playlistBadges(p) {
    const done = p.processed >= p.count && p.count > 0 ? "full" : p.processed > 0 ? "part" : "none";
    const badge = (text, cls) => el("span", { class: "badge prog " + cls, text });
    return el("span", { class: "pl-badges" }, badge(`Đã xử lý ${p.processed}/${p.count}`, done),
      ...[[`Xong ${p.complete}`, p.complete, "full"], [`Đang xử lý ${p.running}`, p.running, "busy"],
        [`Lỗi / dở dang ${p.failed}`, p.failed, "err"], [`Đang làm ${p.doing}`, p.doing, "part"]]
        .filter(([, n]) => n).map(([text, , cls]) => badge(text, cls)));
  }

  // Episode list filter (CP8.5 X4): publish_group from the API ("todo" | "done" | null).
  let epFilter = "all";
  let episodeItems = [];

  function applyEpisodeFilter() {
    const counts = { all: episodeItems.length, todo: 0, done: 0 };
    for (const e of episodeItems) if (e.publish_group) counts[e.publish_group] += 1;
    document.querySelectorAll("#ep-filters [data-filter]").forEach((b) => {
      b.classList.toggle("active", b.dataset.filter === epFilter);
      b.querySelector(".n").textContent = counts[b.dataset.filter];
    });
    $("#ep-filters").hidden = !episodeItems.length;
    document.querySelectorAll("#episodes li[data-group]").forEach((li) => {
      li.hidden = epFilter !== "all" && li.dataset.group !== epFilter;
    });
  }

  // CP8.26: "Ưu tiên" mark of a video (the Short and its khai thị share it); ``reload`` refreshes the page after.
  async function setPriority(id, value, reload) {
    try {
      await api(`/api/episodes/${encodeURIComponent(id)}/priority`, jsonBody("POST", { value }));
    } catch (e) { alert(e.message); return; }
    reload();
  }

  function priorityButton(id, marked, reload) {
    const b = el("button", { class: "btn small", type: "button", "data-action": "priority",
      title: marked ? "Trả về thứ tự thường trong hàng đợi" : "Các việc đang chờ của tập này lên đầu hàng đợi (không ngắt việc đang chạy)",
      text: marked ? "Bỏ ưu tiên" : "Ưu tiên" });
    b.addEventListener("click", () => setPriority(id, !marked, reload));
    return b;
  }

  async function loadEpisodes() {
    const list = $("#episodes");
    let data;
    try { data = await api("/api/episodes"); } catch (e) {
      list.replaceChildren(el("li", { class: "error", text: e.message }));
      return;
    }
    showGpu(data.gpu);
    showYoutube(data.youtube);
    const single = data.episodes.filter((e) => !e.in_playlist); // CP8.7: episodes of a bộ kinh are on its page
    // CP8.9 A1.5: a khai thị episode whose Short episode is listed is shown under it, not as its own row
    const ids = new Set(single.map((e) => e.id));
    episodeItems = single.filter((e) => !(e.kind === "khaithi" && e.base_episode_id && ids.has(e.base_episode_id)));
    const ktOf = new Map(single.filter((e) => e.kind === "khaithi" && e.base_episode_id).map((e) => [e.base_episode_id, e]));
    if (!episodeItems.length) {
      list.replaceChildren(el("li", { class: "muted", text: "Chưa có tập lẻ nào." }));
      applyEpisodeFilter();
      return;
    }
    let active = false;
    const stateText = (e) => {
      const unit = e.kind === "khaithi" ? "video khai thị" : "Shorts";
      if (jobActive(e.job)) {
        active = true;
        if (e.job.status === "queued") return "đang đợi";
        const lane = laneLabel(e.job);
        if (lane && e.job.waiting) return lane;
        return `${lane || "đang chạy"}: ${STAGE_LABELS[e.job.stage] || e.job.stage || ""}`;
      }
      if (e.failed) return `lỗi ở ${STAGE_LABELS[e.failed] || e.failed}`;
      if (e.running) return `dừng giữa chừng ở ${STAGE_LABELS[e.running] || e.running}`;
      if (e.stages_done === e.stages_total) return (e.complete ? "Xong · " : "") + `${e.shorts} ${unit} · đã đăng ${e.published || 0}/${e.shorts}` + (e.archived ? " · đã dọn video nguồn" : "");
      return `${e.stages_done}/${e.stages_total} bước`;
    };
    const star = (e) => (e.priority ? "★ ưu tiên · " : "");
    list.replaceChildren(...episodeItems.map((e) => {
      const kt = e.kind !== "khaithi" ? ktOf.get(e.id) : null;
      return el("li", { "data-group": e.publish_group || "none" },
        el("a", { href: "/episodes/" + encodeURIComponent(e.id) },
          el("span", { class: "ep-name", text: e.title || e.id }),
          e.kind === "khaithi" ? el("span", { class: "kind-label", text: ktLabel(e) }) : null,
          el("span", { class: "ep-state muted", text: `${star(e)}${e.id} · ${stateText(e)}` })),
        e.kind !== "khaithi" ? priorityButton(e.id, !!e.priority, loadEpisodes) : null,
        kt ? el("a", { class: "sub-episode", href: "/episodes/" + encodeURIComponent(kt.id) },
          el("span", { class: "kind-label", text: ktLabel(kt) }),
          el("span", { class: "muted small", text: ` ${stateText(kt)}` })) : null);
    }));
    applyEpisodeFilter();
    if (active) setTimeout(loadEpisodes, 5000);
  }

  // --- episode page -----------------------------------------------------------------------------

  let episodeId = null;
  let shortsKey = null;
  let pollTimer = null;

  function initEpisode() {
    episodeId = decodeURIComponent(location.pathname.split("/").filter(Boolean)[1] || "");
    // LISTEN1: keep the existing management DOM and handlers intact across tab changes.
    let episodeTab = "listen";
    try { if (localStorage.getItem("auto-short-episode-tab") === "manage") episodeTab = "manage"; } catch (_) { /* Private mode. */ }
    if (new URLSearchParams(location.search).get("resume") === "1") episodeTab = "listen";
    function selectEpisodeTab(tab) {
      const listening = tab === "listen";
      if (listening) {
        document.querySelectorAll("video, audio").forEach((media) => {
          if (!media.closest("#episode-listen") && !["dq-awake", "awake"].includes(media.id)) media.pause();
        });
        $("#source-float").hidden = true;
        $("#add-dialog").hidden = true;
      }
      $("#episode-listen").hidden = !listening;
      $("#episode-manage").hidden = listening;
      for (const name of ["listen", "manage"]) {
        const button = $("#episode-tab-" + name);
        button.classList.toggle("active", name === tab);
        button.setAttribute("aria-selected", String(name === tab));
      }
      try { localStorage.setItem("auto-short-episode-tab", tab); } catch (_) { /* Private mode. */ }
      document.dispatchEvent(new CustomEvent("episode-tab", { detail: tab }));
    }
    for (const tab of ["listen", "manage"]) $("#episode-tab-" + tab).addEventListener("click", () => selectEpisodeTab(tab));
    document.addEventListener("play", (event) => {
      const media = event.target;
      if (!["VIDEO", "AUDIO"].includes(media.tagName) || ["dq-awake", "awake"].includes(media.id)) return;
      const fromListen = !!media.closest("#episode-listen");
      if (fromListen === $("#episode-listen").hidden) media.pause();
    }, true);
    selectEpisodeTab(episodeTab);
    $("#resubmit").addEventListener("click", resubmit);
    $("#delete-episode").addEventListener("click", deleteEpisode);
    $("#kt-create").addEventListener("click", createKhaithi);
    document.querySelectorAll("#filters [data-filter]").forEach((b) => b.addEventListener("click", () => {
      filter = b.dataset.filter;
      applyFilter();
    }));
    $("#show-deleted").addEventListener("click", () => { showDeleted = !showDeleted; applyFilter(); });
    initAddDialog(); // CP9 C7
    loadUi().then(refreshEpisode);
    checkDisk();
  }

  let lastData = null;

  // CP8.9 A2.3: a khai thị episode says "video" where a Short episode says "Short".
  function noun() { return lastData && lastData.kind === "khaithi" ? "video" : "Short"; }
  function stageLabel(stage) {
    if (stage === "render" && lastData && lastData.kind === "khaithi") return "Dựng video khai thị";
    return STAGE_LABELS[stage] || stage || "";
  }

  async function deleteEpisode() {
    const d = lastData || {};
    const name = d.title || episodeId;
    const ok = confirm(`Xóa toàn bộ tập "${name}" (${episodeId})?\n\n` +
      `Sẽ xóa video nguồn đã tải, mọi ${noun()} và dữ liệu xử lý của tập này. ` +
      "KHÔNG khôi phục được. (Gửi lại link sau đó = chạy lại từ đầu, AI có thể chọn clip / tiêu đề khác.)" +
      keptPostsWarning(d.post_unticked) +
      (d.favorites_count ? `\n\n${d.favorites_count} ${d.kind === "khaithi" ? "khai thị" : "Short"} yêu thích sẽ được giữ lại trong mục Yêu thích.` : ""));
    if (!ok) return;
    const btn = $("#delete-episode");
    btn.disabled = true;
    try {
      await api("/api/episodes/" + encodeURIComponent(episodeId), { method: "DELETE" });
      location.href = "/";
    } catch (e) {
      setJobStatus(`Không xóa được tập: ${e.message}`, "error");
      btn.disabled = false;
    }
  }

  // CP8.9 K7: "Tạo video khai thị" on a Short episode page (same API as the home page form).
  async function createKhaithi() {
    const d = lastData || {};
    const err = $("#kt-error"), btn = $("#kt-create");
    err.hidden = true;
    const kt = ktMinutes("#kt-min", "#kt-max");
    if (!(await confirmKhaithi(videoIdOf(d.source_url), kt))) return;
    btn.disabled = true;
    try {
      const data = await submitUrl(d.source_url, null, null, "video", { kinds: ["khaithi"], ...kt });
      location.href = "/episodes/" + encodeURIComponent(data.episode_id);
    } catch (e) {
      err.textContent = e.message;
      err.hidden = false;
      btn.disabled = false;
    }
  }

  async function resubmit() {
    const btn = $("#resubmit");
    const d = lastData || {};
    btn.disabled = true;
    try {
      // only this episode's kind; a khai thị episode resumes with its own minutes (nothing up to date re-runs)
      await submitUrl(btn.dataset.url, null, null, null, d.kind === "khaithi"
        ? { kinds: ["khaithi"], ...(d.min_minutes ? { min: d.min_minutes, max: d.max_minutes } : {}) }
        : { kinds: ["short"] });
      refreshEpisode();
    } catch (e) {
      setJobStatus(`Không chạy được: ${e.message}`, "error");
    } finally {
      btn.disabled = false;
    }
  }

  // CP8.12 U1 (replaces the CP8.9 K7 text link): sticky [Shorts | Khai thị] bar. The current page's button is
  // highlighted (aria-current, not a link); the other one links to the other episode of the same video, or is dimmed.
  const KT_GONE_NOTE = "Tập Short của video này đã bị xóa. Muốn có lại Short: gửi lại link video ở trang chủ (chọn Short).";
  let kindBarKey = null;
  let baseCheck = null; // CP8.12 U4: {id, state: "pending" | "ok" | "gone" | "error"}, checked once per page

  function checkBaseEpisode(id) {
    if (baseCheck && baseCheck.id === id) return;
    baseCheck = { id, state: "pending" };
    api("/api/episodes/" + encodeURIComponent(id))
      .then(() => { baseCheck.state = "ok"; })
      .catch((e) => { baseCheck.state = e.status === 404 ? "gone" : "error"; }) // temporary error: keep the link
      .finally(() => { if (lastData) renderKindBar(lastData); });
  }

  function openKtBox() {
    const kb = $("#kt-box");
    kb.open = true;
    kb.scrollIntoView({ block: "center", behavior: "smooth" });
    $("#kt-min").focus({ preventScroll: true });
  }

  function showKindNote(text) {
    const note = $("#kind-note");
    note.textContent = text;
    note.hidden = !text;
  }

  function kindButton(label, spec) {
    if (spec.current) return el("span", { class: "kind-btn current", "aria-current": "page", text: label });
    if (spec.href) return el("a", { class: "kind-btn", href: spec.href, text: label });
    const b = el("button", { class: "kind-btn dim", type: "button", disabled: !!spec.disabled, title: spec.title,
      text: label });
    if (spec.onClick) b.addEventListener("click", spec.onClick);
    return b;
  }

  // CP8.16 R1: the third button "Bài đăng" links to ``/episodes/<id>/posts`` (the same page for both episodes).
  function postsButton(id, current) {
    return current ? kindButton("Bài đăng", { current: true })
      : kindButton("Bài đăng", { href: "/episodes/" + encodeURIComponent(id) + "/posts" });
  }

  function renderKindBar(d) {
    const isKt = d.kind === "khaithi";
    const ktBoxShown = !isKt && !!d.source_url;
    let shorts, kt, key;
    if (isKt) {
      kt = { current: true };
      const base = d.base_episode_id;
      if (base) checkBaseEpisode(base);
      const state = base ? baseCheck.state : null;
      if (!base) shorts = { disabled: true, title: "Không rõ tập Short của video này" };
      else if (state === "gone") shorts = { title: "Tập Short đã bị xóa", onClick: () => showKindNote(KT_GONE_NOTE) };
      else shorts = { href: "/episodes/" + encodeURIComponent(base) };
      key = `kt|${base}|${state === "gone"}`;
    } else {
      shorts = { current: true };
      const other = d.khaithi_episode_id;
      if (other) kt = { href: "/episodes/" + encodeURIComponent(other) };
      else if (ktBoxShown) kt = { title: "Chưa có video khai thị — bấm để tạo", onClick: openKtBox };
      else kt = { disabled: true, title: "Không có link video nguồn" };
      key = `short|${other}|${ktBoxShown}`;
    }
    if (key !== kindBarKey) { // rebuilt only when it changes: polling keeps focus / hover on the buttons
      kindBarKey = key;
      $("#kind-bar").replaceChildren(kindButton("Shorts", shorts), kindButton("Khai thị", kt), postsButton(d.id, false));
      if (!(isKt && baseCheck && baseCheck.state === "gone")) showKindNote("");
    }
    $("#shorts-label").textContent = isKt ? "Video khai thị" : "Shorts";
    $("#kt-box").hidden = !ktBoxShown;
    $("#kt-summary").textContent = d.khaithi_episode_id ? "Tạo lại video khai thị (đổi số phút)" : "Tạo video khai thị từ video này";
  }

  // CP8.12 U2: the stages box is closed when every stage is done and no job is active, open otherwise.
  function stagesShouldOpen(d) {
    const job = d.job;
    if (jobActive(job)) return true;
    if (job && (job.status === "failed" || job.status === "interrupted")) return true;
    const stages = d.stages || [];
    return !stages.length || !stages.every((s) => s.status === "done");
  }

  // Applied on edges only (first render, or the wanted state changed): a poll never undoes the user's own toggle.
  let stagesOpenApplied = null;
  function applyStagesOpen(d) {
    const want = stagesShouldOpen(d);
    if (want === stagesOpenApplied) return;
    stagesOpenApplied = want;
    $("#stages-box").open = want;
  }

  function stagesDoneText(d) {
    const stages = (d && d.stages) || [];
    const total = stages.length || Object.keys(STAGE_LABELS).length;
    return `Các bước xử lý: ${stages.filter((s) => s.status === "done").length}/${total} xong`;
  }

  // The job line is the summary of the stages box; with no job line it falls back to "x/6 xong" (never empty).
  function setJobStatus(text, cls) {
    const box = $("#job-status");
    box.className = "job-status " + (text ? cls || "" : "");
    box.textContent = text || stagesDoneText(lastData);
  }

  // CP8.12 U4: the episode is gone (API 404) → a message + link home instead of the page; polling stops.
  function showEpisodeGone() {
    clearTimeout(pollTimer);
    document.title = "Tập không còn — Auto Short";
    $("main").replaceChildren(el("section", { class: "card gone" },
      el("h2", { text: "Tập này không còn (đã bị xóa hoặc chưa từng xử lý)." }),
      el("p", {}, el("a", { class: "btn", href: "/", text: "← Về trang chủ" }))));
  }

  async function refreshEpisode() {
    clearTimeout(pollTimer);
    let data;
    try {
      data = await api("/api/episodes/" + encodeURIComponent(episodeId));
    } catch (e) {
      if (e.status === 404) { showEpisodeGone(); return; }
      setJobStatus(e.message, "error");
      pollTimer = setTimeout(refreshEpisode, POLL_MS * 4);
      return;
    }
    showGpu(data.gpu);
    showYoutube(data.youtube);
    renderEpisode(data);
    const running = jobActive(data.job) || jobActive(data.restore_job) || data.stages.some((s) => s.status === "running");
    if (running) pollTimer = setTimeout(refreshEpisode, POLL_MS);
    else if (enhanceBusy(data.enhance) || verticalBusy(data.hd_video) || jobActive(data.hd_video?.hd_intro?.job)) pollTimer = setTimeout(refreshEpisode, POLL_MS * 2);
  }

  // --- CP13.1b enhance (E10): status line + buttons on the episode page ---------------------------------

  const ENHANCE_BUSY = ["queued", "running", "assembling"];
  function enhanceBusy(e) { return !!(e && e.exists && ENHANCE_BUSY.includes(e.state)); }

  function enhanceText(e) {
    const base = e.follows ? ` (chung với video ${e.follows})` : "";
    const wait = e.waiting_hd ? " · đợi HD rồi render" : "";
    if (e.state === "off") return (e.override ? "Enhance đang tắt (bạn đã chọn)." : `Không cần enhance (${e.reason || "nguồn đủ nét"}).`) + base;
    const redo = e.redo ? " · làm lại với cấu hình mới (vẫn dùng bản HD cũ tới khi xong)" : "";
    const face = e.face ? ` · phục hồi mặt ${e.face}` : "";
    if (e.state === "queued") return "Cần enhance · đợi máy GPU" + face + redo + wait + base;
    if (e.state === "running") {
      const who = e.gpu || e.worker || "máy GPU";
      return `Đang enhance trên ${who}: ${e.segments_done}/${e.segments_total} đoạn` + face + redo + wait + base;
    }
    if (e.state === "assembling") return "Đang ghép bản HD…" + wait + base;
    if (e.state === "failed") return `Lỗi ghép bản HD: ${e.error || "?"} (bấm "Bật enhance" để thử lại).` + base;
    if (e.state === "done") {
      const old = e.hd_old_config ? " HD cấu hình cũ (bấm \"Enhance lại\" để làm với cấu hình mới)." : "";
      const dr = e.rendered_from_hd ? "Short đã dựng từ bản HD." : (e.rendered ? "Short chưa dựng từ bản HD." : "");
      return `Đã enhance${e.finished_at ? ` (${fmtTime(e.finished_at)})` : ""}.${old} ${dr}`.trim() + base;
    }
    return "";
  }

  async function enhancePost(path, body, btn, confirmText) {
    if (confirmText && !confirm(confirmText)) return;
    btn.disabled = true;
    try {
      await api("/api/episodes/" + encodeURIComponent(episodeId) + path, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    } catch (e) { alert(e.message); }
    refreshEpisode();
  }

  function renderEnhance(d) {
    const box = $("#enhance-box");
    const e = d.enhance;
    if (!box) return;
    if (!e || (!e.exists && !e.can_enable)) { box.hidden = true; return; }
    box.hidden = false;
    const busy = jobActive(d.job) && !(d.job && d.job.hd_wait);
    $("#enhance-status").textContent = e.exists ? enhanceText(e) : "Chưa enhance (nguồn này không tự vào hàng đợi).";
    const toggle = $("#enhance-toggle");
    toggle.hidden = !(e.wanted || e.can_enable);
    toggle.textContent = e.wanted ? "Tắt enhance" : "Bật enhance";
    toggle.onclick = () => enhancePost("/enhance", { enabled: !e.wanted }, toggle,
      e.wanted ? "Tắt enhance cho video này (cả Short và khai thị)? Phần đã enhance được giữ." : null);
    const orig = $("#enhance-original");
    orig.hidden = !(e.exists && e.waiting_hd);
    orig.onclick = () => enhancePost("/enhance/render-original", null, orig,
      "Render ngay bằng bản gốc (không đợi HD) và tắt enhance cho video này?");
    const redo = $("#enhance-redo"); // CP13.4 G3
    redo.hidden = !e.can_redo;
    redo.onclick = () => enhancePost("/enhance/redo", null, redo,
      "Enhance lại video này với cấu hình hiện hành? Bản HD cũ vẫn được dùng tới khi bản mới xong (mất nhiều giờ GPU); Short / khai thị chỉ render lại khi bản mới xong.");
    const again = $("#enhance-rerender");
    again.hidden = !e.can_rerender;
    again.disabled = busy;
    again.onclick = () => enhancePost("/enhance/rerender", null, again,
      "Render lại từ bản HD? Short đã đăng sẽ thành \"đã đăng bản cũ\".");
  }

  // --- CP8.27: "Tải bản ngang (HD)" + "Tạo bản dọc" / "Tải bản dọc" ---------------------------------------------

  function verticalBusy(h) {
    const j = h && h.vertical && h.vertical.job;
    return !!j && (j.status === "queued" || j.status === "running");
  }

  function hdReleasedText(at) { return `HD đã chuyển ra máy ngoài${at ? " (" + String(at).slice(0, 10) + ")" : ""}`; }

  function fmtGb(n) { return n >= 1e9 ? (n / 1e9).toFixed(1).replace(".", ",") + " GB" : Math.round(n / 1e6) + " MB"; }

  let thumbnailLinksFor = null;
  function episodeThumbnailLinks(box) {
    if (thumbnailLinksFor === episodeId) return;
    thumbnailLinksFor = episodeId;
    const links = el("div", { class: "actions" });
    box.after(links);
    for (const [shape, label] of [["landscape", "Thumbnail ngang"], ["vertical", "Thumbnail dọc"]]) {
      const url = `/files/episodes/${encodeURIComponent(episodeId)}/thumbs/${shape}.jpg`;
      fetch(url + "?inline=1").then((r) => {
        if (r.ok) links.append(el("a", { href: url, download: "", class: "btn small", text: label }));
      }).catch(() => {});
    }
  }

  function renderHdVideo(d) {
    const box = $("#hd-video");
    if (!box) return;
    episodeThumbnailLinks(box);
    const h = d.hd_video;
    box.hidden = !h;
    if (!h) return;
    const hi = h.hd_intro;
    const introMake = $("#hd-intro-make"), introNote = $("#hd-intro-note");
    introMake.hidden = !hi || !hi.can_make;
    introMake.disabled = jobActive(hi?.job);
    introNote.hidden = !hi;
    if (hi) {
      introMake.textContent = jobActive(hi.job) ? "HD intro: đang tạo…" : "Tạo HD có intro";
      introNote.textContent = hi.job?.status === "failed" ? hi.job.error : hi.ready ? "HD có intro ✓"
        : hi.stale ? "cần tạo lại" : "";
      introMake.onclick = async () => {
        introMake.disabled = true;
        try { await api("/api/episodes/" + encodeURIComponent(episodeId) + "/hd-intro", { method: "POST" }); }
        catch (e) { alert(e.message); }
        refreshEpisode();
      };
    }
    const land = $("#hd-landscape");
    if (h.released && !h.url && !(h.vertical || {}).url) {
      land.hidden = true;
      $("#hd-vertical-dl").hidden = true;
      $("#hd-vertical-make").hidden = true;
      $("#hd-vertical-cancel").hidden = true;
      const rn = $("#hd-vertical-note");
      rn.hidden = false;
      rn.classList.remove("error");
      rn.textContent = hdReleasedText(h.released_at);
      return;
    }
    land.hidden = !h.url; // CP8.32: no landscape download for an archived original (it is fetched again for the vertical only)
    if (h.url) {
      land.href = h.url;
      land.setAttribute("download", h.name || "");
      land.textContent = `Tải bản ngang (${h.source === "original" ? "video gốc" : "HD"}${h.size ? ", " + fmtGb(h.size) : ""})`;
    }
    const v = h.vertical || {};
    const job = v.job;
    const active = !!job && (job.status === "queued" || job.status === "running");
    const dl = $("#hd-vertical-dl");
    dl.hidden = !v.ready;
    if (v.ready) { dl.href = v.url; dl.setAttribute("download", v.name || ""); dl.textContent = `Tải bản dọc${v.size ? " (" + fmtGb(v.size) + ")" : ""}${v.store ? " · trên 3090" : ""}`; }
    const make = $("#hd-vertical-make");
    make.hidden = !!v.ready;
    make.disabled = active;
    make.textContent = active ? (job.status === "queued" ? "Bản dọc: đang chờ…" : "Bản dọc: đang tạo…") : "Tạo bản dọc";
    make.title = h.store ? "HD nằm trên 3090: tải về tạm để dựng bản dọc 1080x1920 rồi xóa (kho tắt thì đợi 3090)"
      : h.source === "archived" ? "Video gốc đã được dọn: sẽ tải lại từ YouTube rồi dọn lại sau khi tạo bản dọc 1080x1920 (tốn CPU, hàng đợi render)"
      : "Video dọc 1080x1920 cả tập, có banner tựa ở trên (tốn CPU, chạy ở hàng đợi render)";
    make.onclick = async () => {
      make.disabled = true;
      try {
        await api("/api/episodes/" + encodeURIComponent(episodeId) + "/vertical", { method: "POST" });
      } catch (e) { alert(e.message); }
      refreshEpisode();
    };
    const cancel = $("#hd-vertical-cancel");
    cancel.hidden = !active;
    cancel.onclick = async () => {
      if (!confirm("Hủy bản dọc của tập này?")) return;
      cancel.disabled = true;
      try { await api("/api/episodes/" + encodeURIComponent(episodeId) + "/vertical/cancel", { method: "POST" }); } catch (e) { alert(e.message); }
      cancel.disabled = false;
      refreshEpisode();
    };
    const note = $("#hd-vertical-note");
    note.classList.add("error");
    const storeWait = !!job && job.status === "interrupted" && String(job.error || "").startsWith("đợi 3090");
    note.hidden = !(job && (job.status === "failed" || job.status === "cancelled")) && !storeWait && !h.store;
    if (job && job.status === "failed") note.textContent = `Lỗi tạo bản dọc: ${job.error || "?"}`;
    else if (job && job.status === "cancelled") note.textContent = "Đã hủy bản dọc (bấm \"Tạo bản dọc\" để làm lại).";
    else if (storeWait) { note.classList.remove("error"); note.textContent = `${job.error} — tự thử lại khi kho 3090 trả lời.`; }
    else if (h.store) { note.classList.remove("error"); note.textContent = hdReleasedText(h.released_at).replace("đã chuyển ra máy ngoài", "trên 3090 (kho)"); }
  }

  // CP8.31 D1 / round 6: the server ticks "Đã đăng" when the zip request arrives, which on a phone can be late
  // (download sheet / manager). Refresh several times after a click (the last ones are > 5 s, past the playlist status
  // cache) and once more when the page is shown / focused again within 60 s. A new click restarts the series.
  const ZIP_REFRESH_MS = [2000, 5000, 10000, 20000];
  const ZIP_RETURN_MS = 60000;
  const zipRefresh = { timers: [], at: 0, fn: null, bound: false };
  function zipRefreshNow() {
    if (zipRefresh.fn && Date.now() - zipRefresh.at < ZIP_RETURN_MS && !document.hidden) zipRefresh.fn();
  }
  function zipAfterClick(refresh) {
    zipRefresh.timers.forEach(clearTimeout); // no stacked timers on repeated clicks
    zipRefresh.fn = refresh;
    zipRefresh.at = Date.now();
    zipRefresh.timers = ZIP_REFRESH_MS.map((ms) => setTimeout(() => refresh(), ms));
    if (!zipRefresh.bound) {
      zipRefresh.bound = true;
      document.addEventListener("visibilitychange", zipRefreshNow);
      window.addEventListener("focus", zipRefreshNow);
    }
  }

  function renderEpisode(d) {
    lastData = d; // noun() / stageLabel() read the kind
    document.title = `${d.title || d.id} — Auto Short`;
    $("#ep-title").textContent = d.title || d.id;
    const meta = [d.id];
    if (d.complete) meta.unshift("✔ Xong (đã đăng hết)");
    if (d.channel) meta.push(d.channel);
    if (d.duration) meta.push(fmtSeconds(d.duration));
    if (d.kind === "khaithi") meta.unshift(ktLabel(d));
    if (d.priority) meta.unshift("★ Ưu tiên"); // CP8.26
    $("#ep-meta").textContent = meta.join(" · ");
    const pb = $("#priority");
    pb.textContent = d.priority ? "Bỏ ưu tiên" : "Ưu tiên";
    pb.onclick = () => setPriority(episodeId, !d.priority, refreshEpisode);
    renderKindBar(d);

    const job = d.job;
    const timings = {};
    if (job) for (const s of job.stages) timings[s.stage] = s;
    if (jobActive(job)) {
      if (job.status === "queued") setJobStatus(`Đang đợi trong hàng (vị trí ${job.queue_position || "?"})`, "busy");
      else if (job.waiting) {
        const lane = laneLabel(job);
        setJobStatus(`${lane ? lane[0].toUpperCase() + lane.slice(1) : "Đang đợi"}: tiếp theo ${stageLabel(job.stage) || "…"} (bắt đầu ${fmtTime(job.started_at)})`, "busy");
      } else {
        const lane = laneLabel(job);
        setJobStatus(`${lane ? lane[0].toUpperCase() + lane.slice(1) : "Đang chạy"}: ${stageLabel(job.stage) || "…"} (bắt đầu ${fmtTime(job.started_at)})`, "busy");
      }
    } else if (job && job.status === "done") setJobStatus(`Xong: ${job.summary || ""} (${fmtTime(job.finished_at)})`, "ok");
    else if (job && job.status === "failed") setJobStatus(`Lỗi: ${job.error}`, "error");
    else if (job && job.status === "interrupted" && String(job.error || "").startsWith("đợi 3090")) setJobStatus(`${job.error} — tự thử lại khi kho trả lời.`, "busy");
    else if (job && job.status === "interrupted") setJobStatus(`Bị ngắt (${job.error}). Bấm chạy tiếp để tiếp tục.`, "error");
    else setJobStatus("", "");
    const coverError = !jobActive(job) && ((job && job.status === "failed" && job.error) ||
      (d.stages.find((s) => s.stage === "render" && s.status === "failed") || {}).error);
    const coverLink = String(coverError || "").includes("Bộ kinh chưa có ảnh bìa khai thị") &&
      String(coverError).match(/\/playlists\/([A-Za-z0-9_-]+)\/thumbs/);
    if (coverLink) $("#job-status").append(document.createTextNode(" · "),
      el("a", { href: `/playlists/${encodeURIComponent(coverLink[1])}/thumbs`, text: "Thiết kế bìa khai thị" }));
    applyStagesOpen(d);

    const stages = d.stages.length ? d.stages : Object.keys(STAGE_LABELS).map((s) => ({ stage: s, status: "pending" }));
    $("#stages").replaceChildren(...stages.map((s) => {
      let status = s.status;
      if (jobActive(job) && job.stage === s.stage && status !== "running") status = job.waiting ? "queued" : "running";
      const t = timings[s.stage];
      const extra = t ? (t.ran ? fmtSeconds(t.seconds) : "bỏ qua (đã có)") : "";
      return el("li", { class: "stage " + status },
        el("span", { class: "stage-name", text: stageLabel(s.stage) }),
        el("span", { class: "stage-status", text: STATUS_LABELS[status] || status }),
        extra ? el("span", { class: "stage-time muted", text: extra }) : null,
        s.error && status === "failed" ? el("div", { class: "stage-error", text: s.error }) : null);
    }));

    const logs = (job && job.logs) || [];
    const pre = $("#log");
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 4;
    pre.textContent = logs.length ? logs.join("\n") : "(chưa có nhật ký trong phiên server này)";
    if (atBottom) pre.scrollTop = pre.scrollHeight;
    if (jobActive(job) || (job && job.status === "failed")) $("#log-box").open = true;

    archived = !!d.archived;
    const an = $("#archived-note");
    an.hidden = !archived;
    if (archived) {
      an.textContent = `${d.archived.auto ? "Đã tự dọn video nguồn" : "Đã dọn video nguồn"}${d.archived.freed ? ` (giải phóng ${fmtBytes(d.archived.freed)})` : ""}` +
        `${d.archived.at ? `, ${fmtTime(d.archived.at)}` : ""}: sửa tiêu đề, cắt lại hoặc thêm / khôi phục ${noun()} sẽ tự lấy lại nguồn từ 3090 trước YouTube.`;
    }
    const restoreJob = d.restore_job;
    const restoring = jobActive(restoreJob);
    $("#restore-source-box").hidden = !archived && !restoreJob;
    const restoreBtn = $("#restore-source");
    restoreBtn.hidden = !archived;
    restoreBtn.disabled = restoring || jobActive(job) || verticalBusy(d.hd_video);
    restoreBtn.textContent = restoring ? "Đang lấy lại nguồn từ 3090…" : "Khôi phục nguồn";
    const restoreStatus = $("#restore-source-status");
    restoreStatus.className = "small" + (restoreJob && restoreJob.status === "failed" ? " error" : "");
    restoreStatus.textContent = restoring
      ? (restoreJob.yt_wait ? "Đợi YouTube hết chặn tải để khôi phục nguồn." :
        restoreJob.stage === "render" || restoreJob.stage === "titling" ? "Đã lấy lại nguồn, đang sửa và dựng lại…" : "Đang lấy lại nguồn từ 3090…")
      : restoreJob && restoreJob.status === "failed" ? `Khôi phục nguồn lỗi: ${restoreJob.error}`
      : restoreJob && restoreJob.status === "interrupted" ? "Khôi phục nguồn bị ngắt; bấm lại để thử tiếp."
      : restoreJob && restoreJob.status === "done" && !archived ? "Đã khôi phục nguồn; có thể sửa và render lại." : "";
    restoreBtn.onclick = async () => {
      restoreBtn.disabled = true;
      try {
        await api(`/api/episodes/${encodeURIComponent(episodeId)}/restore-source`, { method: "POST" });
      } catch (e) { alert(e.message); }
      await refreshEpisode();
    };
    const rb = $("#resubmit");
    rb.hidden = !d.source_url || jobActive(job) || archived;
    rb.dataset.url = d.source_url || "";
    const del = $("#delete-episode");
    del.hidden = !d.stages.length;
    del.disabled = jobActive(job) || restoring;
    $("#delete-note").hidden = !(jobActive(job) || restoring) || !d.stages.length;

    lastData = d;
    renderEnhance(d);
    renderHdVideo(d);
    renderShorts(d);
    setEditsLocked(jobActive(job) || restoring);
  }

  // Shorts grid: a card is rebuilt only when its own state changes, in place, so polling never stops a playing
  // video or wipes a title being typed in another card.
  const cards = new Map(); // clip_id -> {key, node}
  let editsLocked = false;
  let maxChars = 60;
  let filter = "all"; // all | todo | done ("Chưa đăng" / "Đã đăng")
  let archived = false; // CP8.6: source video cleaned up
  let showDeleted = false;
  // CP8.13 G5: "Lặp lại" per video (clip_id -> on), kept while the page is open (a card rebuilt by a poll reads it
  // back); off by default, never stored.
  const loops = new Map();

  function cardKey(s) {
    return JSON.stringify([s.status, s.sha256, s.title, s.pending_title, s.override, s.rendering, s.editable,
      s.alternatives.length, s.deleted, s.rejected, s.published, s.published_stale, s.watched, s.watched_stale, s.download_name, archived, uiFlags.advanced,
      s.origin, s.cut, s.favorite, !!(lastData && lastData.favorites)]);
  }

  // Filter + "Short đã xóa" toggle only hide / show cards (no rebuild: a playing video keeps playing).
  function applyFilter() {
    const shorts = (lastData && lastData.shorts) || [];
    const live = shorts.filter((s) => !s.deleted);
    const done = live.filter((s) => s.status === "rendered" && s.published).length;
    const rendered = live.filter((s) => s.status === "rendered").length;
    const counts = { all: live.length, todo: rendered - done, done };
    document.querySelectorAll("#filters [data-filter]").forEach((b) => {
      b.classList.toggle("active", b.dataset.filter === filter);
      b.querySelector(".n").textContent = counts[b.dataset.filter];
    });
    $("#filters").hidden = !shorts.length;
    $("#published-count").textContent = rendered ? `Đã đăng ${done}/${rendered}` : "";
    const deleted = shorts.filter((s) => s.deleted).length;
    const sd = $("#show-deleted");
    sd.hidden = !deleted;
    sd.textContent = showDeleted ? `Ẩn ${noun()} đã xóa (${deleted})` : `Hiện ${noun()} đã xóa (${deleted})`;
    for (const s of shorts) {
      const entry = cards.get(s.clip_id);
      if (!entry) continue;
      let visible;
      if (s.deleted) visible = showDeleted;
      else if (filter === "todo") visible = s.status === "rendered" && !s.published;
      else if (filter === "done") visible = s.status === "rendered" && s.published;
      else visible = true;
      entry.node.hidden = !visible;
    }
  }

  function renderShorts(d) {
    maxChars = d.max_title_chars || 60;
    const rendered = d.shorts.filter((s) => s.status === "rendered");
    $("#shorts-count").textContent = d.shorts.length ? `(${rendered.length})` : "";
    const zip = $("#zip");
    zip.hidden = !d.zip_url;
    if (d.zip_url) { zip.href = d.zip_url; zip.setAttribute("download", d.zip_name || ""); }
    // CP8.17 D4: the label says what the zip holds. CP8.31 D1: a zip ticks "Đã đăng" -> refresh the counts after it
    zip.onclick = () => zipAfterClick(refreshEpisode);
    zip.textContent = d.kind === "khaithi" ? "Tải tất cả khai thị (.zip)" : "Tải tất cả Short (.zip)";
    const zipAll = $("#zip-all"); // CP8.17 D5: Shorts/ + KhaiThị/ in one zip (hidden when either kind is missing)
    zipAll.hidden = !d.zip_all_url;
    zipAll.onclick = () => zipAfterClick(refreshEpisode);
    if (d.zip_all_url) { zipAll.href = d.zip_all_url; zipAll.setAttribute("download", d.zip_all_name || ""); }
    $("#header-lines").textContent = d.header ? "Header: " + d.header.join(" / ") : "";
    // SRC3: archived episodes restore their source automatically when edited.
    const addBtn = $("#add-short");
    addBtn.hidden = !d.shorts.length || !!d.titles_error;
    addBtn.textContent = d.kind === "khaithi" ? "+ Thêm video khai thị" : "+ Thêm Short";
    const notes = [];
    if (d.shorts.length && d.render_status !== "done") {
      notes.push(`Đang hiển thị bản dựng trước (bước ${stageLabel("render")}: ${STATUS_LABELS[d.render_status] || d.render_status}).`);
    }
    if (d.titles_error) notes.push(`Chưa sửa title được: ${d.titles_error}`);
    if (d.publish_error) notes.push(`Không đọc được trạng thái "Đã đăng": ${d.publish_error}`);
    for (const w of d.titles_ignored || []) notes.push(w);
    $("#shorts-note").textContent = notes.join(" ");
    $("#shorts-note").hidden = !notes.length;

    const grid = $("#shorts");
    if (!d.shorts.length) {
      cards.clear();
      grid.replaceChildren(el("p", { class: "muted", text: `Chưa có ${noun()} (bước ${stageLabel("render")} chưa xong).` }));
      return;
    }
    const ids = d.shorts.map((s) => s.clip_id);
    const sameSet = ids.length === cards.size && ids.every((id, i) => cards.has(id) && grid.children[i] === cards.get(id).node);
    if (!sameSet) {
      cards.clear();
      for (const s of d.shorts) cards.set(s.clip_id, { key: cardKey(s), node: shortCard(s) });
      grid.replaceChildren(...ids.map((id) => cards.get(id).node));
      applyFilter();
      return;
    }
    for (const s of d.shorts) {
      const entry = cards.get(s.clip_id), key = cardKey(s);
      if (entry.key === key) continue;
      const node = shortCard(s);
      entry.node.replaceWith(node);
      cards.set(s.clip_id, { key, node });
    }
    applyFilter();
  }

  function setEditsLocked(locked) {
    editsLocked = locked;
    $("#add-short").disabled = locked;
    document.querySelectorAll("#add-dialog .needs-idle").forEach((b) => { b.disabled = locked || b.dataset.invalid === "1"; });
    document.querySelectorAll("#add-dialog .lock-note").forEach((n) => { n.hidden = !locked; });
    document.querySelectorAll(".short .needs-idle").forEach((b) => { b.disabled = locked || b.dataset.invalid === "1"; });
    document.querySelectorAll(".short .lock-note").forEach((n) => { n.hidden = !locked; });
  }

  // One card per Short; ``.title-edit`` holds the title editor (CP8.2 functions via the API).
  function shortCard(s) {
    const title = s.title || {};
    const card = el("article", { class: "short" + (s.rendering ? " rendering" : ""), "data-clip": s.clip_id });
    const media = el("div", { class: "short-media" });
    let video = null;
    if (s.status === "rendered") {
      video = el("video", { controls: true, preload: "metadata", playsinline: true, src: s.video_url });
      media.append(video);
    } else if (s.deleted) {
      card.classList.add("deleted");
      media.append(el("div", { class: "short-missing", text: "Đã xóa (file đã bỏ; khôi phục = dựng lại)" }));
    } else {
      media.append(el("div", { class: "short-missing", text: `Bỏ qua: ${s.skip_reason || s.status}` }));
    }
    if (s.rendering) {
      const busy = s.rejected && !s.deleted ? "đang xóa…" : (!s.rejected && s.deleted ? "đang khôi phục…" : "đang render…");
      media.append(el("div", { class: "rendering-badge", text: busy }));
    }
    card.append(media);
    const body = el("div", { class: "short-body" },
      el("div", { class: "short-head" },
        el("span", { class: "clip-id", text: s.clip_id }),
        title.origin ? el("span", { class: "badge " + title.origin, text: TITLE_SOURCE_LABELS[title.origin] || title.origin }) : null,
        s.origin === "added" ? el("span", { class: "badge added", text: "thêm tay" }) : null,
        s.cut ? el("span", { class: "badge cut", text: "đã sửa đầu/cuối" }) : null,
        el("span", { class: "muted small", text: fmtSeconds(s.duration) })),
      el("div", { class: "title-row" },
        el("p", { class: "short-title", text: title.text || "(không có tiêu đề)" }),
        s.copy_text ? copyTitleButton(s.copy_text) : null),
      s.hashtags && s.hashtags.length ? el("p", { class: "hashtags small muted", text: s.hashtags.join(" ") }) : null,
      s.pending_title ? el("p", { class: "pending small", text: s.pending_title.text
        ? `Tiêu đề mới (${TITLE_SOURCE_LABELS[s.pending_title.origin] || s.pending_title.origin}), chưa render: ${s.pending_title.text}`
        : "Sẽ bỏ qua ở lần render tới (không có tiêu đề)" }) : null,
      s.status === "rendered" || s.published ? publishBox(s, video) : null,
      el("div", { class: "short-actions" },
        s.download_url ? downloadLink(s) : null,
        video ? loopButton(s.clip_id, video) : null,
        lastData && lastData.favorites && s.status === "rendered" ? heartButton(s) : null,
        s.editable ? deleteButton(s) : null),
      s.editable && !s.deleted ? window.AutoShort.titleEditor(s, { episodeId, locked: () => editsLocked, maxChars, onSaved: refreshEpisode }) : el("div", { class: "title-edit", hidden: true }),
      s.editable && !s.deleted && uiFlags.advanced ? cutEditor(s) : null);
    if (lastData && lastData.kind === "khaithi") {
      for (const [shape, label] of [["vertical", "Thumbnail dọc"], ["landscape", "Thumbnail ngang"]]) {
        const url = `/files/episodes/${encodeURIComponent(episodeId)}/thumbs/${encodeURIComponent(s.clip_id)}-${shape}.jpg`;
        fetch(url + "?inline=1").then((r) => {
          if (r.ok) body.querySelector(".short-actions").append(el("a", { class: "btn small", href: url, download: "", text: label }));
        }).catch(() => {});
      }
    }
    if (lastData?.kind === "khaithi" && s.status === "rendered" && !s.deleted) {
      body.append(musicBlock("clip", episodeId, s.clip_id));
    }
    card.append(body);
    return card;
  }

  // AUD2: shared by clip, favourites and theme cards. Opening controls never creates media.
  const musicDrafts = new Map();
  function musicBlock(kind, owner, video) {
    const endpoint = `/api/music/${kind}/${encodeURIComponent(owner)}/${encodeURIComponent(video)}`;
    const draft = musicDrafts.get(endpoint) || { open: false, values: { asset_id: "" } };
    musicDrafts.set(endpoint, draft);
    const box = el("details", { class: "music-block" }, el("summary", { text: "Nhạc nền" }));
    const content = el("div", { class: "music-controls" });
    box.append(content);
    box.open = draft.open;
    let loaded = false, polling = false, selected, controls = {}, state;
    const note = el("p", { class: "small", role: "status" });
    const results = el("div", { class: "music-results" });
    const buttons = el("div", { class: "edit-actions" });
    const button = (text, fn) => {
      const b = el("button", { class: "btn small", type: "button", text });
      b.addEventListener("click", async () => { try { await fn(); } catch (e) { note.textContent = e.message; } });
      return b;
    };
    function values() {
      const spec = { asset_id: selected.value };
      for (const [key, input] of Object.entries(controls)) spec[key] = Number(input.value);
      draft.values = spec;
      return spec;
    }
    async function submit(preview) {
      if (!selected.value) return;
      await api(endpoint + (preview ? "/preview" : ""), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(values()) });
      await refresh();
    }
    const listen = button("Nghe thử", () => submit(true));
    const build = button("Dựng bản có nhạc", () => submit(false));
    const cancel = button("Hủy job nhạc", async () => { await api(endpoint + "/cancel", { method: "POST" }); await refresh(); });
    function availability() {
      const active = state?.job && ["queued", "running"].includes(state.job.status);
      listen.disabled = build.disabled = !selected?.value || !!active;
      cancel.hidden = !active;
    }
    function initialize(data) {
      selected = el("select", { "aria-label": "Bài nhạc" }, el("option", { value: "", text: "Không nhạc" }));
      for (const a of data.assets) selected.append(el("option", { value: a.id, text: [a.title || a.id.slice(0, 12), a.artist].filter(Boolean).join(" — ") }));
      selected.value = draft.values.asset_id || "";
      selected.addEventListener("change", () => { values(); availability(); });
      content.append(el("label", {}, "Bài nhạc", selected));
      if (!data.assets.length) content.append(el("p", { class: "muted small", text: "Chưa có nhạc đã duyệt trong kho" }));
      for (const [key, label, min, max, step] of [["level_lu", "Mức nhạc (LU so với giọng)", -30, -12, .5],
        ["fade_in", "Fade vào (giây)", 0, 10, .1], ["fade_out", "Fade ra (giây)", 0, 15, .1],
        ["loop_crossfade", "Nối vòng (giây)", .5, 8, .1]]) {
        const input = el("input", { type: key === "level_lu" ? "range" : "number", min, max, step,
          value: draft.values[key] ?? data.defaults[key], "aria-label": label });
        const value = el("span", { class: "small", text: input.value });
        input.addEventListener("input", () => { value.textContent = input.value; values(); });
        controls[key] = input;
        content.append(el("label", {}, label, input, value));
      }
      buttons.append(listen, build, cancel);
      content.append(buttons, note, results);
      loaded = true;
    }
    function render(data) {
      state = data;
      const active = data.job && ["queued", "running"].includes(data.job.status);
      note.textContent = active ? (data.job.status === "queued" ? "Nhạc: đang chờ" : "Nhạc: đang dựng…")
        : data.job?.error || (data.state === "stale" ? "Bản nhạc cũ — dựng lại" : data.state === "ready" ? "Bản có nhạc đã sẵn sàng" : "");
      availability();
      results.replaceChildren();
      for (const [i, p] of data.previews.entries()) results.append(el("label", {},
        `Nghe thử ${i + 1} · từ ${p.start.toFixed(1)} s`, el("audio", { controls: true, preload: "none", src: p.url })));
      if (data.state === "ready") {
        results.append(el("video", { controls: true, playsinline: true, preload: "none", src: data.video_url }),
          el("a", { class: "btn small", href: data.download_url, download: "", text: "Tải bản có nhạc" }));
        if (kind !== "clip" || data.attribution) results.append(button(kind === "clip" ? "Copy ghi công" : "Copy mô tả", async () => {
          const text = kind === "clip" ? `Nhạc: ${data.attribution}` : data.description;
          note.textContent = await copyText(text) ? "Đã copy" : "Không copy được";
        }));
      }
      if (data.state !== "none" || data.previews.length) {
        const del = button("Xóa bản nhạc", async () => { await api(endpoint, { method: "DELETE" }); await refresh(); });
        del.disabled = !!active;
        results.append(del);
      }
      if (active && !polling) {
        polling = true;
        setTimeout(() => { polling = false; if (box.isConnected) refresh(); }, 2000);
      }
    }
    async function refresh() {
      try { const data = await api(endpoint); if (!loaded) initialize(data); render(data); }
      catch (e) { if (!loaded) content.replaceChildren(note); note.textContent = e.message; }
    }
    box.addEventListener("toggle", () => { draft.open = box.open; if (box.open) refresh(); });
    if (draft.open) setTimeout(refresh, 0);
    return box;
  }

  // CP8.7 (bổ sung HUMAN LEAD): copy the title in the file, to paste into the YouTube app. The site is plain HTTP
  // on the LAN (no secure context -> no navigator.clipboard on most phones): fall back to a selected textarea +
  // execCommand("copy") inside the click (user gesture); if that fails too, show the title selected to long-press.
  function legacyCopy(text) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.contentEditable = "true"; // iOS Safari only selects editable content
    ta.style.position = "fixed";
    ta.style.top = "0";
    ta.style.left = "-9999px";
    ta.style.fontSize = "16px"; // no zoom on iOS
    document.body.append(ta);
    let ok = false;
    try {
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, text.length);
      ok = document.execCommand("copy");
    } catch (_) { ok = false; }
    ta.remove();
    return ok;
  }

  async function copyText(text) {
    if (window.isSecureContext && navigator.clipboard && navigator.clipboard.writeText) {
      try { await navigator.clipboard.writeText(text); return true; } catch (_) { /* fall back */ }
    }
    return legacyCopy(text);
  }

  // ``onCopied`` (CP8.17 D1) runs only when the copy really succeeded (not in the "Giữ vào ô để copy" fallback).
  function copyTitleButton(text, onCopied, beforeCopy) {
    const wrap = el("span", { class: "copy-wrap" });
    const btn = el("button", { class: "btn small copy-btn", type: "button", text: "Copy", title: "Copy tiêu đề" });
    const note = el("span", { class: "copy-note small", hidden: true });
    btn.addEventListener("click", async () => {
      if (beforeCopy && !beforeCopy()) return;
      const ok = await copyText(text);
      wrap.querySelectorAll(".copy-fallback").forEach((n) => n.remove());
      if (ok) {
        note.textContent = "Đã copy";
        note.hidden = false;
        setTimeout(() => { note.hidden = true; }, 1500);
        if (onCopied) onCopied();
        return;
      }
      // Could not copy: show the title selected so the user can long-press -> Copy.
      const box = el("input", { class: "copy-fallback", type: "text", value: text, readonly: true,
        "aria-label": "Tiêu đề (giữ để copy)" });
      wrap.append(box);
      box.focus();
      box.select();
      box.setSelectionRange(0, text.length);
      note.textContent = "Giữ vào ô để copy";
      note.hidden = false;
    });
    wrap.append(btn, note);
    return wrap;
  }

  // CP8.13 G5: toggle ``video.loop`` of this card (only playback: no request, no card rebuild).
  function loopButton(clipId, video) {
    const on = loops.get(clipId) === true;
    video.loop = on;
    const b = el("button", { class: "btn icon-btn loop-btn", type: "button", "aria-pressed": on ? "true" : "false",
      title: "Lặp lại", "aria-label": "Lặp lại" }, icon("loop"));
    b.addEventListener("click", () => {
      const next = loops.get(clipId) !== true;
      loops.set(clipId, next);
      video.loop = next;
      b.setAttribute("aria-pressed", next ? "true" : "false");
    });
    return b;
  }

  // CP8.7: a download ticks "Đã đăng" server-side; show it on the next refresh.
  function downloadLink(s) {
    const a = el("a", { class: "btn icon-btn", href: s.download_url, download: s.download_name || "", title: "Tải về",
      "aria-label": "Tải về" }, icon("download"));
    a.addEventListener("click", () => setTimeout(refreshEpisode, 1500));
    return a;
  }

  // CP8.33 G9 (+ Amendment 2: Shorts too): heart of a Short / khai thị (per bộ kinh); toggles ``favorites.json`` of the bộ kinh, no confirmation.
  function heartButton(s) {
    const pl = lastData.favorites.playlist_id;
    const b = el("button", { class: "btn icon-btn heart" + (s.favorite ? " on" : ""), type: "button",
      "aria-pressed": s.favorite ? "true" : "false", title: s.favorite ? "Bỏ yêu thích" : "Yêu thích",
      "aria-label": s.favorite ? "Bỏ yêu thích" : "Yêu thích", text: s.favorite ? "♥" : "♡" });
    b.addEventListener("click", async () => {
      b.disabled = true;
      try {
        const r = await api(`/api/playlists/${encodeURIComponent(pl)}/favorites`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ episode_id: episodeId, clip: s.clip_id, favorite: !s.favorite }) });
        s.favorite = r.favorite;
        lastData.favorites_count = Math.max(0, (lastData.favorites_count || 0) + (r.favorite ? 1 : -1));
        const entry = cards.get(s.clip_id);
        if (entry) entry.key = cardKey(s);
        b.classList.toggle("on", s.favorite);
        b.setAttribute("aria-pressed", s.favorite ? "true" : "false");
        b.title = b.ariaLabel = s.favorite ? "Bỏ yêu thích" : "Yêu thích";
        b.textContent = s.favorite ? "♥" : "♡";
      } catch (e) { alert(e.message); }
      b.disabled = false;
    });
    return b;
  }

  // "Đã đăng" (X4): user state only, no job, allowed while a job runs; updated in place (no card rebuild).
  function publishBox(s, video) {
    const box = el("div", { class: "publish" });
    const input = el("input", { type: "checkbox", checked: s.published });
    input.disabled = s.status !== "rendered" && !s.published;
    const label = el("label", { class: "publish-label" }, input, " Đã đăng");
    const stale = el("span", { class: "stale small", hidden: !s.published_stale }, "đã đăng bản cũ ");
    const renew = el("button", { class: "btn link-dark small", type: "button", text: "đánh dấu bản này" });
    stale.append(renew);
    const msg = el("span", { class: "error small", hidden: true });
    box.append(label, stale, msg);
    if (video) box.append(watchedControl(s, video));
    async function send(value) {
      input.disabled = renew.disabled = true;
      msg.hidden = true;
      try {
        const r = await api(`/api/episodes/${encodeURIComponent(episodeId)}/shorts/${encodeURIComponent(s.clip_id)}/published`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ value }),
        });
        s.published = r.published; s.published_stale = r.stale; s.published_at = r.at;
        const entry = cards.get(s.clip_id);
        if (entry) entry.key = cardKey(s);
      } catch (e) {
        msg.textContent = e.message;
        msg.hidden = false;
      }
      input.checked = s.published;
      stale.hidden = !s.published_stale;
      input.disabled = s.status !== "rendered" && !s.published;
      renew.disabled = false;
      applyFilter();
    }
    input.addEventListener("change", () => send(input.checked));
    renew.addEventListener("click", () => send(true));
    return box;
  }

  // CP8.21 D4 "Đã xem": user state (``watched.json``), no job; ticked by hand or when the video plays to its end
  // for the first time. ``ended`` does not fire while "Lặp lại" is on (loop), so a wrap from the end back to the
  // start counts as well.
  function watchedControl(s, video) {
    const wrap = el("span", { class: "watched" });
    const input = el("input", { type: "checkbox", checked: s.watched });
    const label = el("label", { class: "publish-label" }, input, " Đã xem");
    const stale = el("span", { class: "stale small", hidden: !s.watched_stale }, "đã xem bản cũ ");
    const renew = el("button", { class: "btn link-dark small", type: "button", text: "đánh dấu bản này" });
    stale.append(renew);
    const msg = el("span", { class: "error small", hidden: true });
    wrap.append(label, stale, msg);
    let busy = false;
    async function send(value) {
      busy = true;
      input.disabled = renew.disabled = true;
      msg.hidden = true;
      try {
        const r = await api(`/api/episodes/${encodeURIComponent(episodeId)}/shorts/${encodeURIComponent(s.clip_id)}/watched`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ value }),
        });
        s.watched = r.watched; s.watched_stale = r.stale; s.watched_at = r.at;
        const entry = cards.get(s.clip_id);
        if (entry) entry.key = cardKey(s);
      } catch (e) {
        msg.textContent = e.message;
        msg.hidden = false;
      }
      input.checked = s.watched;
      stale.hidden = !s.watched_stale;
      input.disabled = renew.disabled = false;
      busy = false;
    }
    input.addEventListener("change", () => send(input.checked));
    renew.addEventListener("click", () => send(true));
    const finished = () => { if (!busy && (!s.watched || s.watched_stale)) send(true); };
    let prev = 0;
    video.addEventListener("ended", finished);
    video.addEventListener("timeupdate", () => {
      const t = video.currentTime, d = video.duration;
      if (video.loop && d > 0 && prev >= d * 0.85 && t < prev * 0.5) finished();
      prev = t;
    });
    return wrap;
  }

  // Delete (X2, soft: review.json + render job that removes the mp4) / restore (render job re-encodes it).
  function deleteButton(s) {
    const restore = s.deleted;
    const btn = restore
      ? el("button", { class: "btn small needs-idle", type: "button", text: "Khôi phục" })
      : el("button", { class: "btn icon-btn needs-idle danger", type: "button", title: `Xóa ${noun()}`,
        "aria-label": `Xóa ${noun()}` }, icon("trash")); // CP8.21 D6
    btn.disabled = editsLocked;
    btn.addEventListener("click", async () => {
      const title = (s.title && s.title.text) || s.clip_id;
      if (!restore && !confirm(`Xóa ${noun()} ${s.clip_id} "${title}"?\n\nFile video bị xóa ngay để tiết kiệm bộ nhớ; ` +
        "có thể khôi phục sau (tự lấy lại nguồn nếu đã dọn, giữ tiêu đề)." +
        (s.favorite ? `\n\n${noun() === "Short" ? "Short" : "Khai thị"} này đang được yêu thích: xóa sẽ bỏ luôn tim (không giữ lại bản nào).` : ""))) return;
      btn.disabled = true;
      try {
        await api(`/api/episodes/${encodeURIComponent(episodeId)}/shorts/${encodeURIComponent(s.clip_id)}/${restore ? "restore" : "delete"}`,
          { method: "POST" });
        refreshEpisode();
      } catch (e) {
        alert(e.message);
        btn.disabled = editsLocked;
      }
    });
    return btn;
  }

  // --- CP9: "Sửa đầu/cuối" + "Thêm Short" -------------------------------------------------------------

  function fmtClock(t) {
    const neg = t < 0;
    t = Math.abs(t);
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60;
    const ss = sec.toFixed(1).padStart(4, "0");
    return (neg ? "−" : "") + (h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`);
  }
  function fmtNudge(n) { return n ? ` (${n > 0 ? "+" : "−"}${Math.abs(n).toFixed(1)} s)` : ""; }

  // "Nghe thử": the source video (Range) between a and b via a media fragment (#t=a,b stops at b), in a small
  // floating player shared by the cut editors and the "Thêm Short" dialog. play() runs inside the click (phones).
  function playSource(a, b, label) {
    const box = $("#source-float"), v = $("#source-video");
    const t0 = Math.max(0, a), t1 = Math.max(t0 + 0.5, b);
    $("#source-label").textContent = `${label}: ${fmtClock(t0)} → ${fmtClock(t1)}`;
    box.hidden = false;
    v.src = `/files/${encodeURIComponent(episodeId)}/source.mp4#t=${t0.toFixed(2)},${t1.toFixed(2)}`;
    const p = v.play();
    if (p && p.catch) p.catch(() => { /* the user presses play on the player */ });
  }
  function listenButtons(get) { // get() -> {start, end} | null
    const bs = el("button", { class: "btn small", type: "button", text: "▶ Nghe 5 s đầu" });
    const be = el("button", { class: "btn small", type: "button", text: "▶ Nghe 5 s cuối" });
    bs.addEventListener("click", () => { const r = get(); if (r) playSource(r.start, Math.min(r.start + 5, r.end), "5 s đầu"); });
    be.addEventListener("click", () => { const r = get(); if (r) playSource(Math.max(r.end - 5, r.start), r.end, "5 s cuối"); });
    return [bs, be];
  }

  async function loadTranscript() {
    return api("/api/episodes/" + encodeURIComponent(episodeId) + "/transcript");
  }
  async function previewCut(body) {
    return api("/api/episodes/" + encodeURIComponent(episodeId) + "/cut/preview", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
  }
  function speechStep(segs, i, dir) {
    let j = i + dir;
    while (j >= 0 && j < segs.length && segs[j].kind !== "speech") j += dir;
    return j >= 0 && j < segs.length ? j : i;
  }
  function rangeInfo(p, limits) {
    const nodes = [el("span", { text: `Thời lượng: ${fmtSeconds(p.duration)} (${p.duration.toFixed(1)} s)` +
      (limits ? `, cần ${limits}` : "") })];
    if (p.error) nodes.push(el("div", { class: "error", text: "Không lưu được: " + p.error }));
    for (const w of p.warnings || []) nodes.push(el("div", { class: "warn", text: "Lưu ý: " + w }));
    return nodes;
  }
  function limitsText(tr) { return tr && tr.min_duration ? `${fmtSeconds(tr.min_duration)}–${fmtSeconds(tr.max_duration)}` : ""; }

  // One Short: first / last caption line with [+ dòng] [− dòng] [−0.2 s] [+0.2 s], new duration, "Nghe thử",
  // "Lưu + render lại", "Về như AI chọn" (C7). The server computes every range (preview), the page only steps.
  function cutEditor(s) {
    const box = el("div", { class: "cut-edit" });
    const toggle = el("button", { class: "btn small", type: "button", text: "Sửa đầu/cuối" });
    const panel = el("div", { class: "cut-panel", hidden: true });
    box.append(toggle, panel);
    let st = null;
    toggle.addEventListener("click", async () => {
      if (!panel.hidden) { panel.hidden = true; toggle.textContent = "Sửa đầu/cuối"; return; }
      panel.hidden = false;
      toggle.textContent = "Đóng sửa đầu/cuối";
      panel.replaceChildren(el("p", { class: "muted small", text: "Đang tải phụ đề…" }));
      try { open(await loadTranscript()); } catch (e) { panel.replaceChildren(el("p", { class: "error small", text: e.message })); }
    });

    function edgeRow(label, which) {
      const text = el("div", { class: "cut-text" });
      const time = el("span", { class: "muted small" });
      const more = el("button", { class: "btn small", type: "button", text: "+ dòng", title: which === "a" ? "Thêm dòng phía trước" : "Thêm dòng phía sau" });
      const less = el("button", { class: "btn small", type: "button", text: "− dòng", title: "Bớt một dòng" });
      const minus = el("button", { class: "btn small", type: "button", text: "−0.2 s" });
      const plus = el("button", { class: "btn small", type: "button", text: "+0.2 s" });
      more.addEventListener("click", () => step(which, which === "a" ? -1 : 1));
      less.addEventListener("click", () => step(which, which === "a" ? 1 : -1));
      minus.addEventListener("click", () => nudge(which, -1));
      plus.addEventListener("click", () => nudge(which, 1));
      const row = el("div", { class: "cut-row" }, el("div", { class: "cut-label" }, el("b", { text: label }), " ", time), text,
        el("div", { class: "cut-buttons" }, more, less, minus, plus));
      return { row, text, time, more, less, minus, plus };
    }

    function open(tr) {
      const me = tr.shorts.find((x) => x.clip_id === s.clip_id);
      if (!me || !me.start_segment) {
        panel.replaceChildren(el("p", { class: "error small", text: "Không tìm thấy dòng phụ đề của Short này." }));
        return;
      }
      const idx = new Map(tr.segments.map((g, i) => [g.id, i]));
      st = { tr, me, a: idx.get(me.start_segment), b: idx.get(me.end_segment), dn0: 0, dn1: 0, seq: 0, p: null };
      st.ra = edgeRow("Đầu", "a");
      st.rb = edgeRow("Cuối", "b");
      st.info = el("div", { class: "cut-info small" });
      const [ls, le] = listenButtons(() => st.p);
      st.save = el("button", { class: "btn primary small needs-idle", type: "button", text: "Lưu + render lại" });
      st.save.addEventListener("click", () => send(false));
      st.reset = me.cut ? el("button", { class: "btn small needs-idle", type: "button", text: "Về như AI chọn" }) : null;
      if (st.reset) st.reset.addEventListener("click", () => send(true));
      const lockNote = el("p", { class: "lock-note muted small", text: "Đang có job chạy — đợi xong để lưu.", hidden: !editsLocked });
      panel.replaceChildren(st.ra.row, st.rb.row, st.info, el("div", { class: "edit-actions" }, ls, le),
        el("div", { class: "edit-actions" }, st.save, st.reset), lockNote);
      update();
    }
    function step(which, dir) {
      const segs = st.tr.segments;
      if (which === "a") { const j = speechStep(segs, st.a, dir); if (j <= st.b) { st.a = j; st.dn0 = 0; } }
      else { const j = speechStep(segs, st.b, dir); if (j >= st.a) { st.b = j; st.dn1 = 0; } }
      update();
    }
    function nudge(which, dir) {
      const key = which === "a" ? "dn0" : "dn1";
      st[key] = Math.max(-10, Math.min(10, st[key] + dir)); // steps of 0.2 s, at most ±2.0 s (C3)
      update();
    }
    function body() {
      return { start_segment: st.tr.segments[st.a].id, end_segment: st.tr.segments[st.b].id,
        start_nudge: +(st.dn0 * 0.2).toFixed(1), end_nudge: +(st.dn1 * 0.2).toFixed(1) };
    }
    function setSave(ok) { st.save.dataset.invalid = ok ? "0" : "1"; st.save.disabled = !ok || editsLocked; }
    async function update() {
      const segs = st.tr.segments;
      st.ra.text.textContent = segs[st.a].text;
      st.rb.text.textContent = segs[st.b].text;
      st.ra.minus.disabled = st.dn0 <= -10; st.ra.plus.disabled = st.dn0 >= 10;
      st.rb.minus.disabled = st.dn1 <= -10; st.rb.plus.disabled = st.dn1 >= 10;
      setSave(false);
      const my = ++st.seq;
      st.info.replaceChildren(el("span", { class: "muted", text: "Đang tính…" }));
      try {
        const p = await previewCut({ clip_id: s.clip_id, ...body() });
        if (my !== st.seq) return;
        st.p = p;
        st.ra.time.textContent = fmtClock(p.start) + fmtNudge(st.dn0 * 0.2);
        st.rb.time.textContent = fmtClock(p.end) + fmtNudge(st.dn1 * 0.2);
        const nodes = rangeInfo(p, limitsText(st.tr));
        if (!p.changed) nodes.push(el("div", { class: "muted", text: "Chưa đổi gì so với bản hiện tại." }));
        else if (p.original) nodes.push(el("div", { class: "muted", text: "Trở về đúng đoạn AI chọn." }));
        st.info.replaceChildren(...nodes);
        setSave(!p.error && p.changed);
      } catch (e) {
        if (my !== st.seq) return;
        st.p = null;
        st.info.replaceChildren(el("div", { class: "error", text: e.message }));
      }
    }
    async function send(reset) {
      st.save.disabled = true;
      if (st.reset) st.reset.disabled = true;
      try {
        const result = await api(`/api/episodes/${encodeURIComponent(episodeId)}/shorts/${encodeURIComponent(s.clip_id)}/cut`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify(reset ? { reset: true } : body()),
        });
        st.info.replaceChildren(el("div", { text: result.queued === "restore" ? "Đang lấy lại nguồn từ 3090…" : "Đã lưu, đang render lại…" }));
        refreshEpisode();
      } catch (e) {
        st.info.replaceChildren(el("div", { class: "error", text: e.message }));
        setSave(!!st.p && !st.p.error && st.p.changed);
        if (st.reset) st.reset.disabled = editsLocked;
      }
    }
    return box;
  }

  // --- CP8.15 / CP8.16: tab "Bài đăng" (community post text of every Short + khai thị of one video) ------------

  function postsUrlFor(id, suffix) { return `/api/episodes/${encodeURIComponent(id)}/posts${suffix || ""}`; }

  function jsonBody(method, obj) {
    return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(obj) };
  }

  function postHasAiText(p) { return p.origin === "ai" || p.origin === "raw"; }

  function postBadges(p) {
    const nodes = [];
    if (p.origin === "codex") nodes.push(el("span", { class: "badge", text: "Codex dịch" }));
    if (p.origin === "doc") nodes.push(el("span", { class: "badge", text: "Văn bản gốc" }));
    if (postHasAiText(p)) nodes.push(el("span", { class: "badge stale-badge", text: "Chữ AI từ phụ đề — đọc kỹ trước khi đăng" }));
    if (p.origin === "raw") nodes.push(el("span", { class: "badge stale-badge", text: "AI không chắc — kiểm lại" }));
    if (p.low_punctuation) nodes.push(el("span", { class: "badge stale-badge", text: "Ít dấu câu — kiểm lại" }));
    if (p.stale) {
      nodes.push(el("span", { class: "badge stale-badge", text: p.posted
        ? "Text nguồn đã đổi (bài đã đăng, giữ nguyên)" : "Text nguồn đã đổi — soạn lại" }));
    }
    if (p.image_missing) nodes.push(el("span", { class: "badge stale-badge", text: "Thiếu ảnh" }));
    return nodes;
  }

  function copyPostButton(p, onCopied) {
    const warning = el("div", { class: "post-copy-warning", hidden: true },
      el("p", { class: "warn small", role: "alert",
        text: "Bài này do AI chấm câu từ phụ đề tự động, có thể sai chữ. Đọc kỹ / sửa trước khi đăng." }));
    const copy = copyTitleButton(p.text, onCopied, () => {
      if (!postHasAiText(p)) return true;
      warning.hidden = false;
      return false;
    });
    const btn = copy.querySelector(".copy-btn");
    btn.textContent = "Sao chép bài";
    btn.title = "Sao chép bài";
    if (!postHasAiText(p)) return copy;
    // A separate click keeps the HTTP clipboard fallback inside a fresh user gesture.
    const proceed = copyTitleButton(p.text, () => {
      warning.hidden = true;
      if (onCopied) onCopied();
    });
    const proceedBtn = proceed.querySelector(".copy-btn");
    proceedBtn.textContent = "Vẫn sao chép";
    proceedBtn.title = "Vẫn sao chép";
    const cancel = el("button", { class: "btn small", type: "button", text: "Hủy" });
    cancel.addEventListener("click", () => { warning.hidden = true; btn.focus(); });
    warning.append(el("div", { class: "edit-actions" }, proceed, cancel));
    return el("span", { class: "copy-wrap" }, copy, warning);
  }

  const postsPage = { vid: null, groups: [], autoTried: false, timer: null, nodes: new Map(), loaded: false,
    initialScrolled: false, scrollOnReturn: false, backlog: null };

  function renderedOf(g) { return g.view.shorts.filter((s) => s.status === "rendered"); }

  // Decides only whether the page *asks* the server to compose (R2b); which Shorts get composed is the server's
  // canonical ``clips: "auto"`` set (CP8.16 R4), so over-asking is harmless (the job composes nothing).
  function needsCompose(g) {
    const byClip = new Map(g.posts.map((p) => [p.clip_id, p]));
    return renderedOf(g).some((s) => {
      const p = byClip.get(s.clip_id);
      return !p || (p.stale && !p.posted && p.origin !== "manual");
    });
  }

  function pipelineActive(g) { return jobActive(g.view.job) && g.view.job.kind === "pipeline"; }

  async function fetchPostGroup(id, label) {
    let view;
    try { view = await api("/api/episodes/" + encodeURIComponent(id)); } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
    const g = { id, label, view, posts: [], postError: null };
    if (view.shorts.some((s) => s.status === "rendered")) {
      const d = await api(postsUrlFor(id));
      g.posts = d.posts;
      g.postError = d.post_error;
      g.nextEpisode = d.next_episode;
      g.anchor = d.anchor;
      g.codex = await api(postsUrlFor(id, "/codex"));
    }
    return g;
  }

  function postsMsg(text, cls) {
    const m = $("#posts-msg");
    m.textContent = text || "";
    m.className = "small " + (cls || "");
    m.hidden = !text;
  }

  function codexResetTime(quota) {
    return quota && quota.retry_at ? new Date(quota.retry_at * 1000).toLocaleString("vi-VN", {
      timeZone: "Asia/Ho_Chi_Minh", hour12: false }) + " (giờ VN)" : "theo chu kỳ cấu hình";
  }

  function postJobLine(g) {
    const j = g.view.post_job;
    if (!j) return null;
    if (j.status === "queued") return { text: `${g.label}: đang đợi soạn bài (vị trí ${j.queue_position || "?"})`, cls: "busy" };
    if (j.status === "running" && j.waiting) return { text: `${g.label}: soạn bài — ${laneLabel(j) || "đợi GPU"}`, cls: "busy" };
    if (j.status === "running") return { text: `${g.label}: đang soạn bài…`, cls: "busy" };
    if (j.status === "failed") return { text: `${g.label}: soạn bài lỗi — ${j.error}. Bấm "Soạn bài còn thiếu" hoặc "Soạn lại" để thử lại.`, cls: "error" };
    return null;
  }

  function anyPostWork() {
    if (postsPage.backlog && (postsPage.backlog.current || (postsPage.backlog.enabled && postsPage.backlog.remaining))) return true;
    return postsPage.groups.some((g) => jobActive(g.view.post_job) || jobActive(g.codex && g.codex.job) || jobActive(g.view.job));
  }

  function updatePostsHead() {
    const groups = postsPage.groups;
    const total = groups.reduce((n, g) => n + renderedOf(g).length, 0);
    const posted = groups.reduce((n, g) => n + g.posts.filter((p) => p.posted).length, 0);
    $("#posts-count").textContent = total ? `Đã đăng ${posted} / ${total}` : "";
    const btn = $("#posts-compose-missing");
    btn.hidden = !total;
    btn.disabled = groups.some((g) => jobActive(g.view.post_job));
    const docx = $("#posts-docx"); // CP8.31 D3: Word file of this video's posts (Shorts, then khai thị)
    docx.hidden = $("#posts-docx-wrap").hidden = !groups.some((g) => g.posts.length);
    docx.dataset.base = "/files/" + encodeURIComponent(postsPage.vid) + "/posts.docx";
    docx.href = withImages(docx.dataset.base);
    if (!docx.dataset.bound) {
      docx.dataset.bound = "1";
      docx.addEventListener("click", () => { docx.href = withImages(docx.dataset.base); });
      const cb = $("#posts-docx-images");
      cb.checked = docxImages();
      cb.addEventListener("change", () => { setDocxImages(cb.checked); docx.href = withImages(docx.dataset.base); });
    }
    const lines = groups.map(postJobLine).filter(Boolean);
    const backlog = postsPage.backlog;
    if (backlog) {
      let text = `Codex dịch: còn ${backlog.remaining} bài AI chưa đăng`;
      if (!backlog.enabled) text += " · tự động đang tắt";
      if (backlog.current) text += ` · ${backlog.current.episode_id}/${backlog.current.clip_id || "…"}`;
      if (backlog.quota && backlog.quota.waiting) text += ` · đợi hạn mức Codex, thử lại ${codexResetTime(backlog.quota)}`;
      else if (backlog.current) text += backlog.current.waiting ? " · đang đợi" : " · đang dịch";
      else if (backlog.enabled && backlog.remaining) text += " · đợi làn trống / tập xử lý xong";
      if (backlog.skipped_errors) text += ` · ${backlog.skipped_errors} bài lỗi đã bỏ qua (bấm từng bài để thử lại)`;
      lines.push({ text, cls: backlog.current || backlog.remaining ? "busy" : "muted small" });
    }
    $("#posts-jobs").replaceChildren(...lines.map((l) => el("p", { class: l.cls, text: l.text })));
    const titles = groups.map((g) => g.view.title).filter(Boolean);
    $("#posts-meta").textContent = titles.length ? titles[0] : postsPage.vid;
    const next = $("#posts-next");
    const nextEpisode = groups.map((g) => g.nextEpisode).find(Boolean);
    const complete = total > 0 && groups.every((g) => renderedOf(g).every((s) => {
      const p = g.posts.find((p) => p.clip_id === s.clip_id);
      return postSlotGroup(p) !== "scheduled" || p.posted;
    }));
    next.hidden = !complete || !nextEpisode;
    if (nextEpisode) next.href = "/episodes/" + encodeURIComponent(nextEpisode) + "/posts";
  }

  function postTimeOrder(a, b) {
    return (a && a.slot_at || "9999").localeCompare(b && b.slot_at || "9999");
  }

  function postSlotGroup(p) {
    return p && p.slot_group || (p && p.slot_at ? "scheduled" : "unscheduled");
  }

  function scrollToNextPost() {
    const byId = new Map(postsPage.groups.flatMap((g) => renderedOf(g).map((s) => [
      g.id + "|" + s.clip_id, g.posts.find((p) => p.clip_id === s.clip_id),
    ])));
    const pending = (postsPage.order || []).filter((id) => {
      const p = byId.get(id);
      return !(p && p.posted) && postSlotGroup(p) !== "manual";
    });
    const scheduled = pending.filter((id) => byId.get(id) && byId.get(id).slot_at)
      .sort((a, b) => postTimeOrder(byId.get(a), byId.get(b)));
    const id = scheduled[0] || pending[0];
    const target = id ? (postsPage.nodes.get(id) || {}).node : $("#posts-next");
    if (target && !target.hidden) target.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function requestPostScroll() {
    // Keep one retry even after a visible scroll: the user may switch apps mid-animation.
    postsPage.scrollOnReturn = true;
    if (!document.hidden) scrollToNextPost();
  }

  function resumePostScroll() {
    if (document.hidden || !postsPage.scrollOnReturn) return;
    requestAnimationFrame(() => {
      if (document.hidden || !postsPage.scrollOnReturn) return;
      postsPage.scrollOnReturn = false;
      scrollToNextPost();
    });
  }

  function postsKindBar() {
    const groups = postsPage.groups;
    const shortG = groups.find((g) => g.id === postsPage.vid);
    const ktG = groups.find((g) => g.id !== postsPage.vid);
    const shorts = shortG ? { href: "/episodes/" + encodeURIComponent(postsPage.vid) }
      : { disabled: true, title: "Không có tập Short của video này" };
    const kt = ktG ? { href: "/episodes/" + encodeURIComponent(ktG.id) }
      : { disabled: true, title: "Chưa có video khai thị" };
    $("#kind-bar").replaceChildren(kindButton("Shorts", shorts), kindButton("Khai thị", kt), postsButton(episodeId, true));
  }

  function renderPostsPage() {
    postsKindBar();
    updatePostsHead();
    const root = $("#post-groups");
    postsPage.order = [];
    const groups = postsPage.groups.filter((g) => renderedOf(g).length);
    if (!groups.length) {
      postsPage.nodes.clear();
      root.replaceChildren(el("section", { class: "card" }, el("p", { class: "muted",
        text: "Chưa có Short nào dựng xong để soạn bài đăng." })));
      return;
    }
    const seen = new Set();
    // Keep Shorts / khai thị labels; posts covered by the manual anchor go last.
    const partitions = ["scheduled", "unscheduled", "legacy", "manual"].flatMap((slotGroup) =>
      groups.map((g) => ({ g, slotGroup })));
    const sections = partitions.map(({ g, slotGroup }) => {
      const byClip = new Map(g.posts.map((p) => [p.clip_id, p]));
      const shorts = renderedOf(g).filter((s) => postSlotGroup(byClip.get(s.clip_id)) === slotGroup)
        .sort((a, b) => postTimeOrder(byClip.get(a.clip_id), byClip.get(b.clip_id)));
      if (!shorts.length) return null;
      const cards = shorts.map((s) => {
        const cur = byClip.get(s.clip_id) || null;
        const id = g.id + "|" + s.clip_id;
        postsPage.order.push(id);
        seen.add(id);
        const key = JSON.stringify([cur, s.title && s.title.text, s.video_url, jobActive(g.view.post_job), g.codex, g.anchor]);
        const old = postsPage.nodes.get(id);
        if (old && old.key === key) return old.node;
        const node = postCard(g, s, cur);
        postsPage.nodes.set(id, { key, node });
        return node;
      });
      const codexAll = el("button", { class: "btn small", type: "button", text: "Codex dịch các bài AI" });
      codexAll.disabled = !g.posts.some((p) => postHasAiText(p) && !p.posted)
        || jobActive(g.codex && g.codex.job) || jobActive(g.view.post_job);
      codexAll.addEventListener("click", async () => {
        codexAll.disabled = true;
        try {
          await api(postsUrlFor(g.id, "/codex"), jsonBody("POST", {}));
          await loadPostsPage();
        } catch (e) { postsMsg(e.message, "error"); codexAll.disabled = false; }
      });
      const head = el("div", { class: "shorts-head" },
        el("h2", { text: slotGroup === "scheduled" ? g.label : g.label + " · " +
          (slotGroup === "manual" ? `Đã lên lịch tay (≤ ${g.anchor.code})` :
            slotGroup === "legacy" ? "Bài cũ chưa đăng" : "Chưa có lịch video") }), codexAll,
        g.postError ? el("p", { class: "error small", text: "Lỗi đọc bài đăng: " + g.postError }) : null);
      return el("section", { class: "card" }, head, el("div", { class: "posts-list" }, ...cards));
    }).filter(Boolean);
    const anchored = groups.find((g) => g.anchor);
    if (anchored) {
      const clear = el("button", { class: "btn small", type: "button", text: "Xóa mốc" });
      clear.addEventListener("click", async () => {
        clear.disabled = true;
        try {
          await api(postsUrlFor(anchored.id, "/anchor"), jsonBody("POST", {}));
          await loadPostsPage();
        } catch (e) { postsMsg(e.message, "error"); clear.disabled = false; }
      });
      sections.unshift(el("section", { class: "card" },
        el("p", { text: `Mốc đã lên lịch tay: ${anchored.anchor.code} · ${anchored.anchor.slot_label} (giờ VN)` }), clear));
    }
    for (const id of [...postsPage.nodes.keys()]) if (!seen.has(id)) postsPage.nodes.delete(id);
    root.replaceChildren(...sections);
    if (postsPage.loaded && !postsPage.initialScrolled) {
      postsPage.initialScrolled = true;
      const clip = location.hash.startsWith("#post-") ? location.hash.slice(6) : "";
      const target = clip && postsPage.nodes.get((episodeId || postsPage.vid) + "|" + clip);
      if (target) target.node.scrollIntoView({ behavior: "smooth", block: "start" });
      else scrollToNextPost();
    }
  }

  async function loadPostsPage() {
    clearTimeout(postsPage.timer);
    let groups;
    try {
      groups = (await Promise.all([fetchPostGroup(postsPage.vid, "Shorts"),
        fetchPostGroup(postsPage.vid + ".kt", "Khai thị")])).filter(Boolean);
      postsPage.backlog = await api("/api/posts/codex");
    } catch (e) {
      postsMsg(e.message, "error");
      postsPage.timer = setTimeout(loadPostsPage, POLL_MS * 4);
      return;
    }
    postsPage.groups = groups;
    postsPage.loaded = true;
    showGpu((groups[0] && groups[0].view || {}).gpu);
    showYoutube((groups[0] && groups[0].view || {}).youtube);
    renderPostsPage();
    if (!postsPage.autoTried) { // R2b: once per page load, for each episode that lacks / needs posts
      postsPage.autoTried = true;
      if (await autoCompose(groups, false)) return;
    }
    if (anyPostWork()) postsPage.timer = setTimeout(loadPostsPage, POLL_MS);
  }

  // Sends ``clips: "auto"`` for every episode that needs it and has no active compose job (nor a running pipeline,
  // which would answer 409 and triggers the compose itself when it ends). Returns true when it queued a job (the
  // page was reloaded).
  async function autoCompose(groups, report) {
    let queued = false;
    const errors = [];
    for (const g of groups) {
      if (!renderedOf(g).length || jobActive(g.view.post_job) || pipelineActive(g) || !needsCompose(g)) continue;
      try {
        await api(postsUrlFor(g.id), jsonBody("POST", { clips: "auto" }));
        queued = true;
      } catch (e) { errors.push(`${g.label}: ${e.message}`); }
    }
    if (errors.length) postsMsg("Không soạn được bài: " + errors.join("; "), "error");
    else if (report) postsMsg(queued ? "Đã xếp soạn bài." : "Không có bài nào cần soạn.", "");
    if (queued) await loadPostsPage();
    return queued;
  }

  async function composeMissing() {
    const btn = $("#posts-compose-missing");
    btn.disabled = true;
    postsMsg("");
    try { await autoCompose(postsPage.groups, true); } finally { updatePostsHead(); }
  }

  function initPosts() {
    document.addEventListener("visibilitychange", resumePostScroll);
    episodeId = decodeURIComponent(location.pathname.split("/").filter(Boolean)[1] || "");
    postsPage.vid = episodeId.endsWith(".kt") ? episodeId.slice(0, -3) : episodeId;
    buildImageLibrary($("#image-dialog .modal-box"));
    initImageDialog();
    $("#posts-compose-missing").addEventListener("click", composeMissing);
    initCorrections();
    loadUi().then(() => { $("#corr-open").hidden = !uiFlags.advanced; }); // CP8.21 D5
    checkDisk();
    loadPostsPage();
  }

  // --- CP8.18 D7: correction dictionary dialog ---------------------------------------------------------------

  function corrMsg(text, cls) {
    const m = $("#corr-msg");
    m.textContent = text || "";
    m.className = "small " + (cls || "");
    m.hidden = !text;
  }

  function setCorrectionsButton(proposed) {
    $("#corr-open").textContent = proposed ? `Từ điển sửa lỗi (${proposed} đề xuất)` : "Từ điển sửa lỗi";
  }

  async function refreshCorrectionsCount() {
    try {
      const d = await api("/api/post-corrections");
      setCorrectionsButton(d.rules.filter((r) => r.status === "proposed").length);
      return d;
    } catch (_) { return null; }
  }

  function closeCorrections() {
    $("#corr-dialog").hidden = true;
    document.body.classList.remove("modal-open");
  }

  function initCorrections() {
    $("#corr-open").addEventListener("click", openCorrections);
    $("#corr-close").addEventListener("click", closeCorrections);
    $("#corr-add-btn").addEventListener("click", async () => {
      const body = { from: $("#corr-add-from").value, to: $("#corr-add-to").value };
      try {
        const d = await api("/api/post-corrections", jsonBody("POST", body));
        $("#corr-add-from").value = "";
        $("#corr-add-to").value = "";
        await corrApplied(d.applied);
      } catch (e) { corrMsg(e.message, "error"); }
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !$("#corr-dialog").hidden) closeCorrections();
    });
    refreshCorrectionsCount();
  }

  async function openCorrections() {
    $("#corr-dialog").hidden = false;
    document.body.classList.add("modal-open");
    corrMsg("");
    await loadCorrections();
  }

  async function corrApplied(applied) {
    if (applied) {
      corrMsg(`Đã sửa ${applied.places} chỗ trong ${applied.posts} bài chưa đăng`, "");
      loadPostsPage();
    } else corrMsg("");
    await loadCorrections();
  }

  async function corrUpdate(id, body) {
    try {
      const d = await api("/api/post-corrections/" + encodeURIComponent(id), jsonBody("PUT", body));
      await corrApplied(d.applied);
    } catch (e) { corrMsg(e.message, "error"); }
  }

  async function corrDelete(id) {
    if (!confirm("Xóa luật này? Các bài đã sửa không bị hoàn tác.")) return;
    try {
      await api("/api/post-corrections/" + encodeURIComponent(id), { method: "DELETE" });
      corrMsg("");
      await loadCorrections();
    } catch (e) { corrMsg(e.message, "error"); }
  }

  function corrButton(label, cls, fn) {
    const b = el("button", { class: "btn small " + cls, type: "button", text: label });
    b.addEventListener("click", fn);
    return b;
  }

  function corrExamples(r) {
    const ex = (r.examples || []).map((e) => `${e.episode_id}/${e.clip_id}`);
    return `${r.count} lần` + (ex.length ? " · " + ex.join(", ") : "");
  }

  function proposedRow(r) {
    const from = el("input", { type: "text", value: r.from, "aria-label": "Cụm sai" });
    const to = el("input", { type: "text", value: r.to, "aria-label": "Cụm đúng" });
    from.value = r.from;
    to.value = r.to;
    return el("div", { class: "corr-row" },
      el("div", { class: "corr-pair", text: `${r.from} → ${r.to}` }),
      el("div", { class: "muted small", text: corrExamples(r) }),
      el("div", { class: "edit-actions" }, from, to),
      el("div", { class: "edit-actions" },
        corrButton("Duyệt", "primary", () => {
          const body = { status: "approved" };
          if (from.value !== r.from) body.from = from.value;
          if (to.value !== r.to) body.to = to.value;
          corrUpdate(r.id, body);
        }),
        corrButton("Bỏ qua", "", () => corrUpdate(r.id, { status: "rejected" }))));
  }

  function approvedRow(r) {
    return el("div", { class: "corr-row" },
      el("div", { class: "corr-pair", text: `${r.from} → ${r.to}` }),
      el("div", { class: "muted small", text: corrExamples(r) }),
      el("div", { class: "edit-actions" },
        corrButton("Bỏ duyệt", "", () => corrUpdate(r.id, { status: "proposed" })),
        corrButton("Xóa", "danger", () => corrDelete(r.id))));
  }

  async function loadCorrections() {
    let d;
    try { d = await api("/api/post-corrections"); } catch (e) { corrMsg(e.message, "error"); return; }
    if (d.error) corrMsg(d.error, "error");
    const proposed = d.rules.filter((r) => r.status === "proposed");
    const approved = d.rules.filter((r) => r.status === "approved");
    setCorrectionsButton(proposed.length);
    const none = (t) => el("p", { class: "muted small", text: t });
    $("#corr-proposed").replaceChildren(...(proposed.length ? proposed.map(proposedRow) : [none("Chưa có đề xuất.")]));
    $("#corr-approved").replaceChildren(...(approved.length ? approved.map(approvedRow) : [none("Chưa có luật nào được duyệt.")]));
    const st = d.stats || {};
    $("#corr-stats").textContent = st.avg_changed_pct === null || st.avg_changed_pct === undefined
      ? "Chưa có số đo (chưa lưu đoạn nào)."
      : `Trung bình bạn sửa ${st.avg_changed_pct}% từ mỗi bài (${Math.min(st.saves, 20)} lần lưu gần nhất).`;
  }

  // One Short's post card: title + "Xem Short" + the editor (paragraphs, image, link, copy, "Soạn lại", "Đã đăng bài"),
  // always open. ``cur`` = the stored post (view of ``GET …/posts``) or null (not composed yet).
  function postCard(g, s, cur) {
    const url = (suffix) => `${postsUrlFor(g.id)}/${encodeURIComponent(s.clip_id)}${suffix || ""}`;
    const card = el("article", { class: "post-card", "data-clip": s.clip_id });
    const clipLabel = el("span", { class: "clip-id" });
    const head = el("div", { class: "short-head" },
      clipLabel,
      s.video_url ? el("a", { class: "btn small", href: s.video_url, target: "_blank", rel: "noopener",
        text: g.view.kind === "khaithi" ? "Xem Khai thị" : "Xem Short" }) : null);
    const slotLabel = el("span", { class: "post-slot" });
    const setAnchor = el("button", { class: "btn small", type: "button", text: "Đặt mốc",
      title: "Bài này là bài cuối đã lên lịch tay" });
    setAnchor.disabled = !(cur && cur.code);
    head.append(slotLabel, setAnchor);
    const anchorEditor = el("div", { class: "post-anchor-editor", hidden: true });
    setAnchor.addEventListener("click", () => {
      const input = el("input", { type: "datetime-local", "aria-label": "Ngày giờ mốc (giờ VN)" });
      // datetime-local has no timezone: fill and submit explicitly in VN, regardless of device timezone.
      input.value = cur.slot_at ? new Date(new Date(cur.slot_at).getTime() + 7 * 3600000).toISOString().slice(0, 16) : "";
      const save = el("button", { class: "btn small primary", type: "button", text: "Lưu mốc" });
      const cancel = el("button", { class: "btn small", type: "button", text: "Hủy" });
      const msg = el("span", { class: "error small" });
      cancel.addEventListener("click", () => { anchorEditor.hidden = true; });
      save.addEventListener("click", async () => {
        if (!input.value) { msg.textContent = "Nhập ngày giờ VN của bài cuối đã lên lịch tay."; return; }
        save.disabled = true;
        try {
          await api(postsUrlFor(g.id, "/anchor"), jsonBody("POST", {
            code: cur.code, slot_at: input.value + ":00+07:00",
          }));
          await loadPostsPage();
          anchorEditor.hidden = true;
        } catch (e) { msg.textContent = e.message; save.disabled = false; }
      });
      anchorEditor.replaceChildren(el("p", { class: "small", text: `${cur.code}: bài cuối đã lên lịch tay · giờ VN` }),
        input, el("div", { class: "edit-actions" }, save, cancel), msg);
      anchorEditor.hidden = false;
    });
    card.append(head, el("p", { class: "short-title", text: (s.title && s.title.text ? s.title.text.toUpperCase() : "(không có tiêu đề)") }));
    card.append(anchorEditor);
    const panel = el("div", { class: "post-panel" });
    card.append(panel);

    function changed(next) { // keep the page state (count, next poll) in step with an edit
      cur = { ...cur, ...next };
      const i = g.posts.findIndex((p) => p.clip_id === s.clip_id);
      if (i >= 0) g.posts[i] = cur; else g.posts.push(cur);
      updatePostsHead();
    }

    function render() {
      card.className = "post-card" + (cur && cur.posted ? " post-posted" : "");
      clipLabel.textContent = cur && !cur.posted && cur.code ? cur.code.replace("_", " · ") : s.clip_id;
      slotLabel.textContent = cur && cur.slot_label ? cur.slot_label + " (giờ VN)" :
        cur && cur.posted ? "Đã đăng" :
        postSlotGroup(cur) === "manual" ? "Đã lên lịch tay" :
          postSlotGroup(cur) === "legacy" ? "Bài cũ chưa đăng" : "Chưa có lịch video";
      if (!cur) {
        const busy = jobActive(g.view.post_job);
        const btn = el("button", { class: "btn primary small", type: "button", text: "Soạn bài" });
        btn.disabled = busy;
        const msg = el("p", { class: "error small", hidden: true });
        btn.addEventListener("click", () => compose(btn, msg));
        panel.replaceChildren(...[el("p", { class: "muted small", text: busy ? "Đang đợi / đang soạn bài…" : "Chưa có bài đăng cho Short này." }),
          busy ? null : btn, msg].filter(Boolean));
        return;
      }
      const textarea = el("textarea", { class: "post-textarea", "aria-label": "Các đoạn của bài đăng" });
      textarea.value = cur.paragraphs.join("\n\n");
      const save = el("button", { class: "btn small", type: "button", text: "Lưu đoạn" });
      const saveMsg = el("span", { class: "small", hidden: true });
      save.addEventListener("click", () => saveParagraphs(textarea, save, saveMsg));

      const img = el("div", { class: "post-image" });
      if (cur.image && !cur.image_missing) {
        img.append(el("img", { src: `/files/post-images/${encodeURIComponent(cur.image)}`, alt: "" }));
      } else {
        img.append(el("span", { class: "muted small",
          text: cur.image_missing ? "Ảnh đã bị xóa khỏi thư viện" : "Chưa có ảnh trong thư viện" }));
      }
      const changeImg = el("button", { class: "btn small", type: "button", text: "Đổi ảnh" });
      changeImg.addEventListener("click", () => openImageDialog((name) => setImage(name)));
      const download = cur.image && !cur.image_missing
        ? el("a", { class: "btn small", href: `/files/post-images/${encodeURIComponent(cur.image)}?download=1`,
          text: "Tải ảnh" }) : null;

      const link = el("input", { type: "url", value: cur.link || "", placeholder: "Dán link Short (tùy chọn)",
        "aria-label": "Link Short" });
      const linkSave = el("button", { class: "btn small", type: "button", text: "Lưu link" });
      const linkMsg = el("span", { class: "small", hidden: true });
      linkSave.addEventListener("click", () => saveLink(link, linkSave, linkMsg));

      const copyBtn = copyPostButton(cur, tickPostedAfterCopy);
      const composeAgain = el("button", { class: "btn small", type: "button", text: "Soạn lại" });
      const composeMsg = el("p", { class: "error small", hidden: true });
      composeAgain.addEventListener("click", () => compose(composeAgain, composeMsg));

      const postedInput = el("input", { type: "checkbox", checked: cur.posted });
      const postedLabel = el("label", { class: "publish-label" }, postedInput, " Đã đăng bài");
      postedInput.addEventListener("change", () => togglePosted(postedInput));

      const codexState = g.codex || {};
      const codexJob = codexState.job;
      const codexBusy = jobActive(codexJob);
      const codexBtn = postHasAiText(cur)
        ? el("button", { class: "btn small", type: "button", text: "Codex dịch" }) : null;
      const codexMsg = el("p", { class: "small", hidden: true });
      if (codexBusy) {
        codexMsg.hidden = false;
        codexMsg.textContent = codexState.quota && codexState.quota.waiting
          ? `Đợi hạn mức Codex, thử lại ${codexResetTime(codexState.quota)}` : codexJob.status === "queued" ? "Đang đợi Codex dịch…" : "Codex đang dịch…";
      } else if ((codexState.errors || {})[s.clip_id]) {
        codexMsg.hidden = false;
        codexMsg.className = "error small";
        codexMsg.textContent = "Codex dịch lỗi: " + codexState.errors[s.clip_id];
      } else if (codexJob && codexJob.status === "failed" && (codexJob.clip_ids || []).includes(s.clip_id)) {
        codexMsg.hidden = false;
        codexMsg.className = "error small";
        codexMsg.textContent = "Codex dịch lỗi: " + codexJob.error;
      }
      if (codexBtn) {
        codexBtn.disabled = codexBusy || jobActive(g.view.post_job);
        codexBtn.addEventListener("click", async () => {
          if (cur.posted && !window.confirm("Bài đã đăng, chỉ thay chữ trên web. Tiếp tục Codex dịch?")) return;
          codexBtn.disabled = true;
          try {
            await api(postsUrlFor(g.id, "/codex"), jsonBody("POST", { clips: [s.clip_id], include_posted: !!cur.posted }));
            await loadPostsPage();
          } catch (e) {
            codexMsg.hidden = false;
            codexMsg.className = "error small";
            codexMsg.textContent = e.message;
            codexBtn.disabled = false;
          }
        });
      }
      const badges = postBadges(cur);
      panel.replaceChildren(...[
        badges.length ? el("div", { class: "post-badges" }, ...badges) : null,
        el("label", { class: "small" }, "Các đoạn (một dòng trống giữa hai đoạn)"),
        textarea, el("div", { class: "edit-actions" }, save, saveMsg),
        el("div", { class: "post-image-row" }, img, changeImg, download),
        el("div", { class: "edit-actions" }, link, linkSave, linkMsg),
        el("p", { class: "muted small", text: `${cur.chars} ký tự (bài đầy đủ, kể cả tiêu đề / link / hashtag)` }),
        el("div", { class: "edit-actions" }, copyBtn, composeAgain, codexBtn, postedLabel),
        codexMsg, composeMsg].filter(Boolean));
    }

    async function compose(btn, msg) {
      btn.disabled = true;
      msg.hidden = true;
      try {
        await api(postsUrlFor(g.id), jsonBody("POST", { clips: [s.clip_id] }));
        await loadPostsPage();
      } catch (e) {
        msg.textContent = e.message;
        msg.hidden = false;
        btn.disabled = false;
      }
    }

    async function saveParagraphs(textarea, btn, msg) {
      const paragraphs = textarea.value.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
      btn.disabled = true;
      try {
        const saved = await api(url(), jsonBody("PUT", { paragraphs }));
        changed(saved);
        render();
        if (saved.proposed > 0) { // CP8.18 D7
          postsMsg(`Đã ghi ${saved.proposed} đề xuất sửa từ`, "");
          refreshCorrectionsCount();
        }
        return;
      } catch (e) {
        msg.textContent = e.message;
        msg.className = "small error";
        msg.hidden = false;
      }
      btn.disabled = false;
    }

    async function setImage(name) {
      try {
        changed(await api(url(), jsonBody("PUT", { image: name })));
        render();
      } catch (e) { alert(e.message); }
    }

    async function saveLink(input, btn, msg) {
      btn.disabled = true;
      try {
        changed(await api(url(), jsonBody("PUT", { link: input.value })));
        render();
        return;
      } catch (e) {
        msg.textContent = e.message;
        msg.className = "small error";
        msg.hidden = false;
      }
      btn.disabled = false;
    }

    // POSTCOPY1 (replaces CP8.17 D1/D2): a successful "Sao chép bài" ticks "Đã đăng bài" at once, like Short / khai thị.
    async function tickPostedAfterCopy() {
      if (!cur || cur.posted) return; // a ticked post is left alone
      try {
        const r = await api(url("/posted"), jsonBody("POST", { value: true }));
        changed({ ...cur, posted: r.posted, posted_at: r.posted_at });
        render();
        await loadPostsPage();
        if (r.posted) requestPostScroll();
      } catch (e) { alert(e.message); }
    }

    async function togglePosted(input) {
      input.disabled = true;
      try {
        const r = await api(url("/posted"), jsonBody("POST", { value: input.checked }));
        changed({ ...cur, posted: r.posted, posted_at: r.posted_at });
        render();
        await loadPostsPage();
        if (r.posted) requestPostScroll();
        return;
      } catch (e) {
        input.checked = !input.checked;
        alert(e.message);
      }
      input.disabled = false;
    }

    render();
    return card;
  }

  // --- image library (P5, P5a, P5b): shared page and "Đổi ảnh" dialog --------------------------------

  let imagePickCallback = null;
  let imageLibraryPage = false;

  function buildImageLibrary(container) {
    // Fixed markup shared by the standalone page and the post image picker.
    container.insertAdjacentHTML("beforeend", `
    <div class="pane">
      <div class="edit-actions">
        <label class="btn small" for="image-upload-input">Tải ảnh lên
          <input id="image-upload-input" type="file" accept="image/jpeg,image/png" hidden></label>
        <input id="image-search-url" type="url" placeholder="Dán link ảnh hoặc trang có ảnh…" aria-label="Link tìm ảnh">
        <button id="image-search-btn" class="btn small" type="button">Tìm ảnh</button>
      </div>
      <div id="image-quick-links" class="edit-actions" hidden></div>
      <div class="edit-actions">
        <input id="image-find-keyword" type="text" placeholder="Tìm ảnh theo từ khóa (vd: Tây Phương Tam Thánh)…" aria-label="Từ khóa tìm ảnh">
        <button id="image-find-btn" class="btn small primary" type="button">Tìm theo từ khóa</button>
        <label for="image-generate-style">Phong cách</label>
        <select id="image-generate-style"><option value="random">Trộn ngẫu nhiên</option></select>
        <label for="image-generate-extra">Mô tả thêm</label>
        <input id="image-generate-extra" type="text" maxlength="200" placeholder="Mô tả thêm (tùy chọn)">
        <button id="image-generate-btn" class="btn small" type="button" disabled>AI vẽ 10 ảnh</button>
        <button id="image-generate-cancel" class="btn small" type="button" hidden>Hủy</button>
        <button id="image-redistribute-btn" class="btn small" type="button">Chia lại ảnh cho bài chưa đăng</button>
      </div>
      <p id="image-find-sources" class="muted small"></p>
      <div id="image-candidates" hidden>
        <div class="edit-actions">
          <strong id="image-cand-title"></strong>
          <button id="image-cand-all" class="btn small" type="button">Chọn tất cả</button>
          <button id="image-cand-none" class="btn small" type="button">Bỏ chọn</button>
          <button id="image-cand-add" class="btn small primary" type="button">Thêm vào thư viện</button>
          <button id="image-cand-dismiss" class="btn small" type="button" hidden>Bỏ các ảnh này</button>
        </div>
        <p id="image-cand-skipped" class="muted small"></p>
        <div id="image-cand-grid" class="img-grid"></div>
        <hr>
      </div>
      <p id="image-msg" class="small" hidden></p>
      <div id="image-grid" class="img-grid"></div>
    </div>
    `);
  }

  async function initImages() {
    imageLibraryPage = true;
    imagePickCallback = null;
    buildImageLibrary($("#image-library"));
    initImageDialog();
    checkDisk();
    await loadImageGrid();
    await latestImageGenerate();
  }

  function initImageDialog() {
    $("#image-close")?.addEventListener("click", closeImageDialog);
    $("#image-upload-input").addEventListener("change", (e) => {
      const f = e.target.files[0];
      if (f) uploadImageFile(f);
      e.target.value = "";
    });
    $("#image-search-btn").addEventListener("click", () => runImageSearch($("#image-search-url").value));
    $("#image-find-btn").addEventListener("click", () => runKeywordFind($("#image-find-keyword").value));
    $("#image-generate-btn").addEventListener("click", () => runImageGenerate($("#image-find-keyword").value));
    $("#image-generate-cancel").addEventListener("click", cancelImageGenerate);
    $("#image-find-keyword").addEventListener("keydown", (e) => { if (e.key === "Enter") runKeywordFind(e.target.value); });
    $("#image-cand-all").addEventListener("click", () => setAllCandidates(true));
    $("#image-cand-none").addEventListener("click", () => setAllCandidates(false));
    $("#image-cand-add").addEventListener("click", addPickedCandidates);
    $("#image-cand-dismiss").addEventListener("click", dismissImageCandidates);
    $("#image-redistribute-btn").addEventListener("click", redistributeImages);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !imageLibraryPage && !$("#image-dialog").hidden) closeImageDialog();
    });
  }

  function closeImageDialog() {
    if (imageLibraryPage) return;
    stopImageGeneratePoll();
    $("#image-dialog").hidden = true;
    document.body.classList.remove("modal-open");
    imagePickCallback = null;
  }

  async function openImageDialog(onPick) {
    imagePickCallback = onPick || null;
    $("#image-dialog").hidden = false;
    document.body.classList.add("modal-open");
    $("#image-msg").hidden = true;
    await loadImageGrid();
    await latestImageGenerate();
  }

  function imgMsg(text, cls) {
    const m = $("#image-msg");
    m.textContent = text || "";
    m.className = "small " + (cls || "");
    m.hidden = !text;
  }

  async function loadImageGrid() {
    const grid = $("#image-grid");
    grid.replaceChildren(el("p", { class: "muted small", text: "Đang tải…" }));
    try {
      const d = await api("/api/post-images");
      renderImageGrid(d.images);
      renderQuickLinks(d.image_sources || []);
      imageGenerateUnavailable = (d.generate || {}).unavailable || null;
      const styles = $("#image-generate-style");
      const selected = styles.value;
      styles.replaceChildren(el("option", { value: "random", text: "Trộn ngẫu nhiên" }),
        ...(d.generate?.styles || []).map((s) => el("option", { value: s.id, text: s.label })));
      styles.value = [...styles.options].some((s) => s.value === selected) ? selected : "random";
      updateImageGenerateButtons();
      const g = (d.search || {}).google || {};
      $("#image-find-sources").textContent = "Nguồn: các trang đã biết (niemphatanvui.vn, hwadzan, amtb, sachphat, ph.tinhtong)" +
        (g.enabled ? ` + Google (đã dùng ${g.used_today}/${g.daily_limit} lượt hôm nay).`
          : ". Google: chưa bật (đặt AUTO_SHORT_GOOGLE_CSE_KEY và AUTO_SHORT_GOOGLE_CSE_CX trong môi trường của server).");
    } catch (e) {
      grid.replaceChildren(el("p", { class: "error small", text: e.message }));
    }
  }

  function renderQuickLinks(sources) {
    const box = $("#image-quick-links");
    box.hidden = !sources.length;
    box.replaceChildren(...sources.map((url) => {
      const short = url.length > 36 ? url.slice(0, 33) + "…" : url;
      const b = el("button", { class: "btn small", type: "button", title: url, text: short });
      b.addEventListener("click", () => { $("#image-search-url").value = url; runImageSearch(url); });
      return b;
    }));
  }

  function renderImageGrid(images) {
    const grid = $("#image-grid");
    if (!images.length) {
      grid.replaceChildren(el("p", { class: "muted small", text: "Thư viện chưa có ảnh." }));
      return;
    }
    grid.replaceChildren(...images.map((img) => imageCard(img)));
  }

  function zoomLibraryImage(name) {
    let dialog = $("#image-library-zoom");
    if (!dialog) {
      dialog = el("dialog", { id: "image-library-zoom", "aria-label": "Xem ảnh gốc" });
      const close = el("button", { class: "btn", type: "button", text: "Đóng" });
      dialog.append(close, el("img", { alt: "Ảnh gốc phóng to" }));
      dialog.addEventListener("click", () => dialog.close());
      // Keep Escape from also closing the image picker underneath; native cancel still closes this dialog.
      dialog.addEventListener("keydown", (e) => { if (e.key === "Escape") e.stopPropagation(); });
      document.body.append(dialog);
    }
    const big = dialog.querySelector("img");
    big.removeAttribute("src"); // không hiện ảnh xem lần trước trong lúc ảnh mới đang tải
    big.src = `/files/post-images/${encodeURIComponent(name)}`;
    dialog.showModal();
  }

  function imageCard(img) {
    const card = el("div", { class: "img-card" });
    const image = el("img", { src: `/files/post-images/${encodeURIComponent(img.name)}?thumb=1`, alt: "", loading: "lazy",
      tabindex: "0", role: "button", "aria-label": "Xem ảnh gốc" });
    image.addEventListener("click", () => zoomLibraryImage(img.name));
    image.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); zoomLibraryImage(img.name); }
    });
    card.append(image);
    if (imagePickCallback) {
      const pick = el("button", { class: "btn primary small", type: "button", text: "Chọn" });
      pick.addEventListener("click", () => { imagePickCallback(img.name); closeImageDialog(); });
      card.append(pick);
    }
    card.append(el("p", { class: "muted small", text: `${img.width}×${img.height} · dùng ${img.used} bài` }));
    const del = el("button", { class: "btn danger small", type: "button", text: "Xóa khỏi thư viện" });
    del.addEventListener("click", () => deleteImageFromLibrary(img));
    card.append(del);
    return card;
  }

  async function deleteImageFromLibrary(img) {
    if (img.used && !confirm(`Ảnh này đang dùng ở ${img.used} bài đăng. Xóa khỏi thư viện? ` +
      'Các bài đó sẽ hiện "thiếu ảnh" (vẫn giữ text / link / tick).')) return;
    try {
      await api(`/api/post-images/${encodeURIComponent(img.name)}`, { method: "DELETE" });
      await loadImageGrid();
    } catch (e) { alert(e.message); }
  }

  async function uploadImageFile(file) {
    imgMsg("Đang tải lên…");
    try {
      const buf = await file.arrayBuffer();
      const r = await api(`/api/post-images?name=${encodeURIComponent(file.name)}`, {
        method: "POST", headers: { "Content-Type": file.type || "application/octet-stream" }, body: buf,
      });
      imgMsg(r.duplicate ? "Ảnh đã có trong thư viện." : "Đã tải ảnh lên.");
      await loadImageGrid();
    } catch (e) { imgMsg(e.message, "error"); }
  }

  async function runImageSearch(url) {
    if (!url || !url.trim()) { imgMsg("Dán một link trước.", "error"); return; }
    const btn = $("#image-search-btn");
    btn.disabled = true;
    imgMsg("Đang tìm ảnh…");
    try {
      const r = await api("/api/post-images/search", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url }),
      });
      await pollImageSearch(r.job.id);
    } catch (e) {
      imgMsg(e.message, "error");
    }
    btn.disabled = false;
  }

  async function pollImageSearch(jobId) {
    for (let i = 0; i < 60; i++) {
      const r = await api(`/api/post-images/search/${encodeURIComponent(jobId)}`);
      if (r.status !== "queued" && r.status !== "running") {
        if (r.status === "done") {
          const skippedN = Object.values(r.skipped || {}).reduce((a, b) => a + b, 0);
          imgMsg(`Đã thêm ${r.added.length} ảnh` + (r.duplicate.length ? `, ${r.duplicate.length} đã có` : "") +
            (skippedN ? `, bỏ qua ${skippedN}` : "") + ".");
        } else {
          imgMsg("Tìm ảnh lỗi.", "error");
        }
        await loadImageGrid();
        return;
      }
      await new Promise((res) => setTimeout(res, 600));
    }
    imgMsg("Đang tìm ảnh lâu hơn dự kiến — mở lại thư viện sau.", "error");
  }

  // CP8.30: search by keyword -> candidates -> pick -> library; re-deal images to the posts not yet posted.
  let imageGenerateUnavailable = null;
  let imageGenerateRun = null;
  let imageGenerateTimer = null;
  let imageGenerateSeq = 0;

  function stopImageGeneratePoll() {
    imageGenerateSeq++;
    clearTimeout(imageGenerateTimer);
    imageGenerateTimer = null;
  }

  function updateImageGenerateButtons() {
    const running = imageGenerateRun?.status === "running";
    $("#image-generate-btn").disabled = !!imageGenerateUnavailable || running;
    $("#image-generate-btn").title = imageGenerateUnavailable || "";
    $("#image-generate-cancel").hidden = !running;
  }

  function showImageGenerate(run, seq) {
    if (seq !== imageGenerateSeq || (!imageLibraryPage && $("#image-dialog").hidden)) return;
    imageGenerateRun = run;
    updateImageGenerateButtons();
    if (!run) {
      // Remove an exhausted AI batch when reopening the dialog.
      if (candSearchId && $("#image-candidates").dataset.origin === "codex") $("#image-candidates").hidden = true;
      return;
    }
    if (run.status === "running") {
      imgMsg(imageLibraryPage ? "Codex đang vẽ… có thể quay lại sau" : "Codex đang vẽ… có thể đóng hộp thoại, quay lại sau");
      imageGenerateTimer = setTimeout(() => pollImageGenerate(run.search_id, seq), 3000);
    } else if (run.status === "done") {
      renderCandidates(run);
    } else {
      imgMsg(run.status === "cancelled" ? "Đã hủy vẽ ảnh." : `Vẽ ảnh lỗi: ${run.error || run.status}`, "error");
      api(`/api/post-images/generate/${encodeURIComponent(run.search_id)}/dismiss`, jsonBody("POST", {})).catch(() => {});
    }
  }

  async function dismissImageCandidates() {
    if (!candSearchId || $("#image-candidates").dataset.origin !== "codex") return;
    const id = candSearchId;
    const btn = $("#image-cand-dismiss");
    btn.disabled = true;
    try {
      await api(`/api/post-images/generate/${encodeURIComponent(id)}/dismiss`, jsonBody("POST", {}));
      if (candSearchId === id && $("#image-candidates").dataset.origin === "codex") {
        $("#image-candidates").hidden = true;
        candSearchId = null;
        pickedCandidates.clear();
        updateCandAddButton();
        imgMsg("Đã bỏ các ảnh AI vẽ.");
      }
    } catch (e) { imgMsg(e.message, "error"); }
    btn.disabled = false;
  }

  async function pollImageGenerate(id, seq) {
    if (seq !== imageGenerateSeq || (!imageLibraryPage && $("#image-dialog").hidden)) return;
    try {
      const r = await api(`/api/post-images/generate/${encodeURIComponent(id)}`);
      showImageGenerate(r.run, seq);
    } catch (e) {
      if (seq === imageGenerateSeq && (imageLibraryPage || !$("#image-dialog").hidden)) {
        imgMsg(e.message, "error");
        imageGenerateTimer = setTimeout(() => pollImageGenerate(id, seq), 3000);
      }
    }
  }

  async function latestImageGenerate() {
    stopImageGeneratePoll();
    const seq = imageGenerateSeq;
    try {
      const r = await api("/api/post-images/generate/latest");
      showImageGenerate(r.run, seq);
    } catch (e) {
      if (seq === imageGenerateSeq && (imageLibraryPage || !$("#image-dialog").hidden)) imgMsg(e.message, "error");
    }
  }

  async function runImageGenerate(keyword) {
    if (!keyword || !keyword.trim()) { imgMsg("Nhập từ khóa trước.", "error"); return; }
    stopImageGeneratePoll();
    const seq = imageGenerateSeq;
    $("#image-generate-btn").disabled = true;
    try {
      const r = await api("/api/post-images/generate", jsonBody("POST", {
        keyword, style: $("#image-generate-style").value, extra: $("#image-generate-extra").value,
      }));
      showImageGenerate(r.run, seq);
    } catch (e) {
      if (seq === imageGenerateSeq && (imageLibraryPage || !$("#image-dialog").hidden)) {
        imgMsg(e.message, "error");
        updateImageGenerateButtons();
      }
    }
  }

  async function cancelImageGenerate() {
    if (!imageGenerateRun || imageGenerateRun.status !== "running") return;
    $("#image-generate-cancel").disabled = true;
    try {
      await api(`/api/post-images/generate/${encodeURIComponent(imageGenerateRun.search_id)}/cancel`, jsonBody("POST", {}));
      imgMsg("Đang hủy Codex…");
    } catch (e) { imgMsg(e.message, "error"); }
    $("#image-generate-cancel").disabled = false;
  }

  let candSearchId = null;
  const pickedCandidates = new Set();

  function setAllCandidates(on) {
    pickedCandidates.clear();
    document.querySelectorAll("#image-cand-grid .img-card.cand").forEach((card) => {
      card.classList.toggle("picked", on);
      if (on) pickedCandidates.add(card.dataset.id);
    });
    updateCandAddButton();
  }

  function updateCandAddButton() {
    $("#image-cand-add").textContent = `Thêm vào thư viện (${pickedCandidates.size})`;
    $("#image-cand-add").disabled = !pickedCandidates.size;
  }

  async function runKeywordFind(keyword) {
    if (!keyword || !keyword.trim()) { imgMsg("Nhập từ khóa trước.", "error"); return; }
    const btn = $("#image-find-btn");
    btn.disabled = true;
    imgMsg("Đang tìm ảnh…");
    try {
      const r = await api("/api/post-images/find", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ keyword }),
      });
      await pollKeywordFind(r.job.id);
    } catch (e) {
      imgMsg(e.message, "error");
    }
    btn.disabled = false;
  }

  async function pollKeywordFind(jobId) {
    for (let i = 0; i < 400; i++) {
      const r = await api(`/api/post-images/find/${encodeURIComponent(jobId)}`);
      if (r.status !== "queued" && r.status !== "running") {
        if (r.status !== "done") { imgMsg(`Tìm ảnh lỗi: ${r.error || r.status}`, "error"); return; }
        renderCandidates(r);
        return;
      }
      imgMsg("Đang tìm ảnh…" + (r.progress ? ` (${r.progress})` : ""));
      await new Promise((res) => setTimeout(res, 1000));
    }
    imgMsg("Đang tìm ảnh lâu hơn dự kiến — thử lại sau.", "error");
  }

  function renderCandidates(r) {
    candSearchId = r.search_id;
    pickedCandidates.clear();
    const box = $("#image-candidates");
    box.dataset.origin = r.sources?.codex !== undefined ? "codex" : "search";
    $("#image-cand-dismiss").hidden = box.dataset.origin !== "codex";
    const cands = r.candidates || [];
    const skippedN = Object.values(r.skipped || {}).reduce((a, b) => a + b, 0);
    box.hidden = false;
    $("#image-cand-title").textContent = `${cands.length} ứng viên cho "${r.keyword}"`;
    $("#image-cand-skipped").textContent = (skippedN
      ? "Đã bỏ " + Object.entries(r.skipped).map(([k, v]) => `${v} ${k}`).join(", ") + ". " : "") +
      (r.notes || []).join(" · ");
    $("#image-cand-grid").replaceChildren(...cands.map((c) => {
      const card = el("div", { class: "img-card cand", "data-id": c.id, title: c.url });
      card.append(el("img", { src: `/files/post-image-candidates/${r.search_id}/${c.id}?thumb=1`, alt: "", loading: "lazy" }));
      card.append(el("p", { class: "muted small", text: `${c.width}×${c.height} · ${c.origin}` }));
      if (c.style_label) card.append(el("p", { class: "muted small", text: c.style_label }));
      if (c.flag) card.append(el("p", { class: "small flag", text: c.flag }));
      card.addEventListener("click", () => {
        const on = !pickedCandidates.has(c.id);
        if (on) pickedCandidates.add(c.id); else pickedCandidates.delete(c.id);
        card.classList.toggle("picked", on);
        updateCandAddButton();
      });
      return card;
    }));
    updateCandAddButton();
    imgMsg(cands.length ? "Bấm vào ảnh để chọn, rồi \"Thêm vào thư viện\"." : "Không có ứng viên nào.");
  }

  async function addPickedCandidates() {
    if (!pickedCandidates.size) return;
    $("#image-cand-add").disabled = true;
    try {
      const r = await api("/api/post-images/candidates/add", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ search_id: candSearchId, ids: [...pickedCandidates] }),
      });
      imgMsg(`Đã thêm ${r.added.length} ảnh` + (r.duplicate.length ? `, ${r.duplicate.length} đã có` : "") +
        (r.missing.length ? `, ${r.missing.length} không còn` : "") + ".");
      document.querySelectorAll("#image-cand-grid .img-card.picked").forEach((c) => c.remove());
      pickedCandidates.clear();
      updateCandAddButton();
      const d = await api("/api/post-images");
      renderImageGrid(d.images);
    } catch (e) { imgMsg(e.message, "error"); }
  }

  async function redistributeImages() {
    const post = (confirm) => api("/api/post-images/redistribute", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ confirm }),
    });
    try {
      const p = await post(false);
      if (!p.changes) { imgMsg(`Không bài nào cần đổi ảnh (${p.unposted} bài chưa đăng đã đủ đều).`); return; }
      if (!confirm(`Chia lại ảnh: ${p.changes} bài (trong ${p.episodes} tập) sẽ đổi ảnh. Bài đã đăng (${p.posted}) giữ nguyên. ` +
        "posts.json được sao lưu trước. Tiếp tục?")) return;
      const r = await post(true);
      imgMsg(`Đã chia lại ảnh cho ${r.changes} bài / ${r.episodes} tập (sao lưu: ${r.backup}).`);
      await loadImageGrid();
    } catch (e) { imgMsg(e.message, "error"); }
  }

  // "Thêm Short" dialog: tab "Đề xuất AI (n)" (remaining proposals) and tab "Chọn trên transcript".
  const add = { tr: null, props: null, a: null, b: null, seq: 0, p: null };

  function initAddDialog() {
    $("#add-short").addEventListener("click", openAdd);
    $("#add-close").addEventListener("click", closeAdd);
    $("#tab-proposals").addEventListener("click", () => showTab("proposals"));
    $("#tab-transcript").addEventListener("click", () => showTab("transcript"));
    $("#tr-search").addEventListener("input", filterLines);
    $("#source-close").addEventListener("click", () => { const v = $("#source-video"); v.pause(); $("#source-float").hidden = true; });
    $("#tr-clear").addEventListener("click", () => { add.a = add.b = null; paintSelection(); updateBar(); });
    $("#tr-add").addEventListener("click", () => submitAdd({ start_segment: add.tr.segments[add.a].id, end_segment: add.tr.segments[add.b].id }, $("#tr-add")));
    const [ls, le] = listenButtons(() => add.p);
    $("#tr-listen").replaceChildren(ls, le);
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#add-dialog").hidden) closeAdd(); });
  }
  function showTab(name) {
    $("#tab-proposals").classList.toggle("active", name === "proposals");
    $("#tab-transcript").classList.toggle("active", name === "transcript");
    $("#tab-proposals").setAttribute("aria-selected", name === "proposals" ? "true" : "false");
    $("#tab-transcript").setAttribute("aria-selected", name === "transcript" ? "true" : "false");
    $("#pane-proposals").hidden = name !== "proposals";
    $("#pane-transcript").hidden = name !== "transcript";
    $("#tr-bar").hidden = name !== "transcript";
  }
  function closeAdd() {
    $("#add-dialog").hidden = true;
    document.body.classList.remove("modal-open");
  }
  async function openAdd() {
    const kt = lastData && lastData.kind === "khaithi";
    $("#add-title").textContent = kt ? "Thêm video khai thị" : "Thêm Short";
    $("#add-dialog").hidden = false;
    document.body.classList.add("modal-open");
    $("#add-error").hidden = true;
    add.a = add.b = null; add.p = null;
    $("#n-proposals").textContent = "…";
    $("#pane-proposals").replaceChildren(el("p", { class: "muted", text: "Đang tải…" }));
    $("#tr-lines").replaceChildren(el("li", { class: "muted", text: "Đang tải phụ đề…" }));
    showTab("proposals");
    updateBar();
    try {
      const [props, tr] = await Promise.all([
        api("/api/episodes/" + encodeURIComponent(episodeId) + "/proposals"), loadTranscript()]);
      add.props = props.proposals; add.tr = tr;
      renderProposals();
      renderLines();
      if (!add.props.length) showTab("transcript");
    } catch (e) {
      $("#pane-proposals").replaceChildren(el("p", { class: "error", text: e.message }));
      $("#tr-lines").replaceChildren(el("li", { class: "error", text: e.message }));
    }
    setEditsLocked(editsLocked);
  }
  const PROPOSAL_STATUS = { overlapped: "trùng một Short đã chọn", over_limit: "vượt số Short tối đa", ineligible: "AI không chọn" };
  function renderProposals() {
    $("#n-proposals").textContent = String(add.props.length);
    const pane = $("#pane-proposals");
    if (!add.props.length) {
      pane.replaceChildren(el("p", { class: "muted", text: "Không còn đề xuất AI nào (mọi đề xuất đã thành Short). Chọn trên transcript." }));
      return;
    }
    pane.replaceChildren(...add.props.map((p) => {
      const btn = el("button", { class: "btn primary small needs-idle", type: "button", text: "Thêm đoạn này" });
      btn.dataset.invalid = p.error ? "1" : "0";
      btn.disabled = !!p.error || editsLocked;
      btn.addEventListener("click", () => submitAdd({ candidate_id: p.candidate_id }, btn));
      const [ls, le] = listenButtons(() => p);
      return el("article", { class: "proposal" },
        el("div", { class: "proposal-head" },
          el("b", { text: p.topic || p.candidate_id }),
          el("span", { class: "muted small", text: ` · điểm ${p.score ?? "?"}/10 · ${PROPOSAL_STATUS[p.status] || p.status}` })),
        p.reason ? el("p", { class: "small", text: p.reason }) : null,
        el("p", { class: "small muted", text: `${fmtClock(p.start)} → ${fmtClock(p.end)} · ${fmtSeconds(p.duration)} (${p.duration.toFixed(1)} s)` +
          (p.reject_reason ? ` · ${p.reject_reason}` : "") }),
        el("p", { class: "small quote", text: `“${p.start_text || ""} … ${p.end_text || ""}”` }),
        p.added_as.length ? el("p", { class: "small warn", text: `Đã thêm thành ${p.added_as.join(", ")}` }) : null,
        ...rangeInfo(p, limitsText(add.tr)).slice(1).map((n) => { n.classList.add("small"); return n; }),
        el("div", { class: "edit-actions" }, ls, le, btn));
    }));
  }
  function renderLines() {
    const tr = add.tr;
    const owner = new Array(tr.segments.length).fill(null);
    const firsts = new Map();
    const pos = new Map(tr.segments.map((g, i) => [g.id, i]));
    for (const sh of tr.shorts) { // lines of a Short = its first .. last line as the server computes them (T8)
      if (sh.rejected || !sh.start_segment) continue;
      for (let i = pos.get(sh.start_segment); i <= pos.get(sh.end_segment); i++) {
        if (tr.segments[i].kind === "speech") owner[i] = owner[i] ? owner[i] + "," + sh.clip_id : sh.clip_id;
      }
      if (sh.start_segment) firsts.set(sh.start_segment, (firsts.get(sh.start_segment) || []).concat(sh.clip_id));
    }
    const out = [];
    const c0 = tr.content.start, c1 = tr.content.end;
    tr.segments.forEach((g, i) => {
      const outside = g.end <= c0 || g.start >= c1;
      const li = el("li", { class: "tr-line" + (g.kind !== "speech" ? " ns" : "") + (owner[i] ? " in-short" : "") + (outside ? " outside" : ""),
        "data-i": String(i) },
        el("span", { class: "tr-time", text: fmtClock(g.start) }),
        firsts.has(g.id) ? el("span", { class: "tr-tag", text: firsts.get(g.id).join(",") }) : null,
        el("span", { class: "tr-text", text: g.text }));
      if (g.kind === "speech" && !outside) li.addEventListener("click", () => pickLine(i));
      out.push(li);
    });
    $("#tr-lines").replaceChildren(...out);
    $("#tr-hint").textContent = `Bấm dòng đầu rồi dòng cuối. Dòng tô vàng thuộc ${noun()} đã có (chồng lấn được, chỉ cảnh báo). ` +
      `Thời lượng cần ${limitsText(tr)} sau khi rút khoảng lặng.`;
    filterLines();
  }
  function strip(t) { return t.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d").replace(/Đ/g, "D").toLowerCase(); }
  function filterLines() {
    const q = strip($("#tr-search").value.trim());
    document.querySelectorAll("#tr-lines .tr-line").forEach((li) => {
      li.hidden = !!q && !strip(li.querySelector(".tr-text").textContent).includes(q);
    });
  }
  function pickLine(i) {
    if (add.a === null || add.b !== null) { add.a = i; add.b = null; }
    else if (i < add.a) { add.b = add.a; add.a = i; }
    else add.b = i;
    paintSelection();
    updateBar();
  }
  function paintSelection() {
    const lo = add.a, hi = add.b === null ? add.a : add.b;
    document.querySelectorAll("#tr-lines .tr-line").forEach((li) => {
      const i = Number(li.dataset.i);
      li.classList.toggle("sel", lo !== null && i >= lo && i <= hi);
      li.classList.toggle("sel-edge", i === add.a || i === add.b);
    });
  }
  async function updateBar() {
    const info = $("#tr-info"), btn = $("#tr-add");
    btn.dataset.invalid = "1";
    btn.disabled = true;
    add.p = null;
    $("#tr-clear").hidden = add.a === null;
    if (!add.tr || add.a === null) { info.replaceChildren(el("span", { class: "muted", text: "Chưa chọn dòng nào." })); return; }
    const segs = add.tr.segments;
    if (add.b === null) {
      info.replaceChildren(el("div", {}, el("b", { text: "Đầu: " }), segs[add.a].text), el("span", { class: "muted", text: "Bấm dòng cuối." }));
      return;
    }
    const my = ++add.seq;
    info.replaceChildren(el("span", { class: "muted", text: "Đang tính…" }));
    try {
      const p = await previewCut({ start_segment: segs[add.a].id, end_segment: segs[add.b].id });
      if (my !== add.seq) return;
      add.p = p;
      info.replaceChildren(
        el("div", {}, el("b", { text: `Đầu ${fmtClock(p.start)}: ` }), segs[add.a].text),
        el("div", {}, el("b", { text: `Cuối ${fmtClock(p.end)}: ` }), segs[add.b].text),
        ...rangeInfo(p, limitsText(add.tr)));
      btn.dataset.invalid = p.error ? "1" : "0";
      btn.disabled = !!p.error || editsLocked;
    } catch (e) {
      if (my !== add.seq) return;
      info.replaceChildren(el("div", { class: "error", text: e.message }));
    }
  }
  async function submitAdd(body, btn) {
    const err = $("#add-error");
    err.hidden = true;
    btn.disabled = true;
    try {
      const r = await api("/api/episodes/" + encodeURIComponent(episodeId) + "/shorts", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      closeAdd();
      setJobStatus(r.queued === "restore" ? "Đang lấy lại nguồn từ 3090…" : `Đã thêm ${r.clip_id}: AI đang đặt tiêu đề, rồi dựng ${noun()}…`, "busy");
      refreshEpisode();
    } catch (e) {
      err.textContent = e.message;
      err.hidden = false;
      btn.disabled = btn.dataset.invalid === "1" || editsLocked;
    }
  }

  // --- storage page (CP8.6) ---------------------------------------------------------------------

  const STATE_LABELS = {
    processing: "đang xử lý", done: "xong", failed: "lỗi", incomplete: "dở dang", archived: "đã dọn nguồn",
    orphan: "chỉ còn Short (không có workspace)",
  };
  const ACTION_LABELS = { archive: "Dọn video nguồn", delete: "Xóa cả tập" };

  function initStorage() {
    loadStorage();
    checkDisk();
  }

  // CP13.1b E10 (moved to the Theo dõi tab by CP8.31 D6): queue summary + global "Tạm dừng enhance" in the "GPU
  // enhance" card, read from /api/enhance/status. Worker details (GPU, current episode, progress) are #mon-gpu's.
  async function loadEnhance() {
    const summary = $("#enhance-summary"), pause = $("#enhance-pause");
    if (!summary || !pause) return;
    let d;
    try { d = await api("/api/enhance/status"); } catch (_) { enhTimer = setTimeout(loadEnhance, POLL_MS * 4); return; }
    const c = d.counts;
    const outdated = d.workers.filter((w) => w.outdated).map((w) => w.label || w.name);
    summary.textContent = (d.enabled ? "" : "Enhance đang tắt ([enhance] enabled = false). ") +
      (d.paused ? "ĐANG TẠM DỪNG. " : "") +
      `Hàng đợi: ${c.queued || 0} đợi máy GPU, ${c.running || 0} đang enhance, ${c.assembling || 0} đang ghép` +
      (c.failed ? `, ${c.failed} lỗi` : "") + (c.waiting_hd ? `; ${c.waiting_hd} đang đợi HD để render` : "") + "." +
      (outdated.length ? ` Cần cập nhật worker (chưa hỗ trợ phục hồi mặt): ${outdated.join(", ")}.` : "");
    pause.hidden = !d.enabled && !d.workers.length && !d.items.length;
    pause.textContent = d.paused ? "Chạy tiếp enhance" : "Tạm dừng enhance";
    pause.onclick = async () => {
      pause.disabled = true;
      try { await api("/api/enhance-pause", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paused: !d.paused }) }); } catch (e) { alert(e.message); }
      pause.disabled = false;
      clearTimeout(enhTimer);
      loadEnhance();
    };
    clearTimeout(enhTimer);
    enhTimer = setTimeout(loadEnhance, POLL_MS * 2);
  }
  let enhTimer = null;

  function recReason(r) {
    if (r.rule === "all_published") return (r.episodes || []).length > 1 ? "Đã đăng hết Short và khai thị." : "Đã đăng hết.";
    if (r.rule === "old_source") return `Dựng Short xong ${r.age_days} ngày trước, còn video nguồn.`;
    return `Lỗi / dở dang, không hoạt động ${r.age_days} ngày.`;
  }

  function keptPostsWarning(n) {
    return n > 0 ? `\n\nCòn ${n} bài đăng chưa đăng — sẽ được giữ trong mục ‘Bài đăng của tập đã xóa’ ở trang chủ.` : "";
  }

  async function runAction(r, a, btn) {
    const name = r.title || r.episode_id;
    const ids = a.episodes || [r.episode_id];
    const parts = ids.length > 1 ? ` (${ids.length} phần: Short + khai thị)` : "";
    const msg = a.action === "archive"
      ? `Dọn video nguồn của "${name}" (${r.episode_id})${parts}? Giải phóng ${fmtBytes(a.frees)}.\n\n` +
        "Short vẫn xem / tải được. Muốn sửa sau khi dọn cần bấm Khôi phục nguồn; " +
        "chỉ khôi phục được khi lấy lại đúng bản gốc."
      : `Xóa toàn bộ tập "${name}" (${r.episode_id})${parts}? Giải phóng ${fmtBytes(a.frees)}.\n\n` +
        "Sẽ xóa video nguồn đã tải, mọi Short và dữ liệu xử lý. KHÔNG khôi phục được." + keptPostsWarning(r.post_unticked);
    if (!confirm(msg)) return;
    btn.disabled = true;
    const out = $("#rec-msg");
    try {
      let freed = 0;
      for (const id of ids) {
        if (a.action === "archive") {
          const res = await api(`/api/episodes/${encodeURIComponent(id)}/archive`, { method: "POST" });
          freed += res.freed || 0;
        } else {
          await api(`/api/episodes/${encodeURIComponent(id)}`, { method: "DELETE" });
        }
      }
      out.textContent = a.action === "archive" ? `Đã dọn video nguồn "${name}": giải phóng ${fmtBytes(freed)}.`
        : `Đã xóa tập "${name}".`;
      out.className = "small ok";
    } catch (e) {
      out.textContent = e.message;
      out.className = "small error";
      btn.disabled = false;
    }
    out.hidden = false;
    loadStorage();
    checkDisk();
  }

  function recButtons(r) {
    return el("div", { class: "rec-actions" }, ...r.actions.map((a) => {
      const btn = el("button", { class: "btn small" + (a.action === "delete" ? " danger" : ""), type: "button",
        text: `Làm: ${ACTION_LABELS[a.action]} (giải phóng ${fmtBytes(a.frees)})` });
      btn.addEventListener("click", () => runAction(r, a, btn));
      return btn;
    }));
  }

  async function loadStorage() {
    let d;
    try { d = await api("/api/storage"); } catch (e) {
      $("#disks").replaceChildren(el("p", { class: "error", text: e.message }));
      return;
    }
    $("#disks").replaceChildren(...d.disks.map((k) => {
      const pct = k.total ? Math.round((k.used / k.total) * 100) : 0;
      return el("div", { class: "disk" + (d.warn ? " low" : "") },
        el("div", { class: "disk-line", text: `Ổ chứa ${k.label === "work" ? "work/" : "output/"}` }),
        el("div", { class: "bar" }, el("div", { class: "bar-used", style: `width:${pct}%` })),
        el("div", { class: "disk-nums small", text: `Đã dùng ${fmtBytes(k.used)} / ${fmtBytes(k.total)} (${pct} %) · còn trống ${fmtBytes(k.free)}` }));
    }));
    const t = d.totals;
    let offload = $("#vertical-offload");
    if (!offload) {
      offload = el("p", { id: "vertical-offload", class: "muted small" });
      $("#storage-meta").after(offload);
    }
    const o = d.offload;
    offload.hidden = !o;
    if (o) offload.textContent = `Bản dọc lên 3090: đã đẩy ${o.pushed} · còn ${o.pending} · lỗi ${o.failed}` +
      ` · sẽ giải phóng ${fmtBytes(o.bytes_pending)}${o.last_error ? " · " + o.last_error : ""}`;
    let shortsOffload = $("#shorts-offload");
    if (!shortsOffload) {
      shortsOffload = el("p", { id: "shorts-offload", class: "muted small" });
      offload.after(shortsOffload);
    }
    const so = d.shorts_offload;
    shortsOffload.hidden = !so || (!so.enabled && !so.episodes);
    if (so) shortsOffload.textContent = `Short trên 3090: ${so.episodes} tập, ${fmtBytes(so.bytes)}` +
      ` · đủ điều kiện ${so.eligible} · chờ ngày ${so.waiting_days} · lỗi ${so.failed}` +
      (so.last_error ? " · " + so.last_error : "");
    const backup = $("#source-backup");
    if (backup) {
      backup.hidden = !d.source_backup;
      if (d.source_backup) {
        const b = d.source_backup;
        backup.textContent = `đã sao lưu lên 3090: ${b.backed_up} / ${b.total} video gốc · còn chờ ${b.pending}`;
      }
    }
    const redownload = $("#source-redownload");
    if (redownload) {
      const r = d.redownload;
      redownload.hidden = !r;
      if (r) {
        let detail = "";
        if (r.status === "downloading") detail = `, đang tải ${r.video_id}`;
        else if (r.status === "blocked" && r.retry_at) {
          const until = new Date(r.retry_at * 1000).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" });
          detail = `, đang chờ YouTube đến ${until}`;
        } else if (r.status === "blocked") detail = ", đang chờ YouTube";
        else if (r.status === "paused") detail = `, tạm dừng: ${r.reason || "chờ lượt tiếp"}`;
        else if (r.status === "waiting") detail = ", chờ lượt tiếp";
        const archived = r.groups?.archived || { done: 0, total: 0 };
        const unprocessed = r.groups?.unprocessed || { done: 0, total: 0 };
        redownload.textContent = `Tải lại nguồn: đã dọn: ${archived.done} / ${archived.total}; chưa xử lý: ${unprocessed.done} / ${unprocessed.total}${detail}`;
      }
    }
    $("#storage-meta").textContent = `Các tập: ${fmtBytes(t.episodes)} (video nguồn ${fmtBytes(t.source)}, Short ${fmtBytes(t.shorts)}, khác ${fmtBytes(t.other)}` +
      (t.hd || t.enhance_tmp ? `; trong đó bản HD ${fmtBytes(t.hd || 0)}, đoạn enhance tạm ${fmtBytes(t.enhance_tmp || 0)}` : "") + `). ` +
      `File tạm mượn từ 3090: ${fmtBytes(t.store_tmp || 0)}. ` +
      `Tính lúc ${fmtTime(d.computed_at)} (làm mới tối đa 30 giây một lần).`;

    const recs = $("#recs");
    if (!d.recommendations.length) {
      recs.replaceChildren(el("li", { class: "muted", text: "Không có gợi ý nào." }));
    } else {
      recs.replaceChildren(...d.recommendations.map((r) => el("li", { class: "rec" },
        el("a", { href: "/episodes/" + encodeURIComponent(r.episode_id), class: "ep-name clamp2", text: r.title || r.episode_id }),
        el("span", { class: "muted small", text: `${r.episode_id} · ${recReason(r)}` }),
        r.post_unticked ? el("span", { class: "small error", text: `Còn ${r.post_unticked} bài đăng chưa đăng — xóa cả tập sẽ mất bài đã soạn.` }) : null,
        recButtons(r))));
    }
    const recOf = {};
    for (const r of d.recommendations) recOf[r.episode_id] = r; // video-level: buttons on the first part's row
    const epLink = (e) => (e.state === "orphan" ? el("span", { class: "clamp2", text: e.id })
      : el("a", { class: "clamp2", href: "/episodes/" + encodeURIComponent(e.id), text: e.title || e.id }));
    const src = (e) => (e.source_kind === "local" ? "(file local)" : fmtBytes(e.source));
    // Desktop: table; ≤ 640 px: one card per episode (CSS shows one of the two).
    $("#ep-rows").replaceChildren(...d.episodes.map((e) => el("tr", {},
      el("td", {}, epLink(e)),
      el("td", { text: STATE_LABELS[e.state] || e.state }),
      el("td", { class: "num", text: src(e) }),
      el("td", { class: "num", text: fmtBytes(e.shorts_bytes) }),
      el("td", { class: "num", text: fmtBytes(e.other) }),
      el("td", { class: "num", text: fmtBytes(e.total) }),
      el("td", { class: "num", text: e.shorts ? `${e.published}/${e.shorts}` : "–" }),
      el("td", {}, recOf[e.id] ? recButtons(recOf[e.id]) : null))));
    $("#ep-cards").replaceChildren(...d.episodes.map((e) => el("li", { class: "ep-card" },
      el("div", { class: "ep-card-head" }, epLink(e), el("span", { class: "badge state-" + e.state, text: STATE_LABELS[e.state] || e.state })),
      el("div", { class: "ep-card-total", text: fmtBytes(e.total) }),
      el("div", { class: "small muted", text: `Nguồn ${src(e)} · Short ${fmtBytes(e.shorts_bytes)} · Khác ${fmtBytes(e.other)}` }),
      el("div", { class: "small", text: e.shorts ? `Đã đăng ${e.published}/${e.shorts}` + (e.complete ? " · Xong" : "") : "Chưa có Short" }),
      recOf[e.id] ? recButtons(recOf[e.id]) : null)));
    $("#caches").replaceChildren(...d.caches.map((c) => el("li", { text: `${c.name} (${c.path}): ` +
      (c.exists ? fmtBytes(c.bytes) : "chưa có thư mục (đặt [transcript.whisper] models_dir tuyệt đối nếu model nằm chỗ khác)") })));
  }

  // --- playlist page (CP8.7) --------------------------------------------------------------------

  const PL_STATE = {
    new: "chưa xử lý", queued: "đang chờ", processing: "đang xử lý", failed: "lỗi", rendered: "đã dựng Short",
    incomplete: "dở dang", complete: "Xong", unavailable: "không khả dụng", deleted: "Đã xóa dữ liệu",
    prepared: "đã chuẩn bị — chờ cắt", // CP13.2: "Chuẩn bị + HD" done, waiting for "Chạy tiếp"
  };
  const HD_STATE = { queued: "đợi worker", running: "đang enhance", assembling: "đang ghép", done: "đã xong", failed: "lỗi" };
  const HD_GB_PER_EPISODE = 1.5; // CP13.2 H2: rough disk estimate (source + HD) per episode, for the confirm only
  let playlistId = null;
  let plFilter = "doing"; // CP8.9 A2.1: "Đang làm" by default; the user's choice is remembered
  const PL_FILTERS = ["all", "todo", "running", "failed", "prepared", "doing", "done"]; // CP8.13 G2, CP13.2
  let plTimer = null;
  let plDefaultsApplied = false;

  // localStorage wrapped: private mode / disabled storage must never break the page.
  function store(key, value) {
    try {
      if (value === undefined) return localStorage.getItem(key);
      localStorage.setItem(key, value);
    } catch (_) { /* ignore */ }
    return null;
  }

  // CP8.9 A2.2: what "Xử lý" / "Xử lý lại" create (Short / khai thị + minutes), remembered by the browser.
  function plKinds() {
    const kinds = [...document.querySelectorAll('#pl-kinds input[name="pl-kind"]:checked')].map((b) => b.value);
    const opts = { kinds, vertical: $("#pl-vertical-box").checked }; // CP8.35 D1
    if (kinds.includes("khaithi")) Object.assign(opts, ktMinutes("#pl-kt-min", "#pl-kt-max"));
    return opts;
  }

  function initPlKinds() {
    let saved = null;
    try { saved = JSON.parse(store("autoShort.plKinds") || "null"); } catch (_) { saved = null; }
    if (saved && Array.isArray(saved.kinds)) {
      document.querySelectorAll('#pl-kinds input[name="pl-kind"]').forEach((b) => { b.checked = saved.kinds.includes(b.value); });
      $("#pl-vertical-box").checked = saved.vertical !== false; // CP8.35 D1: a choice saved before CP8.35 = ticked
      if (saved.min) $("#pl-kt-min").value = saved.min;
      if (saved.max) $("#pl-kt-max").value = saved.max;
    }
    const changed = (ev) => {
      const o = plKinds();
      if (ev) store("autoShort.plKinds", JSON.stringify({ kinds: o.kinds, vertical: o.vertical, min: $("#pl-kt-min").value, max: $("#pl-kt-max").value }));
      $("#pl-kt-minutes").hidden = !o.kinds.includes("khaithi");
      $("#pl-kinds-note").hidden = o.kinds.length > 0;
      document.querySelectorAll("#pl-entries button[data-action='process'], #pl-entries button[data-action='reprocess']")
        .forEach((b) => {
          b.disabled = !o.kinds.length;
          if (b.dataset.archived === "true") b.textContent = o.kinds.includes("short") ? "Xử lý lại" : "Xử lý";
        });
    };
    document.querySelectorAll("#pl-kinds input").forEach((i) => i.addEventListener("change", changed));
    changed();
  }

  function initPlaylist() {
    playlistId = decodeURIComponent(location.pathname.split("/").filter(Boolean)[1] || "");
    $("#pl-thumbs").href = `/playlists/${encodeURIComponent(playlistId)}/thumbs`;
    $("#pl-next-post").addEventListener("click", () => openNextPost(playlistId, $("#pl-next-post")));
    $("#pl-listen-resume").addEventListener("click", () => openListenResume(playlistId));
    const savedFilter = store("autoShort.plFilter");
    if (PL_FILTERS.includes(savedFilter)) plFilter = savedFilter;
    document.querySelectorAll("#pl-filters [data-filter]").forEach((b) => b.addEventListener("click", () => {
      plFilter = b.dataset.filter;
      store("autoShort.plFilter", plFilter);
      applyPlFilter();
    }));
    initPlKinds();
    $("#pl-refresh").addEventListener("click", refreshPlaylist);
    $("#pl-prepare").addEventListener("click", preparePlaylist);
    $("#pl-resume-all").addEventListener("click", resumePrepared);
    $("#pl-priority").addEventListener("click", priorityPlaylist);
    $("#pl-enhance-redo").addEventListener("click", enhanceRedoPlaylist);
    $("#pl-vertical").addEventListener("click", verticalPlaylist);
    $("#pl-vertical-cancel").addEventListener("click", verticalCancelPlaylist);
    initHashtags();
    initSeries();
    initDoc();
    initLinkPlaylists();
    $("#pl-delete").addEventListener("click", deletePlaylist);
    initDownloadQueue();
    loadPlaylist();
    loadNextLabel(playlistId, "post", $("#pl-next-post"));
    loadNextLabel(playlistId, "listen", $("#pl-listen-resume"));
    checkDisk();
  }

  function plMessage(text, cls) {
    const m = $("#pl-msg");
    m.textContent = text;
    m.className = "small " + (cls || "");
    m.hidden = !text;
  }

  async function refreshPlaylist() {
    const b = $("#pl-refresh");
    b.disabled = true;
    plMessage("Đang lấy lại danh sách từ YouTube…", "muted");
    try {
      const r = await api(`/api/playlists/${encodeURIComponent(playlistId)}/refresh`, { method: "POST" });
      plMessage(r.added.length ? `Thêm ${r.added.length} tập mới (tổng ${r.count}).` : `Không có tập mới (tổng ${r.count}).`, "ok");
      loadPlaylist();
    } catch (e) { plMessage(e.message, "error"); }
    b.disabled = false;
  }

  // CP13.2 H2: "Chuẩn bị + HD" (every "Chưa xử lý" entry) and "Chạy tiếp cả bộ" (every prepared entry).
  function bulkMessage(text, cls) {
    const m = $("#pl-bulk-msg");
    m.textContent = text;
    m.className = "small " + (cls || "");
    m.hidden = !text;
  }

  async function bulkPost(path, body, busyText) {
    const btns = [$("#pl-prepare"), $("#pl-resume-all"), $("#pl-enhance-redo"), $("#pl-vertical")];
    btns.forEach((b) => { b.disabled = true; });
    bulkMessage(busyText, "muted");
    try {
      const r = await api(`/api/playlists/${encodeURIComponent(playlistId)}/${path}`, jsonBody("POST", body || {}));
      bulkMessage(`Đã xếp ${r.queued} việc cho ${r.episodes} tập` + (r.errors.length ? `; ${r.errors.length} tập lỗi: ${r.errors[0].detail}` : "."),
        r.errors.length ? "error" : "ok");
      loadPlaylist();
    } catch (e) { bulkMessage(e.message, "error"); }
    btns.forEach((b) => { b.disabled = false; });
  }

  let plPriorityCount = 0;
  async function priorityPlaylist() { // CP8.26: marks every unfinished episode (episode order), or clears the marks
    const value = !plPriorityCount;
    if (value && !confirm("Ưu tiên cả bộ: mọi tập chưa xong của bộ kinh này (theo số tập) lên đầu hàng đợi? Việc đang chạy không bị ngắt.")) return;
    try {
      const r = await api(`/api/playlists/${encodeURIComponent(playlistId)}/priority`, jsonBody("POST", { value }));
      bulkMessage(value ? `Đã ưu tiên ${r.changed} tập.` : `Đã bỏ ưu tiên ${r.changed} tập.`, "ok");
      loadPlaylist();
    } catch (e) { bulkMessage(e.message, "error"); }
  }

  function preparePlaylist() {
    const n = Number(($("#pl-filters [data-filter='todo'] .n") || {}).textContent) || 0;
    if (!n) { bulkMessage("Không có tập nào chưa xử lý.", "muted"); return; }
    if (!confirm(`Chuẩn bị + HD ${n} tập chưa xử lý?\n\nChỉ tải video, phiên âm, phân tích và xin enhance HD (chưa cắt Short / khai thị, chưa dùng AI). ` +
      `Ước tính đĩa thô ≈ ${(n * HD_GB_PER_EPISODE).toFixed(0)} GB (≈ ${HD_GB_PER_EPISODE} GB / tập: nguồn + HD). Sau đó bấm "Chạy tiếp" từng tập hoặc "Chạy tiếp cả bộ".`)) return;
    bulkPost("prepare", null, "Đang xếp hàng đợi…");
  }

  // CP8.32 V3: one vertical job per finished episode with an HD source (the lane runs them after every Short job).
  let plVerticalTodo = [], plVerticalFetch = 0, plVerticalActive = 0;
  async function verticalCancelPlaylist() { // CP8.32 V4: only the vertical jobs of this bộ kinh
    if (!plVerticalActive) { bulkMessage("Không có bản dọc nào đang chờ / đang chạy.", "muted"); return; }
    if (!confirm(`Hủy ${plVerticalActive} việc bản dọc (đang chờ hoặc đang chạy) của bộ kinh này?\n\nViệc đang chạy bị dừng ngay, file dở được dọn; bản dọc đã xong giữ nguyên. Việc Short / khai thị không bị ảnh hưởng.`)) return;
    const btn = $("#pl-vertical-cancel");
    btn.disabled = true;
    try {
      const r = await api(`/api/playlists/${encodeURIComponent(playlistId)}/vertical/cancel`, jsonBody("POST", {}));
      bulkMessage(`Đã hủy ${r.cancelled} bản dọc.`, "ok");
      loadPlaylist();
    } catch (e) { bulkMessage(e.message, "error"); }
    btn.disabled = false;
  }
  const VERTICAL_HOURS_PER_EPISODE = 0.5;
  async function verticalPlaylist() {
    const n = plVerticalTodo.length;
    if (!n) { bulkMessage("Không có tập nào cần tạo bản dọc (đã có, đang chờ, chưa xong Short hoặc không có video ≥ 720p).", "muted"); return; }
    const fetchNote = plVerticalFetch ? `\n${plVerticalFetch} tập đã dọn video gốc: sẽ tải lại từ YouTube rồi dọn lại sau khi xong.` : "";
    if (!confirm(`Tạo bản dọc cho ${n} tập?\n\nƯớc tính ≈ ${(n * VERTICAL_HOURS_PER_EPISODE).toFixed(1).replace(".", ",")} giờ làn render (≈ 0,5 giờ / tập); ` +
      `các việc bản dọc xếp sau mọi việc Short / khai thị.${fetchNote}`)) return;
    const btns = [$("#pl-vertical")];
    btns.forEach((b) => { b.disabled = true; });
    bulkMessage("Đang xếp hàng đợi…", "muted");
    try {
      const r = await api(`/api/playlists/${encodeURIComponent(playlistId)}/vertical`, jsonBody("POST", {}));
      const why = {};
      r.skipped.forEach((s) => { why[s.reason] = (why[s.reason] || 0) + 1; });
      const skipText = Object.entries(why).map(([k, v]) => `${v} tập ${k}`).join("; ");
      bulkMessage(`Đã xếp ${r.queued} bản dọc` + (skipText ? `; bỏ qua: ${skipText}` : "") + (r.errors.length ? `; ${r.errors.length} lỗi: ${r.errors[0].detail}` : "."),
        r.errors.length ? "error" : "ok");
      loadPlaylist();
    } catch (e) { bulkMessage(e.message, "error"); }
    btns.forEach((b) => { b.disabled = false; });
  }

  let plOldHd = 0;
  function enhanceRedoPlaylist() { // CP13.4 G3: queue again every HD made with another configuration
    if (!plOldHd) { bulkMessage("Không có tập nào có HD cấu hình cũ.", "muted"); return; }
    if (!confirm(`Enhance lại ${plOldHd} tập có HD cấu hình cũ?\n\nMỗi tập mất nhiều giờ GPU (hàng đợi enhance theo số tập). Bản HD cũ vẫn được dùng tới khi bản mới xong; Short / khai thị chỉ render lại khi bản mới xong (Short đã đăng được giữ).`)) return;
    bulkPost("enhance-redo", null, "Đang xếp hàng đợi…");
  }

  function resumePrepared() {
    const n = Number(($("#pl-filters [data-filter='prepared'] .n") || {}).textContent) || 0;
    if (!n) { bulkMessage("Không có tập nào đã chuẩn bị.", "muted"); return; }
    if (!confirm(`Chạy tiếp ${n} tập đã chuẩn bị (AI chọn đoạn + tiêu đề rồi render Short và khai thị)? Tập chưa có HD sẽ đợi HD trước khi render.`)) return;
    const m = ktMinutes("#pl-kt-min", "#pl-kt-max"); // the minutes of the kind bar
    bulkPost("resume-prepared", { min_minutes: m.min, max_minutes: m.max, vertical: plKinds().vertical }, "Đang xếp hàng đợi…");
  }

  async function deletePlaylist() {
    if (!confirm("Xóa bộ kinh này khỏi danh sách?\n\nChỉ xóa danh sách tập; các tập đã xử lý (Short, video) vẫn giữ nguyên ở mục Tập lẻ.")) return;
    try {
      await api(`/api/playlists/${encodeURIComponent(playlistId)}`, { method: "DELETE" });
      location.href = "/";
    } catch (e) { plMessage(e.message, "error"); }
  }

  // CP8.13 G1/G2: every tab filters on the server ``group`` (CP8.12 A1 "Đang xử lý" included: the combined state
  // is queued / processing when a job of the Short or of the khai thị episode is). A job running keeps polling.
  const RUNNING_STATES = ["queued", "processing"];

  function applyPlFilter() {
    document.querySelectorAll("#pl-filters [data-filter]").forEach((b) => b.classList.toggle("active", b.dataset.filter === plFilter));
    let shown = 0;
    document.querySelectorAll("#pl-entries li[data-group]").forEach((li) => {
      li.hidden = plFilter !== "all" && li.dataset.group !== plFilter;
      if (!li.hidden) shown += 1;
    });
    $("#pl-running-empty").hidden = !(plFilter === "running" && shown === 0);
    $("#pl-failed-empty").hidden = !(plFilter === "failed" && shown === 0);
  }

  // Per-bộ kinh hashtags (bổ sung HUMAN LEAD 2026-09-27): chips in order, add / remove / move, preview.
  let htTags = null; // working list, without "#"
  let htTimer = null;

  function htMessage(text, cls) {
    const m = $("#ht-msg");
    m.textContent = text;
    m.className = "small " + (cls || "");
    m.hidden = !text;
  }

  function htNormalize(text) { // mirror of review.names.hashtag (the server re-checks)
    const body = [...(text || "").normalize("NFC")].filter((c) => /[\p{L}\p{N}]/u.test(c)).join("");
    return body || null;
  }

  function htRender() {
    const ul = $("#ht-chips");
    ul.replaceChildren(...htTags.map((t, i) => {
      const up = el("button", { class: "btn small", type: "button", text: "↑", "aria-label": "Lên", disabled: i === 0 });
      const down = el("button", { class: "btn small", type: "button", text: "↓", "aria-label": "Xuống", disabled: i === htTags.length - 1 });
      const rm = el("button", { class: "btn small danger", type: "button", text: "✕", "aria-label": `Bỏ #${t}` });
      up.addEventListener("click", () => { [htTags[i - 1], htTags[i]] = [htTags[i], htTags[i - 1]]; htChanged(); });
      down.addEventListener("click", () => { [htTags[i + 1], htTags[i]] = [htTags[i], htTags[i + 1]]; htChanged(); });
      rm.addEventListener("click", () => { htTags.splice(i, 1); htChanged(); });
      return el("li", { class: "ht-chip" }, el("span", { class: "ht-tag", text: `#${t}` }), up, down, rm);
    }));
    if (!htTags.length) ul.replaceChildren(el("li", { class: "muted small", text: "(không có hashtag)" }));
  }

  function htChanged() {
    htRender();
    clearTimeout(htTimer);
    htTimer = setTimeout(htPreview, 250);
  }

  async function htPreview() {
    try {
      const p = await api(`/api/playlists/${encodeURIComponent(playlistId)}/hashtags/preview`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hashtags: htTags }) });
      $("#ht-preview-label").textContent = p.title_is_real ? `Xem trước (tiêu đề dài nhất của bộ kinh, ${p.chars}/${p.max_chars} ký tự):`
        : `Xem trước (tiêu đề mẫu 60 ký tự, ${p.chars}/${p.max_chars} ký tự):`;
      $("#ht-preview").textContent = p.copy_text;
      const dr = $("#ht-dropped");
      dr.hidden = !p.dropped.length;
      dr.textContent = p.dropped.length ? `Bị bỏ vì quá 100 ký tự: ${p.dropped.join(" ")}` : "";
    } catch (e) { $("#ht-preview").textContent = e.message; }
  }

  function initHashtags() {
    const input = $("#ht-input");
    input.addEventListener("input", () => {
      const n = htNormalize(input.value);
      $("#ht-norm").hidden = !input.value.trim();
      $("#ht-norm").textContent = n ? `Sẽ thêm: #${n}` : "Không có chữ / số nào";
    });
    const add = () => {
      const n = htNormalize(input.value);
      if (!n) { htMessage("Hashtag rỗng", "error"); return; }
      if (htTags.some((t) => t.toLowerCase() === n.toLowerCase())) { htMessage(`#${n} đã có`, "error"); return; }
      if (htTags.length >= 15) { htMessage("Tối đa 15 hashtag", "error"); return; }
      htTags.push(n);
      input.value = "";
      $("#ht-norm").hidden = true;
      htMessage("", "");
      htChanged();
    };
    $("#ht-add").addEventListener("click", add);
    input.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); add(); } });
    $("#ht-save").addEventListener("click", async () => {
      try {
        const r = await api(`/api/playlists/${encodeURIComponent(playlistId)}/hashtags`, {
          method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hashtags: htTags }) });
        htLoad(r);
        htMessage("Đã lưu", "ok");
      } catch (e) { htMessage(e.message, "error"); }
    });
    $("#ht-reset").addEventListener("click", async () => {
      if (!confirm("Khôi phục hashtag mặc định (#bộ kinh + danh sách chung)?")) return;
      try {
        const r = await api(`/api/playlists/${encodeURIComponent(playlistId)}/hashtags`, { method: "DELETE" });
        htLoad(r);
        htMessage("Đã khôi phục mặc định", "ok");
      } catch (e) { htMessage(e.message, "error"); }
    });
  }

  function htLoad(d) {
    htTags = d.hashtags.map((t) => t.replace(/^#/, ""));
    $("#ht-state").textContent = d.hashtags_custom ? "riêng bộ kinh này" : "mặc định";
    htChanged();
  }

  // "Tên bộ kinh" (CP8.11 D5, D7): header fallback for episodes whose video title no pattern recognizes.
  let srEditing = false; // the input differs from the saved name: the poll must not overwrite it
  let srLoaded = false;

  function srMessage(text, cls) {
    const m = $("#sr-msg");
    m.textContent = text;
    m.className = "small " + (cls || "");
    m.hidden = !text;
  }

  function srLoad(d, force) {
    const input = $("#sr-input");
    $("#sr-state").textContent = d.series ? "đã đặt" : "tự nhận từ tiêu đề";
    if (d.series_suggested !== undefined) input.placeholder = d.series_suggested || "Tên bộ kinh";
    if (d.unrecognized !== undefined) {
      $("#sr-unrecognized").textContent = d.unrecognized;
      if (!srLoaded && d.unrecognized > 0 && !d.series) $("#sr-box").open = true;
    }
    $("#sr-reset").disabled = !d.series;
    if (force || !srEditing) {
      input.value = d.series || "";
      input.dataset.saved = d.series || "";
      srEditing = false;
    }
    srLoaded = true;
  }

  function initSeries() {
    const input = $("#sr-input");
    input.addEventListener("input", () => { srEditing = input.value !== (input.dataset.saved || ""); });
    const save = async () => {
      const value = input.value.normalize("NFC").split(/\s+/).filter(Boolean).join(" ");
      if (!value) { srMessage("Tên bộ kinh rỗng — dùng \"Bỏ tên\" để bỏ", "error"); return; }
      try {
        const r = await api(`/api/playlists/${encodeURIComponent(playlistId)}/series`, {
          method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ series: value }) });
        srLoad(r, true);
        srMessage("Đã lưu", "ok");
      } catch (e) { srMessage(e.message, "error"); }
    };
    $("#sr-save").addEventListener("click", save);
    input.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); save(); } });
    $("#sr-reset").addEventListener("click", async () => {
      if (!confirm("Bỏ tên bộ kinh?\n\nTập mà tiêu đề video không nhận ra tên bộ kinh sẽ không tạo được tiêu đề; " +
        "tập đã xử lý bằng tên này sẽ tạo lại tiêu đề AI ở lần chạy sau.")) return;
      try {
        const r = await api(`/api/playlists/${encodeURIComponent(playlistId)}/series`, { method: "DELETE" });
        srLoad(r, true);
        srMessage("Đã bỏ tên", "ok");
      } catch (e) { srMessage(e.message, "error"); }
    });
  }

  // "Văn bản gốc" (CP8.19 D1): link of the lecture document of the bộ kinh.
  let dcEditing = false;

  function dcMessage(text, cls) {
    const m = $("#dc-msg");
    m.textContent = text;
    m.className = "small " + (cls || "");
    m.hidden = !text;
  }

  function dcLoad(d, force) {
    const input = $("#dc-input");
    $("#dc-state").textContent = d.doc_url ? "đã gắn" : "chưa gắn";
    $("#dc-reset").disabled = !d.doc_url;
    if (force || !dcEditing) {
      input.value = d.doc_url || "";
      input.dataset.saved = d.doc_url || "";
      dcEditing = false;
    }
    const vpp = $("#dc-vpp");
    if (force || !dcEditing) { vpp.value = d.doc_videos_per_page || 1; vpp.dataset.saved = String(vpp.value); }
  }

  function dcCheckText(r) {
    const c = r.check;
    const queued = r.queued ? ` Đã xếp soạn lại bài của ${r.queued} tập.` : "";
    if (!c) return ["Đã lưu. Chưa có tập nào có transcript để kiểm." + queued, "ok"];
    if (c.match === null || c.match === undefined) {
      return [`Đã lưu, nhưng không tải được văn bản tập ${c.episode}: ${c.error || "lỗi"}.` + queued, "error"];
    }
    const pct = Math.round(c.match * 100);
    return c.ok
      ? [`Khớp ${pct}% — đúng bản giảng (tập ${c.episode}).` + queued, "ok"]
      : [`Khớp ${pct}% — có thể sai bản giảng (tập ${c.episode}); tập khớp kém dùng cách cũ.` + queued, "error"];
  }

  function initDoc() {
    const input = $("#dc-input");
    const vpp = $("#dc-vpp");
    const touched = () => { dcEditing = input.value.trim() !== (input.dataset.saved || "") || vpp.value !== (vpp.dataset.saved || "1"); };
    input.addEventListener("input", touched);
    vpp.addEventListener("input", touched);
    const put = async (url, busy) => {
      dcMessage(busy, "muted");
      try {
        const body = url === null ? { url } : { url, videos_per_page: Number(vpp.value) };
        const r = await api(`/api/playlists/${encodeURIComponent(playlistId)}/doc`, jsonBody("PUT", body));
        dcLoad(r, true);
        if (url === null) dcMessage("Đã xóa", "ok");
        else { const [t, cls] = dcCheckText(r); dcMessage(t, cls); }
        loadPlaylist();
      } catch (e) { dcMessage(e.message, "error"); }
    };
    $("#dc-save").addEventListener("click", () => {
      const value = input.value.trim();
      if (!value) { dcMessage("Link rỗng — dùng \"Xóa\" để bỏ", "error"); return; }
      put(value, "Đang tải văn bản để kiểm…");
    });
    input.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); $("#dc-save").click(); } });
    $("#dc-reset").addEventListener("click", () => {
      if (!confirm("Xóa văn bản gốc của bộ kinh?\n\nBài đã soạn từ văn bản giữ nguyên; lần soạn sau dùng cách cũ (AI).")) return;
      put(null, "…");
    });
  }

  function linkPlaylistsLoad(d) {
    const ids = d.link_playlists || [];
    $("#lp-state").textContent = `${ids.length} playlist`;
    $("#lp-list").replaceChildren(...ids.map((id) => {
      const remove = el("button", { class: "btn small", type: "button", text: "Gỡ" });
      remove.addEventListener("click", () => linkPlaylistsRequest("DELETE", "/" + encodeURIComponent(id)));
      return el("li", {}, el("a", { href: `https://youtube.com/playlist?list=${encodeURIComponent(id)}`,
        target: "_blank", rel: "noopener", text: id }), " ", remove);
    }));
    const scan = d.last_scan;
    const interval = d.link_sync_hours ? `Tự cập nhật mỗi ${d.link_sync_hours} giờ.` : "Chỉ cập nhật bằng tay.";
    const c = scan ? scan.counts : {};
    $("#lp-result").textContent = scan
      ? `Lần quét ${fmtTime(scan.scanned_at)}: đã điền ${c.filled}, không có mã ${c.no_code}, không khớp ${c.unmatched}, trùng ${c.duplicate}, khác link ${c.different}, chờ soạn ${c.waiting}. ${interval}`
      : `Chưa quét. ${interval}`;
    $("#lp-errors").replaceChildren(...((scan && scan.errors) || []).map((e) =>
      el("li", { text: (e.playlist_id ? e.playlist_id + ": " : "") + e.error })));
    const labels = { no_code: "không có mã", unmatched: "không có Short tương ứng", duplicate: "trùng mã",
      different: "khác link", waiting: "chờ soạn" };
    $("#lp-unmatched").replaceChildren(...((scan && scan.rows) || []).filter((r) => labels[r.reason]).map((r) =>
      el("li", {}, el("a", { href: `https://youtube.com/watch?v=${encodeURIComponent(r.video_id)}`,
        target: "_blank", rel: "noopener", text: r.title }), ` — ${labels[r.reason]}`)));
  }

  let linkPlaylistsBusy = false;
  async function linkPlaylistsRequest(method, suffix = "", body) {
    if (linkPlaylistsBusy) return;
    linkPlaylistsBusy = true;
    $("#lp-add").disabled = $("#lp-sync").disabled = true;
    $("#lp-msg").textContent = "Đang cập nhật…";
    try {
      const d = await api(`/api/playlists/${encodeURIComponent(playlistId)}/link-playlists${suffix}`,
        body ? jsonBody(method, body) : { method });
      linkPlaylistsLoad(d);
      if (body) $("#lp-input").value = "";
      $("#lp-msg").textContent = "Đã cập nhật";
    } catch (e) { $("#lp-msg").textContent = e.message; }
    finally {
      linkPlaylistsBusy = false;
      $("#lp-add").disabled = $("#lp-sync").disabled = false;
    }
  }

  function initLinkPlaylists() {
    $("#lp-add").addEventListener("click", () => linkPlaylistsRequest("POST", "", { url: $("#lp-input").value.trim() }));
    $("#lp-sync").addEventListener("click", () => linkPlaylistsRequest("POST", "/sync"));
    $("#lp-input").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); $("#lp-add").click(); } });
  }

  async function processEntry(e, btn) {
    if (e.archived && !confirm(`Xử lý "${e.title || e.video_id}"?\n\n` +
      "Sẽ lấy lại video nguồn từ kho (YouTube dự phòng) rồi chạy các loại đã chọn.")) return;
    if (!e.archived && e.action === "reprocess" && !confirm(`Xử lý lại "${e.title || e.video_id}"?\n\n` +
      "Dữ liệu tập này đã bị xóa: sẽ tải lại video (≈ 700 MB) và chạy lại từ đầu (≈ 25 phút); " +
      "AI có thể chọn đoạn / tiêu đề khác lần trước.")) return;
    // CP8.9 A2.2: "Xử lý" / "Xử lý lại" follow the kind bar; A1.2: "Chạy tiếp" -> only the unfinished ones
    const opts = e.action === "resume" ? (e.resume_kinds ? { kinds: e.resume_kinds, vertical: plKinds().vertical } : null) : plKinds();
    if (opts && !opts.kinds.length) return;
    btn.disabled = true;
    try {
      await submitUrl(`https://youtu.be/${e.video_id}`, null, null, "video", opts);
      loadPlaylist();
    } catch (err) {
      btn.disabled = false;
      alert(err.message);
    }
  }

  // CP8.31 A1: "Có hình" (default on), remembered in this browser (same key on the playlist and Posts pages).
  const IMAGES_KEY = "autoShort.docxImages";
  function docxImages() {
    try { return localStorage.getItem(IMAGES_KEY) !== "0"; } catch (_) { return true; }
  }
  function setDocxImages(on) {
    try { localStorage.setItem(IMAGES_KEY, on ? "1" : "0"); } catch (_) { /* private mode: not remembered */ }
  }
  function withImages(url) { return url + (url.includes("?") ? "&" : "?") + "images=" + (docxImages() ? "1" : "0"); }
  // links built by the server get ``images=`` at click time, so the checkbox applies without a reload
  function docxLink(attrs, ...children) {
    const a = el("a", attrs, ...children);
    a.addEventListener("click", () => { a.href = withImages(a.dataset.base); });
    a.href = withImages(a.dataset.base);
    return a;
  }

  // CP8.31 A2: coloured progress badge (text + colour): all ticked / partly / none
  function progressBadge(label, done, total) {
    if (!total) return null;
    const cls = done >= total ? "full" : done > 0 ? "part" : "none";
    return el("span", { class: "badge prog " + cls, text: `${label} ${done}/${total}` });
  }

  function entryState(e) {
    if (e.state === "deleted") {
      const base = e.complete ? "✔ Xong (đã xóa dữ liệu)" : "Đã xóa dữ liệu (chưa xong)";
      return base;
    }
    let text = PL_STATE[e.state] || e.state;
    if ((e.state === "processing" || e.state === "failed") && e.stage) text += `: ${STAGE_LABELS[e.stage] || e.stage}`;
    if (e.state === "queued" && e.job && e.job.status === "queued") text = "đang chờ trong hàng";
    if (e.state === "processing") { // CP8.10: lane of the running job (Short first, then khai thị)
      const job = [e.job, e.khaithi_job].find((j) => laneLabel(j));
      if (job) {
        const who = job === e.khaithi_job ? "khai thị " : "";
        text = job.waiting ? who + laneLabel(job) : `${who}${laneLabel(job)}: ${STAGE_LABELS[job.stage] || job.stage || ""}`;
      }
    }
    // CP8.31 A2: the Short / khai thị / post counts are the coloured badges of the row, not text
    if (e.khaithi_state && !(e.khaithi_videos || e.khaithi_state === "rendered" || e.khaithi_state === "complete")) {
      text += ` · khai thị: ${PL_STATE[e.khaithi_state] || e.khaithi_state}`; // CP8.9 A1.4
    }
    if (e.hd) text += ` · HD: ${HD_STATE[e.hd.state] || e.hd.state}` + (e.hd.state === "done" ? "" : ` ${e.hd.segments_done}/${e.hd.segments_total}`)
      + (e.hd.state === "done" && e.hd.old_config ? " (cấu hình cũ)" : "") + (e.hd.redo ? " (làm lại)" : "");
    if (e.archived) text += " · đã dọn nguồn";
    return text;
  }

  function renderPostsRanges(ranges) {
    const box = $("#pl-posts-box");
    box.hidden = !ranges.length;
    const cb = $("#pl-docx-images");
    cb.checked = docxImages();
    cb.onchange = () => { setDocxImages(cb.checked); };
    $("#pl-posts-ranges").replaceChildren(...ranges.map((r) => docxLink({ class: "btn small", "data-base": r.url,
      title: `Tải bài đăng ${r.label} (${r.episodes} tập, ${r.posts} bài)` }, `${r.label} · ${r.posts} bài`)));
  }

  async function loadPlaylist() {
    clearTimeout(plTimer);
    let d;
    try { d = await api(`/api/playlists/${encodeURIComponent(playlistId)}`); } catch (e) {
      $("#pl-title").textContent = e.message;
      return;
    }
    showGpu(d.gpu);
    showYoutube(d.youtube);
    document.title = `${d.title || d.id} — Auto Short`;
    $("#pl-title").textContent = d.title || d.id;
    if (htTags === null) htLoad(d); // not while the user edits
    srLoad(d);
    dcLoad(d);
    if (d.post_links) linkPlaylistsLoad(d.post_links);
    const kd = d.khaithi_defaults; // A2.2: server defaults unless the browser remembers the user's minutes
    if (kd && !plDefaultsApplied) {
      plDefaultsApplied = true;
      let saved = null;
      try { saved = JSON.parse(store("autoShort.plKinds") || "null"); } catch (_) { saved = null; }
      for (const [sel, v] of [["#pl-kt-min", kd.min_minutes], ["#pl-kt-max", kd.max_minutes]]) {
        $(sel).max = kd.max_minutes_limit;
        if (!saved || !saved.min) $(sel).value = v;
      }
    }
    $("#pl-meta").replaceChildren(document.createTextNode(`${d.count} tập · lấy danh sách lúc ${fmtTime(d.fetched_at)} · `),
      el("a", { href: d.url, target: "_blank", rel: "noopener", text: "mở trên YouTube" }));
    document.querySelectorAll("#pl-filters [data-filter]").forEach((b) => { b.querySelector(".n").textContent = d.counts[b.dataset.filter] || 0; });
    plOldHd = d.entries.filter((e) => e.hd && e.hd.state === "done" && e.hd.old_config).length; // CP13.4 G3
    const redoBtn = $("#pl-enhance-redo");
    redoBtn.hidden = !plOldHd;
    redoBtn.textContent = `Enhance lại (${plOldHd})`;
    plVerticalTodo = d.entries.filter((e) => e.vertical && e.vertical.status === "todo");
    plVerticalFetch = plVerticalTodo.filter((e) => e.vertical.fetch).length;
    plVerticalActive = d.vertical_active || 0; // CP8.32 V4
    const vcancel = $("#pl-vertical-cancel");
    vcancel.hidden = !plVerticalActive;
    vcancel.textContent = `Hủy bản dọc cả bộ (${plVerticalActive})`;
    $("#pl-vertical").textContent = plVerticalTodo.length ? `Tạo bản dọc cả bộ (${plVerticalTodo.length})` : "Tạo bản dọc cả bộ"; // CP8.32 V3
    renderPostsRanges(d.posts_ranges || []); // CP8.31 A1
    const fl = $("#pl-favorites"); // CP8.33 G9
    fl.textContent = `Yêu thích (${d.favorites_count || 0})`;
    fl.href = `/playlists/${encodeURIComponent(playlistId)}/favorites`;
    plPriorityCount = d.priority_count || 0; // CP8.26
    $("#pl-priority").textContent = plPriorityCount ? `Bỏ ưu tiên cả bộ (${plPriorityCount})` : "Ưu tiên cả bộ";
    let busy = false;
    dqEntries = d.entries;
    dqRefreshSummary();
    $("#pl-entries").replaceChildren(...d.entries.map((e) => {
      if (RUNNING_STATES.includes(e.state)) busy = true;
      const title = e.title || e.video_id || "(không rõ)";
      const head = e.state === "new" || e.state === "unavailable" || e.state === "deleted" || !e.video_id ? el("span", { class: "ep-name", text: title })
        : el("a", { class: "ep-name", href: "/episodes/" + encodeURIComponent(e.video_id), text: title });
      const actions = el("div", { class: "rec-actions" });
      if (e.action) {
        const b = el("button", { class: "btn small" + (e.action === "process" ? " primary" : ""), type: "button",
          "data-action": e.action, "data-archived": String(!!e.archived), text: e.archived && e.action !== "resume"
            ? (plKinds().kinds.includes("short") ? "Xử lý lại" : "Xử lý") : { process: "Xử lý", resume: "Chạy tiếp", reprocess: "Xử lý lại" }[e.action] });
        if (e.action !== "resume" && !plKinds().kinds.length) b.disabled = true;
        b.addEventListener("click", () => processEntry(e, b));
        actions.append(b);
      }
      if (e.hd_released && !e.hd_url) {
        actions.append(el("span", { class: "muted", title: hdReleasedText(e.hd_released_at), text: "HD đã chuyển ra máy ngoài" }));
      }
      if (e.hd_store || (e.vertical || {}).store) actions.append(el("span", { class: "muted small", text: "trên 3090" }));
      if (e.hd_url) { // CP8.27 H2: the landscape HD video of this episode
        actions.append(el("a", { class: "btn icon-btn", href: e.hd_url, download: e.hd_name || "", title: "Tải video HD (bản ngang)",
          "aria-label": "Tải video HD (bản ngang)" }, icon("download")));
      }
      if (e.vertical && e.vertical.ready) { // CP8.32: the vertical full-episode file is ready
        actions.append(el("a", { class: "btn icon-btn", href: e.vertical.url, download: e.vertical.name || "", title: "Tải bản dọc (cả tập)",
          "aria-label": "Tải bản dọc (cả tập)" }, icon("phone")));
      }
      if (e.zip_url) { // CP8.31 D3: Shorts (+ khai thị) of the episode in one zip; a zip ticks "Đã đăng"
        const label = e.zip_url.endsWith("/all.zip") ? "Tải Short + khai thị (.zip)" : "Tải Short (.zip)";
        const z = el("a", { class: "btn icon-btn", href: e.zip_url, download: e.zip_name || "", title: label, "aria-label": label }, icon("zip"));
        z.addEventListener("click", () => zipAfterClick(loadPlaylist));
        actions.append(z);
      }
      if (e.posts_docx_url) {
        actions.append(docxLink({ class: "btn icon-btn", "data-base": e.posts_docx_url, title: "Tải bài đăng (.docx)",
          "aria-label": "Tải bài đăng (.docx)" }, icon("doc")));
      }
      if (e.video_id && !["unavailable", "deleted"].includes(e.state) && !e.complete) actions.append(priorityButton(e.video_id, !!e.priority, loadPlaylist));
      return el("li", { class: "pl-entry " + e.state, "data-group": e.group || "none" },
        dqCheckbox(e),
        el("span", { class: "pl-index muted", text: `${e.index}.` }),
        el("div", { class: "pl-body" }, head,
          el("span", { class: "muted small", text: [e.episode ? `tập ${e.episode}` : null, e.duration ? fmtSeconds(e.duration) : null].filter(Boolean).join(" · ") }),
          el("span", { class: "pl-badges" }, progressBadge("Short", e.published || 0, e.shorts || 0),
            progressBadge("Khai thị", e.khaithi_published || 0, e.khaithi_videos || 0),
            progressBadge("Bài", e.posts_posted || 0, e.posts_total || 0)),
          el("span", { class: "pl-state small", text: (e.priority ? "★ ưu tiên · " : "") + entryState(e) +
            (e.vertical && e.vertical.auto_waiting ? " · bản dọc: sẽ tạo khi có HD" : "") }),
          e.state === "failed" && e.error ? el("span", { class: "error small", text: e.error }) : null),
        actions);
    }));
    applyPlFilter();
    if (busy) plTimer = setTimeout(loadPlaylist, POLL_MS * 2);
  }


  // --- CP8.34 sequential download queue (pure logic: static/dlqueue.js; the server reports progress per ?dl token) ---

  const DQ_POLL_MS = 2000;
  const DQ_KINDS = {
    zip: { label: "zip", url: (e) => e.zip_url, name: (e) => e.zip_name || "", missing: "chưa có Short" },
    vertical: { label: "bản dọc", url: (e) => (e.vertical && e.vertical.ready ? e.vertical.url : null), name: (e) => (e.vertical && e.vertical.name) || "",
      missing: "chưa có bản dọc" },
    hd: { label: "HD", url: (e) => e.hd_url, name: (e) => e.hd_name || "", missing: "chưa có bản HD" },
  };
  let dqEntries = [];
  const dqSelected = new Set(); // video ids ticked on the list (survives the list re-render)
  let dqQueue = null;
  let dqTimer = null;
  let dqSentinel = null;

  function dqCheckbox(e) {
    if (!e.video_id || ["unavailable", "deleted"].includes(e.state)) return el("span", { class: "dq-check-slot" });
    const box = el("input", { type: "checkbox", class: "dq-check", "aria-label": "Chọn để tải lần lượt" });
    box.checked = dqSelected.has(e.video_id);
    box.addEventListener("change", () => {
      if (box.checked) dqSelected.add(e.video_id); else dqSelected.delete(e.video_id);
      dqRefreshSummary();
    });
    return box;
  }

  function dqRefreshSummary() {
    const n = dqSelected.size;
    const s = $("#dq-summary");
    if (s) s.textContent = n ? `đã chọn ${n} tập` : "chưa chọn tập";
  }

  function dqUnposted(e) { // an episode still holding Short / khai thị that are not ticked "Đã đăng"
    return !!e.zip_url && ((e.published || 0) < (e.shorts || 0) || (e.khaithi_published || 0) < (e.khaithi_videos || 0));
  }

  function dqToken() {
    const bytes = new Uint8Array(12);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }

  function dqMb(n) { return (n / 1048576).toFixed(n >= 104857600 ? 0 : 1) + " MB"; }

  function dqStatusText(i) {
    switch (i.status) {
      case "waiting": return "đang chờ";
      case "sending": return i.seen ? `đang tải${i.abortedAt ? " · mất kết nối, chờ nối lại…" : ""}${i.bytesSent ? " · " + dqMb(i.bytesSent) + (i.bytesTotal ? " / " + dqMb(i.bytesTotal) : "") : ""}` : "đang bắt đầu…";
      case "retrywait": return `thử lại sau vài giây (lần ${i.attempts + 1}) — ${i.reason}`;
      case "done": return "xong" + (i.bytesSent ? " · " + dqMb(i.bytesSent) : "");
      case "error": return `lỗi: ${i.reason}`;
      default: return "bỏ qua: " + i.reason;
    }
  }

  function dqRender() {
    const q = dqQueue;
    const table = $("#dq-table");
    table.hidden = !q.items.length;
    $("#dq-rows").replaceChildren(...q.items.map((i) => {
      const retry = i.status === "error" ? el("button", { class: "btn small", type: "button", text: "Thử lại" }) : null;
      if (retry) retry.addEventListener("click", () => { q.retry(i.id); dqTick(); });
      return el("tr", { class: "dq-" + i.status }, el("td", { text: i.name }), el("td", { class: "dq-state", text: dqStatusText(i) }), el("td", {}, retry));
    }));
    const c = q.counts();
    const idle = !q.active();
    $("#dq-pause").hidden = idle || q.isPaused();
    $("#dq-resume").hidden = idle || !q.isPaused();
    $("#dq-tidy").hidden = !(c.done || c.skipped);
    $("#dq-note").hidden = idle;
  }

  // A2: Wake Lock needs a secure context (HTTPS / localhost); over plain http the page plays a tiny looping muted video
  // instead (``static/keepawake.mp4``, see the CP8.34 task contract for the ffmpeg command).
  let dqWakeFailed = false;

  function dqHasWakeLock() { return !!(navigator.wakeLock && typeof navigator.wakeLock.request === "function"); }

  function dqVideo(on) { // call synchronously from a click handler for the first play() (user gesture)
    const v = $("#dq-awake");
    if (!v) return;
    try {
      if (on) {
        v.hidden = false;
        v.muted = true;
        const p = v.play();
        if (p && p.catch) p.catch(() => { $("#dq-awake-warn").hidden = false; /* needs a tap: keep the warning visible */ });
      } else if (!v.paused) {
        v.pause();
      }
      if (!on) v.hidden = true;
    } catch (_) { /* ignore */ }
  }

  function dqKeepAwake() {
    const q = dqQueue;
    const c = q.counts();
    const mode = DownloadQueue.keepAwakeMode({ hasWakeLock: dqHasWakeLock(), wakeLockFailed: dqWakeFailed, active: q.active(),
      paused: q.isPaused(), sending: c.sending });
    $("#dq-awake-warn").hidden = dqHasWakeLock() && !dqWakeFailed;
    dqVideo(mode === "video");
    if (mode === "wakelock" && !dqSentinel && !document.hidden) {
      navigator.wakeLock.request("screen").then((s) => {
        dqSentinel = s;
        s.addEventListener("release", () => { if (dqSentinel === s) dqSentinel = null; });
      }).catch(() => { dqWakeFailed = true; dqKeepAwake(); });
    } else if (mode !== "wakelock" && dqSentinel) {
      const s = dqSentinel;
      dqSentinel = null;
      s.release().catch(() => {});
    }
  }

  function dqStartNative(url, name) { // a real browser download (never fetch + blob: a file can be several GB)
    const a = el("a", { href: url, download: name || "", class: "dq-hidden-link", hidden: true });
    document.body.append(a);
    a.click();
    setTimeout(() => a.remove(), 1000);
  }

  const DQ_POLL_TIMEOUT_MS = 10000;

  async function dqPollOne(i) { // A1c: independent of the other items; a hung request ends after 10 s
    const token = i.token;
    const q = dqQueue;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), DQ_POLL_TIMEOUT_MS);
    try {
      const r = await fetch(`/api/downloads/${encodeURIComponent(token)}`, { credentials: "same-origin", cache: "no-store", signal: ctl.signal });
      if (r.status === 401) { location.reload(); return; }
      const before = i.status;
      q.report(i.id, token, r.ok ? await r.json() : null, Date.now());
      if (before === "sending" && i.status === "done" && i.kind === "zip") loadPlaylist(); // the zip ticked "Đã đăng"
    } catch (_) { /* timeout / network blip: ask again next round */ }
    finally { clearTimeout(timer); q.pollDone(i.id, token); dqRender(); }
  }

  function dqTick() {
    const q = dqQueue;
    for (const { item, token } of q.step(Date.now(), dqToken)) dqStartNative(DownloadQueue.withToken(item.url, token), item.name);
    for (const i of q.pollTargets()) dqPollOne(i);
    dqRender();
    const active = q.active();
    dqKeepAwake();
    clearTimeout(dqTimer);
    dqTimer = active ? setTimeout(dqTick, DQ_POLL_MS) : null;
  }

  function initDownloadQueue() {
    const conc = parseInt(store("autoShort.dlConcurrency") || "2", 10);
    dqQueue = DownloadQueue.createQueue({ concurrency: conc });
    $("#dq-conc").value = String(dqQueue.getConcurrency());
    $("#dq-awake-warn").hidden = dqHasWakeLock();
    $("#dq-conc").addEventListener("change", () => {
      dqQueue.setConcurrency($("#dq-conc").value);
      store("autoShort.dlConcurrency", String(dqQueue.getConcurrency()));
      dqTick();
    });
    $("#dq-unposted").addEventListener("click", () => {
      dqEntries.filter(dqUnposted).forEach((e) => dqSelected.add(e.video_id));
      dqSyncChecks();
    });
    $("#dq-clear").addEventListener("click", () => { dqSelected.clear(); dqSyncChecks(); });
    $("#dq-start").addEventListener("click", () => {
      const kind = DQ_KINDS[$("#dq-kind").value];
      const kindKey = $("#dq-kind").value;
      const specs = dqEntries.filter((e) => dqSelected.has(e.video_id)).map((e) => {
        const url = kind.url(e);
        const label = `tập ${e.episode || e.index} (${kind.label})`;
        return { key: `${e.video_id}:${kindKey}`, kind: kindKey, name: url ? (kind.name(e) || label) : label, url, skipped: url ? "" : kind.missing };
      });
      if (!specs.length) { $("#dq-summary").textContent = "chưa chọn tập"; return; }
      dqQueue.add(specs);
      dqQueue.resume();
      dqTick();
    });
    $("#dq-pause").addEventListener("click", () => { dqQueue.pause(); dqRender(); });
    $("#dq-resume").addEventListener("click", () => { dqQueue.resume(); dqTick(); });
    $("#dq-tidy").addEventListener("click", () => {
      dqQueue.items.splice(0, dqQueue.items.length, ...dqQueue.items.filter((i) => !["done", "skipped"].includes(i.status)));
      dqRender();
    });
    document.addEventListener("visibilitychange", () => { if (!document.hidden && dqQueue.active()) dqKeepAwake(); });
    window.addEventListener("beforeunload", (ev) => { if (dqQueue.active()) { ev.preventDefault(); ev.returnValue = ""; } });
  }

  function dqSyncChecks() {
    document.querySelectorAll("#pl-entries .dq-check").forEach((b) => {
      const li = b.closest("li");
      const idx = Array.from(li.parentNode.children).indexOf(li);
      const e = dqEntries[idx];
      b.checked = !!e && dqSelected.has(e.video_id);
    });
    dqRefreshSummary();
  }

  // --- CP8.28 monitor tab: queue detail, VM CPU, Ollama, GPU workers (refresh every few seconds) ---------------

  const MON_MS = 4000;
  const LANE_NAMES = { prepare: "Chuẩn bị (tải + phiên âm + phân tích)", ai: "AI (chọn đoạn + đặt tên)", render: "Render", codex: "Codex dịch", serial: "Tuần tự" };
  const KIND_NAMES = { pipeline: "xử lý tập", render: "render lại", add: "thêm Short", post: "soạn bài đăng", post_codex: "Codex dịch bài đăng", post_search: "tìm ảnh", enhance: "ghép HD", vertical: "bản dọc cả tập", restore_source: "khôi phục nguồn" };
  const STAGE_NAMES = { ingest: "tải video", transcript: "phiên âm", analysis: "phân tích", preflight: "kiểm Ollama", selection: "chọn đoạn", titling: "đặt tên", render: "render" };
  const WAIT_NAMES = { hd: "đợi HD", gpu: "đợi GPU / Ollama", youtube: "đợi YouTube" };

  function fmtDur(s) {
    if (s === null || s === undefined) return "";
    s = Math.round(s);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    return h ? `${h} giờ ${m} phút` : m ? `${m} phút ${s % 60} giây` : `${s} giây`;
  }
  function fmtClock(iso) { return iso ? new Date(iso).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" }) : ""; }
  function pct(v) { return v === null || v === undefined ? "?" : `${Math.round(v)} %`; }

  function bar(value, cls) {
    const fill = el("span", { class: "mon-fill" });
    const v = `${Math.max(0, Math.min(100, value || 0))}%`;
    if (cls === "core") fill.style.height = v; else fill.style.width = v;
    return el("span", { class: "mon-bar " + (cls || "") }, fill);
  }

  function spark(values, max) {
    const ns = "http://www.w3.org/2000/svg", w = 300, h = 40;
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
    svg.setAttribute("class", "mon-spark");
    svg.setAttribute("preserveAspectRatio", "none");
    const pts = values.map((v, i) => [values.length < 2 ? 0 : (i * w) / (values.length - 1), h - (Math.max(0, Math.min(max, v === null ? 0 : v)) / max) * (h - 2) - 1]);
    if (pts.length > 1) {
      const line = document.createElementNS(ns, "polyline");
      line.setAttribute("points", pts.map((p) => p[0].toFixed(1) + "," + p[1].toFixed(1)).join(" "));
      line.setAttribute("fill", "none");
      line.setAttribute("stroke", "currentColor");
      line.setAttribute("stroke-width", "1.5");
      svg.append(line);
    }
    return svg;
  }

  function jobName(e) {
    const ep = e.episode || {};
    return (ep.label || e.episode_id) + (e.priority ? " ★" : "");
  }
  // video id next to the readable name (only when the name is not the id itself)
  function jobCode(e) {
    const ep = e.episode || {};
    return ep.label && ep.label !== e.episode_id ? el("span", { class: "muted small", title: e.episode_id, text: ` ${e.episode_id}` }) : null;
  }
  function cancelVerticalButton(e) { // CP8.32 V4: only vertical jobs can be cancelled
    if (e.kind !== "vertical") return null;
    const b = el("button", { class: "btn small", type: "button", text: "Hủy", title: "Hủy bản dọc này" });
    b.addEventListener("click", async () => {
      if (!confirm(`Hủy bản dọc ${jobName(e)}?`)) return;
      b.disabled = true;
      try { await api(`/api/episodes/${encodeURIComponent(e.episode_id)}/vertical/cancel`, { method: "POST" }); } catch (err) { alert(err.message); }
    });
    return b;
  }
  function jobStep(e) {
    const st = e.stage ? (STAGE_NAMES[e.stage] || e.stage) : "";
    const pr = e.progress ? ` ${e.progress.done}/${e.progress.total} clip` : "";
    return [KIND_NAMES[e.kind] || e.kind, st && "bước: " + st + pr].filter(Boolean).join(" · ");
  }

  function renderQueue(q) {
    $("#mon-queue-note").textContent = (q.paused ? `ĐANG TẠM NGƯNG (${q.pause_mode === "now" ? "ngay" : "sau bước hiện tại"}). ` : "") +
      (q.gpu && q.gpu.state === "down" ? "Ollama mất kết nối, làn AI đang đợi GPU. " : "") +
      (q.youtube && q.youtube.blocked ? `YouTube chặn tải, thử lại lúc ${fmtClock(q.youtube.next_check)}. ` : "");
    const box = $("#mon-lanes");
    box.replaceChildren(...Object.entries(q.lanes).map(([lane, info]) => {
      const runs = info.running_all || (info.running ? [info.running] : []);
      const head = el("h3", { class: "small", text: `${LANE_NAMES[lane] || lane} — ${runs.length ? `đang chạy ${runs.length}` : "rảnh"}${info.workers > 1 ? `/${info.workers}` : ""}, ${info.pending_total} chờ` });
      const now = runs.length
        ? el("div", {}, ...runs.map((run) => el("div", { class: "mon-run" }, el("strong", { text: jobName(run) }), jobCode(run),
          el("div", { class: "small", text: jobStep(run) }),
          el("div", { class: "muted small", text: `bước này đã chạy ${fmtDur(run.elapsed_seconds)}` + (run.started_at ? ` · cả việc bắt đầu ${fmtClock(run.started_at)}` : "") + ` · id ${run.id}` }),
          cancelVerticalButton(run))))
        : el("div", { class: "muted small", text: "Không có việc đang chạy." });
      const items = info.pending.map((e) => el("li", { class: "small" },
        `${e.position}. ${jobName(e)} `, jobCode(e), el("span", { class: "muted", text: jobStep(e) + (e.waiting ? " · từ làn trước sang" : "") }), " ", cancelVerticalButton(e)));
      const more = info.pending_total > info.pending.length
        ? el("li", { class: "muted small", text: `… còn ${info.pending_total - info.pending.length} việc nữa` }) : null;
      return el("div", { class: "mon-lane" }, head, now, items.length ? el("ol", { class: "mon-list" }, ...items, more) : null);
    }));
    const w = $("#mon-waiting");
    if (!q.waiting.length) { w.replaceChildren(); return; }
    const rows = q.waiting.map((e) => el("li", { class: "small" }, `${jobName(e)} `, jobCode(e),
      el("span", { class: "muted", text: `${WAIT_NAMES[e.reason] || e.reason}` + (e.retry_at ? ` · thử lại lúc ${fmtClock(e.retry_at)}` : "") })));
    w.replaceChildren(el("h3", { class: "small", text: `Đang đợi, không giữ làn (${q.waiting_total})` }), el("ul", { class: "mon-list" }, ...rows));
  }

  function renderCpu(s) {
    const box = $("#mon-cpu");
    const m = s.mem, d = s.disk;
    const parts = [
      el("div", {}, `CPU: ${pct(s.cpu_pct)} của ${s.ncpu || "?"} nhân `, bar(s.cpu_pct), el("span", { class: "muted small", text: ` tải 1/5/15 phút: ${(s.load || []).join(" / ")}` })),
      el("div", {}, `RAM: ${m ? fmtBytes(m.used) + " / " + fmtBytes(m.total) : "?"} (${pct(s.ram_pct)}) `, bar(s.ram_pct)),
      d ? el("div", {}, `Đĩa work/: ${fmtBytes(d.used)} / ${fmtBytes(d.total)}, còn ${fmtBytes(d.free)} `, bar(d.total ? (100 * d.used) / d.total : 0)) : null,
      el("div", { class: "mon-chart" }, el("span", { class: "muted small", text: "CPU ~1 giờ" }), spark(s.history.map((r) => r[1]), 100)),
      el("div", { class: "mon-chart" }, el("span", { class: "muted small", text: "RAM ~1 giờ" }), spark(s.history.map((r) => r[2]), 100)),
    ];
    const cores = el("div", { class: "mon-cores", title: "CPU từng nhân" }, ...(s.cores || []).map((c) => bar(c, "core")));
    const rows = s.top.map((p) => {
      let job = "";
      if (p.lane === "web") job = "trong tiến trình web" + (p.job && p.job.jobs.length ? ": " + p.job.jobs.map((j) => `${j.kind} ${j.episode_id}`).join(", ") : "");
      else if (p.job) job = `${LANE_NAMES[p.lane] || p.lane}: ${p.job.kind} ${p.job.episode_id}`;
      return el("tr", {}, el("td", { text: String(p.cpu_pct) }), el("td", { text: `${p.rss_mb}` }), el("td", { class: "small", text: p.comm }), el("td", { class: "small muted", text: job || p.cmd.slice(0, 60) }));
    });
    const table = el("div", { class: "table-wrap" }, el("table", { class: "storage-table" },
      el("thead", {}, el("tr", {}, el("th", { text: "CPU % (100 = 1 nhân)" }), el("th", { text: "RAM MB" }), el("th", { text: "Tiến trình" }), el("th", { text: "Việc" }))),
      el("tbody", {}, ...rows)));
    box.replaceChildren(...parts, cores, table);
  }

  function renderOllama(o) {
    const box = $("#mon-ollama");
    const lines = [];
    if (!o.connected) lines.push(el("p", { class: "error", text: "Không kết nối được Ollama" + (o.error ? ` (${o.error})` : "") + "." }));
    else if (!o.models.length) lines.push(el("p", { class: "muted", text: "Ollama đang rảnh: chưa nạp model nào." }));
    for (const m of o.models) {
      lines.push(el("div", {}, el("strong", { text: m.name }),
        el("span", { class: "muted small", text: ` — ${m.size_mb !== null ? m.size_mb + " MB" : "?"}, trong VRAM ${m.vram_mb !== null ? m.vram_mb + " MB" : "?"}` + (m.expires_at ? `, hết hạn ${fmtClock(m.expires_at)}` : "") })));
    }
    lines.push(el("div", { class: "small" }, o.job ? `Làn AI đang chạy: ${(o.job.episode.label)} (${KIND_NAMES[o.job.kind] || o.job.kind}${o.job.stage ? ", " + (STAGE_NAMES[o.job.stage] || o.job.stage) : ""}).` : "Làn AI không có việc đang chạy."));
    if (o.gpu && o.gpu.state === "down") lines.push(el("div", { class: "error small", text: "Hàng đợi đang đợi GPU" + (o.gpu.next_check ? ` (kiểm lại lúc ${fmtClock(o.gpu.next_check)})` : "") + "." }));
    box.replaceChildren(...lines);
  }

  function renderGpu(g) {
    const box = $("#mon-gpu");
    if (!g.workers.length) { box.replaceChildren(el("p", { class: "muted", text: "Chưa có máy GPU nào (enhance chưa cấu hình token)." })); return; }
    box.replaceChildren(...g.workers.map((w) => {
      const st = w.gpu_stats;
      const head = el("strong", { text: `${w.label}${w.gpu ? " — " + w.gpu : ""}` });
      const what = w.episode ? `Đang enhance ${w.episode.label}` + (w.progress && w.progress.segments_total ? ` (đoạn ${w.progress.segments_uploaded || 0}/${w.progress.segments_total})` : "")
        : w.connected ? "Rảnh." : "Chưa kết nối từ lúc server khởi động.";
      const stats = st
        ? el("div", { class: "small" }, `GPU ${pct(st.util_pct)} `, bar(st.util_pct), ` VRAM ${st.mem_used_mb !== null ? Math.round(st.mem_used_mb) : "?"} / ${st.mem_total_mb !== null ? Math.round(st.mem_total_mb) : "?"} MB `,
          bar(st.mem_total_mb ? (100 * st.mem_used_mb) / st.mem_total_mb : 0), ` · ${st.temp_c !== null ? Math.round(st.temp_c) + " °C" : ""}${st.power_w !== null ? " · " + Math.round(st.power_w) + " W" : ""}`,
          w.gpu_stats_stale ? el("span", { class: "error", text: ` (số liệu cũ ${fmtDur(w.gpu_stats_age)})` }) : null)
        : el("div", { class: "muted small", text: "chưa có số liệu GPU (cập nhật worker trên máy Windows)" });
      return el("div", { class: "mon-gpu" }, head, el("div", { class: "small", text: what + (w.yield ? " · nhường Ollama" : "") }), stats);
    }));
  }

  function initMonitor() {
    loadEnhance(); // CP8.31 D6
    const feeds = [["/api/monitor/queue?limit=20", renderQueue], ["/api/monitor/system", renderCpu],
      ["/api/monitor/ollama", renderOllama], ["/api/monitor/gpu", renderGpu]];
    async function tick() {
      if (!document.hidden) {
        await Promise.all(feeds.map(async ([url, fn]) => {
          try { fn(await api(url)); } catch (_) { /* keep the last picture of this card */ }
        }));
      }
      setTimeout(tick, MON_MS);
    }
    tick();
  }

  // --- CP8.22 queue bar (every page except login): "Hàng đợi đang tạm ngưng — n việc chờ · Chạy tiếp" -----------

  function initQueueBar() {
    const header = $("header.topbar");
    if (!header) return;
    const bar = el("div", { id: "queue-bar", class: "queue-bar", hidden: true });
    header.after(bar);
    const note = el("a", { class: "queue-note", href: "/monitor", title: "Mở tab Theo dõi" });
    const post = (path, body) => api(path, { method: "POST", headers: { "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined }).then(render, (e) => { note.textContent = e.message; });
    const btn = (text, fn) => { const b = el("button", { class: "btn small", type: "button", text }); b.addEventListener("click", fn); return b; };
    const resume = btn("Chạy tiếp", () => post("/api/queue/resume"));
    const after = btn("Tạm ngưng sau bước hiện tại", () => post("/api/queue/pause", { mode: "after" }));
    const now = btn("Tạm ngưng ngay", () => {
      if (confirm("Tạm ngưng ngay: bước đang chạy bị ngắt và sẽ làm lại từ đầu bước khi Chạy tiếp. Tiếp tục?")) post("/api/queue/pause", { mode: "now" });
    });
    bar.append(note, resume, after, now);
    function render(q) {
      if (!q) return;
      const busy = q.running + q.pending > 0;
      bar.hidden = !(q.paused || busy);
      bar.classList.toggle("paused", q.paused);
      resume.hidden = !q.paused;
      after.hidden = q.paused;
      now.hidden = q.paused && q.running === 0;
      if (q.paused) {
        note.textContent = "Hàng đợi đang tạm ngưng — " + q.pending + " việc chờ" +
          (q.running ? ` (đang đợi ${q.running} bước chạy xong)` : "") + " · ";
      } else {
        note.textContent = `Hàng đợi: ${q.running} đang chạy, ${q.pending} chờ · `;
      }
    }
    async function poll() {
      try { render(await api("/api/queue")); } catch (_) { /* keep the last state */ }
      setTimeout(poll, POLL_MS * 2);
    }
    poll();
  }
  document.addEventListener("DOMContentLoaded", initQueueBar);

  return { initIndex, initEpisode, initStorage, initPlaylist, initPosts, initImages, initMonitor, el, api, copyText, musicBlock };
})();

window.AutoShort = AutoShort;
