// Builds the blog from an Obsidian vault into docs/ (served by GitHub Pages).
//
// Only notes with `publish: true` in their properties are built, and only the
// files those notes embed are copied — nothing else from the vault leaves it.
//
//   node build.mjs [path/to/vault]

import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import matter from "gray-matter";
import MarkdownIt from "markdown-it";
import markPlugin from "markdown-it-mark";
import footnotePlugin from "markdown-it-footnote";
import hljs from "highlight.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(fs.readFileSync(path.join(ROOT, "site.config.json"), "utf8"));
const expandHome = (p) => p.replace(/^~(?=$|\/)/, os.homedir());
const VAULT = path.resolve(expandHome(process.argv[2] || config.vault));
const OUT = path.join(ROOT, "docs");

const SKIP_DIRS = new Set([".obsidian", ".trash", ".git", "node_modules"]);
const IMAGE_EXT = /\.(svg|png|jpe?g|gif|webp|avif|bmp)$/i;

// ---------- vault index (filenames only; nothing is read until referenced) ----------

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") && entry.isDirectory()) continue;
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const vaultFiles = walk(VAULT);
// Obsidian resolves [[links]] by basename or by vault-relative path.
// When several files share a basename, prefer the shortest vault-relative path
// (then alphabetically), matching how Obsidian picks among duplicate names.
const byName = new Map();
const byRelPath = new Map();
for (const f of vaultFiles) {
  const base = path.basename(f).toLowerCase();
  const rel = path.relative(VAULT, f).toLowerCase();
  const prev = byName.get(base);
  if (!prev || rel.length < prev.rel.length || (rel.length === prev.rel.length && rel < prev.rel)) {
    byName.set(base, { rel, file: f });
  }
  byRelPath.set(rel, f);
}

function resolveVaultFile(target, fromFile) {
  target = decodeURIComponent(target).trim();
  const candidates = [target, target + ".md"];
  for (const c of candidates) {
    const rel = path.normalize(path.join(path.dirname(path.relative(VAULT, fromFile)), c)).toLowerCase();
    if (byRelPath.has(rel)) return byRelPath.get(rel);
    if (byRelPath.has(c.toLowerCase())) return byRelPath.get(c.toLowerCase());
    if (byName.has(path.basename(c).toLowerCase())) return byName.get(path.basename(c).toLowerCase()).file;
  }
  return null;
}

// An embedded drawing (`X.excalidraw` / `X.excalidraw.md`) is shown via its exported SVG
function resolveEmbed(target, fromFile) {
  const t = target.replace(/\.md$/i, "");
  if (/\.excalidraw$/i.test(t)) {
    const svg = resolveVaultFile(t + ".svg", fromFile);
    if (svg) return svg;
  }
  return resolveVaultFile(target, fromFile);
}

// ---------- helpers ----------

const slugify = (s) =>
  s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "untitled";

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const isPublished = (v) => v === true || String(v).trim().toLowerCase() === "true";

function parseDate(v) {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return isNaN(d) ? null : d;
}

const formatDate = (d) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

const utcDateStr = (d) => d.toISOString().slice(0, 10);

const feedStatePath = () => process.env.FEED_STATE || path.join(ROOT, "feed-state.json");

// Add (or replace) a top-level property in a note's YAML frontmatter without
// touching the rest of the file.
function setFrontmatterField(raw, key, value) {
  const open = raw.match(/^---(\r?\n)/);
  if (!open) return raw;
  const rest = raw.slice(open[0].length);
  const close = rest.match(/\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!close) return raw;
  const sep = open[1];
  const head = rest.slice(0, close.index);
  const tail = rest.slice(close.index);
  const lineRe = new RegExp(`^${key}[ \\t]*:.*$`, "m");
  const nextHead = lineRe.test(head)
    ? head.replace(lineRe, `${key}: ${value}`)
    : (head ? head + sep : "") + `${key}: ${value}`;
  return `---${sep}${nextHead}${tail}`;
}

