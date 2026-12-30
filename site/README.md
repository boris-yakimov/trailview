# trailview overview site

A static, single-page summary of the trailview architecture, published at
<https://trailview.boris.contact>. It is independent of the app: no build step, no dependencies,
and nothing in `infra/`, `services/` or `web/` references it.

| File | Purpose |
|---|---|
| `public/index.html` | The page |
| `public/architecture.svg` | Architecture diagram (hand-written SVG, edit directly) |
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
