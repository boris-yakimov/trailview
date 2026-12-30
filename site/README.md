# trailview overview site

A static, single-page summary of the trailview architecture, published at
<https://trailview.boris.contact>. It is independent of the app: no build step, no dependencies,
and nothing in `infra/`, `services/` or `web/` references it.

| File | Purpose |
|---|---|
| `public/index.html` | The page |
| `public/architecture.svg` | Architecture diagram (hand-written SVG, edit directly) |
| `public/demo.webm`, `public/demo.mp4`, `public/demo.gif`, `public/demo-poster.webp` | UI walkthrough recording (generated, see below) |
| `demo/` | Harness that records the walkthrough: the real SPA from `web/src` with stubbed sign-in and fictional data |
| `public/styles.css`, `public/favicon.svg`, `public/404.html` | Styling, icon, not-found page |
| `public/_headers` | Cloudflare Pages response headers (CSP, HSTS, noindex on `*.pages.dev`) |
| `wrangler.toml` | Pages project name and output directory |

## Preview locally

```sh
cd site/public && python3 -m http.server 8080
# or, with Cloudflare's runtime and _headers applied:
cd site && npx wrangler pages dev
```

Re-render the diagram to PNG for a quick look: `rsvg-convert -w 1500 public/architecture.svg -o /tmp/arch.png`.

## Re-record the demo

The recording uses the real UI code from `web/src`, so re-record it after UI changes. Sign-in is stubbed and the
API is an in-memory mock serving `demo/data.ts` (fictional users, accounts and events). Needs Playwright with
Chromium and ffmpeg. Run from the repository root:

```sh
node_modules/.bin/vite --config site/demo/vite.config.mts          # terminal 1, serves on :5199
npm i --prefix /tmp/pw playwright && npx --prefix /tmp/pw playwright install chromium
NODE_PATH=/tmp/pw/node_modules node site/demo/capture.cjs           # writes site/demo/out/walkthrough.webm

cd site/demo/out
ffmpeg -y -i walkthrough.webm -c:v libvpx-vp9 -crf 40 -b:v 0 -row-mt 1 -an ../../public/demo.webm
ffmpeg -y -i walkthrough.webm -c:v libx264 -preset slow -crf 26 -pix_fmt yuv420p -movflags +faststart -an ../../public/demo.mp4
ffmpeg -y -ss 1 -i walkthrough.webm -frames:v 1 -update 1 -c:v libwebp -quality 80 ../../public/demo-poster.webp
ffmpeg -y -i walkthrough.webm -vf "fps=10,scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle" ../../public/demo.gif
```

The script steps live in `demo/capture.cjs`; it draws its own cursor because headless recordings have none.

## Deploy to Cloudflare Pages

Pick one of the two options.

### Option A: Git integration (deploys on push)

1. Cloudflare dashboard → Workers & Pages → Create → Pages → Connect to Git → this repository.
2. Project name `trailview`. Production branch: `main` (or this branch until it is merged).
3. Build settings: framework preset *None*, build command empty, build output directory `site/public`,
   root directory `/`.
4. Settings → Builds → Build watch paths: include `site/*` so commits to the app don't trigger site deploys.

### Option B: Direct upload with Wrangler

```sh
cd site
npx wrangler login
npx wrangler pages project create trailview --production-branch main   # once
npx wrangler pages deploy                                               # uses wrangler.toml
```

### Custom domain

1. Pages project → Custom domains → Set up a custom domain → `trailview.boris.contact`.
2. If `boris.contact` is a Cloudflare zone, the CNAME is created automatically. Otherwise add
   `trailview CNAME trailview.pages.dev` at the DNS provider.
3. Wait for the certificate to become active, then open <https://trailview.boris.contact>.

The `*.pages.dev` hostname keeps working and is sent with `X-Robots-Tag: noindex`; the page's
canonical URL points at the custom domain.