// Split on a line pattern, ignoring matches inside fenced code blocks
function splitOutsideFences(src, lineRe) {
  const parts = [[]];
  let fence = null;
  for (const line of src.split("\n")) {
    const m = line.match(/^\s*(`{3,}|~{3,})/);
    if (m) fence = fence ? (line.trim().startsWith(fence) ? null : fence) : m[1];
    if (!fence && lineRe.test(line)) parts.push([]);
    else parts[parts.length - 1].push(line);
  }
  return parts.map((p) => p.join("\n"));
}

// ---------- markdown ----------

const strictLineBreaks = (() => {
  try {
    return !!JSON.parse(fs.readFileSync(path.join(VAULT, ".obsidian/app.json"), "utf8")).strictLineBreaks;
  } catch { return false; }
})();

const md = new MarkdownIt({
  html: true,
  linkify: true,
  typographer: false,
  breaks: !strictLineBreaks, // Obsidian's default
  highlight(code, lang) {
    if (lang && hljs.getLanguage(lang)) {
      return `<pre><code class="hljs language-${lang}">${hljs.highlight(code, { language: lang, ignoreIllegals: true }).value}</code></pre>`;
    }
    return "";
  },
})
  .use(markPlugin)
  .use(footnotePlugin);

// Obsidian callouts: > [!note] Title
function convertCallouts(src) {
  return src.replace(/^>\s*\[!(\w+)\]([+-]?)[ \t]*(.*)\n((?:>.*(?:\n|$))*)/gm, (_, type, _fold, title, body) => {
    const inner = body.replace(/^>\s?/gm, "");
    const t = title.trim() || type[0].toUpperCase() + type.slice(1);
    return `<div class="callout" data-callout="${type.toLowerCase()}">\n<div class="callout-title">${escapeHtml(t)}</div>\n<div class="callout-content">\n\n${inner}\n</div>\n</div>\n\n`;
  });
}

// Pads standalone <div ...> / </div> lines with blank lines (outside code fences)
function withBlankLinesAroundDivs(src) {
  const out = [];
  let fence = null;
  for (const line of src.split("\n")) {
    const m = line.match(/^\s*(`{3,}|~{3,})/);
    if (m) fence = fence ? (line.trim().startsWith(fence) ? null : fence) : m[1];
    if (!fence && /^\s*<div\b[^>]*>\s*$/.test(line)) { out.push(line, ""); continue; }
    if (!fence && /^\s*<\/div>\s*$/.test(line)) { out.push("", line); continue; }
    out.push(line);
  }
  return out.join("\n");
}

// Turns Obsidian-flavoured markdown into plain markdown/HTML for one post
function preprocess(src, post, ctx) {
  // Markdown only renders inside an HTML block after a blank line, so make sure
  // <div ...> and </div> on their own lines (e.g. <div class="pull-up">) have one.
  src = withBlankLinesAroundDivs(src);

  // %% comments %% (also hides the "Edit in Excalidraw" links)
  src = src.replace(/%%[\s\S]*?%%/g, "");

  // ![[embed|options]]
  src = src.replace(/!\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]*))?\]\]/g, (whole, target, opts = "") => {
    const file = resolveEmbed(target, post.file);
    if (!file) { ctx.warn(`missing embed: ${target}`); return ""; }
    if (!IMAGE_EXT.test(file)) { ctx.warn(`skipping non-image embed: ${target}`); return ""; }
    const url = ctx.asset(file);
    const words = opts.split(/\s+/).filter(Boolean);
    const size = words.find((w) => /^\d+(x\d+)?$/.test(w));
    const alt = words.filter((w) => w !== size).join(" ");
    // |450 or |450x300: inline style, as Obsidian's slide plugin does (a width attribute loses to the CSS)
    const [w, h] = size ? size.split("x") : [];
    const width = w ? ` style="width:${w}px${h ? `;height:${h}px` : ""}"` : "";
    return `<span class="internal-embed image-embed" alt="${escapeHtml(alt)}"><img src="${url}" alt="${escapeHtml(alt)}"${width} loading="lazy"></span>`;
  });

  // ![alt](relative/path.png)
  src = src.replace(/!\[([^\]]*)\]\((?!https?:|data:)([^)\s]+)(?:\s+"[^"]*")?\)/g, (whole, alt, target) => {
    const file = resolveVaultFile(target, post.file);
    if (!file) { ctx.warn(`missing image: ${target}`); return whole; }
    return `![${alt}](${ctx.asset(file)})`;
  });

  // [[Note#heading|alias]] -> link if that note is published, plain text otherwise
  src = src.replace(/\[\[([^\]|#]*)(#[^\]|]*)?(?:\|([^\]]*))?\]\]/g, (_, target, heading = "", alias) => {
    const label = alias || target + heading.replace(/^#/, " › ") || heading.slice(1);
    const linked = target ? ctx.findPost(target) : post;
    if (!linked) return escapeHtml(label);
    const hash = heading ? "#" + slugify(heading.slice(1)) : "";
    return `[${label}](${linked === post ? "" : "../" + linked.slug + "/"}${hash})`;
  });

  return convertCallouts(src);
}

// Advanced Slides speaker notes ("note:" to the end of the slide)
const splitNotes = (slide) => {
  const m = slide.match(/^note:/m);
  return m ? [slide.slice(0, m.index), slide.slice(m.index).replace(/^note:\s*/, "")] : [slide, ""];
};

// Give headings ids so [[Note#heading]] links work
md.core.ruler.push("heading_ids", (state) => {
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type === "heading_open") {
      const text = tokens[i + 1].children.map((t) => t.content).join("");
      tokens[i].attrSet("id", slugify(text));
    }
  }
});

// ---------- templates ----------

const iconUrl = (p) => (config.url ? `${config.url}${p}` : p);
const faviconLinks = `<link rel="icon" href="${iconUrl("/favicon.ico")}" sizes="any">
<link rel="icon" type="image/png" sizes="32x32" href="${iconUrl("/assets/favicon-32x32.png")}">
<link rel="icon" type="image/png" sizes="16x16" href="${iconUrl("/assets/favicon-16x16.png")}">
<link rel="apple-touch-icon" sizes="180x180" href="${iconUrl("/assets/apple-touch-icon.png")}">`;

