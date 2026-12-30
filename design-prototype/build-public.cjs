const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { gzipSync } = require("node:zlib");
const es = require("esbuild");
const sharp = require("sharp");
const subsetFont = require("subset-font");
const { files, cities, bundle, styles, gameStyles, license } = require("./build-common.cjs");

const output = path.join(__dirname, "dist");
const urls = {};
const manifest = {};
const critical = new Set();
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function write(file, bytes, type) {
  fs.writeFileSync(path.join(output, file), bytes);
  const meta = { type, size: bytes.length };
  if (type.startsWith("text/") || type === "image/svg+xml" || type === "application/wasm") {
    const compressed = gzipSync(bytes, { level: 9, memLevel: 6 });
    fs.writeFileSync(path.join(output, file + ".gz"), compressed);
    meta.gzip = compressed.length;
  }
  manifest[file] = meta;
  return "/" + file;
}

function cardPhotoModule() {
  const fileset = (name) => {
    const base = "node_modules/@mediapipe/tasks-vision/wasm/vision_wasm_" + name;
    return {
      wasmLoaderPath: asset("js", fs.readFileSync(base + ".js"), "text/javascript; charset=utf-8"),
      wasmBinaryPath: asset("wasm", fs.readFileSync(base + ".wasm"), "application/wasm"),
    };
  };
  const model = fs.readFileSync("card-assets/selfie-multiclass.tflite");
  if (digest(model) !== "c6748b1253a99067ef71f7e26ca71096cd449baefa8f101900ea23016507e0e0") throw Error("Проверьте модель выделения одежды");
  // Google MediaPipe Pose Landmarker Lite, float16 version 1 (Apache-2.0).
  // https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task
  const pose = fs.readFileSync("card-assets/pose-landmarker-lite.task");
  if (digest(pose) !== "59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a") throw Error("Проверьте модель определения позы");
  const notice = asset("txt", fs.readFileSync("card-assets/LICENSE.txt"), "text/plain; charset=utf-8");
  const assets = {
    model: asset("tflite", model, "application/octet-stream"),
    pose: asset("task", pose, "application/octet-stream"),
    simd: fileset("internal"), fallback: fileset("nosimd_internal"),
  };
  const [script] = es.buildSync({ entryPoints: ["editor/card-generation.js"], bundle: true, format: "esm", minify: true, write: false,
    define: { "process.env.RADIO_CARD_PHOTO_ASSETS": JSON.stringify(assets) },
    banner: { js: `/*! MediaPipe and Selfie Multiclass and Pose Landmarker models by Google. Apache-2.0: ${notice} */` },
  }).outputFiles;
  return asset("js", Buffer.from(script.contents), "text/javascript; charset=utf-8");
}

function asset(ext, bytes, type, initial) {
  const file = "assets/" + digest(bytes) + "." + ext;
  if (initial) critical.add(file);
  return write(file, bytes, type);
}

// First paint uses the calendar faces and the same winter artwork as the player poster.
// Keep all task media in their original formats, outside the initial resource list.
const widths = {
  "img/kv/ball-blue.webp": 120,
  "img/kv/ball-frost.webp": 120,
  "img/kv/mic.webp": 288,
  "img/kv/snow.webp": 1200,
  "img/kv/frost.webp": 354,
};
for (let n = 1; n <= 12; n++) widths["img/dv2/d" + n + ".webp"] = n === 7 ? 408 : 240;

const chars = (start, count) => Array.from({ length: count }, (_, n) => String.fromCharCode(start + n)).join("");
const alphabet = chars(32, 95) + chars(0x410, 64) + "Ёё «»№—–…·“”’₽";

// Keep repeated region names out of the bundle and group like values for gzip.
// Restore the original row order exactly: participant profiles store city indices.
function cityTableScript() {
  const areas = [], names = [], areaIds = [], lat = [], lon = [];
  for (const [name, region, district, latitude, longitude] of cities) {
    let id = areas.findIndex(([r, d]) => r === region && d === district);
    if (id === -1) id = areas.push([region, district]) - 1;
    names.push(name);
    areaIds.push(id);
    lat.push(latitude);
    lon.push(longitude);
  }
  const data = JSON.stringify([areas, names, areaIds, lat, lon]);
  return `(([areas,names,ids,lat,lon])=>names.map((n,i)=>[n,...areas[ids[i]],lat[i],lon[i]]))(${data})`;
}

