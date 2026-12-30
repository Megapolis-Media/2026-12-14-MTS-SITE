import { createRoot } from "react-dom/client";
import {
  useState as state,
  useRef as ref,
  useEffect as effect,
  useLayoutEffect,
  createContext,
  createElement,
  Fragment,
  useContext,
  lazy,
  Suspense,
} from "react";
import {
  Play,
  Pause,
  Volume2,
  VolumeX,
  Mic,
  Maximize2,
  Minimize2,
  Send,
  LockKeyhole,
  Tv,
  ChevronRight,
  ChevronLeft,
  ChevronDown,
  X,
  Download,
  Heart,
  UserRound,
  RefreshCw,
  Copy,
  ArrowDown,
  SlidersHorizontal,
  Mail,
  Camera,
  ArrowLeft,
  Headphones,
  Clock,
  Check,
  CheckCircle2,
  Gift,
  LoaderCircle,
  Expand,
} from "lucide-react";
import {
  days,
  sample,
  questions,
  quizNoteTitles,
  quizResults,
  forecastStations,
  predictions,
  topics,
  storyPrizes,
  jingle,
  backgrounds,
  captions,
  messages,
} from "./content";
import { sound, stopSound, save, share, picture } from "./media";
import { createCardExamples } from "./card-examples";
import { createCardGallery } from "./card-gallery";
import { saveMedia } from "./download";
import { startInteraction } from "./telemetry";
import { mix, source } from "./jingle";
import {
  accountLogin, adminPreview, allowedEmail, linked, logoutAccount, publicPreview, RequestForm,
  usePortal, cardUrl, event as trackEvent,
} from "./editor/participant";
import { AccountGate, PasswordChangeForm, readAccountLink } from "./editor/account";
import { adminPreviewPath, cardIntakePausedMessage, chatModerator, documentUrl, keepPrepositions, regions as trackRegions, siteDocuments, storyLeaderLimit } from "./editor/shared.mjs";
import { AudioMap, TraditionForm, MapEditor, regions as mapRegions } from "./audioMap";
import { mapRegionOf, regionOf } from "./map-geography.mjs";
import { ComdiPlayer, useRadioStream } from "./broadcast";
import { chatProfanityError, storyMaxLength, storyMinLength, storyProfanityError, storyTextError } from "./story-text.mjs";
import { gameRewardFlags, previewPhoneGroups } from "./game-rewards.mjs";
import { createConfetti, createWarm, createGlobe, createStars, createPairs } from "./confetti-game";
const Ctx = createContext(null),
  useDemo = () => useContext(Ctx);
const cardPhotoModule = process.env.RADIO_CARD_PHOTO_MODULE;
const cardFlow = () => import(cardPhotoModule);
const kv = (k) => ART["img/kv/" + k + ".webp"],
  door = (n, s = "d") => ART["img/dv2/" + s + n + ".webp"];
const sleep = (t) => new Promise((r) => setTimeout(r, t)),
  short = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const range = (n) => Array.from({ length: n }, (_, i) => i + 1),
  stamp = () =>
    new Date().toLocaleTimeString("ru-RU", {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "Europe/Moscow",
    });
const doorSymbols = {
  1: "img/dv2/time.png",
  2: "img/dv2/music.png",
  3: "img/dv2/time-forecast.png",
  4: "img/dv2/megafon.png",
  5: "img/dv2/music.png",
  6: "img/dv2/growth.png",
  7: "img/dv2/location.svg",
  8: "img/dv2/podcast.png",
  9: "img/dv2/podcast.png",
  10: "img/dv2/podcast.png",
  11: "img/dv2/podcast.png",
  12: "img/dv2/present.png",
};
const doorBackColors = [
  "#b3b7f5", "#63a1fa", "#e31d20", "#3f65f2", "#d50712", "#cec9e3",
  "#99a7fb", "#dad5f3", "#df0f24", "#c6cbfb", "#2f81ff", "#c1c4fc",
];
const labels = {
  how: ["Как участвовать", "Три шага"],
  air: ["", "Хочу в\u00a0эфир!"],
  request: ["Радио МТС", "Заявка на эфир"],
  greetings: ["Радио МТС", "Передать привет"],
  profile: ["Участник", "Мой профиль"],
  help: ["Обратная связь", "Техническая поддержка"],
  login: [
    "Новогодний радиоэфир",
    "Вход",
    "Войди с помощью рабочей почты, чтобы открыть новогодние окошки, слушать эфир и общаться в чате.",
  ],
  review: ["Дизайн-прототип", "Сценарии"],
  logout: ["Мой профиль", "Выйти из аккаунта?"],
  policy: ["Документы", "Политика конфиденциальности"],
  rules: ["Документы", siteDocuments.rules],
  consent: ["Документы", siteDocuments.consent],
  reset: ["Дизайн-прототип", "Начать заново?"],
  gallery: ["Мой профиль", "Мои открытки"],
  connection: ["Подключение", "Нет связи"],
  chat: ["Эфир", "Чат эфира"],
  traditions: ["23 декабря · Прямой эфир", "Поделиться традицией"],
  mapEditor: ["Дизайн-прототип · №7", "Пульт редакции"],
};
function blank() {
  return {
    user: sample,
    visited: [],
    done: [],
    songs: [],
    stories: [],
    guesses: {},
    phoneGroups: linked ? {} : previewPhoneGroups(),
    starsWon: false,
    pairsWon: false,
    confettiWon: false,
    warmWon: false,
    globeWon: false,
    cards: [],
    hiddenCards: [],
    hiddenCardTimes: [],
    posts: [],
    chatDraft: "",
    chatMode: "normal",
    cardTimes: [],
    forecasts: {},
    likes: [],
    job: null,
    quiz: null,
    mix: null,
  };
}
function Btn({ children, soft, variant = soft ? "secondary" : "", styleName = "", ...props }) {
  return (
    <button type="button" className={["button", variant, styleName].filter(Boolean).join(" ")} {...props}>
      {children}
    </button>
  );
}
function Line({ title, children }) {
  return (
    <label className="line">
      <span>{title}</span>
      {children}
    </label>
  );
}
function ErrorText({ text, id }) {
  return text ? (
    <p id={id} role="alert" className="error">
      {keepPrepositions(text)}
    </p>
  ) : null;
}
function Loader({ text }) {
  return (
    <div className="load" role="status">
      <LoaderCircle />
      {text}
    </div>
  );
}
function Intro({ exit }) {
  effect(() => {
    let tm = setTimeout(exit, short() ? 15 : 1150);
    return () => clearTimeout(tm);
  }, []);
  return (
    <div className="intro" onClick={exit}>
      <Wave />
      <h1>
        Новогодняя
        <br />
        распаковка
      </h1>
      <p>12 окошек новогоднего эфира</p>
    </div>
  );
}
function Wave() {
  return (
    <span className="wave">
      {range(9).map((i) => (
        <i key={i} style={{ animationDelay: -i * 0.18 + "s" }} />
      ))}
    </span>
  );
}
const reviewing =
  window.parent !== window && location.href === "about:srcdoc" && window.name === "mts-review";