const head = ({ title, description, css, extra = "", image, url, type }) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light only">
${config.url ? `<link rel="alternate" type="application/rss+xml" title="${escapeHtml(config.title)}" href="${config.url}/feed.xml">` : ""}
${faviconLinks}
${config.googleSiteVerification ? `<meta name="google-site-verification" content="${escapeHtml(config.googleSiteVerification)}">` : ""}
<title>${escapeHtml(title)}</title>
${description ? `<meta name="description" content="${escapeHtml(description)}">\n<meta property="og:description" content="${escapeHtml(description)}">` : ""}
<meta property="og:title" content="${escapeHtml(title)}">
${type ? `<meta property="og:type" content="${type}">` : ""}
${url ? `<meta property="og:url" content="${escapeHtml(url)}">` : ""}
${image ? `<meta property="og:image" content="${escapeHtml(image)}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="${escapeHtml(image)}">` : ""}
${css.map((href) => `<link rel="stylesheet" href="${href}">`).join("\n")}
${extra}
</head>`;

// "subscribe" goes to the follow.it page if one is configured, else straight to the feed
const siteHeader = (prefix, home = false) => `<header class="site-header">${home ? "<span></span>" : `<a class="site-name" href="${prefix}">${escapeHtml(config.title)}</a>`}<nav class="top-links"><a class="subscribe-link" href="${config.subscribeUrl ? escapeHtml(config.subscribeUrl) : config.followItAction ? prefix + "subscribe/" : prefix + "feed.xml"}">subscribe</a><a class="profile-link" href="${prefix}profile/"><mark>profile</mark></a></nav></header>`;

const SLIDES_BUTTON = `<div class="slides-cta-row"><a class="slides-cta" href="slides.html"><svg class="play" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5v11l9-5.5z"/></svg>View as slides<svg class="arrow" viewBox="0 0 20 16" aria-hidden="true"><path d="M2 8h15m-5-5 5 5-5 5"/></svg></a></div>`;

// follow.it sign-up form (their endpoint wants a POST with an `email` field)
const subscribeForm = (id, label = "Get new posts by email") => config.followItAction ? `<form class="subscribe-form" action="${escapeHtml(config.followItAction)}" method="post" target="_blank">
<label for="${id}">${label}</label>
<div class="subscribe-row"><input id="${id}" type="email" name="email" required placeholder="you@example.com" autocomplete="email"><button type="submit">Subscribe</button></div>
</form>` : "";

function subscribePage() {
  return `${head({
    title: `Subscribe · ${config.title}`,
    description: "Get each new post by email.",
    css: ["../assets/base.css", "../assets/user.css", "../assets/site.css"],
  })}
<body>
<div class="markdown-preview-view markdown-rendered">
<div class="markdown-preview-sizer">
${siteHeader("../")}
<h1>Subscribe</h1>
<p>Each new post, by email. Nothing else.</p>
${subscribeForm("email-page", "Your email address")}
<p class="subscribe-note">Prefer a feed reader? Use the <a href="../feed.xml">RSS feed</a>.</p>
<footer class="site-footer"><a href="../">← all posts</a></footer>
</div>
</div>
</body>
</html>
`;
}

function postPage(post) {
  return `${head({
    title: `${post.title} · ${config.title}`,
    description: post.description,
    css: ["../assets/base.css", "../assets/hljs.css", "../assets/user.css", "../assets/site.css"],
    image: post.ogImage,
    url: config.url ? `${config.url}/${post.slug}/` : undefined,
    type: "article",
    extra: `<script src="../assets/share.js" defer></script>`,
  })}
<body>
<div class="markdown-preview-view markdown-rendered">
<div class="markdown-preview-sizer">
${siteHeader("../")}
<p class="post-meta">${formatDate(post.date)} · ${post.minutes} min read</p>
${SLIDES_BUTTON}
<article${config.url ? ` data-slides="${post.nSlides}"` : ""}>
${post.html}
</article>
${SLIDES_BUTTON}
${subscribeForm("email-post")}
<footer class="site-footer"><a href="../">← all posts</a></footer>
</div>
</div>
</body>
</html>
`;
}

