// Steward site: copy buttons, install tabs, mobile menu, header hairline. No dependencies.
(() => {
  // Copy-to-clipboard for command blocks.
  document.querySelectorAll("[data-copy]").forEach((button) => {
    button.addEventListener("click", async () => {
      const root = button.closest("[data-copy-root]");
      const text = root?.querySelector("[data-copy-text]")?.textContent?.trim() ?? "";
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        const area = document.createElement("textarea");
        area.value = text;
        area.setAttribute("readonly", "");
        area.style.position = "absolute";
        area.style.left = "-9999px";
        document.body.append(area);
        area.select();
        document.execCommand("copy");
        area.remove();
      }
      const label = button.getAttribute("aria-label");
      button.classList.add("is-copied");
      button.setAttribute("aria-label", "Copied");
      setTimeout(() => {
        button.classList.remove("is-copied");
        button.setAttribute("aria-label", label);
      }, 1600);
    });
  });

  // Tabs (WAI-ARIA tabs pattern, automatic activation).
  document.querySelectorAll("[data-tabs]").forEach((root) => {
    const tabs = [...root.querySelectorAll('[role="tab"]')];
    const select = (tab, focus) => {
      tabs.forEach((t) => {
        const on = t === tab;
        t.setAttribute("aria-selected", String(on));
        t.tabIndex = on ? 0 : -1;
        const panel = document.getElementById(t.getAttribute("aria-controls"));
        if (panel) panel.hidden = !on;
      });
      if (focus) tab.focus();
    };
    tabs.forEach((tab, i) => {
      tab.addEventListener("click", () => select(tab, false));
      tab.addEventListener("keydown", (e) => {
        const map = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 };
        if (!(e.key in map)) return;
        e.preventDefault();
        select(tabs[(map[e.key] + tabs.length) % tabs.length], true);
      });
    });
  });

  // Mobile menu.
  const menuButton = document.querySelector("[data-menu]");
  const nav = document.querySelector(".nav");
  if (menuButton && nav) {
    const icon = menuButton.querySelector("use");
    const setOpen = (open) => {
      nav.classList.toggle("is-open", open);
      menuButton.setAttribute("aria-expanded", String(open));
      icon?.setAttribute("href", open ? "#i-x" : "#i-menu");
    };
    menuButton.addEventListener("click", () => setOpen(!nav.classList.contains("is-open")));
    nav.addEventListener("click", (e) => { if (e.target.closest("a")) setOpen(false); });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && nav.classList.contains("is-open")) { setOpen(false); menuButton.focus(); }
    });
  }

  // Hairline under the sticky header once the page scrolls.
  const header = document.querySelector("[data-header]");
  if (header) {
    const onScroll = () => header.classList.toggle("is-scrolled", window.scrollY > 4);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
  }
})();