if ("scrollRestoration" in history) history.scrollRestoration = "manual";
const toTop = () => {
  window.scrollTo(0, 0);
  requestAnimationFrame(() => window.scrollTo(0, 0));
};
const emptyMap = () => ({ votes: [], files: {}, traditions: [] });
const previewDoor = adminPreview && Number(new URLSearchParams(location.search).get("door"));
function App() {
  const [scene, setScene] = state(0),
    [s, set] = state(blank),
    [mapData, setMapData] = state(emptyMap),
    [authLink, setAuthLink] = state(() => accountLogin ? readAccountLink() : null),
    [screen, change] = state(authLink ? "accountLink" : range(12).includes(previewDoor) ? previewDoor : null),
    [intro, start] = state(!adminPreview),
    [phase, mode] = state(0),
    [big, grow] = state(false),
    [notice, note] = state(""),
    [offline, down] = state(false),
    [playing, listen] = state(""),
    [jobError, setJobError] = state(false);
  const radio = useRadioStream();
  const timer = ref(),
    session = ref(0),
    before = ref(null),
    historyOpen = ref(false),
    opener = ref(null),
    requestClose = ref(null),
    account = ref(sample.email);
  const identify = (user) => {
    let key = norm(user.email);
    if (account.current !== key) {
      account.current = key;
      session.current++;
      set({
        ...blank(),
        user,
        ...(mapData.votes.some((x) => x.account === key) ? { done: [7], visited: [7] } : {}),
      });
      setJobError(false);
    } else patch({ user });
  };
  const patch = (o) => set((old) => ({ ...old, ...(typeof o === "function" ? o(old) : o) }));
  const cardRun = ref(null);
  effect(() => () => cardRun.current?.abort(), [s.user?.email]);
  const notify = (m) => {
    clearTimeout(timer.current);
    note(m);
    timer.current = setTimeout(() => note(""), 3000);
  };
  function resetAdvent(email) {
    cardRun.current?.abort();
    session.current++;
    setScene((value) => value + 1);
    setJobError(false);
    patch({
      visited: [], done: [], songs: [], stories: [], guesses: {}, cards: [], cardTimes: [], hiddenCards: [], hiddenCardTimes: [],
      quiz: null, forecasts: {}, lastForecastStation: undefined, mix: null, job: null, jobMessage: undefined,
      phoneGroups: linked ? {} : previewPhoneGroups(),
      starsWon: false, pairsWon: false, confettiWon: false, warmWon: false, globeWon: false,
      cardPreview: null, cardTiming: null, cardViewedJob: null,
    });
    setMapData((old) => ({ ...old, votes: old.votes.filter((vote) => vote.account !== norm(email)) }));
  }
  const portal = usePortal(s.user, mode, patch, setMapData, notify, (member) => identify(member || sample), resetAdvent);
  const videoAvailable = portal.config.visibility !== "off" && (portal.config.visibility !== "live" || (phase >= 8 && phase <= 12));
  const videoPriority = portal.videoFirst && videoAvailable;
  useLayoutEffect(() => {
    if (videoPriority) radio.stop();
  }, [videoPriority]);
  function stop() {
    radio.stop();
    stopSound();
    listen("");
  }
  const home = () => {
    before.current = null;
    change(null);
    note("");
    if (historyOpen.current) {
      historyOpen.current = false;
      history.back();
    }
    setTimeout(() => opener.current?.focus({ preventScroll: true }), 35);
  };
  const go = (id) => {
    if (!id) {
      home();
      return;
    }
    if (!screen) {
      opener.current = document.activeElement;
      if (!reviewing && !historyOpen.current) {
        try {
          history.pushState({ proto: true }, "", "#preview");
          historyOpen.current = true;
        } catch {}
      }
    }
    before.current = screen;
    change(id);
    note("");
  };
  const leave = () => {
    if (screen === "login" || screen === "accountLink") return;
    if (["rules", "consent", "policy", "help", "reset", "logout", "gallery", "password"].includes(screen) && before.current) {
      change(before.current);
      before.current = null;
      return;
    }
    home();
  };
  effect(() => {
    if (accountLogin && portal.memberReady && !s.user?.verified && screen === null) change("login");
    if (accountLogin && s.user?.verified && screen === "login") change(null);
  }, [portal.memberReady, s.user?.verified, screen]);
  effect(() => {
    let onBack = () => {
      if (!historyOpen.current || !requestClose.current) return;
      try {
        history.pushState({ proto: true }, "", "#preview");
      } catch {
        historyOpen.current = false;
      }
      requestClose.current();
    };
    window.addEventListener("popstate", onBack);
    return () => window.removeEventListener("popstate", onBack);
  }, []);
  const complete = (n, o = {}, digits) => patch((old) => ({
    ...o,
    ...(/^\d{2}$/.test(digits) && gameRewardFlags[n - 8] ? {
      phoneGroups: { ...old.phoneGroups, [gameRewardFlags[n - 8]]: digits },
    } : {}),
    done: [...new Set([...old.done, n])],
  }));
  const visit = (n) => {
    const trace = startInteraction("door_" + n);
    patch((old) => ({ visited: [...new Set([...old.visited, n])] }));
    trackEvent("doorOpen", n);
    go(n);
    if (trace.id) requestAnimationFrame(() => requestAnimationFrame(() => trace.finish()));
  };
  const phaseTo = (v, open = null) => {
    stop();
    down(false);
    mode(v);
    grow(false);
    if (open) {
      if (typeof open === "number") visit(open);
      else go(open);
      before.current = null;
    } else home();
    toTop();
  };
  const live = phase >= 8 && phase <= 12,
    after = phase === 13,
    available = (n) => n === 12 && linked ? portal.config.final === true :
      !phase || n <= phase || (n === 4 && Boolean(s.publishedStories?.length)),
    closed = (n) => n === 12 && linked ? !portal.config.final : after || (n > 7 && n < phase && n < 12);
  const reset = () => {
    if (linked) {
      location.reload();
      return;
    }
    draft = { ...sample };
    loginStep = null;
    account.current = sample.email;
    session.current++;
    set(blank());
    setMapData(emptyMap());
    setJobError(false);
    phaseTo(0);
    start(true);
  };
  const create = async (photo, bg, tx, fail, ai = null) => {
    if (cardRun.current && !cardRun.current.signal.aborted) return;
    const controller = new AbortController();
    cardRun.current = controller;
    const { signal } = controller;
    const token = session.current;
    const measurement = startInteraction("card_ready");
    const generation = startInteraction("card_generate", measurement.id);
    patch({ job: "Готовим открытку…", jobMessage: "", cardTiming: null, cardPreview: null });
    let objectUrl, generatedUrl, job, cardTiming;
    try {
      if (fail) throw Error();
      if (photo instanceof File) objectUrl = URL.createObjectURL(photo);
      if (ai) {
        const { generateCardPhoto } = await cardFlow();
        const result = await generateCardPhoto({
          url: objectUrl || photo, bg, tx, signal, interactionId: generation.id, resume: ai.resume, photoOnly: ai.photoOnly, mode: ai.mode, provider: ai.provider,
          update: (job) => { if (token === session.current && !signal.aborted) patch({ job }); },
        });
        job = result.job;
        cardTiming = result.timing;
        if (result.image) generatedUrl = URL.createObjectURL(result.image);
        if (job?.cardHidden) {
          if (token === session.current && !signal.aborted) {
            patch({ job: null, cardPreview: null, cardViewedJob: job.id });
            notify("Эта открытка скрыта. Её можно восстановить в профиле");
          }
          generation.finish();
          measurement.finish();
          return;
        }
      }
      const postcard = job?.mode === "postcard";
      let file = job?.cardId ? cardUrl(job.cardId) : null;
      if (!file && !postcard) {
        const autoCenter = (job ? job.layout?.autoCenter : portal.config.cardProcessing?.autoCenter) === true;
        file = await picture(6, { photo: generatedUrl || objectUrl || photo, bg, tx, cutout: Boolean(generatedUrl), autoCenter });
      }
      generation.finish();
      if (token !== session.current || signal.aborted) return;
      if ((linked || job?.adminTest) && !job?.cardId) {
        patch({ job: "Сохраняем открытку в профиле…" });
        const data = postcard
          ? { generationJob: job.id, text: captions[job.layout?.tx] }
          : { text: captions[tx], media: file, ...(job ? { generationJob: job.id } : {}) };
        const { id } = job?.adminTest
          ? await (await cardFlow()).saveAdminCard(data, signal, measurement.id)
          : await portal.submit("cards", data, measurement.id);
        if (accountLogin || job?.adminTest) file = cardUrl(id);
      }
      if (token !== session.current || signal.aborted) return;
      setJobError(false);
      patch((old) => ({
        job: null,
        cardTiming,
        cardViewedJob: job?.id,
        cardPreview: job ? file : null,
        cards: old.cards.includes(file) ? old.cards : [file, ...old.cards],
        cardTimes: old.cards.includes(file) ? old.cardTimes : [stamp(), ...old.cardTimes],
        done: [...new Set([...old.done, 6])],
      }));
      measurement.finish();
      notify(accountLogin || job?.adminTest ? "Открытка готова и сохранена в профиле" : "Открытка готова");
    } catch (error) {
      if (token !== session.current || signal.aborted) return;
      generation.finish("failed");
      measurement.finish("failed");
      const message = error.message || "Не удалось создать открытку. Попробуй ещё раз.";
      patch({ job: "Ошибка", jobMessage: message, checkJob: error.refresh || error.temporary });
      setJobError(false);
      notify(message);
    } finally {
      if (cardRun.current === controller) cardRun.current = null;
      if (token !== session.current || signal.aborted) {
        generation.finish("cancelled");
        measurement.finish("cancelled");
      }
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      if (generatedUrl) URL.revokeObjectURL(generatedUrl);
    }
  };
  const modal = screen || (!s.user ? "login" : null);
  effect(() => {
    if (!reviewing) return;
    function showStep(e) {
      if (e.source !== window.parent || e.data?.project !== "mts-review") return;
      let n = e.data.step;
      if (
        ![
          "home",
          "login",
          "profile",
          "gallery",
          "how",
          "help",
          "air",
          "logout",
          "week",
          "show",
          "end",
          "chat",
          "lost",
          "review",
          "retry",
          "reject",
          "restart",
          "code",
          "final",
          "pause",
          "consent",
          "policy",
          "selection",
          "postgame",
          "traditions",
          "mapFinal",
          "mapEditor",
          ...range(12),
        ].includes(n)
      )
        return;
      if (n === "restart") return reset();
      setScene((v) => v + 1);
      start(false);
      if (!s.user) identify(sample);
      setJobError(n === "retry");
      patch({ chatMode: n === "reject" ? "reject" : n === "pause" ? "pause" : "normal" });
      if (typeof n === "number") return phaseTo(0, n);
      if (n === "login" || n === "code") {
        draft = { ...sample };
        loginStep = n === "code" ? Date.now() + 60000 : null;
      }
      if (n === "selection") {
        phaseTo(1);
        return;
      }
      if (n === "postgame") {
        phaseTo(10, 9);
        return;
      }
      if (n === "mapFinal") return phaseTo(8, 7);
      if (n === "traditions") return phaseTo(8, "traditions");
      if (n === "retry") return phaseTo(0, 6);
      if (n === "lost") {
        phaseTo(8);
        down(true);
        return;
      }
      if (n === "chat" || n === "reject" || n === "pause") return phaseTo(8, "chat");
      if (["home", "week", "show", "end", "final"].includes(n))
        return phaseTo({ home: 0, week: 5, show: 8, end: 13, final: 12 }[n]);
      phaseTo(0, n === "code" ? "login" : n);
    }
    window.addEventListener("message", showStep);
    return () => window.removeEventListener("message", showStep);
  });

  const ctx = {
    portal,
    mapData,
    setMapData,
    s,
    identify,
    requestClose,
    patch,
    complete,
    notify,
    go,
    leave,
    visit,
    home,
    authLink,
    dismissAuthLink() {
      setAuthLink(null);
      if (s.user?.verified) home();
      else change("login");
    },
    finishLogin(member, message) {
      identify(member);
      setAuthLink(null);
      if (loginRound) visit(loginRound);
      else home();
      loginRound = null;
      toTop();
      setTimeout(() => notify(message), 140);
    },
    phase,
    phaseTo,
    live,
    after,
    closed,
    available,
    big,
    grow,
    offline,
    down,
    radio,
    playing,
    listen,
    stop,
    reset,
    create,
    jobError,
    setJobError,
    notice,
    modal,
  };
  return (
    <Ctx.Provider value={ctx}>
      <div className="backdrop" />
      {s.user && (accountLogin && !s.user.verified ? (
        <div className="layout participant-guest">
          <header><img className="logo" src={kv("mts-logo")} alt="МТС" /></header>
        </div>
      ) : <HomePage key={scene} />)}
      {!modal && !reviewing && !publicPreview && (
        <button className="scenarios" onClick={() => go("review")} title="Сценарии прототипа">
          <SlidersHorizontal size={15} />
          Сценарии
        </button>
      )}
      {modal && <Modal key={scene + "-" + modal} id={modal} />}
      {!modal && notice && (
        <div className="toast" role="status">
          {keepPrepositions(notice)}
        </div>
      )}
      {intro && <Intro exit={() => start(false)} />}
    </Ctx.Provider>
  );
}
function DocumentLink({ kind, children, className, inline = false }) {
  const { portal, go } = useDemo();
  const text = children || siteDocuments[kind];
  const published = portal.documents.includes(kind);
  return published || inline ? (
    <a
      className={className}
      href={documentUrl(kind)}
      target={published ? "_blank" : undefined}
      rel={published ? "noopener" : undefined}
      onClick={published ? undefined : (event) => {
        event.preventDefault();
        go(kind);
      }}
    >
      {text}
    </a>
  ) : (
    <button type="button" className={className} onClick={() => go(kind)}>{text}</button>
  );
}
function HomePage() {
  const {
    portal: { config, videoFirst },
    s,
    go,
    live,
    after,
    big,
    phase,
  } = useDemo();
  const canAdmin = s.user.verified && s.user.admin;
  return (
    <div className={"layout " + (live ? "live " : "") + (big ? "expanded " : "") + (videoFirst ? "videoFirst" : "")}>
      <header className={canAdmin || adminPreview ? "staffHeader" : undefined}>
        <div className="broadcastBrand">
          <img className="logo" src={kv("mts-logo")} alt="МТС" />
          {videoFirst && <div className="advent broadcastHeading"><CalendarHeading /></div>}
        </div>
        <div className="broadcastHeaderControls"><div className="headerActions">
        <Btn soft styleName="guide" onClick={() => go("how")}>
          Как участвовать
        </Btn>
        <span className="date">
          <i />
          {keepPrepositions(live ? "В эфире" : after ? "Эфир завершён" : config.header)}
        </span>
        {adminPreview ? (
          <nav className="staffLinks" aria-label="Предпросмотр">
            <strong>Предпросмотр</strong>
            <a className="button secondary" href="/">На сайт</a>
            <a className="button" href="/admin">Админская панель</a>
          </nav>
        ) : canAdmin && (
          <nav className="staffLinks" aria-label="Инструменты администратора">
            <a className="button secondary" href={adminPreviewPath}>Предпросмотр</a>
            <a className="button" href="/admin">Админская панель</a>
          </nav>
        )}
        {!adminPreview && (!publicPreview || s.user.verified) && <div className="account">
          <button onClick={() => go("profile")} aria-label="Мой профиль">
            <UserRound />
            <span>
              {s.user.first} {s.user.last}
            </span>
            {s.job && <b className="jobDot" aria-label={s.job} />}
          </button>
          <Btn variant="alternate" onClick={() => go("logout")}>Выйти</Btn>
        </div>}
        </div>
        {videoFirst && <div className="broadcastRadio"><RadioBar compact /></div>}
        </div>
      </header>
      {adminPreview && <p className="staffPreviewNote">Тестовые действия остаются в предпросмотре.</p>}
      <div className="broadcastLayout">
        {big && <div className="expandedVid" aria-hidden="true" />}
        {videoFirst ? (
          <>
            <div className="broadcastHero">
              <div className="panel videoBox broadcastVideo" id="broadcast"><Broadcast /><VideoDetails /></div>
              <div className="broadcastRadio mobileBroadcastRadio"><RadioBar compact /></div>
              {config.chat && <div className="broadcastChat"><Chat /></div>}
              <main className="broadcastCalendar"><Calendar key={phase} hideHeading /></main>
            </div>
          </>
        ) : (
          <main>
            <Calendar key={phase} />
            <aside id="broadcast">
              <div className="panel videoBox"><Broadcast /><VideoDetails /></div>
              <RadioBar />
              {config.chat && <Chat />}
            </aside>
          </main>
        )}
      </div>
      <footer>
        <Btn soft onClick={() => go("how")}>Как участвовать</Btn>Новогодний радиоэфир <span>·</span>
        <DocumentLink kind="consent" />
        <span>·</span>
        <DocumentLink kind="rules" />
        {!adminPreview && <><span>·</span><button onClick={() => go("help")}>Техническая поддержка</button></>}
      </footer>
    </div>
  );
}
function VideoDetails() {
  const { portal: { config }, go } = useDemo();
  return (
    <div className="videoDetails">
      <strong>
        Видеотрансляция&nbsp;—{" "}
        {new Date(config.date + "T00:00:00+03:00").toLocaleDateString("ru-RU", {
          day: "numeric", month: "long", timeZone: "Europe/Moscow",
        }).replace(" ", "\u00a0")}
      </strong>
      <Btn onClick={() => go("air")}><Mic />Хочу в эфир</Btn>
    </div>
  );
}
function CalendarHeading() {
  return <>
    <h1>Новогодняя<br />распаковка</h1>
    <p>Заходи каждый день и открывай новое окошко!</p>
  </>;
}
function Calendar({ hideHeading = false }) {
  let { phase, s, available, closed, visit, notify, after } = useDemo();
  let [feature, show] = state(phase > 0 && phase <= 12 ? phase : 1),
    [active, turn] = state(0),
    [hovered, hover] = state(0),
    [locked, shake] = state(0),
    finger = ref(0),
    swiped = ref(false),
    tm = ref();
  effect(() => () => clearTimeout(tm.current), []);
  const previewOnly = (n) => s.user.verified && s.user.admin && (!available(n) || (closed(n) && !(n >= 8 && s.done.includes(n)) && !([4, 6].includes(n) && after)));
  function open(n) {
    if (active) return;
    if (previewOnly(n)) {
      location.assign(`${adminPreviewPath}?door=${n}`);
      return;
    }
    if (!available(n)) {
      shake(n);
      setTimeout(() => shake(0), 430);
      notify(
        "Окошко " +
          n +
          " откроется " +
          (n < 8
            ? n + 15 + " декабря"
            : n === 12
              ? "по команде режиссёра в эфире"
              : "23 декабря в\u00a0" + (n < 10 ? "0" : "") + n + ":00 МСК"),
      );
      return;
    }
    turn(n);
    tm.current = setTimeout(
      () => {
        turn(0);
        visit(n);
      },
      short() ? 0 : 450,
    );
  }
  function tile(n, hero = false) {
    const done = s.done.includes(n) && available(n);
    const seen = done || (s.visited.includes(n) && available(n));
    return (
      <button
        aria-label={
          "Окошко " +
          n +
          ". " +
          days[n][1] +
          (previewOnly(n) ? ", предпросмотр" : !available(n) ? ", закрыто" : done ? ", выполнено" : seen ? ", открыто" : "")
        }
        key={n}
        className={[
          "tile",
          seen ? "seen" : "",
          active === n ? "opening" : "",
          !available(n) ? "locked" : "",
          locked === n ? "shake" : "",
          hero ? (n === 6 || n === 12 ? "tall" : n === 7 ? "wide" : "") : "",
        ].join(" ")}
        style={{ "--door-back": doorBackColors[n - 1], gridArea: hero ? undefined : "n" + n }}
        onPointerMove={(e) => {
          if (e.pointerType === "mouse" && available(n)) hover(n);
        }}
        onPointerLeave={() => hover(0)}
        onClick={() => {
          if (!hero || !swiped.current) open(n);
        }}
      >
        {(seen || active === n || hovered === n) && <img src={door(n, "o")} alt="" />}
        {(seen || active === n) && <img className="symbol" src={ART[doorSymbols[n]]} alt="" />}
        <span className="leaf" aria-hidden="true">
          <img draggable="false" src={door(n)} alt="" />
        </span>
        {!available(n) && (
          <span className="lockedDate">
            <LockKeyhole />
            {previewOnly(n) ? "Предпросмотр" : n <= 7
              ? "Откроется " + (n + 15) + " декабря"
              : "Откроется в эфире"}
          </span>
        )}
      </button>
    );
  }
  function slide(d) {
    show((v) => ((v + 11 + d) % 12) + 1);
  }
  return (
    <section className="advent">
      {!hideHeading && <CalendarHeading />}
      <div
        className="feature"
        onTouchStart={(e) => {
          swiped.current = false;
          finger.current = e.touches[0].clientX;
        }}
        onTouchEnd={(e) => {
          let dx = e.changedTouches[0].clientX - finger.current;
          if (Math.abs(dx) > 40) {
            swiped.current = true;
            slide(dx < 0 ? 1 : -1);
          }
        }}
      >
        <button aria-label="Предыдущее окошко" onClick={() => slide(-1)}>
          <ChevronLeft />
        </button>
        {tile(feature, true)}
        <button aria-label="Следующее окошко" onClick={() => slide(1)}>
          <ChevronRight />
        </button>
      </div>
      <div className="board">
        {hideHeading ? <>
          <div className="boardRow">{range(12).slice(0, 6).map((n) => tile(n))}</div>
          <div className="boardRow">{range(12).slice(6, 11).map((n) => tile(n))}</div>
          {tile(12)}
        </> : range(12).map((n) => tile(n))}
        <div className="decor" aria-hidden="true">
          <div>
            <img src={kv("ball-frost")} />
          </div>
          <div>
            <img src={kv("ball-blue")} />
          </div>
          <img className="bigMic" src={kv("mic")} />
        </div>
      </div>
    </section>
  );
}
function Broadcast() {
  const {
    radio,
    offline,
    down,
    modal,
    live,
    big,
    grow,
    portal: { config },
  } = useDemo();
  // The widget owns its audio controls. Disconnect that frame while playing a
  // different source so two streams cannot play over one another.
  const interrupted =
    config.visibility === "off" ||
    (config.visibility === "live" && !live) ||
    radio.active ||
    offline ||
    [5, 7, 12, "mapEditor"].includes(modal);
  return (
    <div className={"cinema " + (interrupted ? "pre" : "")}>
      {!interrupted ? (
        config.video ? (
          <iframe
            className="comdiPlayer"
            title="Видеоэфир"
            sandbox="allow-scripts allow-presentation"
            allowFullScreen
            src={config.video}
          />
        ) : (
          <ComdiPlayer isolate={linked} />
        )
      ) : (
        <>
          <img className="pBall leftBall" src={kv("ball-blue")} alt="" />
          <img className="pBall rightBall" src={kv("ball-frost")} alt="" />
          <img className="posterMic" src={kv("mic")} alt="" />
          <b className="brandline">
            Новогодняя
            <br />
            распаковка
          </b>
          <img className="pLogo" src={kv("mts-logo")} alt="" />
          {offline ? (
            <button className="reconnect" onClick={() => down(false)}>
              <RefreshCw />
              Связь прервалась. Повторить
            </button>
          ) : (
            radio.active && (
              <button className="reconnect" onClick={radio.stop}>
                <Tv />
                Вернуться к видео
              </button>
            )
          )}
        </>
      )}
      <button
        className="playerSize"
        type="button"
        aria-label={big ? "Свернуть видеоплеер" : "Развернуть видеоплеер"}
        aria-expanded={big}
        onClick={() => {
          grow(!big);
          if (!big) window.scrollTo({ top: 0, behavior: short() ? "instant" : "smooth" });
        }}
      >
        {big ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}
      </button>
    </div>
  );
}