async function build() {
  fs.mkdirSync(path.join(output, "assets"), { recursive: true });
  for (const [key, { bytes, mime }] of Object.entries(files)) {
    if (widths[key]) {
      const thumbnail = await sharp(bytes).resize({ width: widths[key], withoutEnlargement: true })
        .avif({ quality: 62, effort: 6 }).toBuffer();
      urls[key] = asset("avif", thumbnail, "image/avif", true);
    } else if (mime === "font/woff2") {
      const font = await subsetFont(bytes, alphabet, {
        targetFormat: "woff2", noHinting: true, keepFeatures: [],
      });
      // Compact is loaded on demand when exporting a quiz postcard.
      urls[key] = asset("woff2", font, mime, !key.startsWith("fonts/MTSCompact-"));
    } else {
      urls[key] = asset(path.extname(key).slice(1), bytes, mime,
        key === "img/kv/mts-logo.webp" || key === "img/ui/select-chevron.svg");
    }
  }
  const css = styles(urls).replaceAll("@font-face {", "@font-face { font-display: swap;");
  const style = asset("css", Buffer.from(es.transformSync(css, { loader: "css", minify: true }).code),
    "text/css; charset=utf-8", true);
  urls["games.css"] = asset("css", Buffer.from(es.transformSync(gameStyles(urls), { loader: "css", minify: true }).code),
    "text/css; charset=utf-8", false);
  // The dialog loads its client on demand. Share the page's React runtime via the component factory.
  const support = es.buildSync({ entryPoints: ["support.jsx"], bundle: true, format: "esm",
    jsxFactory: "h", minify: true, write: false }).outputFiles[0].contents;
  const moduleUrl = asset("js", Buffer.from(support), "text/javascript; charset=utf-8", false);
  const confetti = es.buildSync({ entryPoints: ["confetti-game.jsx"], bundle: true, format: "esm",
    jsxFactory: "h", minify: true, write: false }).outputFiles[0].contents;
  const confettiUrl = asset("js", Buffer.from(confetti), "text/javascript; charset=utf-8", false);
  const mapVote = es.buildSync({ entryPoints: ["map-votes.jsx"], bundle: true, format: "esm",
    jsxFactory: "h", jsxFragment: "Fragment", minify: true, write: false }).outputFiles[0].contents;
  const mapVoteUrl = asset("js", Buffer.from(mapVote), "text/javascript; charset=utf-8", false);
  const js = "const ART=" + JSON.stringify(urls) + ",CITIES=" + cityTableScript() + ";\n" + bundle(moduleUrl, cardPhotoModule(), confettiUrl, mapVoteUrl)
    + "\n/*! " + license.replaceAll("*/", "* /") + " */\n";
  const script = asset("js", Buffer.from(js), "text/javascript; charset=utf-8", true);

  const shells = ["index.html", "email.html"];
  for (const file of shells) {
    const html = `<!doctype html><html lang="ru"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex">
<meta name="theme-color" content="#c5bdf4"><meta name="radio-local" content="public-preview">
${file === "email.html" ? '<meta name="radio-accounts" content="email">' : ""}
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; media-src 'self' https: data: blob:; connect-src 'self' data: blob:; frame-src https:; form-action 'none'; base-uri 'none';">
<title>Новогодняя распаковка — Радио МТС</title>
<link rel="icon" href="${urls["img/kv/mts-logo.webp"]}"><link rel="stylesheet" href="${style}">
<script defer src="${script}"></script></head><body>
<div id="root"><div class="intro"><h1>Новогодняя<br>распаковка</h1>
<noscript>Для участия включите JavaScript.</noscript></div></div></body></html>`;
    write(file, Buffer.from(html), "text/html; charset=utf-8");
  }
  const shellBytes = Math.max(...shells.map((key) => manifest[key].gzip));
  const startup = Array.from(critical).reduce((sum, key) => sum + (manifest[key].gzip ?? manifest[key].size), shellBytes);
  console.log("Public HTML (gzip):", shellBytes, "bytes. Initial resources incl. HTML:", startup, "bytes.");
  if (shellBytes > 50 * 1024 || startup > 360 * 1024) throw Error("Превышен бюджет загрузки сайта");
  fs.writeFileSync(path.join(output, "manifest.json"), JSON.stringify({ files: manifest, critical: [...critical] }));
}

build().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
