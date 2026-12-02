(function () {
  "use strict";

  var RESOLVE_ENDPOINT = "/api/resolve";

  var form = document.getElementById("download-form");
  var input = document.getElementById("reel-url");
  var btn = document.getElementById("download-btn");
  var errorBox = document.getElementById("paste-error");
  var resultSection = document.getElementById("result");
  var preview = document.getElementById("preview");
  var titleEl = document.getElementById("result-title");
  var metaEl = document.getElementById("result-meta");
  var dlLink = document.getElementById("dl-link");
  var qualityWrap = document.getElementById("quality-selects");
  var videoTab = document.getElementById("tab-video");
  var audioTab = document.getElementById("tab-audio");
  var ckTab = "video"; // which tab is active: 'video' | 'audio'
  var dlStatus = document.getElementById("dl-status");
  var dlLabel = document.getElementById("dl-status-label");
  var dlFill = document.getElementById("dl-fill");
  var dlPct = document.getElementById("dl-pct");
  var dlCancel = document.getElementById("dl-cancel");
  var dlAbort = null;
  var videoQuality = document.getElementById("video-quality");
  var audioQuality = document.getElementById("audio-quality");
  var clearBtn = document.getElementById("clear-result");
  var sampleBtn = document.getElementById("sample-link");
  var toast = document.getElementById("toast");
  var yearEl = document.getElementById("year");
  var currentDownloadUrl = "";

  var SAMPLE_URL = "https://www.instagram.com/instagram/reel/DgLBIFYxY4O/";

  // Processing indicator elements.
  var proc = document.getElementById("processing");
  var procFill = document.getElementById("procFill");
  var procSteps = Array.prototype.slice.call(document.querySelectorAll("#processing .ps"));
  var procStatus = document.getElementById("procStatus");

  var PROC_STATUSES = [
    "Checking the link…",
    "Fetching media…",
    "Resolving source…",
    "Preparing download…",
  ];

  /**
   * Lightweight step-by-step progress indicator. The server resolves in a
   * single request, so we animate a believable timeline (steps advance on a
   * timer) and snap to 100% the moment the result lands — keeping the UI
   * alive without pretending to show real backend progress.
   */
  var progress = {
    timer: null,
    start: function () {
      if (!proc) return;
      proc.hidden = false;
      procFill.style.width = "0%";
      if (procStatus) procStatus.textContent = PROC_STATUSES[0];
      procSteps.forEach(function (el, i) {
        el.classList.remove("active", "done");
        if (i === 0) el.classList.add("active");
      });
      // Scroll to the processing section the instant processing begins, so the
      // user sees it. Respect prefers-reduced-motion (jump vs smooth).
      var reduceMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      requestAnimationFrame(function () {
        proc.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "center" });
      });
      var t0 = Date.now();
      var stepDur = 2400; // ms per step toward completion
      this.timer = setInterval(function () {
        var elapsed = Date.now() - t0;
        var pct = Math.min(92, 100 * (elapsed / (stepDur * 4)));
        procFill.style.width = pct + "%";
        var step = Math.min(3, Math.floor(elapsed / stepDur));
        if (procStatus) procStatus.textContent = PROC_STATUSES[step];
        procSteps.forEach(function (el, i) {
          if (i < step) el.classList.add("done");
          else el.classList.remove("done");
          el.classList.toggle("active", i === step);
        });
      }, 250);
    },
    finish: function () {
      if (!proc) return;
      clearInterval(this.timer);
      this.timer = null;
      procFill.style.width = "100%";
      if (procStatus) procStatus.textContent = "Ready";
      procSteps.forEach(function (el) {
        el.classList.add("done");
        el.classList.remove("active");
      });
      setTimeout(function () { proc.hidden = true; }, 600);
    },
    stop: function () {
      if (!proc) return;
      clearInterval(this.timer);
      this.timer = null;
      proc.hidden = true;
      procFill.style.width = "0%";
      if (procStatus) procStatus.textContent = PROC_STATUSES[0];
      procSteps.forEach(function (el) { el.classList.remove("active", "done"); });
    },
  };

  function prepareUrl(raw) {
    var s = String(raw || "").trim();
    if (!s) return null;
    // Strip decorations that sometimes wrap a copied link.
    s = s.replace(/^["'(<]+|["')>]+$/g, "");
    if (!/^https?:\/\//i.test(s)) s = "https://" + s;
    return s;
  }

  function looksLikeSupported(url) {
    try {
      var h = new URL(url).hostname.toLowerCase();
      return (
        /(?:^|\.)instagram\.com$/.test(h) ||
        /(?:^|\.)facebook\.com$/.test(h) ||
        /(?:^|\.)fb\.watch$/.test(h) ||
        /(?:^|\.)youtube\.com$/.test(h) ||
        /(?:^|\.)youtu\.be$/.test(h)
      );
    } catch (e) {
      return /(?:^|\.)(?:instagram|facebook|youtube)\.com\//i.test(url);
    }
  }

  yearEl.textContent = new Date().getFullYear();

  function setLoading(on) {
    btn.classList.toggle("loading", on);
    btn.disabled = on;
    input.disabled = on;
    if (on) progress.start();
  }

  // Additive, actionable hint shown UNDER the server's main error message. It
  // deliberately complements (never repeats) the message, so users don't see
  // the same sentence twice.
  function detailHint(detail) {
    switch (detail) {
      case "BOT":
        return "Tip: this is triggered by the network IP, not your link. Waiting a few minutes often clears it; for a durable fix set YouTube cookies or a PO token on the server (server/.env.example).";
      case "AGE":
        return "Tip: configure sign-in cookies on the server (YOUTUBE_COOKIES) to access age-restricted videos.";
      case "REGION":
        return "Tip: use a network/VPN located where the video is available.";
      case "PRIVATE":
        return "Tip: private posts can't be downloaded; ask the owner to share it publicly.";
      case "UNAVAILABLE":
      case "REMOVED":
        return "Tip: double-check the link and that the page is still up.";
      case "RATE_LIMIT":
        return "Tip: the platform rate-limited us; wait ~1 minute before retrying.";
      case "AUTH":
      case "LOGIN_REQUIRED":
        return "Tip: this needs a public link, or the platform is rate-limiting shared IPs.";
      case "BLOCKED":
        return "Tip: the site blocked the request — usually temporary; retry in a bit.";
      case "NETWORK":
        return "Tip: a network/timeout occurred; retry, or check the server's connectivity.";
      case "INVALID":
        return "Tip: paste the full share link (starts with http).";
      default:
        return "";
    }
  }

  function showError(msg, detail) {
    errorBox.innerHTML = "";
    errorBox.appendChild(document.createTextNode(msg));
    if (detail) {
      var hint = document.createElement("div");
      hint.className = "error-detail";
      hint.textContent = detailHint(detail);
      if (hint.textContent) errorBox.appendChild(hint);
    }
    errorBox.hidden = false;
  }

  function clearError() {
    errorBox.hidden = true;
    errorBox.textContent = "";
  }

  function showToast(msg) {
    toast.textContent = msg;
    toast.classList.add("show");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(function () {
      toast.classList.remove("show");
    }, 2600);
  }

  function fmtSize(bytes) {
    if (!bytes || bytes <= 0) return "Size unknown";
    var units = ["B", "KB", "MB", "GB"];
    var i = 0;
    var n = bytes;
    while (n >= 1024 && i < units.length - 1) {
      n /= 1024;
      i++;
    }
    return n.toFixed(i === 0 ? 0 : 1) + " " + units[i];
  }

  function resetPreview() {
    // There is deliberately no "unavailable" fallback message: when a format
    // can't preview inline we simply render the empty player (no text/box).
    if (preview) {
      preview.hidden = false;
      preview.removeAttribute("src");
      preview.load();
    }
  }

  function setResult(data) {
    currentDownloadUrl = data.downloadUrl || "";
    var platform = (data.platform || "").toLowerCase();
    var typeLabel = platform === "youtube" ? "YouTube" : platform === "facebook" ? "Facebook" : "Instagram";

    titleEl.textContent = data.title || typeLabel + " media";

    var ftEl = document.querySelector(".result-filetype");
    if (ftEl) ftEl.textContent = typeLabel + " · Video";

    var size = fmtSize(data.sizeBytes);
    metaEl.textContent = ["MP4", size, "Inline preview"].filter(Boolean).join(" · ");

    dlLink.href = currentDownloadUrl;
    resetPreview();
    // Show a thumbnail poster where one is available (YouTube often provides one).
    preview.poster = data.thumbnail || "";
    preview.src = currentDownloadUrl;

    setupQualitySelects(data);

    resultSection.hidden = false;
    resultSection.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  /** Build a radio list of options into a panel container. */
  function buildOptionList(container, items, groupName) {
    container.innerHTML = "";
    items.forEach(function (it, i) {
      var lab = document.createElement("label");
      lab.className = "qp-opt";
      var inp = document.createElement("input");
      inp.type = "radio";
      inp.name = groupName;
      inp.value = String(i);
      if (it.preselect) inp.checked = true;
      var span = document.createElement("span");
      span.className = "qp-label";
      span.textContent = it.title;
      lab.appendChild(inp);
      lab.appendChild(span);
      if (it.badge) {
        var b = document.createElement("small");
        b.className = "qp-badge";
        b.textContent = it.badge;
        lab.appendChild(b);
      }
      container.appendChild(lab);
    });
  }

  /**
   * Audio options: dedupe by bitrate (one entry per rate, preferring the more
   * compatible m4a container), sorted highest → lowest.
   */
  function dedupeAudio(list) {
    var byAbr = {};
    list.forEach(function (a) {
      if (a.abr == null) return;
      var cur = byAbr[a.abr];
      if (!cur || (a.ext === "m4a" && cur.ext !== "m4a")) byAbr[a.abr] = a;
    });
    return Object.keys(byAbr)
      .map(function (k) { return byAbr[k]; })
      .sort(function (x, y) { return (y.abr || 0) - (x.abr || 0); });
  }

  function setupQualitySelects(data) {
    var videos = data.formats && data.formats.video ? data.formats.video : [];
    var audios = data.formats && data.formats.audio ? data.formats.audio : [];
    var isYt = (data.platform || "").toLowerCase() === "youtube";

    // Video options: server already returns highest → lowest. Best is pre-selected.
    var videoOpts = videos.map(function (v, i) {
      return {
        title: v.label,
        badge: null, // merge is automatic — the saved file always has audio
        id: v.id,
        url: v.url,
        hasAudio: v.hasAudio,
        preselect: i === 0,
      };
    });
    window.__ckVideos = videoOpts;

    // Audio options: deduplicated, highest first, best pre-selected.
    var audioOpts = dedupeAudio(audios).map(function (a, i) {
      return {
        title: a.label,
        badge: a.ext,
        id: a.id,
        url: a.url,
        abr: a.abr,
        preselect: i === 0,
      };
    });
    window.__ckAudios = audioOpts;
    window.__ckPlatform = data.platform;
    window.__ckWatch = data.watch || "";

    buildOptionList(videoQuality, videoOpts, "ck-vq");
    buildOptionList(audioQuality, audioOpts, "ck-aq");

    // Tabs only matter for YouTube (separate video/audio tracks).
    var showTabs = isYt && (videoOpts.length > 1 || audioOpts.length > 0);
    qualityWrap.hidden = !showTabs;
    if (!showTabs) return;

    // One change listener per pane (reassigned each resolve → never stacks).
    videoQuality.onchange = applyQualitySelections;
    audioQuality.onchange = applyQualitySelections;
    setTab(ckTab); // re-apply the active tab after rebuilding
  }

  function setTab(tab) {
    ckTab = tab;
    var videoOn = tab === "video";
    if (videoTab) {
      videoTab.classList.toggle("is-active", videoOn);
      videoTab.setAttribute("aria-selected", videoOn ? "true" : "false");
    }
    if (audioTab) {
      audioTab.classList.toggle("is-active", !videoOn);
      audioTab.setAttribute("aria-selected", videoOn ? "false" : "true");
    }
    if (videoQuality) videoQuality.hidden = !videoOn;
    if (audioQuality) audioQuality.hidden = videoOn;
    applyQualitySelections();
  }

  function checkedIndex(container) {
    var checked = container.querySelectorAll("input:checked");
    return checked.length ? (parseInt(checked[0].value, 10) || 0) : 0;
  }

  function selectedVideo() {
    return (window.__ckVideos || [])[checkedIndex(videoQuality)] || null;
  }

  function selectedAudio() {
    var list = window.__ckAudios || [];
    return list[checkedIndex(audioQuality)] || null;
  }

  function applyQualitySelections() {
    var isYt = window.__ckPlatform === "youtube";
    var watch = window.__ckWatch || "";
    var url, filename, label;

    if (ckTab === "audio") {
      // Audio tab → download just the selected track as an MP3.
      var aSel = selectedAudio();
      if (!aSel) return;
      url = isYt
        ? "/api/download-audio-yt?url=" +
          encodeURIComponent(watch) +
          "&fmt=" +
          encodeURIComponent(aSel.id) +
          "&abr=" +
          (aSel.abr || 192)
        : "/api/download-audio?url=" +
          encodeURIComponent(aSel.url) +
          "&abr=" +
          (aSel.abr || 192) +
          "&ref=" +
          encodeURIComponent(window.__ckPlatform || "");
      filename = "clipkosh.mp3";
      label = "Save MP3";
    } else {
      // Video tab → merged video+audio file (merge happens automatically).
      var v = selectedVideo();
      if (!v) return;
      if (isYt) {
        url =
          "/api/download-yt?url=" +
          encodeURIComponent(watch) +
          "&fmt=" +
          encodeURIComponent(v.id);
        if (!v.hasAudio) {
          var a0 = selectedAudio();
          if (a0) url += "&aud=" + encodeURIComponent(a0.id);
        }
      } else {
        url =
          "/api/download?url=" +
          encodeURIComponent(v.url) +
          "&ref=" +
          encodeURIComponent(window.__ckPlatform || "");
        if (!v.hasAudio) {
          var a1 = selectedAudio();
          var aUrl = a1 ? a1.url : "";
          if (aUrl) url += "&merge=1&audioUrl=" + encodeURIComponent(aUrl);
        }
      }
      filename = "clipkosh.mp4";
      label = "Save video";
      preview.src = url; // preview only makes sense for the video
    }

    dlLink.href = url;
    var lbl = dlLink.querySelector(".btn-label");
    if (lbl) lbl.textContent = label;
    currentDownloadUrl = url;
    dlLink.dataset.ck = ckTab; // used by the click handler for the filename
  }

  function clearResult() {
    resultSection.hidden = true;
    currentDownloadUrl = "";
    dlLink.removeAttribute("href");
    if (dlAbort) { dlAbort.abort(); dlAbort = null; }
    if (dlStatus) dlStatus.hidden = true;
    qualityWrap.hidden = true;
    videoQuality.innerHTML = "";
    audioQuality.innerHTML = "";
    window.__ckVideos = null;
    window.__ckAudios = null;
    resetPreview();
  }

  function resolveReel(url) {
    setLoading(true);
    clearError();
    clearResult();

    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, 120000);

    fetch(RESOLVE_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: url }),
      signal: controller.signal,
    })
      .then(function (r) {
        return r.text().then(function (text) {
          var data = null;
          try {
            data = JSON.parse(text);
          } catch (e) {
            data = null;
          }
          return { ok: r.ok, status: r.status, data: data || {} };
        });
      })
      .then(function (res) {
        clearTimeout(timer);
        if (res.ok && res.data && res.data.downloadUrl) {
          progress.finish();
          setResult(res.data);
          showToast("Media ready");
          return;
        }
        progress.stop();
        if (res.data && res.data.error) {
          showError(res.data.error, res.data.detail);
          return;
        }
        // A 404/401/405 with a non-JSON body almost always means the page is
        // being served as static files only — the backend routes don't exist.
        if (res.status === 404 || res.status === 401 || res.status === 405) {
          showError(
            "This page is being served as static files only, so the backend isn't reachable. " +
              "Start the server (cd server && npm start) and open http://localhost:3000."
          );
        } else {
          showError("Server could not resolve the reel. Please try again.");
        }
      })
      .catch(function (err) {
        clearTimeout(timer);
        progress.stop();
        if (err && err.name === "AbortError") {
          showError("Request timed out. The server may be busy — try again in a moment.");
        } else {
          console.error("[ClipKosh] resolve request failed:", err);
          showError(
            "Couldn't reach the server (network error). Make sure it's running (npm start on port 3000)."
          );
        }
      })
      .finally(function () {
        setLoading(false);
      });
  }

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    var url = prepareUrl(input.value);
    if (!url) return showError("Please paste a link first.");

    if (!looksLikeSupported(url)) {
      return showError(
        "That doesn't look like an Instagram, Facebook, or YouTube link. Copy a share link and paste it here."
      );
    }

    resolveReel(url);
  });

  clearBtn.addEventListener("click", function () {
    clearResult();
    clearError();
    input.value = ""; // "New Search" must clear the box for a fresh URL
    input.focus();
  });

  // ---- Download with visible progress (bottom status bar) ----
  // "Save video" streams the merged video+audio file; "Save MP3" streams just
  // the selected audio. Both show a fixed-bottom progress bar with a real
  // percentage when the server reports a content-length, or an indeterminate
  // animated bar otherwise.
  function setDlMode(mode) {
    // mode: "prep" (indeterminate animation) | "progress" (determinate %)
    if (!dlFill) return;
    if (mode === "prep") {
      dlFill.classList.add("indet");
      dlFill.style.width = "";
      if (dlPct) dlPct.textContent = "";
    } else {
      dlFill.classList.remove("indet");
      dlFill.style.width = "0%";
      if (dlPct) dlPct.textContent = "0%";
    }
  }

  function showDl(label, prep) {
    if (dlLabel) dlLabel.textContent = label || "Downloading…";
    if (dlStatus) dlStatus.hidden = false;
    setDlMode(prep ? "prep" : "progress");
  }
  function hideDl() {
    if (dlStatus) dlStatus.hidden = true;
    if (dlAbort) { dlAbort.abort(); dlAbort = null; }
  }

  /**
   * Downloads a file and shows progress.
   *
   * Important: the YouTube endpoints (/api/download-yt, /api/download-audio-yt)
   * prepare the whole file server-side (yt-dlp download + ffmpeg merge/transcode)
   * before responding. During that prep the fetch is still pending, so we show
   * an indeterminate animated bar ("Preparing…"). Once the server starts
   * streaming (fetch resolves) and reports a Content-Length, we switch to a
   * real 1–100% determinate bar.
   */
  async function saveWithProgress(url, filename, label) {
    dlAbort = new AbortController();
    showDl(label, true); // start in indeterminate "preparing" phase
    try {
      var res = await fetch(url, { signal: dlAbort.signal });
      if (!res.ok) throw new Error("HTTP " + res.status);
      var total = parseInt(res.headers.get("content-length") || "0", 10);
      var reader = res.body.getReader();
      var chunks = [];
      var received = 0;
      if (total) {
        setDlMode("progress"); // we know the size → show real %
      }
      for (;;) {
        var step = await reader.read();
        if (step.done) break;
        chunks.push(step.value);
        received += step.value.length;
        if (total) {
          var pct = Math.min(100, Math.round((received / total) * 100));
          if (dlFill) dlFill.style.width = pct + "%";
          if (dlPct) dlPct.textContent = pct + "%";
        }
      }
      var blob = new Blob(chunks, { type: res.headers.get("content-type") || "video/mp4" });
      var objUrl = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = objUrl;
      a.download = filename || "clipkosh.mp4";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(objUrl); }, 4000);
    } catch (e) {
      // Aborted or failed — close quietly; no error leak.
    } finally {
      hideDl();
    }
  }

  dlLink.addEventListener("click", function (e) {
    e.preventDefault();
    var url = dlLink.href;
    if (!url || url === "#") return;
    var isAudio = dlLink.dataset && dlLink.dataset.ck === "audio";
    saveWithProgress(
      url,
      isAudio ? "clipkosh.mp3" : "clipkosh.mp4",
      isAudio ? "Downloading MP3…" : "Downloading video…"
    );
  });
  if (dlCancel) dlCancel.addEventListener("click", hideDl);

  // Video/Audio tabs — only one is active at a time.
  if (videoTab) videoTab.addEventListener("click", function () { setTab("video"); });
  if (audioTab) audioTab.addEventListener("click", function () { setTab("audio"); });

  sampleBtn.addEventListener("click", function () {
    input.value = SAMPLE_URL;
    clearError();
    input.focus();
  });

  input.addEventListener("input", clearError);

  // Auto-start processing the moment a link is pasted (no need to press the
  // Download button). We wait one tick so the pasted value is actually in the
  // field first, and we debounce so pasting twice doesn't fire double requests.
  var pasteTimer = null;
  input.addEventListener("paste", function () {
    clearTimeout(pasteTimer);
    pasteTimer = setTimeout(function () {
      var url = prepareUrl(input.value);
      if (!url) return;
      if (!looksLikeSupported(url)) {
        clearError();
        return showError(
          "That doesn't look like an Instagram, Facebook, or YouTube link. Copy a share link and paste it here."
        );
      }
      resolveReel(url);
    }, 80);
  });

  // Show whether the API (Express backend) is actually reachable. If it shows
  // "API offline", the current URL is serving static files only, so the
  // backend isn't running there.
  // FAQ: only one item open at a time. Native <details> emits a "toggle" event
  // for every open/close triggered by mouse, keyboard (Enter/Space) or touch,
  // so we enforce single-open from a single delegated place — no per-element
  // listeners, and works even if a future detail is added dynamically.
  var faqItems = Array.prototype.slice.call(document.querySelectorAll(".faq-item"));
  faqItems.forEach(function (item) {
    item.addEventListener("toggle", function () {
      if (!item.open) return;
      faqItems.forEach(function (other) {
        if (other !== item && other.open) other.open = false;
      });
    });
  });

  var apiStatus = document.getElementById("api-status");
  function checkApi() {
    apiStatus.textContent = "API…";
    fetch("/api/health", { signal: AbortSignal.timeout(6000) })
      .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error("http " + r.status)); })
      .then(function () { apiStatus.textContent = "API online"; apiStatus.classList.add("ok"); })
      .catch(function () { apiStatus.textContent = "API offline"; apiStatus.classList.add("bad"); });
  }
  checkApi();
})();