function RadioBar({ compact = false }) {
  const {
    radio,
    offline,
    down,
    stop,
    portal: { config },
  } = useDemo();
  const { status, level, volume, mute, active } = radio;
  const loading = status === "loading",
    error = status === "error";
  function toggle() {
    stop();
    if (active) return;
    if (offline) down(false);
    radio.start(config.stream);
  }
  return (
    <div className={"panel radio " + (active ? "on" : "")}>
      <button
        className="round"
        aria-label={
          loading
            ? "Отменить подключение"
            : active
              ? "Пауза"
              : error || offline
                ? "Повторить подключение к радио"
                : "Слушать эфир"
        }
        onClick={toggle}
        disabled={!config.stream && !active}
      >
        {loading ? (
          <LoaderCircle className="radioLoading" />
        ) : active ? (
          <Pause fill="currentColor" />
        ) : error || offline ? (
          <RefreshCw />
        ) : (
          <Play fill="currentColor" />
        )}
      </button>
      <div className="grow">
        <small>{compact ? "Радио МТС" : "Радио"}</small>
        <strong>{keepPrepositions(config.title)}</strong>
        <span role="status">
          {offline
            ? "Нет соединения"
            : error
              ? "Нет связи. Повторить"
              : loading
                ? "Подключаем радио…"
                : active
                  ? level
                    ? "Радио в эфире"
                    : "Звук выключен"
                  : keepPrepositions(config.subtitle)?.replace(/(?<![\p{L}\p{N}-])([аи]|но|или|не) +(?=[\p{L}\p{N}])/giu, "$1\u00a0")}
        </span>
      </div>
      <div className="volume">
        <button aria-label={level ? "Отключить звук" : "Включить звук"} onClick={mute}>
          {level ? <Volume2 /> : <VolumeX />}
        </button>
        <input
          type="range"
          min="0"
          max="100"
          aria-label="Громкость"
          style={{ "--volume-level": level / 100 }}
          value={level}
          onChange={(e) => volume(+e.target.value)}
        />
      </div>
    </div>
  );
}
function Chat({ large = false }) {
  const { portal, s, patch, phase, after, offline, go, down, notify } = useDemo(),
    [unread, badge] = state(0),
    [up, scrolled] = state(false),
    list = ref(),
    lastSeen = ref(),
    locked = phase !== 0 && phase <= 7 && !portal.videoFirst;
  const input = s.chatDraft,
    profanity = chatProfanityError(input),
    type = (chatDraft) => patch({ chatDraft }),
    mode = linked ? portal.config.chatMode : 0,
    onPause = mode === "paused" || s.chatMode === "pause",
    paused = onPause || !!s.blocked || !!s.chatBlocked || s.chatMode === "block",
    interval = Number.isInteger(mode) ? mode : 0;
  const [now, tick] = state(Date.now);
  const retryAt = s.chatRetryMode == null || s.chatRetryMode === mode ? s.chatRetryAt || 0 : 0;
  const nextSend = Math.max(retryAt,
    interval && s.chatSentAt ? s.chatSentAt + interval * 1000 - portal.clockOffset : 0);
  const remaining = Math.max(0, Math.ceil((nextSend - now) / 1000));
  effect(() => {
    if (!nextSend) return;
    let timer;
    function update() {
      const current = Date.now();
      tick(current);
      if (current < nextSend) timer = setTimeout(update, Math.min(1000, nextSend - current));
    }
    update();
    return () => clearTimeout(timer);
  }, [nextSend]);
  const hint = s.chatSending ? "Отправляем…"
    : remaining && retryAt > now ? s.chatError + " Можно повторить через " + remaining + " с."
    : remaining ? "Можно отправить через " + remaining + " с."
    : interval ? "Медленный режим · одно сообщение раз в " + interval + " с" : "";
  const chatStatus = offline ? "Нет связи" : after ? "Только чтение" : null;
  const bottom = () => {
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
    badge(0);
    scrolled(false);
  };
  useLayoutEffect(bottom, [large, phase, offline]);
  useLayoutEffect(() => {
    const previous = lastSeen.current;
    lastSeen.current = s.posts.at(-1)?.id;
    if (!up || s.posts.at(-1)?.mine) bottom();
    else {
      const added = s.posts.filter(post => post.id > previous).length;
      badge(n => n + added);
    }
  }, [s.posts.at(-1)?.id]);
  const post = (id) => {
    const text = id ? s.posts.find((message) => message.id === id)?.text || "" : input.trim();
    if (!text || paused || s.chatSending || nextSend > Date.now() || chatProfanityError(text)) return;
    if (linked) {
      if (offline) return notify("Нет связи. Текст сохранён");
      patch({ chatSending: true, chatRetryAt: 0 });
      portal.submit("chat", { text }).then(({ created }) => {
        patch(old => ({ chatDraft: old.chatDraft === input ? "" : old.chatDraft,
          chatSentAt: Math.max(old.chatSentAt || 0, created || Date.now() + portal.clockOffset) }));
      }).catch(e => {
        if (e.retryAfterSeconds) {
          const chatError = e.code === "CHAT_SLOW" ? "Медленный режим." : e.message;
          patch({ chatError, chatRetryMode: e.code === "CHAT_SLOW" ? mode : null,
            chatRetryAt: Date.now() + e.retryAfterSeconds * 1000 });
        } else notify(e.message);
      }).finally(() => patch({ chatSending: false }));
      return;
    }
    const key = id || Date.now();
    const status = offline ? "Ошибка сети" : "Отправляется",
      reject = s.chatMode === "reject";
    patch((st) => ({
      chatMode: offline ? st.chatMode : "normal",
      posts: id
        ? st.posts.map((m) => (m.id === key ? { ...m, status } : m))
        : [...st.posts, { id: key, text, status, time: stamp() }],
    }));
    if (!id) type("");
    const update = (status) =>
      patch((st) => ({ posts: st.posts.map((m) => (m.id === key ? { ...m, status } : m)) }));
    if (!offline) {
      setTimeout(() => update("На проверке"), 370);
      setTimeout(() => update(reject ? "Не опубликовано" : "Опубликовано"), 1900);
      if (!reject && !s.posts.some((x) => x.host))
        setTimeout(
          () =>
            patch((st) =>
              st.posts.some((m) => m.id === key) && !st.posts.some((m) => m.host)
                ? {
                    posts: [
                      ...st.posts,
                      {
                        host: true,
                        id: key + 0.5,
                        text: "Спасибо за приветы! Следующий вопрос уже в эфире.",
                        time: stamp(),
                      },
                    ],
                  }
                : {},
            ),
          3700,
        );
    }
  };
  const bubble = ([name, text, host, status, id, time], i) => (
    <div key={id || i} className={"bubble " + (host ? "host" : "") + (status ? " mine" : "")}>
      <b>{name.charAt(0)}</b>
      <div>
        <strong>
          {name}
          {host && name !== chatModerator ? " · Ведущие" : ""}
          <time>{time || "08:0" + i}</time>
        </strong>
        {text}
        {status && (
          <small>
            {keepPrepositions(status)}
            {status === "Ошибка сети" && (
              <button disabled={paused || offline || after} onClick={() => post(id)}>
                Повторить
              </button>
            )}
          </small>
        )}
      </div>
    </div>
  );
  return (
    <div className={"panel chat " + (large ? "large" : "")}>
      {!large && (
        <div className="chatTitle">
          <div className="grow">
            <strong>Чат эфира</strong>
            {chatStatus && <span className={offline ? "off" : ""}>{chatStatus}</span>}
          </div>
          <button aria-label="Развернуть чат" onClick={() => go("chat")}>
            <Expand />
          </button>
        </div>
      )}
      <div
        className="feed"
        ref={list}
        aria-live="polite"
        onScroll={(e) => {
          let a = e.target,
            away = a.scrollHeight - a.scrollTop - a.clientHeight > 70;
          scrolled(away);
          if (!away) badge(0);
        }}
      >
        {locked ? (
          <p className="empty">Чат откроется 23&nbsp;декабря</p>
        ) : (
          <>
            {!linked && messages.map(bubble)}
            {s.posts.map((m) =>
              bubble([
                m.name || (m.host ? "Студия МТС" : [s.user.first, portal.cities[s.user.city]?.[0]].filter(Boolean).join(", ")),
                m.text,
                m.host,
                m.status,
                m.id,
                m.time,
              ]),
            )}
          </>
        )}
      </div>
      {up && (
        <button className="latest" aria-label="К последним сообщениям" onClick={bottom}>
          {unread > 0 && <b>Новых сообщений · {unread}</b>}
          <ArrowDown />
        </button>
      )}
      {offline && (
        <button className="link" onClick={() => down(false)}>
          Восстановить соединение
        </button>
      )}
      {!locked &&
        !after &&
        (paused ? (
          <p className="pauseNote" role="status">
            {onPause
              ? "В чате пауза. Сообщения можно читать."
              : "Отправка временно ограничена модератором."}
          </p>
        ) : (
          <form
            className="chatForm"
            onSubmit={(e) => {
              e.preventDefault();
              post();
            }}
          >
            <input
              aria-label="Сообщение в чат"
              aria-invalid={Boolean(profanity)}
              aria-describedby={profanity ? "chat-profanity-error" : undefined}
              maxLength={300}
              placeholder="Написать в чат..."
              value={input}
              onChange={(e) => type(e.target.value)}
            />
            <Btn type="submit" aria-label="Отправить" disabled={s.chatSending || remaining > 0 || !input.trim() || Boolean(profanity)}>
              <Send />
            </Btn>
            {hint && <span className="chatHint" role="status">{hint}</span>}
            <ErrorText id="chat-profanity-error" text={profanity} />
          </form>
        ))}
    </div>
  );
}

