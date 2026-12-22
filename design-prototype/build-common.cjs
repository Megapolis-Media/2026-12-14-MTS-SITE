const fs = require("fs"),
  path = require("path"),
  es = require("esbuild");
const { comdi } = require("./media-config.mjs");
const { profileCities } = require("./editor/profile-cities.mjs");
const widget = fs.existsSync(".env.local")
  ? require("node:util").parseEnv(fs.readFileSync(".env.local", "utf8"))
  : {};
function embedId(name) {
  const value = process.env[name] ?? widget[name] ?? "";
  if (!/^[a-zA-Z0-9_-]{0,128}$/.test(value)) throw Error("Проверьте " + name);
  return value;
}
const watchOverride = embedId("COMDI_WATCH_KEY");
const widgetOverride = embedId("COMDI_WIDGET_KEY");
if (!!watchOverride !== !!widgetOverride) throw Error("Для COMDI нужны оба идентификатора");
const watchId = watchOverride || comdi.watchKey;
const widgetId = widgetOverride || comdi.widgetKey;
const studioPhone = process.env.STUDIO_PHONE || widget.STUDIO_PHONE || "8 800 200 08 30";
if (!/^[\d+() -]{5,32}$/.test(studioPhone)) throw Error("Проверьте STUDIO_PHONE");
const files = {};
for (const entry of fs.readdirSync("assets", { recursive: true })) {
  const key = entry.split(path.sep).join("/");
  const name = "assets/" + key;
  if (fs.statSync(name).isFile()) {
    const mime = {
      woff2: "font/woff2",
      webp: "image/webp",
      jpg: "image/jpeg",
      png: "image/png",
      mp3: "audio/mpeg",
      wav: "audio/wav",
      svg: "image/svg+xml",
    }[key.split(".").pop()];
    if (mime) files[key] = { mime, bytes: fs.readFileSync(name) };
  }
}
const cities = profileCities.map((city) => [
  city.name,
  city.region?.fullname || city.name,
  city.region?.district ?? "Центральный",
  city.coords?.lat ?? null,
  city.coords?.lon ?? null,
]);
const bundle = (supportModule = "", cardPhotoModule = "", confettiModule = "", mapVoteModule = "") => es.buildSync({
  entryPoints: ["prototype.jsx"],
  bundle: true,
  format: "iife",
  charset: "utf8",
  jsx: "automatic",
  minify: true,
  write: false,
  legalComments: "inline",
  define: {
    "process.env.NODE_ENV": '"production"',
    "process.env.RADIO_SUPPORT_MODULE": JSON.stringify(supportModule),
    "process.env.RADIO_CONFETTI_MODULE": JSON.stringify(confettiModule),
    "process.env.RADIO_MAP_VOTE_MODULE": JSON.stringify(mapVoteModule),
    "process.env.RADIO_CARD_PHOTO_MODULE": JSON.stringify(cardPhotoModule),
    "process.env.COMDI_WATCH_KEY": JSON.stringify(watchId),
    "process.env.COMDI_WIDGET_KEY": JSON.stringify(widgetId),
    "process.env.STUDIO_PHONE": JSON.stringify(studioPhone),
  },
}).outputFiles[0].text;
const styles = (urls, filename = "theme.css") => fs.readFileSync(filename, "utf8").replace(/url\(asset:([^)]+)\)/g, (_, key) => {
  if (!urls[key]) throw Error(key);
  return "url(" + urls[key] + ")";
});
const gameStyles = urls => ["stars.css", "pairs.css", "confetti.css", "warm.css", "globe.css"]
  .map(file => styles(urls, file)).join("\n");
const license = ["react", "react-dom", "lucide-react", "russia-cities-data"]
  .map((n) => n + "\n" + fs.readFileSync("node_modules/" + n + "/LICENSE", "utf8"))
  .join("\n");

module.exports = { files, cities, bundle, styles, gameStyles, license };
