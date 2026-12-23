import { useState, useRef, useEffect, useLayoutEffect } from "react";
import { flushSync } from "react-dom";
import { RefreshCw, LoaderCircle } from "lucide-react";
import { radioStream } from "./media-config.mjs";
import { startInteraction } from "./telemetry";

const initialRadioVolume = 40;

// Each new connection starts at the live edge. Release the old Icecast connection
// on pause, even if it is still buffering, and ignore events from stale requests.
export function useRadioStream() {
  const audio = useRef(null),
    timeout = useRef(),
    trace = useRef(),
    previousLevel = useRef(initialRadioVolume);
  const [level, setLevel] = useState(initialRadioVolume),
    [status, setStatus] = useState("idle");
  function release() {
    clearTimeout(timeout.current);
    trace.current?.finish("cancelled");
    trace.current = null;
    const old = audio.current;
    audio.current = null;
    if (!old) return;
    old.pause();
    old.removeAttribute("src");
    old.load();
  }
  useEffect(() => {
    const hide = () => {
      release();
      setStatus("idle");
    };
    window.addEventListener("pagehide", hide);
    return () => {
      window.removeEventListener("pagehide", hide);
      release();
    };
  }, []);
  function stop() {
    release();
    setStatus("idle");
  }
  function applyLevel(player, value) {
    player.muted = value === 0;
    try {
      player.volume = value / 100;
    } catch {
      /* Hardware volume on some mobile browsers. */
    }
  }
  function volume(value) {
    if (value) previousLevel.current = value;
    setLevel(value);
    if (audio.current) applyLevel(audio.current, value);
  }
  function start(url = radioStream) {
    release();
    trace.current = startInteraction("radio_start");
    const player = new Audio();
    audio.current = player;
    const whenCurrent = (callback) => () => {
      if (audio.current === player) callback();
    };
    const fail = whenCurrent(() => {
      trace.current?.finish("failed");
      release();
      setStatus("error");
    });
    const buffer = whenCurrent(() => {
      setStatus("loading");
      clearTimeout(timeout.current);
      timeout.current = setTimeout(fail, 18000);
    });
    player.onplaying = whenCurrent(() => {
      clearTimeout(timeout.current);
      trace.current?.finish();
      setStatus("playing");
    });
    player.onwaiting = buffer;
    player.onended = player.onerror = fail;
    player.onpause = whenCurrent(stop);
    applyLevel(player, level);
    // Remove the video frame before the radio starts playing.
    flushSync(buffer);
    player.src = url;
    player.play().catch(fail);
  }
  return {
    start,
    stop,
    level,
    volume,
    mute: () => volume(level ? 0 : previousLevel.current),
    status,
    active: status === "loading" || status === "playing",
  };
}

// COMDI replaces its script tag with an iframe. Give it a dedicated document
// and a stable mount across React rerenders and changes in player dimensions.
const watchId = process.env.COMDI_WATCH_KEY;
const widgetId = process.env.COMDI_WIDGET_KEY;
// A sandboxed srcdoc gives nested frames an opaque origin and breaks COMDI's API.
// On the local site, keep the player on the provider's origin, separate from /admin.
const comdiFrame = `https://broadcast.comdi.com/widget/${watchId}/broadcast?lang=ru&widgetKey=${widgetId}`;
const comdiDocument = `<!doctype html><html lang="ru"><head>
<meta charset="utf-8"><meta name="referrer" content="no-referrer">
<style>html,body,iframe{border:0;margin:0;padding:0;width:100%!important;height:100%!important;display:block;overflow:hidden}body{background:#242045}</style></head>
<body><script>
function report(state){parent.postMessage({channel:'mts-comdi',state:state},'*')}
window.addEventListener('load',function(){
  const widget=document.querySelector('iframe[data-watchKey]');
  if(widget) {widget.title='Видеотрансляция Радио МТС';report('ready')}
});
window.addEventListener('message',function(event){
  if(event.origin==='https://broadcast.comdi.com' && event.source===document.querySelector('iframe')?.contentWindow)report('ready');
});
</script>
<script src="https://broadcast.comdi.com/widget/static/js/embed-player.js" lang="ru" data-watchKey="${watchId}" data-widgetKey="${widgetId}" onerror="report('error')"></script>
<script>
document.addEventListener('load',function(event){
  if(event.target.tagName==='IFRAME'){event.target.title='Видеотрансляция Радио МТС';report('ready')}
},true);
</script></body></html>`;

export function ComdiPlayer({ isolate = false }) {
  if (!watchId || !widgetId) {
    return (
      <>
        <img className="studio" src={ART["img/studio.webp"]} alt="" />
        <span className="reconnect">Видеотрансляция пока не подключена</span>
      </>
    );
  }
  return <ConnectedPlayer isolate={isolate} />;
}

function ConnectedPlayer({ isolate }) {
  const player = useRef(null),
    trace = useRef(null),
    [status, change] = useState("loading"),
    [attempt, retry] = useState(0);
  useLayoutEffect(() => {
    const measurement = startInteraction("video_ready");
    trace.current = measurement;
    return () => measurement.finish("cancelled");
  }, [attempt, isolate]);
  function ready(state) {
    trace.current?.finish(state === "ready" ? "ok" : "failed");
    change(state);
  }
  useLayoutEffect(() => {
    if (status !== "loading") return;
    const timer = setTimeout(() => ready("error"), 20000);
    if (isolate) return () => clearTimeout(timer);
    function receive(e) {
      if (!player.current || e.source !== player.current.contentWindow || e.data?.channel !== "mts-comdi")
        return;
      if (e.data.state === "ready" || e.data.state === "error") {
        clearTimeout(timer);
        ready(e.data.state);
      }
    }
    window.addEventListener("message", receive);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("message", receive);
    };
  }, [attempt, isolate, status]);
  return (
    <>
      {status !== "error" && (
        <iframe
          className="comdiPlayer"
          key={attempt}
          ref={player}
          title="Видеоэфир МТС · COMDI"
          allowFullScreen
          allow="autoplay; fullscreen; picture-in-picture"
          referrerPolicy="no-referrer"
          sandbox={isolate ? "allow-scripts allow-same-origin allow-presentation" : undefined}
          src={isolate ? comdiFrame : undefined}
          srcDoc={isolate ? undefined : comdiDocument}
          onLoad={isolate ? () => ready("ready") : undefined}
          onError={() => ready("error")}
        />
      )}
      {status === "loading" && (
        <div role="status" className="reconnect comdiLoading">
          <LoaderCircle />
          Подключаем видео…
        </div>
      )}
      {status === "error" && (
        <button
          className="reconnect"
          onClick={() => {
            change("loading");
            retry((v) => v + 1);
          }}
        >
          <RefreshCw />
          Видео недоступно. Повторить
        </button>
      )}
    </>
  );
}