function Modal({ id }) {
  const { s, leave, notice, go, home, after, requestClose, available } = useDemo(),
    d = ref(),
    [confirm, ask] = state(false),
    [closing, hide] = state(false);
  const isDoor = typeof id === "number",
    [tag, label, sub] = isDoor ? days[id]
      : id === "accountLink" ? ["Радио МТС", "Подтверждение входа"]
      : id === "password" ? ["Мой профиль", "Смена пароля"] : labels[id],
    title = id === 7 ? "Новогодняя карта" : label,
    gate = id === "login" || id === "accountLink",
    participantGate = gate && accountLogin,
    dismissible = !gate,
    air = id === "air";
  useLayoutEffect(() => {
    const el = d.current;
    el.showModal();
    el.scrollTop = 0;
    el.focus({ preventScroll: true });
    return () => el.close();
  }, []);
  function close(force = false) {
    if (!dismissible || closing) return;
    if (!force && d.current.querySelector('[data-dirty="true"]')) return ask(true);
    hide(true);
    setTimeout(leave, short() ? 1 : 190);
  }
  useLayoutEffect(() => {
    requestClose.current = () => (confirm ? ask(false) : close());
    return () => {
      requestClose.current = null;
    };
  });
  const map = {
    login: Login,
    accountLink: Login,
    password: PasswordChange,
    review: Review,
    1: Quiz,
    2: Songs,
    3: Forecast,
    4: Stories,
    5: Jingle,
    6: Cards,
    7: MapGame,
    8: MiniGame,
    9: MiniGame,
    10: MiniGame,
    11: MiniGame,
    traditions: Traditions,
    mapEditor: MapDesk,
    12: MiniGame,
    profile: Profile,
    help: Help,
    gallery: Gallery,
  };
  const Body = map[id] || (isDoor ? Round : Info);
  return (
    <dialog
      aria-labelledby="modalTitle"
      ref={d}
      tabIndex={-1}
      className={
        (closing ? "closing " : "") + (gate ? "gate " : "") +
        (participantGate ? "participant-gate " : "") + (isDoor ? "activity " : "") + "modal-" + id
      }
      onCancel={(e) => {
        e.preventDefault();
        confirm ? ask(false) : close();
      }}
      onClick={(e) => {
        if (e.target === d.current && !confirm) close();
      }}
    >
      <div className="inside" inert={confirm ? true : undefined}>
        {dismissible && (
          <div className="closeAnchor">
            <button className="x" aria-label="Закрыть" onClick={() => close()}>
              <X />
            </button>
          </div>
        )}
        <div
          className={
            "banner " +
            (isDoor || gate || air ? "snow " : "solid ") +
            (air ? "airB " : "") +
            (gate ? "entry " : "") +
            (id === 6 || id === 12 ? "tall" : id === 7 ? "wide" : "")
          }
        >
          <div>
            {tag && <small>{tag}</small>}
            <h2 id="modalTitle">{title}</h2>
            {participantGate ? <p>Войди по&nbsp;рабочей почте: окошки, эфир и&nbsp;чат откроются сразу после&nbsp;входа</p> :
              sub && <p>{sub}</p>}
          </div>
          {(isDoor || gate || air) && (
            <img alt="" src={gate ? kv("mts-logo") : air ? kv("air-mic") : door(id)} />
          )}
          {id === 12 && <img className="finalMascot" src={ART["img/pairs/goat.webp"]} alt="" />}
        </div>
        <div className="content">
          {isDoor && !available(id) ? (
            <div className="stack">
              <h3>Окошко пока закрыто</h3>
              <p>
                Оно откроется{" "}
                {id <= 7
                  ? id + 15 + " декабря"
                  : id === 12
                    ? "по команде режиссёра в эфире"
                    : "23 декабря в\u00a0" + id + ":00 МСК"}
                .
              </p>
              <Btn onClick={home}>К календарю</Btn>
            </div>
          ) : after && [1, 3, 5].includes(id) && !s.done.includes(id) ? (
            <div className="stack">
              <h3>Приём завершён</h3>
              <p>Эфир закончился. Сохранённые результаты доступны в профиле.</p>
              <Btn onClick={home}>К календарю</Btn>
            </div>
          ) : (
            <Body id={id} />
          )}
        </div>
      </div>
      {notice && (
        <div role="status" className="toast">
          {keepPrepositions(notice)}
        </div>
      )}
      {confirm && (
        <div className="confirm" role="alertdialog" aria-label="Несохранённые изменения">
          <div className="stack">
            <h3>Закрыть без сохранения?</h3>
            <p>Введённый текст потеряется.</p>
            <Btn autoFocus onClick={() => ask(false)}>
              Продолжить
            </Btn>
            <Btn soft onClick={() => close(true)}>
              Закрыть
            </Btn>
          </div>
        </div>
      )}
    </dialog>
  );
}
function Review() {
  const { s, go, home, phase, phaseTo, down, offline, stop, patch, visit, setJobError } = useDemo();
  const [selected, choose] = state(phase || 1);
  return (
    <div className="stack review">
      <p>
        {linked
          ? "Заявки и готовые открытки сохраняются в локальной базе. Используй тестовые данные. Письма не отправляются."
          : "Для радио и видео нужен интернет. Письма, сообщения и снимки никуда не отправляются. Данные живут до обновления страницы."}
      </p>
      <div className="row">
        <Btn
          onClick={() => {
            stop();
            loginStep = null;
            draft = { ...sample };
            go("login");
          }}
        >
          Первый вход
        </Btn>
        <Btn soft onClick={() => phaseTo(0)}>
          Все окошки
        </Btn>
      </div>
      <Line title="Этап события">
        <select value={selected} onChange={(e) => choose(+e.target.value)}>
          {range(13).map((i) => (
            <option key={i} value={i}>
              {i < 8
                ? 15 + i + " декабря · " + days[i][1]
                : i < 12
                  ? "23 декабря · " + i + ":00 · окошко №" + i
                  : i === 12
                    ? "23 декабря · открытие финала"
                    : "После эфира"}
            </option>
          ))}
        </select>
      </Line>
      <Btn onClick={() => phaseTo(selected)}>Показать этот этап</Btn>
      <h4>Открыть сразу</h4>
      <div className="jump">
        {range(12).map((n) => (
          <button
            key={n}
            onClick={() => {
              phaseTo(0, n);
            }}
          >
            <img src={door(n)} alt="" />
            {n > 7 && n < 12 ? n + "-е окно · " + n + ":00" : days[n][1]}
          </button>
        ))}
      </div>
      <div className="row">
        <Btn
          soft
          onClick={() => {
            stop();
            down(!offline);
            home();
          }}
        >
          {offline ? "Восстановить связь" : "Обрыв связи"}
        </Btn>
        <Btn
          soft
          onClick={() => {
            setJobError(true);
            phaseTo(0, 6);
          }}
        >
          Сбой открытки
        </Btn>
      </div>
      <h4>Аудиокарта и эфир</h4>
      <Btn soft onClick={() => phaseTo(8, 7)}>
        Итоговые треки №7
      </Btn>
      <Btn soft onClick={() => phaseTo(8, "traditions")}>
        Поделиться традицией
      </Btn>
      {!linked && (
        <Btn soft onClick={() => phaseTo(0, "mapEditor")}>
          Пульт редакции №7
        </Btn>
      )}
      <Line title="Состояние чата">
        <select value={s.chatMode} onChange={(e) => patch({ chatMode: e.target.value })}>
          <option value="normal">Обычная проверка</option>
          <option value="reject">Следующее сообщение отклонено</option>
          <option value="pause">Пауза модерации</option>
          <option value="block">Временное ограничение</option>
        </select>
      </Line>
      <Btn
        soft
        onClick={() => {
          phaseTo(phase >= 8 && phase <= 12 ? phase : 8, "chat");
        }}
      >
        Показать чат эфира
      </Btn>
      <button className="link" onClick={() => go("reset")}>
        Сбросить демоданные
      </button>
    </div>
  );
}
function Info({ id }) {
  const { portal, go, leave, home, after, patch, reset, stop, notify, identify } = useDemo(),
    [call, show] = state(false);
  if (linked && ["request", "greetings"].includes(id))
    return (
      <RequestForm portal={portal} air={id === "request"} Btn={Btn} Line={Line} Owner={Owner} home={home} />
    );
  if (id === "chat") return <Chat large />;
  if (id === "rules" || id === "consent")
    return (
      <div className="stack">
        <p>{id === "rules" ? "Правила акции пока не опубликованы" : "Согласие пока не опубликовано"}</p>
        <Btn onClick={leave}>Закрыть</Btn>
      </div>
    );
  if (id === "how")
    return (
      <div className="stack">
        {[
          ["Зарегистрируйся", "Подтверди почту и придумай пароль из 6 цифр для входа"],
          ["Открывай окошко каждый день", "6 дней до эфира, в каждом новое задание на пару минут"],
          [
            "Слушай эфир и пиши в чат",
            "Ведущие читают чат и передают приветы. Чтобы позвонить в радиостудию, нажми «Хочу в эфир»",
          ],
        ].map(([t, p], i) => (
          <div className="box" key={t}>
            <b>
              {i + 1}. {t}
            </b>
            <p>{p}</p>
          </div>
        ))}
        <Btn onClick={home}>Понятно</Btn>
      </div>
    );
  if (id === "air") {
    const studioPhone = process.env.STUDIO_PHONE.trim();
    const demoPhone = studioPhone === "8 800 000 00 00";
    return (
      <div className="airInfo stack">
        <p>
          Стань частью новогоднего радиоадвента МТС! Поздравляй коллег, делись историями, участвуй
          в&nbsp;интерактивах и&nbsp;заряжай всю команду праздничным настроением.
        </p>
        <div className="studioContact">
          <p>Телефон радиостудии:</p>
          {after ? (
            <strong className="studioNumber">{studioPhone}</strong>
          ) : demoPhone ? (
            <button type="button" className="studioNumber" onClick={() => show(!call)} aria-expanded={call}>
              {studioPhone}
            </button>
          ) : (
            <a className="studioNumber" href={"tel:" + studioPhone.replace(/[^\d+]/g, "")}>{studioPhone}</a>
          )}
        </div>
        {call && (
          <p className="muted" role="status">В&nbsp;макете используется демонстрационный номер.</p>
        )}
        <section>
          <h3>Как попасть в&nbsp;эфир?</h3>
          <ol>
            <li>Позвони в&nbsp;нашу радиостудию. Звонки принимаются в&nbsp;порядке очереди.</li>
            <li>
              Радиоредактор пообщается с&nbsp;тобой, расскажет об&nbsp;условиях участия и&nbsp;поможет
              подготовиться к&nbsp;выходу в&nbsp;прямой эфир.
            </li>
            <li>Дождись подключения и&nbsp;стань героем нашего новогоднего радио!</li>
          </ol>
        </section>
        <p>Желающих выйти в&nbsp;эфир может быть много, а&nbsp;время нашей программы ограничено.</p>
        <p>
          Просим отнестись с&nbsp;пониманием, если не&nbsp;получится подключить тебя к&nbsp;студии.
          Продолжай слушать эфир, участвуй в&nbsp;интерактивах и&nbsp;делись своим настроением в&nbsp;чате.
        </p>
        <p>
          Каждый голос важен, ведь именно из&nbsp;ваших историй, эмоций и&nbsp;поздравлений складывается
          наш общий праздник!
        </p>
        <p>12&nbsp;открытий. Один общий праздник.</p>
      </div>
    );
  }
  if (id === "reset" || id === "logout")
    return (
      <div className="stack">
        <p>
          {id === "reset"
            ? linked
              ? "Страница перезагрузится. Заявки в кабинете редактора останутся."
              : "Все тестовые результаты и открытки исчезнут."
            : "После выхода можно войти снова по коду из письма."}
        </p>
          <Btn
            onClick={async () => {
              if (id === "reset") return reset();
              if (accountLogin) {
                try {
                  await logoutAccount();
                } catch (e) {
                  return notify(e.message);
                }
              }
              stop();
              loginStep = null;
              loginRound = null;
              if (accountLogin) {
                draft = { first: "", last: "", email: "", company: "" };
                identify(sample);
              } else {
                draft = { ...sample };
                patch({ user: null });
              }
              go("login");
            }}
          >
          {id === "reset" ? "Сбросить и начать заново" : "Выйти"}
        </Btn>
        <Btn soft onClick={leave}>
          Отмена
        </Btn>
      </div>
    );
  return (
    <div className="stack">
      <p>В демонстрации используется вымышленный профиль. Не вводи настоящие контактные данные.</p>
      <p>
        {linked
          ? "Заявки, сообщения и готовые открытки сохраняются в локальной базе кабинета."
          : "Поля форм и фотографии обрабатываются в памяти этой страницы и очищаются при перезагрузке."}
      </p>
      <div className="box">
        Здесь откроется утверждённый документ МТС. В макете юридическое согласие не оформляется.
      </div>
      <Btn onClick={leave}>Вернуться</Btn>
    </div>
  );
}
function Help() {
  const { s } = useDemo();
  const [Support, ready] = state(null);
  const [attempt, retry] = state(0);
  const url = adminPreview ? null : process.env.RADIO_SUPPORT_MODULE;
  effect(() => {
    if (!url) return;
    let active = true;
    import(url).then(({ createSupport }) => {
      const View = createSupport({ h: createElement, state, ref, effect, Line, Btn, ErrorText });
      if (active) ready(() => View);
    }).catch(() => { if (active) ready(false); });
    return () => { active = false; };
  }, [url, attempt]);
  if (!url || Support === false) return <div className="stack">
    <ErrorText text="Поддержка сейчас недоступна." />
    {url && <Btn onClick={() => { ready(null); retry(attempt + 1); }}>Попробовать ещё раз</Btn>}
  </div>;
  return Support ? <Support key={s.user?.verified ? s.user.email : "guest"} /> : <p role="status">Загружаем поддержку…</p>;
}
function Success({ title, text, back, icon, children }) {
  const { home } = useDemo();
  return (
    <div className="stack success">
      {icon}
      <h3>{title}</h3>
      <p>{text}</p>
      {children}
      <Btn onClick={back || home}>{back ? "Вернуться" : "К календарю"}</Btn>
    </div>
  );
}
function Suggest({ label, items, initial, placeholder, choose, optionLimit = 7, searchAnywhere = false, acceptExact = false, selectedIndex }) {
  const [value, type] = state(initial || ""),
    [open, show] = state(false),
    [current, focus] = state(0),
    [browseAll, setBrowseAll] = state(false);
  const query = norm(value);
  const filtered = items
    .map((it, i) => [it, i])
    .filter(([it]) => !query || browseAll ||
      (searchAnywhere ? norm(it[0]).includes(query) : norm(it[0]).startsWith(query)))
    .slice(0, optionLimit);
  if (label === "Компания" && !filtered.some(([it]) => it[0] === items.at(-1)[0]))
    filtered.push([items.at(-1), items.length - 1]);
  effect(() => {
    if (open) document.getElementById(label + current)?.scrollIntoView({ block: "nearest" });
  }, [current, open]);
  const pick = ([item, i]) => {
    type(item[0]);
    choose(i);
    setBrowseAll(false);
    show(false);
  };
  return (
    <div
      className="line suggest"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) {
          show(false);
          if (acceptExact && initial && norm(value) === norm(initial)) type(initial);
        }
      }}
    >
      <span>{label}</span>
      <input
        role="combobox"
        aria-label={label}
        aria-controls={label}
        aria-expanded={open}
        aria-autocomplete="list"
        aria-activedescendant={open && filtered[current] ? label + current : undefined}
        value={value}
        autoComplete="off"
        placeholder={placeholder}
        onFocus={(e) => {
          show(true);
          focus(0);
          setBrowseAll(value === initial);
          e.target.select();
        }}
        onClick={() => show(true)}
        onChange={(e) => {
          const text = e.target.value;
          type(text);
          show(true);
          focus(0);
          setBrowseAll(false);
          const matches = acceptExact && norm(text)
            ? items.map((item, index) => [item, index]).filter(([item]) => norm(item[0]) === norm(text))
            : [];
          choose(matches.length === 1 ? matches[0][1] : -1);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape" && open) {
            e.preventDefault();
            e.stopPropagation();
            show(false);
          }
          if (["ArrowDown", "ArrowUp"].includes(e.key)) {
            e.preventDefault();
            show(true);
            focus(Math.max(0, Math.min(filtered.length - 1, current + (e.key === "ArrowDown" ? 1 : -1))));
          }
          if (e.key === "Enter" && open) {
            e.preventDefault();
            if (filtered[current]) pick(filtered[current]);
          }
        }}
      />
      {open && (
        <div className="choices" id={label} role="listbox" aria-label={label}>
          {filtered.length ? (
            filtered.map(([it, j], i) => (
              <button
                type="button"
                tabIndex={-1}
                id={label + i}
                role="option"
                aria-selected={current === i}
                key={j}
                onPointerDown={(e) => e.preventDefault()}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick([it, j])}
              >
                {it[0]} <small>{it[1] !== it[0] && it[1]}</small>
              </button>
            ))
          ) : (
            <small>Ничего не найдено</small>
          )}
        </div>
      )}
      {selectedIndex !== undefined && (
        <small role="status">{items[selectedIndex] ? "Город выбран" :
          query ? "Выбери подходящий город из списка" : ""}</small>
      )}
    </div>
  );
}
const defaultCompanies = [
  "МТС",
  "МТС Банк",
  "МТС Медиа",
  "МТС Диджитал",
  "МТС Линк",
  "МТС Юрент",
  "МТС Web Services",
  "Другая компания",
];
let draft = { ...sample }, loginStep = null, loginRound = null;