function slidesPage(post) {
  const REVEAL = "https://cdnjs.cloudflare.com/ajax/libs/reveal.js/5.1.0";
  const theme = /^[a-z]+$/.test(post.data.theme || "") ? post.data.theme : "white";
  const opts = {
    hash: true,
    center: post.data.center !== undefined ? isPublished(post.data.center) : true,
    transition: post.data.transition || "slide",
    width: post.data.width || 960,
    height: post.data.height || 700,
    controls: false, // replaced by the full-height side zones below
    touch: false, // reveal's own swipe loses the gesture to the slide's scroll area; swipes are handled below
    scrollActivationWidth: null, // reveal 5 switches to a plain scrolling column at <=435px, which drops the whole slide theme
  };
  return `${head({
    title: `${post.title} · slides`,
    description: post.description,
    css: [`${REVEAL}/reveal.min.css`, `${REVEAL}/theme/${theme}.min.css`, "../assets/hljs.css", "../assets/user.css", "../assets/slides.css"],
  })}
<body>
<div class="reveal"><div class="slides">
${post.slides}
</div></div>
<button class="nav-zone nav-prev" tabindex="-1" aria-label="Previous slide"><svg viewBox="0 0 22 38" aria-hidden="true"><path d="M17 3 4 19l13 16"/></svg></button>
<button class="nav-zone nav-next" tabindex="-1" aria-label="Next slide"><svg viewBox="0 0 22 38" aria-hidden="true"><path d="m5 3 13 16L5 35"/></svg></button>
<a class="slides-back" href="./">← article</a>
<script src="${REVEAL}/reveal.min.js"></script>
<script src="${REVEAL}/plugin/notes/notes.min.js"></script>
<script>
const prev = document.querySelector(".nav-prev"), next = document.querySelector(".nav-next");
const sync = () => {
  prev.classList.toggle("at-end", Reveal.isFirstSlide());
  next.classList.toggle("at-end", Reveal.isLastSlide());
};
// mousedown is cancelled so the buttons never take focus (Space would then advance twice)
for (const [el, go] of [[prev, () => Reveal.prev()], [next, () => Reveal.next()]]) {
  el.addEventListener("mousedown", (e) => e.preventDefault());
  el.addEventListener("click", go);
}
// Portrait phones: a 480px-wide canvas shaped like the screen, so text stays readable
// (a 960px canvas squeezed into 390px would render 20px text at about 8px).
const base = ${JSON.stringify(opts)};
const size = () => {
  const dims = innerWidth <= 700
    ? { width: 480, height: Math.round(480 * innerHeight / innerWidth) }
    : { width: base.width, height: base.height };
  document.documentElement.style.setProperty("--slide-h", dims.height + "px");
  return dims;
};
// A slide taller than the canvas is tightened in two steps (less space between blocks, then
// tighter lines); if it still does not fit, it scrolls vertically inside the slide. Fitted
// again when slides change, the window resizes or an image finishes loading.
const limit = () => Reveal.getConfig().height - 8;
function fit(section) {
  const box = section.querySelector(":scope > div[absolute]");
  if (!box) return;
  section.removeAttribute("data-fit");
  box.removeAttribute("data-overflow");
  box.removeAttribute("data-prevent-swipe");
  if (!box.scrollHeight) return; // hidden slide, measured when it is shown
  for (const level of [1, 2]) {
    if (box.scrollHeight <= limit()) return;
    section.dataset.fit = level;
  }
  if (box.scrollHeight <= limit()) return;
  // still too tall: scroll. Reveal would otherwise treat a vertical drag as a slide swipe.
  box.dataset.overflow = "";
  box.setAttribute("data-prevent-swipe", "");
  if (!box._scrollHint) {
    box._scrollHint = true;
    box.addEventListener("scroll", () => {
      box.toggleAttribute("data-at-end", box.scrollTop + box.clientHeight >= box.scrollHeight - 2);
    }, { passive: true });
  }
  box.toggleAttribute("data-at-end", box.scrollTop + box.clientHeight >= box.scrollHeight - 2);
}
const fitAll = () => document.querySelectorAll(".slides section").forEach(fit);
document.addEventListener("load", (e) => { if (e.target.tagName === "IMG") fitAll(); }, true);
Reveal.on("ready", fitAll);
Reveal.on("slidechanged", fitAll);
Reveal.on("resize", fitAll);

// Swipe left / right = next / previous slide (tapping the edge strips still works too).
// Horizontal drags only, so a vertical drag still scrolls a tall slide. A drag that starts
// inside something that scrolls sideways (a wide code block or table) is left alone.
{
  let t0 = null;
  const sideScroll = (el) => {
    for (; el && el !== document.body; el = el.parentElement) {
      const ox = getComputedStyle(el).overflowX;
      if ((ox === "auto" || ox === "scroll") && el.scrollWidth > el.clientWidth + 2) return true;
    }
    return false;
  };
  document.addEventListener("touchstart", (e) => {
    t0 = e.touches.length === 1 && !sideScroll(e.target)
      ? { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() } : null;
  }, { passive: true });
  document.addEventListener("touchend", (e) => {
    if (!t0) return;
    const p = e.changedTouches[0], dx = p.clientX - t0.x, dy = p.clientY - t0.y, dt = Date.now() - t0.t;
    t0 = null;
    if (Math.abs(dx) < 50 || Math.abs(dx) < Math.abs(dy) * 1.4 || dt > 900) return;
    if (dx < 0) Reveal.next(); else Reveal.prev();
  }, { passive: true });
  document.addEventListener("touchcancel", () => { t0 = null; }, { passive: true });
}

// ?og = rendering a slide image at build time: no controls, no animation
const OG = new URLSearchParams(location.search).has("og");
if (OG) document.documentElement.classList.add("og");
Reveal.initialize(Object.assign({}, base, size(), OG ? { transition: "none", progress: false, hash: false } : {}, { plugins: [RevealNotes] })).then(sync);
addEventListener("resize", () => Reveal.configure(size()));
Reveal.on("slidechanged", sync);
</script>
</body>
</html>
`;
}

