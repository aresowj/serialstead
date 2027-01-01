(() => {
  // Mobile navigation toggle
  const navToggle = document.getElementById("nav-toggle");
  const siteNav = document.getElementById("site-nav");

  function setNavOpen(open) {
    if (!navToggle || !siteNav) return;
    navToggle.setAttribute("aria-expanded", String(open));
    siteNav.classList.toggle("is-open", open);
  }

  if (navToggle && siteNav) {
    navToggle.addEventListener("click", () => {
      const isOpen = navToggle.getAttribute("aria-expanded") === "true";
      setNavOpen(!isOpen);
    });

    siteNav.querySelectorAll("a").forEach((link) => {
      link.addEventListener("click", () => setNavOpen(false));
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        setNavOpen(false);
        if (siteNav.contains(document.activeElement)) {
          navToggle.focus();
        }
      }
    });
  }

  // Hero mockup tabs
  const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
  tabs.forEach((tab) => {
    tab.addEventListener("click", () => {
      const panelId = tab.getAttribute("aria-controls");
      tabs.forEach((t) => {
        const active = t === tab;
        t.setAttribute("aria-selected", String(active));
        const p = document.getElementById(t.getAttribute("aria-controls"));
        if (p) p.hidden = !active;
      });
      const target = document.getElementById(panelId);
      if (target) target.hidden = false;
    });

    tab.addEventListener("keydown", (event) => {
      const idx = tabs.indexOf(tab);
      let nextIdx = -1;
      if (event.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
      if (event.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
      if (nextIdx >= 0) {
        event.preventDefault();
        tabs[nextIdx].focus();
        tabs[nextIdx].click();
      }
    });
  });

  // Interactive version history preview
  const versionData = {
    v1: {
      quote:
        "“The harbor ledger was bound in cloth, its margins filled with notes from winter crossings.”",
      meta: "Viewing snapshot: v1 (kept) · sha256: 18e0a77c41b2…f209 · source: initial bootstrap import",
    },
    v2: {
      quote:
        "“The harbor ledger was bound in dark linen, its margins filled with notes from three winters.”",
      meta: "Viewing snapshot: v2 (kept) · sha256: 4b17d904e98a…c512 · source: CLI ingest from canonical tree",
    },
    v3: {
      quote:
        "“The harbor ledger was bound in dark linen, its margins crowded with notes from three different winters.”",
      meta: "Active pointer: v3 · sha256: 9f4c2e1b7d0a…a803 · source: browser edit (previous versions retained)",
    },
  };

  const versionBtns = Array.from(document.querySelectorAll(".version-btn"));
  const versionQuote = document.getElementById("version-quote");
  const versionMeta = document.getElementById("version-meta");

  versionBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.getAttribute("data-version");
      const entry = versionData[key];
      if (!entry || !versionQuote || !versionMeta) return;
      versionBtns.forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
      versionQuote.textContent = entry.quote;
      versionMeta.textContent = entry.meta;
    });
  });

  // Interactive reading surface & script specimen
  const scriptSamples = {
    latin: {
      label: "Latin",
      title: "A quiet page for long reading",
      html:
        'The rain cleared before dusk, leaving the flagstones dark along the courtyard. She folded the letter back into the chapter where she had left it—<mark>a small mark on paper that held its place through every revision</mark>.',
    },
    "zh-Hans": {
      label: "简体中文",
      title: "留住每一段读过的文字",
      html:
        '雨在黄昏前停了，院子里的青石板还泛着微光。她把信纸折好，夹回那章熟悉的段落——<mark>纸页上的小小记号，在每次修订之后依然留在原处</mark>。',
    },
    "zh-Hant": {
      label: "繁體中文",
      title: "留住每一段讀過的文字",
      html:
        '雨在黃昏前停了，院子裡的青石板還泛著微光。她把信紙折好，夾回那章熟悉的段落——<mark>紙頁上的小小記號，在每次修訂之後依然留在原處</mark>。',
    },
    ja: {
      label: "日本語",
      title: "長く読むための静かな紙面",
      html:
        '夕暮れ前に雨が上がり、中庭の石畳がしっとりと濡れていた。彼女は手紙を折り畳み、読みかけの章へと戻した——<mark>版を重ねても、残したしるしはその場所にあり続ける</mark>。',
    },
  };

  const surfaceLabels = {
    light: "Light theme",
    sepia: "Sepia theme",
    dark: "Dark theme",
    oled: "OLED theme",
  };

  const canvas = document.getElementById("specimen-canvas");
  const specKicker = document.getElementById("specimen-kicker");
  const specTitle = document.getElementById("specimen-title");
  const specText = document.getElementById("specimen-text");

  let currentSurface = "light";
  let currentScript = "latin";

  function updateSpecimen() {
    if (!canvas || !specKicker || !specTitle || !specText) return;
    const sample = scriptSamples[currentScript];
    canvas.setAttribute("data-surface", currentSurface);
    specText.setAttribute("data-script", currentScript);
    specText.setAttribute("lang", currentScript === "latin" ? "en" : currentScript);
    specTitle.setAttribute("lang", currentScript === "latin" ? "en" : currentScript);
    specKicker.textContent = `${sample.label} · ${surfaceLabels[currentSurface]}`;
    specTitle.textContent = sample.title;
    specText.innerHTML = sample.html;
  }

  const surfaceBtns = Array.from(document.querySelectorAll("[data-surface].chip-btn"));
  surfaceBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      currentSurface = btn.getAttribute("data-surface");
      surfaceBtns.forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
      updateSpecimen();
    });
  });

  const scriptBtns = Array.from(document.querySelectorAll("[data-script].chip-btn"));
  scriptBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      currentScript = btn.getAttribute("data-script");
      scriptBtns.forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
      updateSpecimen();
    });
  });

  // Copy quickstart snippet
  const copyBtn = document.getElementById("copy-quickstart");
  const copyStatus = document.getElementById("copy-status");
  const quickstartCode = [
    "git clone https://github.com/aresowj/serialstead.git",
    "cd serialstead",
    "npm ci",
    "cp .dev.vars.example .dev.vars   # set DEV_BYPASS_ACCESS=true locally",
    "npm run build:ui",
    "npm run db:schema:local",
    "npm run dev                      # http://localhost:8787",
  ].join("\n");

  if (copyBtn && copyStatus) {
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(quickstartCode);
        copyBtn.textContent = "Copied";
        copyStatus.textContent = "Quick start commands copied to clipboard.";
        window.setTimeout(() => {
          copyBtn.textContent = "Copy";
          copyStatus.textContent = "";
        }, 2000);
      } catch {
        copyBtn.textContent = "Copy failed";
        copyStatus.textContent = "Could not copy automatically. Select the snippet manually.";
        window.setTimeout(() => {
          copyBtn.textContent = "Copy";
          copyStatus.textContent = "";
        }, 2500);
      }
    });
  }
})();