function RegistrationTerms({ checked, change }) {
  return (
    <div className="terms">
      <input type="checkbox" aria-label="Согласен с условиями" checked={!!checked}
        onChange={(e) => change(e.target.checked)} />
      <span>
        Даю{" "}
        <DocumentLink kind="consent" className="link" inline>согласие на&nbsp;обработку персональных данных</DocumentLink>{" "}
        и&nbsp;принимаю{" "}
        <DocumentLink kind="rules" className="link" inline>правила акции</DocumentLink>
      </span>
    </div>
  );
}

function RegistrationFields({ data, update, demo = false, confirmedEmail }) {
  const { portal: { config, cities } } = useDemo();
  const companies = linked ? [...config.companies.split("\n").map((x) => x.trim())
    .filter((x) => x && x !== "Другая компания"), "Другая компания"] : defaultCompanies;
  return (
    <>
      <div className="row loginNames">
        <Line title="Имя">
          <input maxLength={40} value={data.first} autoComplete="given-name"
            onChange={(e) => update({ first: e.target.value })} />
        </Line>
        <Line title="Фамилия">
          <input maxLength={40} value={data.last} autoComplete="family-name"
            onChange={(e) => update({ last: e.target.value })} />
        </Line>
      </div>
      <Line title="Рабочая почта">
        <input type="email" maxLength={160} value={confirmedEmail || data.email} placeholder={demo ? undefined : "name@mts.ru"}
          autoComplete="email" readOnly={Boolean(confirmedEmail)} onChange={(e) => update({ email: e.target.value })} />
        <small>{confirmedEmail ? "Почта подтверждена по ссылке из письма." : demo ? "В макете письмо не отправляется. Используй тестовый профиль."
          : "На этот адрес придёт письмо со ссылкой для подтверждения."}</small>
      </Line>
      <Suggest label="Компания" placeholder="Начни вводить или выбери" initial={data.company}
        items={companies.map((x) => [x])} optionLimit={demo ? undefined : companies.length}
        searchAnywhere={!demo} acceptExact choose={(i) => update({ company: companies[i] ?? "" })} />
      {data.company === "Другая компания" && (
        <Line title="Название компании">
          <input maxLength={120} value={data.other || ""} onChange={(e) => update({ other: e.target.value })} />
        </Line>
      )}
      <Suggest label="Город" placeholder="Начни вводить название города" initial={cities[data.city]?.[0] || ""}
        items={cities} acceptExact selectedIndex={data.city} choose={(i) => update({ city: i })} />
      <RegistrationTerms checked={demo ? data.terms : data.consent}
        change={(checked) => update(demo ? { terms: checked } : { consent: checked })} />
    </>
  );
}

function Login() {
  const { go, authLink, dismissAuthLink, finishLogin } = useDemo();
  if (!accountLogin) return <DemoLogin />;
  return <AccountGate link={authLink} dismissLink={dismissAuthLink} onLogin={finishLogin}
    openHelp={() => go("help")} Btn={Btn} Line={Line} ErrorText={ErrorText}
    Fields={RegistrationFields} Terms={RegistrationTerms} />;
}

function DemoLogin() {
  const { go, identify, home, s, visit, notify, portal: { cities } } = useDemo();
  const [data, edit] = state(draft);
  const [code, enter] = state(loginStep ? "" : null);
  const [err, error] = state("");
  const [busy, lock] = state(false);
  const [wait, tick] = state(loginStep ? Math.max(0, Math.ceil((loginStep - Date.now()) / 1000)) : 0);
  const company = data.company === "Другая компания" ? data.other : data.company;
  effect(() => {
    if (!wait) return;
    const timer = setTimeout(() => tick(wait - 1), 1000);
    return () => clearTimeout(timer);
  }, [wait]);
  function update(update) {
    draft = { ...data, ...update };
    edit(draft);
    error("");
  }
  function showCode() {
    loginStep = Date.now() + 60000;
    tick(60);
    enter("");
  }
  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    if (code === null) {
      if (!data.first.trim() || !data.last.trim() || !data.email.trim()) return error("Заполни имя, фамилию и почту");
      if (!company?.trim()) return error("Укажи компанию");
      if (!cities[data.city]) return error("Выбери город из списка");
      if (!data.terms) return error("Подтверди согласие");
      lock(true);
      try {
        if (linked) await allowedEmail(data.email);
        error("");
        showCode();
        document.querySelector("dialog").scrollTop = 0;
      } catch (e) { error(e.message); }
      finally { lock(false); }
      return;
    }
    if (code !== "123456") return error("Код не подошёл\u00a0— введи 123456");
    identify({ ...data, company });
    loginStep = null;
    if (loginRound) visit(loginRound);
    else home();
    loginRound = null;
    toTop();
    setTimeout(() => notify("Готово, ты вошёл в демоверсию"), 140);
  }
  return (
    <form className="stack loginForm" onSubmit={submit} autoComplete="off">
      {code === null ? <>
        <RegistrationFields data={data} update={update} demo />
        <ErrorText text={err} />
        <Btn type="submit" disabled={busy || !data.terms}>Получить код</Btn>
      </> : <>
        <p>Письмо не&nbsp;отправляется&nbsp;— для&nbsp;входа в&nbsp;демоверсию введи код&nbsp;123456</p>
        <Line title="Код входа">
          <input autoFocus className="code" inputMode="numeric" placeholder="••••••"
            aria-invalid={Boolean(err)} aria-describedby={err ? "login-code-error" : undefined} value={code}
            onChange={(e) => { enter(e.target.value.replace(/\D/g, "").slice(0, 6)); error(""); }} />
        </Line>
        <Btn soft onClick={() => { enter("123456"); error(""); }}>Подставить демо-код 123456</Btn>
        <ErrorText id="login-code-error" text={err} />
        <Btn type="submit" disabled={busy}>Войти</Btn>
        <div className="row loginActions">
          <Btn soft disabled={!!wait || busy} onClick={() => { showCode(); notify("Демо-код 123456"); }}>
            {wait ? "Повтор через\u00a0" + wait + "\u00a0с" : "Показать демо-код"}
          </Btn>
          <Btn soft onClick={() => { loginStep = null; enter(null); error(""); }}>Другая почта</Btn>
        </div>
      </>}
      <small className="loginHelp">
        Не получается войти?{" "}
        <button type="button" className="link" onClick={() => go("help")}>Техническая поддержка</button>
      </small>
      <Btn soft onClick={() => { loginStep = null; if (!s.user) identify(sample); home(); toTop(); }}>
        Вернуться к демонстрации
      </Btn>
    </form>
  );
}

function PasswordChange() {
  const { leave, notify, portal, s } = useDemo();
  if (!s.user?.verified) return <ErrorText text="Войди, чтобы сменить пароль." />;
  return <PasswordChangeForm Btn={Btn} ErrorText={ErrorText} onSuccess={() => {
    portal.refresh().catch(() => {});
    leave();
    setTimeout(() => notify("Пароль изменён"), 140);
  }} />;
}