function indexPage(posts) {
  const items = posts.map((p) => `<li class="post-item">
<a class="post-link" href="${p.slug}/">${escapeHtml(p.title)}</a>
<div class="post-meta">${formatDate(p.date)} · ${p.minutes} min read</div>
</li>`).join("\n");
  return `${head({
    title: config.title,
    description: config.description,
    css: ["assets/base.css", "assets/user.css", "assets/site.css"],
  })}
<body>
<div class="markdown-preview-view markdown-rendered">
<div class="markdown-preview-sizer">
${siteHeader("", true)}
<h1>${escapeHtml(config.title)}</h1>
${config.description ? `<p class="tagline">${escapeHtml(config.description)}</p>` : ""}
<hr>
<ul class="post-list">
${items || "<li>No posts yet.</li>"}
</ul>
</div>
</div>
</body>
</html>
`;
}

const SOCIALS = {
  github: ["GitHub", (h) => `https://github.com/${h}`],
  twitter: ["Twitter", (h) => `https://x.com/${h}`],
  x: ["X", (h) => `https://x.com/${h}`],
  linkedin: ["LinkedIn", (h) => `https://www.linkedin.com/in/${h}`],
};

// profile.md: bio as markdown, optional contact/social handles as properties.
// Leave a property empty and it is simply not shown.
function profilePage(file) {
  const parsed = matter(fs.readFileSync(file, "utf8"));
  const content = parsed.content;
  const data = Object.fromEntries(Object.entries(parsed.data).map(([k, v]) => [k.toLowerCase(), v]));
  const links = [];
  const resume = data.resume && String(data.resume).trim();
  if (resume) links.push(`<a href="${escapeHtml(resume)}" rel="noopener">Resume</a>`);
  for (const [key, [label, toUrl]] of Object.entries(SOCIALS)) {
    const v = data[key] && String(data[key]).trim();
    if (!v) continue;
    const url = /^https?:/.test(v) ? v : /^[\w-]+(\.[\w-]+)+\//.test(v) ? "https://" + v : toUrl(v.replace(/^@/, "").replace(/^\/+|\/+$/g, ""));
    links.push(`<a href="${escapeHtml(url)}" rel="me noopener">${label}</a>`);
  }
  const email = data.email && String(data.email).trim();
  const contact = email ? `<p>Contact: <a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a></p>` : "";
  const hasBanner = fs.existsSync(path.join(ROOT, "theme/header.jpg"));
  return `${head({
    title: `Profile · ${config.title}`,
    description: firstParagraph(md.render(content)),
    css: ["../assets/base.css", "../assets/user.css", "../assets/site.css"],
  })}
<body>
<div class="markdown-preview-view markdown-rendered">
<div class="markdown-preview-sizer">
${siteHeader("../")}
${hasBanner ? `<img class="profile-banner" src="../assets/header.jpg" alt="${escapeHtml(config.title)} giving a talk">` : ""}
<h1>${escapeHtml(data.heading || "About")}</h1>
${md.render(content)}
${contact}
${links.length ? `<p>${links.join(" · ")}</p>` : ""}
<footer class="site-footer"><a href="../">← all posts</a></footer>
</div>
</div>
</body>
</html>
`;
}

// ---------- build ----------

