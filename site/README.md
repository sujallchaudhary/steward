# Steward home page

The public landing site for Steward: plain HTML, CSS and a few lines of JavaScript, with no
dependencies and no framework. It follows the dashboard's design system
([docs/brand-guidelines.md](../docs/brand-guidelines.md)): zinc neutrals, one indigo accent,
Inter and Geist Mono (self-hosted, OFL), light and dark via `prefers-color-scheme`.

```
site/
  public/            everything that gets published
    index.html       the page
    styles.css       all styles
    main.js          copy buttons, install tabs, mobile menu
    screenshots/     WebP screenshots from the demo (light + dark)
    fonts/           Inter and Geist Mono (latin, variable) + their licences
    favicon.svg, favicon-32.png, apple-touch-icon.png, og.png
  og/og.html         source for public/og.png
  build.mjs          copies public/ to dist/ and adds cache-busting hashes
  serve.mjs          tiny static server for local preview
```

## Run and build

Needs Node 20 or newer; nothing to install.

```bash
cd site
npm run dev        # serve public/ on http://localhost:8797 (edit and reload)
npm run build      # write dist/
npm run preview    # build, then serve dist/ on http://localhost:8797
```

## Deploy

`.github/workflows/pages.yml` builds `site/` and deploys `site/dist` to GitHub Pages on every push
to `main` that touches `site/**` (or from Actions → Site → Run workflow). Enable it once under
**Settings → Pages → Source: GitHub Actions**. The site is then at
`https://<owner>.github.io/steward/`. All asset paths are relative, so a custom domain works too:
add it under Settings → Pages and update the `canonical`, `og:url` and `og:image` URLs in
`public/index.html`.

Any static host works as well: upload the contents of `dist/`.

## Screenshots

All screenshots come from the built-in demo (`npm run preview` at the repo root), which uses
fictional data. To refresh them, run the demo, sign in with one of the printed links, set a
fictional name under Settings, and capture Today, Chat, the Schedule card, the Proactive inbox,
a Learning track, the People table and Connectors in light and dark at device scale 2. Convert
to WebP (for example `cwebp -q 82 -m 6 -sharp_yuv in.png -o out.webp`) and keep each file well
under 400 KB. Keep the `width`/`height` attributes in `index.html` in step with the images
(CSS pixels, i.e. half the pixel size) so nothing shifts while loading.

To regenerate `og.png`, open `og/og.html` in a browser at exactly 1200×630 and take a screenshot
(headless Chrome: `--window-size=1200,630 --screenshot`).