function Profile() {
  const { s, go, available, portal: { cities } } = useDemo();
  const { first, last, company, city, email } = s.user;
  const place = cities[city];
  const region = place?.[2] === "" ? place[1] : mapRegions[mapRegionOf(place)]?.[0];
  return (
    <div className="stack">
      <div className="box">
        <h3>
          {first} {last}
        </h3>
        {company && <p>{company}</p>}
        <p>{email}</p>
      </div>
      <dl className="box profileLocation">
        <div>
          <dt>Город</dt>
          <dd>{place?.[0] || "Не указан"}</dd>
        </div>
        <div>
          <dt>Регион</dt>
          <dd>{region || "Не определён"}</dd>
        </div>
      </dl>
      {(s.cards.length > 0 || s.hiddenCards.length > 0 || available(6)) && (
        <section className="stack">
          <h4>Твои открытки</h4>
          {s.cards.length || s.hiddenCards.length ? <Gallery embedded heading={null} allowHidden /> : <p className="muted">Здесь появятся готовые открытки</p>}
        </section>
      )}
      {accountLogin && <Btn soft onClick={() => go("password")}>Сменить пароль</Btn>}
      <div className="row">
        <Btn onClick={() => go("help")}>
          Поддержка
        </Btn>
        <Btn variant="alternate" onClick={() => go("logout")}>
          Выйти
        </Btn>
      </div>
    </div>
  );
}
function norm(t) {
  return t.toLowerCase().trim().replace(/ё/g, "е").replace(/\s+/g, " ");
}