function firstHeading(src) {
  const m = src.match(/^\s{0,3}#\s+(.+?)\s*#*\s*$/m);
  return m ? m[1].replace(/[*_`=]/g, "").trim() : null;
}

function firstParagraph(html) {
  for (const m of html.matchAll(/<p>([\s\S]*?)<\/p>/g)) {
    const text = m[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
    if (text.length > 40) return text.length > 200 ? text.slice(0, 197).trimEnd() + "…" : text;
  }
  return "";
}

// ---------- slide images (link-preview cards) ----------
// Every slide is rendered once to a 1200x630 image with headless Chrome (puppeteer-core drives the
// Chrome that is already on this Mac) and cached in .og-cache by a hash of the slide's content and
// the diagrams it shows, so only new or changed slides are rendered. Each slide gets a share page,
// /<post>/s/<N>/, whose preview image is that slide. X and LinkedIn build their link cards from it.
// The cache ignores CSS changes (re-rendering everything would rewrite every image in git);
// refresh them all with OG_REBUILD=1 ./publish.sh.
const OG_W = 1200, OG_H = 630, OG_VER = 1;
const sha = (x) => crypto.createHash("sha1").update(x).digest("hex").slice(0, 16);

async function renderOg(posts) {
  if (!config.url || config.ogImages === false) return;
  const cacheDir = path.join(ROOT, ".og-cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const todo = [];
  for (const post of posts) {
    fs.mkdirSync(path.join(post.dir, "s"), { recursive: true });
    post.og = post.slideList.map((html, i) => {
      const used = [...html.matchAll(/\bsrc="([^"#?]+)"/g)].map((m) => m[1]).filter((n) => !/^(https?:|data:)/.test(n))
        .map((n) => { try { return sha(fs.readFileSync(path.join(post.dir, n))); } catch { return n; } });
      const key = sha([OG_VER, OG_W, OG_H, post.data.theme || "", html, ...used].join("\0"));
      const o = { n: i + 1, file: path.join(cacheDir, key + ".jpg") };
      if (process.env.OG_REBUILD === "1" || !fs.existsSync(o.file)) todo.push({ post, ...o });
      return o;
    });
  }
  if (todo.length) await screenshotSlides(todo);
  for (const post of posts) {
    let ok = 0;
    for (const o of post.og) if (fs.existsSync(o.file)) { fs.copyFileSync(o.file, path.join(post.dir, "s", `${o.n}.jpg`)); ok++; }
    if (ok === post.og.length) post.ogImage = `${config.url}/${post.slug}/s/1.jpg`;
    else console.warn(`! ${post.name}: ${post.og.length - ok} slide image(s) missing, link cards will have no picture`);
  }
}

async function screenshotSlides(todo) {
  const chrome = process.env.CHROME_PATH || config.chrome ||
    ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => fs.existsSync(p));
  let puppeteer;
  try { puppeteer = (await import("puppeteer-core")).default; } catch { console.warn("! puppeteer-core is not installed (npm install): skipping slide images"); return; }
  if (!chrome) { console.warn("! Chrome not found (set CHROME_PATH or chrome in site.config.json): skipping slide images"); return; }
  console.log(`Rendering ${todo.length} slide image(s)…`);
  const browser = await puppeteer.launch({ executablePath: chrome, headless: true, defaultViewport: { width: OG_W, height: OG_H } });
  try {
    const bySlug = new Map();
    for (const t of todo) bySlug.set(t.post.slug, [...(bySlug.get(t.post.slug) || []), t]);
    for (const [slug, items] of bySlug) {
      const page = await browser.newPage();
      await page.goto(pathToFileURL(path.join(OUT, slug, "slides.html")).href + "?og", { waitUntil: "networkidle0", timeout: 90000 });
      await page.waitForFunction(() => window.Reveal && Reveal.isReady && Reveal.isReady(), { timeout: 30000 });
      for (const it of items) {
        await page.evaluate((n) => Reveal.slide(n - 1, 0), it.n);
        await page.evaluate(() => document.fonts.ready);
        await page.waitForFunction(() => [...document.querySelectorAll(".slides section.present img")].every((i) => i.complete && i.naturalWidth > 0), { timeout: 15000 }).catch(() => {});
        await new Promise((r) => setTimeout(r, 300)); // the slide fitting script runs on change
        await page.screenshot({ path: it.file, type: "jpeg", quality: 82 });
      }
      await page.close();
    }
  } finally { await browser.close(); }
}

// /<post>/s/<N>/: only for link previews. People are sent straight to that slide in the article.
function sharePage(post, n, slideHtml) {
  const text = slideHtml.replace(/<aside[\s\S]*?<\/aside>/g, " ").replace(/<[^>]+>/g, " ").replace(/&[#\w]+;/g, " ").replace(/\s+/g, " ").trim();
  const desc = text.length > 200 ? text.slice(0, 197).trimEnd() + "…" : text || post.description;
  const back = n > 1 ? `../../#s-${n}` : "../../";
  return `${head({
    title: `${post.title} · ${config.title}`,
    description: desc,
    css: [],
    image: post.ogImage ? `${config.url}/${post.slug}/s/${n}.jpg` : undefined,
    url: `${config.url}/${post.slug}/s/${n}/`,
    type: "article",
  })}
<body>
<script>location.replace(${JSON.stringify(back)});</script>
<noscript><p><a href="${back}">Read “${escapeHtml(post.title)}”</a></p></noscript>
</body>
</html>
`;
}

// ---------- RSS ----------
// A feed reader (and follow.it) sends a new item only when it sees a guid it has not seen before.
// feed-state.json gives every post one permanent guid and publish time the first time it is
// published, so editing a post later never produces a new item. It is only written by
// publish.sh (PERSIST_FEED=1); builds for preview or testing leave it alone.
function writeFeed(posts) {
  if (!config.url) return;
  const statePath = feedStatePath();
  const existed = fs.existsSync(statePath);
  const state = existed ? JSON.parse(fs.readFileSync(statePath, "utf8")) : { posts: {} };
  const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  let changed = false;
  for (const p of posts) {
    if (!state.posts[p.slug]) {
      // first ever feed: keep the posts' own dates so nobody gets mailed about old posts
      state.posts[p.slug] = { guid: `${config.url}/${p.slug}/`, published: existed ? now : p.date.toISOString().replace(/\.\d+Z$/, "Z") };
      changed = true;
    }
  }
  if (changed && process.env.PERSIST_FEED === "1") fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");

  const items = posts
    .map((p) => ({ p, e: state.posts[p.slug] }))
    .sort((a, b) => new Date(b.e.published) - new Date(a.e.published))
    .slice(0, 20);
  const xml = (t) => escapeHtml(t).replace(/&#39;/g, "&apos;");
  const lastBuild = items.length ? new Date(items[0].e.published).toUTCString() : new Date(0).toUTCString();
  const out = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
<title>${xml(config.title)}</title>
<link>${config.url}/</link>
<description>${xml(config.description || config.title)}</description>
<language>en</language>
<lastBuildDate>${lastBuild}</lastBuildDate>
<atom:link href="${config.url}/feed.xml" rel="self" type="application/rss+xml"/>
${items.map(({ p, e }) => `<item>
<title>${xml(p.title)}</title>
<link>${config.url}/${p.slug}/</link>
<guid isPermaLink="false">${xml(e.guid)}</guid>
<pubDate>${new Date(e.published).toUTCString()}</pubDate>
<description>${xml(p.description || p.title)}</description>
</item>`).join("\n")}
</channel>
</rss>
`;
  fs.writeFileSync(path.join(OUT, "feed.xml"), out);
}

async function build() {
  const posts = [];
  const pendingPublished = [];
  const feedStateFile = feedStatePath();
  const feedState = fs.existsSync(feedStateFile) ? JSON.parse(fs.readFileSync(feedStateFile, "utf8")) : { posts: {} };
  for (const file of vaultFiles) {
    if (!file.endsWith(".md") || file.endsWith(".excalidraw.md")) continue;
    const raw = fs.readFileSync(file, "utf8");
    if (!raw.startsWith("---")) continue;
    let parsed;
    try { parsed = matter(raw); } catch (e) { console.warn(`! bad properties in ${file}: ${e.message}`); continue; }
    if (!isPublished(parsed.data.publish)) continue;
    const name = path.basename(file, ".md");
    const stat = fs.statSync(file);
    const slug = slugify(parsed.data.slug || name);
    const storedPublished = parseDate(parsed.data.published);
    // First publish: freeze the note's last-modified date into a `published` property.
    // Posts already in the feed registry keep their original publish time instead;
    // the note's `date` property remains an explicit manual override.
    const date =
      storedPublished ||
      parseDate(parsed.data.date) ||
      parseDate(feedState.posts?.[slug]?.published) ||
      stat.mtime;
    if (!storedPublished) pendingPublished.push({ file, value: utcDateStr(date) });
    posts.push({
      file,
      name,
      data: parsed.data,
      body: parsed.content,
      slug,
      title: parsed.data.title || firstHeading(parsed.content) || name,
      date,
    });
  }
  posts.sort((a, b) => b.date - a.date);

  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(path.join(OUT, "assets"), { recursive: true });

  const findPost = (target) => {
    const t = path.basename(target.trim().replace(/\.md$/i, "")).toLowerCase();
    return posts.find((p) => p.name.toLowerCase() === t);
  };

  for (const post of posts) {
    const dir = path.join(OUT, post.slug);
    fs.mkdirSync(dir, { recursive: true });
    const copied = new Map();
    const ctx = {
      findPost,
      warn: (msg) => console.warn(`! ${post.name}: ${msg}`),
      asset(file) {
        if (!copied.has(file)) {
          const ext = path.extname(file);
          let name = slugify(path.basename(file, ext)) + ext.toLowerCase();
          while ([...copied.values()].includes(name)) name = "x-" + name;
          fs.copyFileSync(file, path.join(dir, name));
          copied.set(file, name);
        }
        return copied.get(file);
      },
    };

    const src = preprocess(post.body, post, ctx);

    // Article: Advanced Slides notes are dropped, slide separators stay as <hr>
    // each slide break is an <hr class="slide-break" id="s-N"> (N = the slide that follows it); the end of
    // the article closes the last slide. The share feature finds a selection's slide from these.
    // a note may end with a --- line; that would be an empty last slide, so trailing blanks are dropped
    const rawSlides = splitOutsideFences(src, /^---\s*$/);
    while (rawSlides.length > 1 && !/\S/.test(rawSlides[rawSlides.length - 1])) rawSlides.pop();
    const parts = rawSlides.map((s) => splitNotes(s)[0]);
    post.nSlides = parts.length;
    const articleSrc = parts.map((s, i) => (i ? `\n\n<hr class="slide-break" id="s-${i + 1}">\n\n` : "") + s).join("");
    post.html = md.render(articleSrc);
    post.description = post.data.description || firstParagraph(post.html);
    // reading time: technical writing is read slowly, so ~130 words/minute, plus 30 seconds per diagram.
    // `readtime:` in a note overrides it.
    const text = post.html.replace(/<[^>]+>/g, " ").replace(/&[#\w]+;/g, " ");
    const words = (text.match(/\S+/g) || []).length;
    const images = (post.html.match(/<img\b/g) || []).length;
    post.minutes = Math.max(1, Math.round(Number(post.data.readtime) || words / 130 + images * 0.5));

    // Slides: --- separates horizontal slides, -- separates vertical ones
    post.slideList = rawSlides.map((h) => {
      const verticals = splitOutsideFences(h, /^--\s*$/).map((v) => {
        const [content, notes] = splitNotes(v);
        return `<section><div absolute="true">${md.render(content)}</div>${notes.trim() ? `<aside class="notes">${md.render(notes)}</aside>` : ""}</section>`;
      });
      return verticals.length > 1 ? `<section>${verticals.join("\n")}</section>` : verticals[0];
    });
    post.slides = post.slideList.join("\n");
    post.dir = dir;

    fs.writeFileSync(path.join(dir, "slides.html"), slidesPage(post));
    console.log(`✓ ${post.title}  →  /${post.slug}/  (${copied.size} files)`);
  }

  // Styles: every Obsidian CSS snippet plus any `css:` file a published note uses,
  // de-duplicated by content, so the site always matches the vault.
  const cssFiles = new Set();
  const snippetDir = path.join(VAULT, ".obsidian/snippets");
  if (fs.existsSync(snippetDir)) {
    for (const f of fs.readdirSync(snippetDir).sort()) if (f.endsWith(".css")) cssFiles.add(path.join(snippetDir, f));
  }
  for (const p of posts) {
    for (const c of [].concat(p.data.css || [])) {
      const f = resolveVaultFile(String(c), p.file);
      if (f) cssFiles.add(f); else console.warn(`! ${p.name}: missing css ${c}`);
    }
  }
  const seen = new Set();
  const userCss = [...cssFiles].map((f) => fs.readFileSync(f, "utf8")).filter((c) => !seen.has(c.trim()) && seen.add(c.trim()));
  // @import must come first in a stylesheet
  const imports = [];
  const rest = userCss.map((c) => c.replace(/@import\s+(?:url\([^)]*\)|"[^"]*"|'[^']*')[^;]*;/g, (m) => (imports.push(m), ""))).join("\n\n");
  fs.writeFileSync(path.join(OUT, "assets/user.css"), [...new Set(imports)].join("\n") + "\n" + rest);

  for (const f of ["base.css", "site.css", "slides.css", "share.js"]) fs.copyFileSync(path.join(ROOT, "theme", f), path.join(OUT, "assets", f));
  fs.copyFileSync(path.join(ROOT, "node_modules/highlight.js/styles/github.min.css"), path.join(OUT, "assets/hljs.css"));
  // Site logo / favicon set (the tab icon instead of the browser's default globe).
  for (const f of ["favicon.ico"]) fs.copyFileSync(path.join(ROOT, "theme", f), path.join(OUT, f));
  for (const f of ["logo.png", "favicon-32x32.png", "favicon-16x16.png", "apple-touch-icon.png"]) {
    fs.copyFileSync(path.join(ROOT, "theme", f), path.join(OUT, "assets", f));
  }

  await renderOg(posts);
  for (const post of posts) {
    fs.writeFileSync(path.join(post.dir, "index.html"), postPage(post));
    if (config.url) post.slideList.forEach((html, i) => {
      const d = path.join(post.dir, "s", String(i + 1));
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "index.html"), sharePage(post, i + 1, html));
    });
  }

  const header = path.join(ROOT, "theme/header.jpg");
  if (fs.existsSync(header)) fs.copyFileSync(header, path.join(OUT, "assets/header.jpg"));
  const profileFile = path.join(ROOT, "profile.md");
  if (fs.existsSync(profileFile)) {
    fs.mkdirSync(path.join(OUT, "profile"), { recursive: true });
    fs.writeFileSync(path.join(OUT, "profile/index.html"), profilePage(profileFile));
  }

  if (config.followItAction) {
    fs.mkdirSync(path.join(OUT, "subscribe"), { recursive: true });
    fs.writeFileSync(path.join(OUT, "subscribe/index.html"), subscribePage());
  }
  writeFeed(posts);
  // Only a real publish pins the date in the vault; dry runs leave the notes alone.
  if (process.env.PERSIST_FEED === "1" && pendingPublished.length) {
    for (const { file, value } of pendingPublished) {
      const raw = fs.readFileSync(file, "utf8");
      const updated = setFrontmatterField(raw, "published", value);
      if (updated !== raw) fs.writeFileSync(file, updated);
    }
    console.log(`Pinned published date on ${pendingPublished.length} note(s)`);
  }

  fs.writeFileSync(path.join(OUT, "index.html"), indexPage(posts));
  fs.writeFileSync(path.join(OUT, ".nojekyll"), "");
  console.log(`\nBuilt ${posts.length} post(s) into ${path.relative(process.cwd(), OUT) || OUT}`);
}

await build();
