/*
 * Lightskov WebGL shell (shared by Lightskov games; no game-specific code in here).
 * index.html calls Lightskov.boot({ loaderUrl, unity: <createUnityInstance config> }).
 *
 * - Full-window canvas; no Unity footer, logo or fullscreen button.
 * - Loading screen with a progress bar fed by createUnityInstance's progress callback.
 * - Friendly error panel for "no WebGL 2" and load failures (technical detail shown underneath).
 * - No page scroll, no browser context menu over the game, keyboard focus kept on the canvas.
 * - Never touches location, and history only for the way back (keepPage): the game reads the URL query string (?server=&join=) itself.
 * - Render resolution cap (2026-12-17): the backbuffer is at most MAX_PIXELS (CSS size x devicePixelRatio, lowered to fit);
 *   a 5K Retina window otherwise renders ~13 MP every frame. Knob: ?maxpx=<pixels> (0 = native, no cap).
 * - Lightskov.setPixelBudget(n) (2026-12-22): the game may ask for another budget on a touch screen (0 = the default); ?maxpx= wins.
 * - Touch screens (2026-12-18): a lower pixel budget (phones' GPUs), no page scroll / pinch / double-tap zoom, the audio context
 *   resumed on the first touch, and fullscreen on the first tap where the browser allows it (Android; not iPhone Safari). ?fs=0: no
 *   fullscreen.
 * - Lightskov.safeInsets() (2026-12-24): the canvas fills the screen behind a notch; the game asks here how far its buttons and texts keep
 *   from each side. ?safe=<left>,<top>,<right>,<bottom> (CSS px): a pretend notch on a desktop.
 * - The newest version on every load (2026-12-28): newest() below. ?stale=1: keep this page, however old.
 */