function Quiz() {
  const { s, complete, notify, after } = useDemo(),
    [step, show] = state(s.quiz !== null ? 6 : -1),
    [picks, choose] = state([]),
    [busy, lock] = state(false);
  async function answer(idx) {
    if (busy) return;
    const measurement = step === 4 ? startInteraction("quiz_result") : null;
    lock(true);
    let list = [...picks];
    list[step] = idx;
    choose(list);
    await sleep(210);
    lock(false);
    show(step + 1);
    if (step !== 4) return;
    const score = [0, 0, 0, 0];
    list.forEach((i) => score[i]++);
    const quiz = list
      .slice()
      .reverse()
      .find((i) => score[i] === Math.max(...score));
    await sleep(900);
    trackEvent("quiz", quiz);
    complete(1, { quiz });
    show(6);
    measurement?.finish();
  }
  if (step === -1)
    return (
      <div className="stack center">
        <h3>Какой ты новогодний персонаж?</h3>
        <p className="muted">Пять вопросов, которые помогут раскрыть твою новогоднюю суперсилу</p>
        <Btn onClick={() => show(0)}>Узнать, кто я</Btn>
      </div>
    );
  if (step === 6) {
    const i = s.quiz;
    const result = quizResults[i];
    async function saveResult() {
      const measurement = startInteraction("quiz_download");
      try {
        save(await picture(1, { i }), `${result.name}.png`);
        measurement.finish();
      } catch {
        measurement.finish("failed");
        notify("Не удалось сохранить открытку. Попробуй ещё раз.");
      }
    }
    return (
      <div className="stack">
        <div className="quizResult">
          <img className="portrait" src={ART[result.image]} alt={result.name} />
          <div>
            <p className="muted">Твой новогодний персонаж</p>
            <h3>{result.name}</h3>
            <p>{result.description}</p>
          </div>
          <div className="quizResultDetails">
            <p className="quizResultNote">
              <strong>{quizNoteTitles[0]}</strong>
              {result.superpower}
            </p>
            <p className="quizResultNote">
              <strong>{quizNoteTitles[1]}</strong>
              {result.wish}
            </p>
          </div>
        </div>
        <div className="quizResultActions">
          <Btn onClick={saveResult}>
            <Download />
            Сохранить
          </Btn>
          {!after && (
            <Btn
              soft
              onClick={() => {
                choose([]);
                show(0);
              }}
            >
              Пройти ещё раз
            </Btn>
          )}
        </div>
      </div>
    );
  }
  const total = questions.length;
  const completeQuiz = step === total;
  const percent = Math.round((step / total) * 100);
  return (
    <div className="stack">
      <div className="quizProgress">
        <div className="quizProgressHeader">
          <strong aria-live="polite">
            Вопрос {Math.min(step + 1, total)} из&nbsp;{total}
          </strong>
          {step > 0 && !completeQuiz && (
            <button type="button" className="quizBack" disabled={busy} onClick={() => show(step - 1)}>
              Назад
            </button>
          )}
        </div>
        <div
          className="quizProgressTrack"
          role="progressbar"
          aria-label="Прогресс теста"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <div style={{ width: percent + "%" }} aria-hidden="true" />
        </div>
      </div>
      {completeQuiz ? (
        <Loader text="Узнаём твоего персонажа…" />
      ) : (
        <div key={step} className="stack swap">
          <h3>{questions[step][0]}</h3>
          {questions[step].slice(1).map((text, i) => (
            <button
              type="button"
              disabled={busy}
              key={i}
              className={"option " + (picks[step] === i ? "chosen" : "")}
              aria-pressed={picks[step] === i}
              onClick={() => answer(i)}
            >
              {text}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
function SongList({ songs }) {
  if (!songs.length) return null;
  return (
    <>
      <h4>Твои песни</h4>
      <ul className="stack songList" role="list">
        {songs.map(({ id, text, region }) => (
          <li key={id ?? text} className="box">
            <b>{text}</b> · {region}
          </li>
        ))}
      </ul>
    </>
  );
}
function Songs() {
  const { portal, s, complete, after, go } = useDemo(),
    [text, type] = state(""),
    [err, error] = state(""),
    [fieldError, setFieldError] = state(""),
    [ok, show] = state(false),
    [sending, setSending] = state(false);
  const city = portal.cities[s.user.city];
  const region = trackRegions[regionOf(city)];
  const trackLimit = 100;
  const maxTracks = 3;
  const canSuggest = s.songs.length < maxTracks;
  const counter = (
    <div className="box songCounter" role="status">
      Предложено <strong>{s.songs.length} из&nbsp;{maxTracks}</strong> треков
    </div>
  );
  async function submit(e) {
    e.preventDefault();
    if (sending || after || !canSuggest || !region) return;
    error("");
    if (text.trim().length < 2) return setFieldError("Напиши название песни");
    if (s.songs.some((x) => norm(x.text) === norm(text))) return setFieldError("Ты уже предложил эту песню");
    setFieldError("");
    setSending(true);
    try {
      if (linked) await portal.submit("tracks", { text, cityId: s.user.city });
      else complete(2, { songs: [{ region, text: text.trim() }, ...s.songs] });
      type("");
      show(true);
    } catch (e) {
      error(e.message);
    } finally {
      setSending(false);
    }
  }
  if (ok)
    return (
      <Success
        title="Твой трек в игре!"
        text="Спасибо, что создаёшь музыкальное настроение праздника. Подключайся 23&nbsp;декабря&nbsp;— возможно, прозвучит именно твоя песня."
      >
        {counter}
        <Btn soft onClick={() => show(false)}>
          {canSuggest ? "Предложить ещё" : "Твои песни"}
        </Btn>
      </Success>
    );
  return (
    <div className="stack">
      <dl className="box profileLocation">
        <div>
          <dt>Твой город</dt>
          <dd>{city?.[0] || "Не указан"}</dd>
        </div>
        <div>
          <dt>Твой регион</dt>
          <dd>{region || "Не определён"}</dd>
        </div>
      </dl>
      {counter}
      {after ? (
        <div className="box">Приём завершён</div>
      ) : canSuggest && (region ? (
        <form className="stack" onSubmit={submit}>
          <p className="muted">Напиши название песни, которую хочешь услышать в&nbsp;новогоднем эфире</p>
          <div className="songTitleField">
            <Line
              title={
                <>
                  Название песни
                  <small aria-hidden="true">{text.length} / {trackLimit}</small>
                </>
              }
            >
              <input
                aria-invalid={Boolean(fieldError)}
                aria-describedby={fieldError ? "song-title-error" : undefined}
                data-dirty={!!text}
                value={text}
                onChange={(e) => {
                  type(e.target.value);
                  setFieldError("");
                  error("");
                }}
                maxLength={trackLimit}
                placeholder="Например, Let It Snow"
              />
            </Line>
            <ErrorText id="song-title-error" text={fieldError} />
          </div>
          <ErrorText text={err} />
          <Btn type="submit" disabled={sending}>Предложить песню</Btn>
        </form>
      ) : (
        <>
          <p className="muted">Чтобы предложить песню, укажи город в&nbsp;профиле</p>
          <Btn soft onClick={() => go("profile")}>Открыть профиль</Btn>
        </>
      ))}
      <SongList songs={s.songs} />
    </div>
  );
}
function Forecast() {
  effect(() => {
    trackEvent("receiver");
  }, []);
  const { s, complete, after, notify } = useDemo();
  const [index, pick] = state(s.lastForecastStation ?? -1);
  const [needle, tune] = state(s.lastForecastStation ?? 0);
  const [busy, setBusy] = state(false);
  const viewFocus = ref();
  const tuningTimer = ref();
  const station = forecastStations[index];
  const prediction = s.forecasts[index];
  effect(() => {
    viewFocus.current?.focus({ preventScroll: true });
  }, [index, busy]);
  effect(() => () => clearTimeout(tuningTimer.current), []);
  function selectFrequency(i) {
    tune(i);
    if (i !== index) pick(-1);
  }
  function catchForecast() {
    const i = needle;
    if (tuningTimer.current || (after && !s.forecasts[i])) return;
    const measurement = startInteraction("forecast_result");
    setBusy(true);
    tuningTimer.current = setTimeout(() => {
      tuningTimer.current = null;
      if (!after) {
        const previous = s.forecasts[s.lastForecastStation];
        const choices = predictions.filter((text) => text !== s.forecasts[i] && text !== previous);
        const text = choices[Math.floor(Math.random() * choices.length)];
        trackEvent("forecast", i);
        complete(3, { forecasts: { ...s.forecasts, [i]: text }, lastForecastStation: i });
      }
      pick(i);
      setBusy(false);
      measurement.finish();
    }, short() ? 100 : 1150);
  }
  async function saveForecast() {
    const measurement = startInteraction("forecast_download");
    try {
      save(await picture(3, { i: index, text: prediction }), "Прогноз.png");
      trackEvent("forecastSave");
      measurement.finish();
    } catch {
      measurement.finish("failed");
      notify("Не удалось сохранить карточку. Попробуй ещё раз.");
    }
  }
  return (
    <div className="stack">
      <div className={"receiver " + (busy ? "tuning" : "")} aria-busy={busy}>
        <div>
          <Wave />
          <strong>
            {forecastStations[needle].frequency} <small>FM</small>
          </strong>
        </div>
        <div className="scale">
          <i style={{ left: (100 * (needle + 0.5)) / forecastStations.length + "%" }} />
          {forecastStations.map(({ letter, frequency }, i) => (
            <button
              type="button"
              key={letter}
              aria-label={`${letter} · ${frequency} FM`}
              aria-pressed={i === needle}
              disabled={busy || (after && !s.forecasts[i])}
              onClick={() => selectFrequency(i)}
            >
              <small>{frequency}</small>
              {letter}
            </button>
          ))}
        </div>
        <b>На частоте BRAIN</b>
      </div>
      {busy ? (
        <Loader text="Ловим волну…" />
      ) : station && prediction ? (
        <>
          <div className="reading">
            <small>На частоте BRAIN · {station.letter} · {station.frequency} FM</small>
            <h3 ref={viewFocus} tabIndex={-1}>{station.name}</h3>
            <p>{prediction}</p>
          </div>
          <Btn onClick={saveForecast}>Сохранить предсказание</Btn>
          <Btn soft onClick={() => pick(-1)}>Настроиться на другую частоту</Btn>
        </>
      ) : (
        <Btn ref={viewFocus} disabled={after && !s.forecasts[needle]} onClick={catchForecast}>
          Поймать предсказание
        </Btn>
      )}
    </div>
  );
}
const stories = [
  [
    "Олег · Казань",
    "В ноябре мы собрали первую команду для городского забега. В следующем году бежим вдвое большим составом!",
    12,
    1,
    topics[1],
  ],
  [
    "Полина · Пермь",
    "Запомнилась командировка на Дальний Восток. Впервые встретились всей командой после двух лет видеозвонков.",
    8,
    2,
    topics[3],
  ],
];
function Stories() {
  const { portal, s, complete, patch, after, phase } = useDemo(),
    feed = linked ? s.publishedStories || [] : stories,
    [text, type] = state(""),
    [cat, pick] = state(""),
    [consent, setConsent] = state(false),
    [filter, filterBy] = state(""),
    [showWinners, setShowWinners] = state(false),
    [editing, edit] = state(-1),
    [err, error] = state(""),
    [likeError, setLikeError] = state(""),
    [liking, setLiking] = state(false),
    [sending, setSending] = state(false),
    [ok, sent] = state(false);
  const profanity = storyProfanityError(text);
  const rankedStories = feed
    .map(([author, story, count, id, category, liked]) => {
      const selected = linked ? liked : s.likes.includes(id);
      return { id, author, story, category, liked: Boolean(selected), likes: count + Number(!linked && selected) };
    })
    .sort((a, b) => b.likes - a.likes || b.id - a.id);
  const visibleStories = rankedStories.filter(({ category }) => !filter || category === filter);

  async function toggleLike(id, liked) {
    if (after) return;
    if (!linked) {
      patch((old) => ({ likes: liked ? old.likes.filter((x) => x !== id) : [...old.likes, id] }));
      return;
    }
    if (liking) return;
    setLiking(true);
    setLikeError("");
    try {
      await portal.likeStory(id, !liked);
    } catch (e) {
      setLikeError(e.message);
    } finally {
      setLiking(false);
    }
  }

  async function submit(e) {
    e.preventDefault();
    if (sending) return;
    if (!cat) return error("Укажи категорию истории.");
    const problem = storyTextError(text);
    if (problem) return error(problem);
    if (linked) {
      setSending(true);
      try {
        await portal.submit("stories", { text, category: cat, consent, edit: s.stories[editing]?.id });
      } catch (e) {
        return error(e.message);
      } finally {
        setSending(false);
      }
    } else {
      const all = s.stories.slice();
      if (editing >= 0) all[editing] = { ...all[editing], text: text.trim(), cat, consent };
      else all.unshift({ text: text.trim(), cat, consent });
      complete(4, { stories: all });
    }
    type("");
    pick("");
    setConsent(false);
    edit(-1);
    error("");
    sent(true);
    document.querySelector("dialog").scrollTop = 0;
  }
  function renderStory({ id, author, story, category, likes, liked }, rank) {
    const prize = rank ? storyPrizes[category]?.[rank - 1] : null;
    return (
      <div className="box storyCard" key={id}>
        {rank ? (
          <div className="winnerByline">
            <span className="winnerRank">{rank} место</span>
            <strong>{author}</strong>
            {prize && <span className="winnerPrize"><Gift aria-hidden="true" />{prize}</span>}
          </div>
        ) : category && <small>{category}</small>}
        <p>{story}</p>
        <div className="spread">
          {!rank && <small>{author}</small>}
          {after || rank ? (
            <span className="like storyLikeCount" aria-label={`Оценок: ${likes}`}>
              <Heart aria-hidden="true" fill={liked ? "currentColor" : "none"} />{likes}
            </span>
          ) : (
            <button type="button" disabled={liking || s.blocked} aria-label={`Нравится · ${author} · Оценок: ${likes}`} aria-pressed={liked} className="like" onClick={() => toggleLike(id, liked)}>
              <Heart aria-hidden="true" fill={liked ? "currentColor" : "none"} />{likes}
            </button>
          )}
        </div>
      </div>
    );
  }
  function openWinners(value) {
    setShowWinners(value);
    if (!value) filterBy("");
    document.querySelector("dialog")?.scrollTo({ top: 0 });
  }
  const storyNavigation = <div className="duo" role="group" aria-label="Итоги конкурса">
    <Btn soft={!showWinners} aria-pressed={showWinners} onClick={() => openWinners(true)}>Победители конкурса</Btn>
    <Btn soft={showWinners} aria-pressed={!showWinners} onClick={() => openWinners(false)}>Все истории</Btn>
  </div>;
  if (after && showWinners) return (
    <div className="stack storyWinners">
      {storyNavigation}
      <h3>Победители конкурса</h3>
      <p>Шесть самых популярных историй в каждой категории</p>
      {topics.map((topic) => {
        const winners = rankedStories.filter((story) => story.category === topic && story.likes > 0).slice(0, storyLeaderLimit);
        return <section className="stack" key={topic}>
          <h4>{topic}</h4>
          {winners.length ? winners.map((story, index) => renderStory(story, index + 1)) : <p className="muted">В этой категории пока нет историй с лайками</p>}
        </section>;
      })}
    </div>
  );
  if (ok && !after)
    return (
      <Success
        title="Твой момент стал частью нашего года!"
        text="Редактор проверит историю перед публикацией."
      >
        <Btn soft onClick={() => sent(false)}>
          Твои истории
        </Btn>
      </Success>
    );
  const canSubmit = (!publicPreview || s.user.verified) && !after && (!phase || phase >= 4);
  return (
    <div className="stack">
      {after ? <>
        <p><b>Голосование завершено!</b><br />Поздравляем победителей конкурса</p>
        {storyNavigation}
      </> : <p><b>Больше лайков — ближе к призам!</b><br />Авторы 6 самых популярных историй в каждой из 5 категорий получат подарки</p>}
      {canSubmit && (s.stories.length < 3 || editing >= 0) ? (
        <form className="stack storyForm" onSubmit={submit}>
          <Line title="Категория">
            <select className="activitySelect" value={cat} onChange={(e) => {
              pick(e.target.value);
              error("");
            }}>
              <option value="" hidden disabled>Не выбрана</option>
              {topics.map((t) => (
                <option key={t}>{t}</option>
              ))}
            </select>
          </Line>
          <Line title="Какой момент 2026 года в МТС запомнился тебе больше всего?">
            <textarea
              data-dirty={!!text && text !== s.stories[editing]?.text}
              aria-invalid={Boolean(profanity)}
              aria-describedby={profanity ? "story-profanity-error" : undefined}
              maxLength={storyMaxLength}
              placeholder={`От\u00a0${storyMinLength} до\u00a0${storyMaxLength} знаков`}
              value={text}
              onChange={(e) => {
                type(e.target.value);
                error("");
              }}
            />
            <small>{text.length} из&nbsp;{storyMaxLength}</small>
          </Line>
          <ErrorText id="story-profanity-error" text={profanity} />
          <div className="storyOwner">
            <p className="muted">Данные из профиля</p>
            <dl>
              <div className="box">
                <dt>Имя</dt>
                <dd>{s.user.first}</dd>
              </div>
              <div className="box">
                <dt>Фамилия</dt>
                <dd>{s.user.last}</dd>
              </div>
              <div className="box">
                <dt>Город</dt>
                <dd>{portal.cities[s.user.city]?.[0] || "Не указан"}</dd>
              </div>
            </dl>
          </div>
          <label className="terms storyConsent">
            <span className="termsControl">
              <input
                type="checkbox"
                aria-labelledby="story-air-label"
                aria-describedby="story-air-consent"
                checked={consent}
                onChange={(e) => setConsent(e.target.checked)}
              />
              <Check aria-hidden="true" />
            </span>
            <span>
              <b id="story-air-label">Поделиться в эфире</b>
              <small id="story-air-consent">Разрешаю озвучить мою историю в&nbsp;эфире</small>
            </span>
          </label>
          <ErrorText text={profanity ? "" : err} />
          <Btn type="submit" disabled={sending || Boolean(profanity)}>{editing >= 0 ? "Сохранить изменения" : "Поделиться историей"}</Btn>
          {editing >= 0 && (
            <Btn
              soft
              onClick={() => {
                type("");
                pick("");
                setConsent(false);
                edit(-1);
              }}
            >
              Отменить
            </Btn>
          )}
        </form>
      ) : after ? (
        <p>Сбор историй завершён</p>
      ) : canSubmit && (
        <p>Ты уже отправил три истории.</p>
      )}
      {!!s.stories.length && (
        <>
          <h4>Твои истории</h4>
          {s.stories.map((item, i) => (
            <div className="box" key={i}>
              <p>{item.text}</p>
              <div className="spread">
                <span className="status">{keepPrepositions(item.status || "На проверке")}</span>
                {canSubmit && (!linked || item.status === "На проверке") && (
                  <button
                    className="link"
                    onClick={() => {
                      type(item.text);
                      pick(item.cat);
                      setConsent(item.consent === true);
                      edit(i);
                      document.querySelector("dialog").scrollTop = 0;
                    }}
                  >
                    Изменить
                  </button>
                )}
              </div>
            </div>
          ))}
        </>
      )}
      <h4>Истории коллег · {feed.length}</h4>
      <div className="storyFilters" role="group" aria-label="Категории историй">
        <button type="button" aria-pressed={!filter} onClick={() => filterBy("")}>Все</button>
        {topics.map((topic) => (
          <button type="button" key={topic} aria-pressed={filter === topic} onClick={() => filterBy(topic)}>
            {topic}
          </button>
        ))}
      </div>
      <ErrorText text={likeError} />
      {visibleStories.length === 0 && (
        <p className="muted">{filter ? "В этой категории пока нет историй." : "Пока нет опубликованных историй."}</p>
      )}
      {visibleStories.map((story) => renderStory(story))}
    </div>
  );
}
function Owner() {
  const { s, portal: { cities } } = useDemo();
  const city = cities[s.user.city]?.[0];
  return (
    <div className="row">
      <Line title="Имя">
        <input readOnly value={s.user.first} />
      </Line>
      {city && <Line title="Город"><input readOnly value={city} /></Line>}
    </div>
  );
}
function Jingle() {
  const { s, complete, stop, notify, after } = useDemo(),
    [picks, pick] = state(s.mix || [-1, -1, -1]),
    [active, mark] = state(""),
    [file, result] = state(null),
    [busy, lock] = state(false),
    audio = ref(),
    mounted = ref(false);
  effect(() => {
    mounted.current = true;
    if (s.mix) make(false);
    return () => {
      mounted.current = false;
      stopSound();
    };
  }, []);
  effect(
    () => () => {
      if (file) URL.revokeObjectURL(file);
    },
    [file],
  );
  useLayoutEffect(() => {
    if (!file) return;
    const dialog = audio.current?.closest("dialog");
    if (dialog) dialog.scrollTop = dialog.scrollHeight;
  }, [file]);
  async function preview(k, i) {
    stop();
    mark("");
    audio.current?.pause();
    if (picks[k] !== i) result(null);
    let next = picks.slice();
    next[k] = i;
    pick(next);
    let code = k + "-" + i;
    if (code === active) return;
    mark(code);
    try {
      await sound(source(jingle[k][i]), false, () => mark(""));
    } catch {
      notify("Не удалось воспроизвести фрагмент");
      mark("");
    }
  }
  async function make(report = true) {
    const measurement = startInteraction("jingle_generate");
    lock(true);
    stop();
    audio.current?.pause();
    mark("");
    try {
      let url = await mix(picks);
      if (!mounted.current) {
        URL.revokeObjectURL(url);
        measurement.finish("cancelled");
        return;
      }
      result(url);
      if (report) trackEvent("jingle", picks);
      complete(5, { mix: picks });
      measurement.finish();
    } catch {
      measurement.finish("failed");
      if (mounted.current) notify("Не удалось собрать джингл. Попробуй ещё раз");
    } finally {
      if (mounted.current) lock(false);
    }
  }
  return (
    <div className="stack">
      <p className="muted">
        Миксуй музыку, звуки и&nbsp;фразы, пока не&nbsp;найдёшь идеальное сочетание
      </p>
      {jingle.map((group, k) => (
        <div key={k}>
          <h4>
            {k + 1}. {["Музыкальный стиль", "Новогодний эффект", "Финальная фраза"][k]}
          </h4>
          <div className={"duo layer-" + k}>
            {group.map(({ label, file }, i) => (
              <button
                className={"option " + (picks[k] === i ? "chosen" : "")}
                disabled={busy || after}
                aria-pressed={picks[k] === i}
                key={file}
                onClick={() => preview(k, i)}
              >
                <span className="soundIcon">
                  {active === k + "-" + i ? <Pause /> : <Play fill="currentColor" />}
                </span>
                {label}
              </button>
            ))}
          </div>
        </div>
      ))}
      {!after && (
        <Btn disabled={busy || picks.includes(-1)} onClick={make}>
          {busy ? "Собираем…" : "Собрать джингл"}
        </Btn>
      )}
      {file && (
        <div className="stack swap">
          <b>{picks.map((v, i) => jingle[i][v].label).join(" + ")}</b>
          <audio ref={audio} aria-label="Готовый джингл" controls src={file} onPlay={stop} />
          <div className="row">
            <Btn
              onClick={() => {
                const measurement = startInteraction("jingle_download");
                try {
                  save(file, "Джингл.wav");
                  trackEvent("jingleSave");
                  measurement.finish();
                } catch {
                  measurement.finish("failed");
                  notify("Не удалось сохранить джингл. Попробуй ещё раз.");
                }
              }}
            >
              Скачать
            </Btn>
            <Btn soft onClick={() => share(file, "Джингл.wav", notify)}>
              Отправить коллегам
            </Btn>
          </div>
        </div>
      )}
    </div>
  );
}

const cardGalleryContext = { h: createElement, state, useDemo, Btn, Download, Loader, ErrorText, saveMedia, adminPreview };
const CardGallery = process.env.RADIO_CARD_PHOTO_MODULE
  ? lazy(() => cardFlow().then((module) => ({ default: module.createCardGallery(cardGalleryContext) })))
  : createCardGallery(cardGalleryContext);
function Gallery(props) {
  return <Suspense fallback={<Loader text="Загружаем открытки…" />}><CardGallery {...props} /></Suspense>;
}
const cardExampleContext = { h: createElement, state, effect, picture, art: ART };
const CardExamples = process.env.RADIO_CARD_PHOTO_MODULE
  ? lazy(() => cardFlow().then((module) => ({ default: module.createCardExamples(cardExampleContext) }))
    .catch(() => ({ default: () => null })))
  : createCardExamples(cardExampleContext);

function Cards() {
  const { s, portal, patch, create, jobError, home, setJobError, after, notify } = useDemo(),
    [photo, usePhoto] = state(""),
    [bg, background] = state(0),
    [tx, title] = state(0),
    [yes, agree] = state(false),
    [err, error] = state(""),
    [count, previous] = state(s.cards.length + s.hiddenCards.length),
    [downloading, setDownloading] = state(false),
    [access, setAccess] = state(null),
    [accessError, setAccessError] = state(""),
    [accessRevision, reloadAccess] = state(0),
    upload = ref(),
    selectedFile = ref(),
    loadVersion = ref(0);
  const connected = cardPhotoModule && (accountLogin || adminPreview);
  const testing = access?.enabled === true && access.adminTest === true;
  const canGenerate = adminPreview ? testing : access?.enabled;
  const staff = adminPreview || s.user?.admin || access?.adminTest;
  const intakePaused = portal.config.cardIntakePaused === true;
  const paused = !staff && (intakePaused || access?.paused);
  const pauseNotice = paused && <p className="box" role="status">{cardIntakePausedMessage}</p>;
  const total = s.cards.length + s.hiddenCards.length;
  const savedRemaining = (linked && accountLogin ? s.cardLimitRemaining : undefined) ?? Math.max(0, 5 - total);
  const remaining = Math.min(savedRemaining, access?.remaining ?? 5);
  const checking = connected && !access && !accessError;
  const unavailable = connected && access && !canGenerate;
  const result = s.cardPreview || (total > count ? s.cards[0] : null);
  effect(() => {
    if (!connected || after) return;
    const controller = new AbortController();
    setAccessError("");
    cardFlow().then(({ cardAccess }) => cardAccess(controller.signal)).then((value) => {
      if (controller.signal.aborted) return;
      setAccess(value);
      if (adminPreview && value.gallery) {
        previous(value.gallery.cards.length + value.gallery.hiddenCards.length);
        patch(value.gallery);
      }
      // Closing intake does not cancel jobs already accepted for this account.
      const current = !adminPreview || value.adminTest === true ? value.current : null;
      if (current && (!s.job || s.job === "Ошибка") && s.cardViewedJob !== current.id) {
        const { bg = 0, tx = 0 } = current.layout ?? {};
        background(bg);
        title(tx);
        create(null, bg, tx, false, { resume: current });
      }
    }).catch((failure) => {
      if (!controller.signal.aborted) setAccessError(failure.message);
    });
    return () => controller.abort();
  }, [connected, after, s.user?.email, s.cardLimitReset, accessRevision, intakePaused]);
  effect(() => () => { loadVersion.current++; }, []);
  effect(() => () => {
    if (photo.startsWith("blob:")) URL.revokeObjectURL(photo);
  }, [photo]);
  const fail = s.job === "Ошибка";
  async function load(f) {
    if (!f) return;
    const measurement = startInteraction("card_prepare");
    const version = ++loadVersion.current;
    if (f.size > 10485760 || !["image/jpeg", "image/png"].includes(f.type)) {
      measurement.finish("failed");
      return error("Выбери фото JPEG или PNG до 10 МБ");
    }
    const url = URL.createObjectURL(f);
    try {
      const im = new Image();
      im.src = url;
      await im.decode();
      if (im.naturalWidth * im.naturalHeight > 40000000)
        throw Error("Фото больше 40 мегапикселей. Выбери снимок меньшего размера.");
      if (loadVersion.current !== version) {
        URL.revokeObjectURL(url);
        measurement.finish("cancelled");
        return;
      }
      selectedFile.current = f;
      usePhoto(url);
      error("");
      measurement.finish();
    } catch (failure) {
      measurement.finish(loadVersion.current === version ? "failed" : "cancelled");
      URL.revokeObjectURL(url);
      if (loadVersion.current === version)
        error(failure instanceof DOMException ? "Не удалось открыть снимок. Попробуй другое фото." : failure.message);
    }
  }
  function make() {
    if (after || paused || accessError || (connected && !canGenerate)) return;
    if (!photo) return error("Добавь фотографию");
    if (!yes) return error("Подтверди использование фото в макете");
    create(selectedFile.current || photo, bg, tx, jobError, connected ? access : null);
    document.querySelector("dialog").scrollTop = 0;
  }
  function closeResult() {
    previous(total);
    loadVersion.current++;
    selectedFile.current = null;
    usePhoto("");
    agree(false);
    patch({ cardPreview: null, cardTiming: null });
    reloadAccess((n) => n + 1);
  }
  if (after) return (
    <div className="stack">
      <p role="status">Создание открыток завершено</p>
      {total > 0 && <Gallery embedded allowHidden />}
    </div>
  );
  if (s.job && !fail)
    return (
      <div className="stack center">
        <Loader text={s.job} />
        <p>{access?.enabled ? "Можно вернуться к заданию из этого окошка." : "Можешь закрыть окошко. Оставь вкладку открытой."}</p>
        {pauseNotice}
        <Btn onClick={home}>К календарю</Btn>
      </div>
    );
  if (result)
    return (
      <div className="stack success">
        <h3>Открытка готова!</h3>
        <img src={result} className="postcard" alt="Готовая открытка" />
        {s.cardTiming && <p>{s.cardTiming}</p>}
        {pauseNotice}
        <Btn disabled={downloading} onClick={async () => {
          setDownloading(true);
          try { await saveMedia(result, "Открытка.jpg"); }
          catch (error) { notify(error.message); }
          finally { setDownloading(false); }
        }}>
          <Download />
          Сохранить
        </Btn>
        <Gallery embedded actionFile={result} onHidden={closeResult} />
        <Btn soft onClick={closeResult}>
          {staff || (!paused && remaining > 0) ? "Сделать ещё" : "Мои открытки"}
        </Btn>
      </div>
    );
  return (
    <div className="stack">
      {testing && <small>Тестовая генерация</small>}
      {total > 0 && <Gallery embedded allowHidden />}
      {paused ? pauseNotice : !staff && !checking && remaining <= 0 ? (
        <p>Лимит пяти фото исчерпан.</p>
      ) : unavailable ? (
        <div className="stack">
          <p role="status">Обработка фото временно недоступна. Попробуй немного позже.</p>
          <Btn soft onClick={() => reloadAccess((n) => n + 1)}>Проверить ещё раз</Btn>
        </div>
      ) : (
        <>
          {fail && (
            <div className="box stack">
              <ErrorText text={s.jobMessage} />
              {s.checkJob ? (
                <Btn onClick={() => { patch({ job: null }); setAccess(null); agree(false); reloadAccess((n) => n + 1); }}>Проверить ещё раз</Btn>
              ) : photo ? (
                <Btn onClick={make}>Повторить</Btn>
              ) : (
                <Btn onClick={() => patch({ job: null })}>Выбрать новое фото</Btn>
              )}
            </div>
          )}
          <input
            ref={upload}
            type="file"
            accept="image/png,image/jpeg"
            hidden
            onChange={(e) => {
              load(e.target.files[0]);
              e.target.value = "";
            }}
          />
          <button
            className="upload"
            onDrop={(e) => {
              e.preventDefault();
              load(e.dataTransfer.files[0]);
            }}
            onDragOver={(e) => e.preventDefault()}
            onClick={() => upload.current.click()}
          >
            {photo ? <img src={photo} alt="Превью" /> : <Camera />}
            <div>
              <b>{photo ? "Заменить фото" : "Загрузить фото"}</b>
              <p>{access?.photoHint || "Один человек или компания до 7 человек. JPEG или PNG до 10 МБ"}</p>
            </div>
          </button>
          {staff && (
            <button
              className="link demoPhoto"
              onClick={() => {
                loadVersion.current++;
                selectedFile.current = null;
                usePhoto(ART["img/studio.webp"]);
                error("");
              }}
            >
              Использовать демофото
            </button>
          )}
          <h4>Фон</h4>
          <div className="trio cardBackgrounds">
            {backgrounds.map((b, i) => (
              <button key={i} aria-pressed={bg === i} onClick={() => background(i)}>
                <img src={ART["img/p13/" + b + ".webp"]} alt="" />
                {["Новогодняя частота", "Зимний лес", "Салют над городом"][i]}
              </button>
            ))}
          </div>
          <h4>Надпись</h4>
          <div className="trio texts">
            {captions.map((t, i) => (
              <button key={i} aria-pressed={tx === i} onClick={() => title(i)}>
                {t}
              </button>
            ))}
          </div>
          <Suspense fallback={null}><CardExamples bg={bg} tx={tx} /></Suspense>
          <label className="terms">
            <span className="termsControl">
              <input type="checkbox" checked={yes} onChange={(e) => agree(e.target.checked)} />
              <Check aria-hidden="true" />
            </span>
            {access?.enabled ? "Разрешаю обработать фото для открытки" : "Разрешаю использовать фото для открытки"}
          </label>
          {!testing && <small>
            {linked
              ? "Готовая открытка сохранится в твоём профиле."
              : "Демо без ИИ. Снимок остаётся на устройстве до перезагрузки."}
          </small>}
          <ErrorText text={err} />
          {checking && <small role="status">Проверяем доступность обработки…</small>}
          {accessError && <div className="stack"><ErrorText text={accessError} />
            <Btn soft onClick={() => reloadAccess((n) => n + 1)}>Проверить ещё раз</Btn></div>}
          <Btn disabled={!photo || !yes || checking || Boolean(accessError) || (fail && s.checkJob)} onClick={make}>
            Сделать открытку
          </Btn>
          {!testing && <small>Осталось {remaining} из 5</small>}
        </>
      )}
    </div>
  );
}
function MapGame() {
  return <AudioMap demo={useDemo()} Btn={Btn} Wave={Wave} />;
}
function Traditions() {
  return <TraditionForm demo={useDemo()} Btn={Btn} Owner={Owner} Line={Line} />;
}
function MapDesk() {
  return <MapEditor demo={useDemo()} Btn={Btn} Line={Line} />;
}
function MiniGame({ id }) {
  const demo = useDemo();
  const runtime = { h: createElement, Fragment, state, ref, effect, Btn, ErrorText, Loader, Check, RefreshCw, Pause, Play, Wave, Watch, range, short, sound };
  const url = process.env.RADIO_CONFETTI_MODULE;
  const warm = id === 10, globe = id === 11;
  const index = id - 8;
  const [View, setView] = state(() => process.env.RADIO_CONFETTI_MODULE ? null
    : [createStars, createConfetti, createWarm, createGlobe, createPairs][index](runtime));
  const [error, fail] = state("");
  effect(() => {
    if (!url) return;
    let active = true;
    import(url).then(module => {
      const create = [module.createStars, module.createConfetti, module.createWarm, module.createGlobe, module.createPairs][index];
      if (active) setView(() => create(runtime));
    }).catch(() => { if (active) fail("Не удалось загрузить игру. Попробуй ещё раз."); });
    return () => { active = false; };
  }, []);
  if (!View) return error ? <ErrorText text={error} /> : <Loader text="Загружаем игру…" />;
  return <View demo={demo} linked={linked} accountLogin={accountLogin} assets={ART} art={ART[globe ? "img/pairs/globe.webp" : warm ? "img/pairs/mitten.webp" : "img/confetti/popper.webp"]}
    city={globe ? ART["img/globe/city.webp"] : undefined}
    stylesheet={ART["games.css"]} login={() => { loginRound = id; demo.go("login"); }} />;
}
function Round({ id }) {
  const { portal, s, complete, notify, closed, home, offline, down, go } = useDemo(),
    [word, type] = state(""),
    [err, error] = state(""),
    all = s.guesses[id] || [];
  async function answer(e) {
    e.preventDefault();
    if (offline) return error("Нет связи. Ответ не принят. Текст сохранён в форме.");
    if (!word.trim()) return error("Напиши ответ");
    if (all.some((w) => norm(w.text) === norm(word))) return error("Такой ответ уже принят");
    if (linked) {
      try {
        await portal.submit("answers", { text: word, round: id });
      } catch (e) {
        return error(e.message);
      }
    } else
      complete(id, { guesses: { ...s.guesses, [id]: [{ text: word.trim(), time: stamp() }, ...all] } });
    type("");
    notify("Ответ отправлён");
  }
  return (
    <div className="stack">
      {closed(id) || all.length >= 3 ? (
        <p>{closed(id) ? "Приём ответов завершён" : "Три ответа приняты"}</p>
      ) : publicPreview && !accountLogin ? (
        <p>Приём ответов пока закрыт</p>
      ) : accountLogin && !s.user.verified ? (
        <Btn onClick={() => { loginRound = id; go("login"); }}>Войти и ответить</Btn>
      ) : (
        <form className="stack roundForm" onSubmit={answer}>
          <Line title="Твой ответ">
            <input
              data-dirty={!!word}
              value={word}
              placeholder="Твой ответ"
              maxLength={40}
              onChange={(e) => {
                type(e.target.value);
                error("");
              }}
            />
          </Line>
          <ErrorText text={err} />
          {offline && (
            <Btn
              soft
              onClick={() => {
                down(false);
                error("");
              }}
            >
              Восстановить связь
            </Btn>
          )}
          <Btn type="submit">Отправить ответ</Btn>
        </form>
      )}
      {!!all.length && (
        <>
          <h4>Твои ответы</h4>
          {all.map((w) => (
            <div className="box spread" key={w.text}>
              <b>{w.text}</b>
              <small>{w.time} МСК</small>
            </div>
          ))}
        </>
      )}
      <Watch />
    </div>
  );
}
function Watch() {
  let { home, grow, phaseTo, phase, modal } = useDemo();
  return (
    <Btn
      soft
      onClick={() => {
        if (!phase) {
          phaseTo(modal);
          return;
        }
        home();
        grow(true);
        toTop();
      }}
    >
      Смотреть эфир
    </Btn>
  );
}
createRoot(document.getElementById("root")).render(<App />);