(function () {
  "use strict";

  var el = function (id) { return document.getElementById(id); };
  var booted = false;
  var started = false; // createUnityInstance resolved

  // ---- render resolution cap ----
  var MAX_PIXELS = 2560 * 1440; // default backbuffer budget (~3.7 MP)
  var TOUCH_MAX_PIXELS = 1600 * 900; // phones / tablets (coarse pointer): ~1.4 MP; a pixel-art game loses nothing visible
  var coarse = !!(window.matchMedia && window.matchMedia("(pointer: coarse)").matches) || ("ontouchstart" in window && navigator.maxTouchPoints > 0 && !(window.matchMedia && window.matchMedia("(pointer: fine)").matches));
  var MIN_DPR = 0.5;            // never below half a CSS pixel per pixel
  var unityModule = null;       // the instance's Module once started (Unity reads Module.devicePixelRatio every frame)

  var askedPixels = 0;          // the game's own budget for a touch screen (0: the default)

  function maxPixels(plain) {
    var m = /[?&]maxpx=(\d+)/.exec(location.search);
    return m ? parseInt(m[1], 10) : coarse && askedPixels > 0 && !plain ? askedPixels : coarse ? TOUCH_MAX_PIXELS : MAX_PIXELS;
  }

  /** devicePixelRatio to render at: the screen's, lowered so css width x height x dpr^2 stays within the budget. */
  function cappedDpr(canvas, scale, plain) {
    var native = window.devicePixelRatio || 1, budget = maxPixels(plain);
    var r = canvas.getBoundingClientRect();
    var css = Math.max(1, (r.width || window.innerWidth) * (r.height || window.innerHeight));
    var nativePx = css * native * native; // ?maxpx=0: native, but the game's render guard may still scale it down
    budget = (budget > 0 ? Math.min(budget, nativePx) : nativePx) * (scale === undefined ? budgetScale : scale);
    return Math.max(MIN_DPR, Math.min(native, Math.sqrt(budget / css)));
  }
  // 2026-12-17 (round 40c2): the game lowers this (0.05..1, a share of the pixels rendered without it) while frames are slow for
  // rendering, and raises it again when there is room (WormgameFrame.jslib WGFrame_SetRenderScale)
  var budgetScale = 1;

  function watchResolution(canvas, config) {
    var apply = function () {
      var dpr = cappedDpr(canvas);
      config.devicePixelRatio = dpr;
      if (unityModule) unityModule.devicePixelRatio = dpr;
    };
    apply();
    window.addEventListener("resize", apply);
    document.addEventListener("fullscreenchange", apply);
    // a window dragged to another display changes devicePixelRatio without a resize
    var watchDpr = function () {
      if (!window.matchMedia) return;
      var mq = window.matchMedia("(resolution: " + (window.devicePixelRatio || 1) + "dppx)");
      var once = function () { apply(); watchDpr(); };
      if (mq.addEventListener) mq.addEventListener("change", once, { once: true });
    };
    watchDpr();
    // returns the share of the unguarded pixels rendered now (the smallest dpr can stop it above k)
    window.Lightskov.setBudgetScale = function (k) {
      k = Math.max(0.05, Math.min(1, +k || 1));
      if (k !== budgetScale) { budgetScale = k; apply(); }
      var full = cappedDpr(canvas, 1), now = cappedDpr(canvas);
      return Math.min(1, (now * now) / (full * full));
    };
    // returns the size of a CSS pixel now against the default budget's (1: no change, as on a desktop screen)
    window.Lightskov.setPixelBudget = function (n) {
      n = Math.max(0, +n || 0);
      if (n !== askedPixels) { askedPixels = n; apply(); }
      return cappedDpr(canvas, 1) / cappedDpr(canvas, 1, true);
    };
    window.Lightskov.renderScale = function () { return { dpr: cappedDpr(canvas), native: window.devicePixelRatio || 1, w: canvas.width, h: canvas.height }; };
  }

  // ---- safe area (notch, rounded corners, home bar) ----
  // The browser changes the CSS env() insets on rotation and on entering or leaving full screen, sometimes after the resize event, so
  // two boxes sized by them are watched (.ls-inset in lightskov.css). The canvas fills the page, so they are its insets too.
  function watchInsets(canvas) {
    var px = [0, 0, 0, 0], share = [0, 0, 0, 0], out = { share: share, px: px, full: false };
    var m = /[?&]safe=([\d.]+),([\d.]+),([\d.]+),([\d.]+)/.exec(location.search);
    var box = function (id) { var d = document.createElement("div"); d.className = "ls-inset"; d.id = id; document.body.appendChild(d); return d; };
    var lt = box("ls-inset-lt"), rb = box("ls-inset-rb");
    var mode = function (q) { return !!(window.matchMedia && window.matchMedia("(display-mode: " + q + ")").matches); };
    var read = function () {
      px[0] = m ? +m[1] : lt.offsetWidth; px[1] = m ? +m[2] : lt.offsetHeight; px[2] = m ? +m[3] : rb.offsetWidth; px[3] = m ? +m[4] : rb.offsetHeight;
      out.full = !!(m || document.fullscreenElement || document.webkitFullscreenElement || navigator.standalone || mode("standalone") || mode("fullscreen"));
    };
    var soon = function () { read(); setTimeout(read, 500); };
    read();
    if (window.ResizeObserver) { var ro = new ResizeObserver(read); ro.observe(lt); ro.observe(rb); }
    ["resize", "orientationchange", "pageshow"].forEach(function (e) { window.addEventListener(e, soon); });
    ["fullscreenchange", "webkitfullscreenchange"].forEach(function (e) { document.addEventListener(e, soon); });
    // { share: left, top, right, bottom as shares of the canvas, px: the same in CSS px, full: the page has the whole screen }; the same object every time
    window.Lightskov.safeInsets = function () {
      var w = canvas.clientWidth || 1, h = canvas.clientHeight || 1;
      share[0] = px[0] / w; share[1] = px[1] / h; share[2] = px[2] / w; share[3] = px[3] / h;
      return out;
    };
  }

  function setProgress(p) {
    p = Math.max(0, Math.min(1, p || 0));
    el("ls-bar-fill").style.width = (100 * p).toFixed(1) + "%";
    // Unity reports ~0.9 once the downloads are done; the rest is wasm compile + engine start.
    el("ls-status").textContent = p < 0.9 ? "Loading… " + Math.floor(p * 100 / 0.9) + "%" : "Starting…";
  }

  function showError(title, text, detail) {
    el("ls-loader").hidden = true;
    el("ls-error-title").textContent = title;
    el("ls-error-text").textContent = text;
    var pre = el("ls-error-detail");
    if (detail) { pre.textContent = String(detail); pre.hidden = false; }
    el("ls-error").hidden = false;
  }

  function toast(msg, type) {
    var box = el("ls-toasts");
    var div = document.createElement("div");
    div.className = "ls-toast" + (type ? " ls-" + type : "");
    div.textContent = msg; // Unity's messages are plain text; never inject them as HTML
    box.appendChild(div);
    setTimeout(function () { if (div.parentNode) box.removeChild(div); }, 6000);
  }

  // Unity calls this for warnings and errors. During boot an error means the game can't start: show the panel.
  // After start-up errors are often non-fatal (a stray JS / jslib exception), so never cover a running match: toast.
  function unityBanner(msg, type) {
    if (type === "error" && !started) showError("Couldn't start the game", "The game failed to start. Reloading usually fixes it.", msg);
    else toast(msg, type);
  }

  function hasWebGL2() {
    try { return !!document.createElement("canvas").getContext("webgl2"); } catch (e) { return false; }
  }

  function keepFocus(canvas) {
    var focus = function () { if (document.activeElement !== canvas) canvas.focus({ preventScroll: true }); };
    canvas.addEventListener("pointerdown", focus);
    window.addEventListener("focus", focus);
    // Space / arrow keys can't scroll the page (body is overflow:hidden), and Unity's WebGLInput.captureAllKeyboardInput
    // passes the game's keys on to the browser too. The ones it would act on (F1 help, F3 find, F6 address bar, F7, F10; / and ' quick find)
    // are stopped, since a player can put an action on any of them. / and ' at keypress, after Unity's text fields have had it.
    window.addEventListener("keydown", function (e) {
      if (document.activeElement === canvas && !e.ctrlKey && !e.metaKey && !e.altKey && /^F([1-4]|[678]|10)$/.test(e.key)) e.preventDefault();
    });
    window.addEventListener("keypress", function (e) { if (document.activeElement === canvas && (e.key === "/" || e.key === "'")) e.preventDefault(); });
    focus();
  }

  // Batch 55 (Geoff: "I hit the back button on my mouse and it closed the game"): the mouse's back and forward buttons do nothing here, the
  // game still hears them. Any other way back (a swipe, the browser's or a phone's button) asks first: once more within 4 s leaves.
  function keepPage() {
    ["pointerdown", "pointerup", "mousedown", "mouseup", "auxclick"].forEach(function (t) {
      window.addEventListener(t, function (e) { if (e.button === 3 || e.button === 4) e.preventDefault(); }, { capture: true, passive: false });
    });
    var held = !!(history.state && history.state.ls); // (the entry outlives a reload)
    var hold = function () { if (held || !started) return; try { history.pushState({ ls: 1 }, "", location.href); held = true; } catch (e) {} };
    ["pointerup", "keydown"].forEach(function (t) { window.addEventListener(t, hold, true); }); // (a browser skips an entry made without a touch or a key)
    window.addEventListener("popstate", function () {
      if (!held) return;
      held = false; // the next one leaves
      var until = Date.now() + 4000; toast("Go back once more to leave the game");
      var again = function (e) { if (Date.now() < until) return; window.removeEventListener("pointerup", again, true); window.removeEventListener("keydown", again, true); hold(); };
      window.removeEventListener("pointerup", hold, true); window.removeEventListener("keydown", hold, true);
      window.addEventListener("pointerup", again, true); window.addEventListener("keydown", again, true);
    });
  }

  // Touch screens: the page never scrolls, pinches or double-tap zooms (the canvas has touch-action: none; this covers the rest of
  // the page and iOS Safari), the first touch resumes Unity's audio context, and the first tap goes fullscreen where allowed.
  function touchSetup(canvas) {
    document.addEventListener("touchmove", function (e) {
      if (!(e.target.closest && e.target.closest("#ls-error"))) e.preventDefault();
    }, { passive: false });
    document.addEventListener("dblclick", function (e) { e.preventDefault(); }, { passive: false });
    var wantFs = !/[?&]fs=0/.test(location.search), triedFs = false;
    var onTouchEnd = function () {
      try {
        var M = unityModule, ctx = M && M.WEBAudio && M.WEBAudio.audioContext;
        if (ctx && ctx.state === "suspended" && ctx.resume) ctx.resume();
      } catch (e) {}
      if (wantFs && !triedFs && coarse && started) {
        triedFs = true;
        var root = document.documentElement, req = root.requestFullscreen || root.webkitRequestFullscreen;
        if (req && !document.fullscreenElement && !document.webkitFullscreenElement) {
          try { var p = req.call(root, { navigationUI: "hide" }); if (p && p.catch) p.catch(function () {}); } catch (e) {}
        }
      }
    };
    document.addEventListener("touchend", onTouchEnd, { passive: true });
  }

  // 2026-12-28 (Geoff: "when someone refreshes in the browser, we should force them to load if there's a new version, the new version"):
  // while the game loads, the page asks the site for itself past every cache. Other build files in there than ours: this page is an old
  // copy, so the browser's copy is replaced and the page loads again, once per new version. Offline, or no answer before the game runs: play on.
  function newest(opts) {
    if (!window.fetch || !window.URL || /[?&]stale=1/.test(location.search)) return;
    var ours = [opts.loaderUrl, opts.unity && opts.unity.dataUrl, opts.unity && opts.unity.frameworkUrl, opts.unity && opts.unity.codeUrl].filter(Boolean);
    fetch(location.pathname, { cache: "no-store" }).then(function (r) { return r.ok ? r.text() : ""; }).then(function (page) {
      if (started || page.indexOf("Lightskov.boot(") < 0 || ours.every(function (u) { return page.indexOf(u.split("/").pop()) >= 0; })) return;
      var theirs = (page.match(/(loader|data|framework|code)Url:[^,]*/g) || []).join();
      try { if (sessionStorage.getItem("ls-newest") === theirs) return; } catch (e) { return; } // no memory of having tried: never go round in circles
      el("ls-status").textContent = "Getting the new version…";
      return fetch(location.href, { cache: "reload" }).then(function () {
        if (started) return;
        try { sessionStorage.setItem("ls-newest", theirs); } catch (e) { return; }
        location.reload();
      });
    }).catch(function () {});
  }

  function boot(opts) {
    if (booted) return;
    booted = true;
    var canvas = el("ls-canvas");
    var config = opts.unity || {};
    config.showBanner = unityBanner;
    watchResolution(canvas, config);
    watchInsets(canvas);
    touchSetup(canvas);
    keepPage();

    el("ls-error-reload").addEventListener("click", function () { location.reload(); });
    // Right-click is a game input; the browser menu must never open over the game (also during loading).
    // (The error panel keeps it, so its technical detail can be copied.)
    el("ls-root").addEventListener("contextmenu", function (e) {
      if (!(e.target.closest && e.target.closest("#ls-error"))) e.preventDefault();
    });
    // Pinch-zoom / two-finger scroll over the game would move the page, not play it.
    document.addEventListener("wheel", function (e) { if (e.ctrlKey) e.preventDefault(); }, { passive: false });
    document.addEventListener("gesturestart", function (e) { e.preventDefault(); });

    if (!hasWebGL2()) {
      showError("WebGL 2 isn't available",
        "This game needs WebGL 2. Try an up-to-date Chrome, Firefox, Edge or Safari, " +
        "and check that hardware acceleration is turned on in the browser settings.");
      return;
    }

    setProgress(0);
    newest(opts);
    var script = document.createElement("script");
    script.src = opts.loaderUrl;
    script.onerror = function () {
      showError("Couldn't load the game", "The game files didn't download. Check your connection and reload.",
        "Failed to load " + opts.loaderUrl);
    };
    script.onload = function () {
      createUnityInstance(canvas, config, setProgress).then(function (instance) {
        started = true;
        unityModule = instance.Module || null;
        if (unityModule) unityModule.devicePixelRatio = config.devicePixelRatio;
        window.unityInstance = instance; // handy from the devtools console
        var loader = el("ls-loader");
        loader.classList.add("ls-done");
        setTimeout(function () { loader.hidden = true; }, 400);
        keepFocus(canvas);
      }).catch(function (message) {
        showError("Couldn't start the game", "The game failed to start. Reloading usually fixes it.", message);
      });
    };
    document.body.appendChild(script);
  }

  window.Lightskov = { boot: boot, showError: showError, toast: toast };
})();
