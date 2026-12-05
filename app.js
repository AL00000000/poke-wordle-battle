"use strict";
/* ポケモン5文字ワードル対戦
 * 進行は「ホスト」が持つ state が正。参加者は操作(action)をホストへ送り、ホストが反映して全員に state を配る。
 * 答えはホストだけが secret に持ち、1問が終わるまで参加者へは送らない。
 * ローカル（この端末だけ）は自分がホストで、全員が同じ画面から交代で入力する。
 * 通信は codename リポジトリと同じ（P2P を5秒待ち、だめなら MQTT 中継と PeerJS 仲介サーバー中継）。
 * AI からの操作は window.pokeWordle（末尾）。
 */
(() => {
  const $ = (s) => document.querySelector(s);
  const LS = { name: "pw_name", pid: "pw_pid", settings: "pw_settings" };
  const PEER_PREFIX = "pokewordle-";
  const LEN = 5, MAX_SEATS = 4;
  const NAMES = window.PW_NAMES || [];
  const NAME_SET = new Set(NAMES.map((x) => x[1]));
  const GENS = [[1, 151], [152, 251], [252, 386], [387, 493], [494, 649], [650, 721], [722, 809], [810, 905], [906, 1025]];
  // mode: "coop"（協力・既定）| "versus"（対戦）
  const CHOICES = { mode: ["coop", "versus"], target: [1, 2, 3, 4, 5, 7, 10], rounds: [3, 5, 10, 20], maxGuesses: [6, 8, 10, 12, 15, 20] };
  const DEFAULTS = { evade: false, mode: "coop", target: 5, rounds: 5, maxGuesses: 10, turnSec: 60, gens: GENS.map((_, i) => i) };
  const isCoop = (s) => (s.settings || s).mode !== "versus";
  const RULES = (s = DEFAULTS) => [
    isCoop(s) ? `【協力モード】全員で1チーム。同じ答え（5文字のポケモン）を順番に回答して当てる。${s.rounds}問のうち何問クリアできるかに挑戦。`
      : `【対戦モード】全員が同じ盤面を見て、同じ答え（5文字のポケモン）を当てる。`,
    `回答回数は全員合わせて${s.maxGuesses}回まで。制限時間は1人${s.turnSec}秒。パス・時間切れも1回分を消費。`,
    ...(isCoop(s) ? [`誰かが${s.maxGuesses}回以内に当てればクリア。当てられなければクリアならずで次の問題へ。`]
      : [`正解した人に1ポイント。先に${s.target}ポイント獲得した人の優勝。`, "誰も当てられなかった場合は、得点なしで次の問題へ。"]),
    ...(s.evade ? ["【回避モード】お題は決まっていない。回答されるたびに、それまでの色と矛盾しない範囲で、できるだけ当たりの少ない別のポケモンへお題が逃げる。偶然の正解は無いので、絞り込んで最後の1匹に追い詰める。"] : []),
    "小さい文字や「ー」も1文字。ニドラン♀・♂、ポリゴン2・Zも対象。濁点・半濁点のある字は別の字（ガとカは別）。",
    "回答は5文字のポケモン名だけ。色の意味：緑＝場所も合っている／黄＝答えに入っているが場所が違う／灰＝入っていない。",
    ...(isCoop(s) ? ["★次の人が絞り込めるように、まだ出ていない字を多く含む名前を出すのも作戦。"]
      : ["★自分の回答で候補を絞れる一方、そのヒントで次の人に正解されることもある。どの名前を、どのタイミングで出すかも重要。"]),
  ];
  const APP_VER = ((document.querySelector('script[src*="app.js"]') || {}).src || "").match(/[?&]v=([^&]+)/)?.[1] || "";

  let myPid = sessionStorage.getItem(LS.pid);
  if (!myPid) { myPid = Math.random().toString(36).slice(2, 10); sessionStorage.setItem(LS.pid, myPid); }
  let mode = null;   // "local" | "host" | "client"
  let state = null;
  let secret = { answer: null, used: [] }; // ホストだけが持つ
  let peer = null, hostConn = null, conns = [];
  let roomCode = "";
  let clockOffset = 0;

  // ---------- ことば ----------
  function toKata(t) {
    return String(t || "").trim()
      .replace(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60))
      .replace(/[０-９Ａ-Ｚａ-ｚ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
      .replace(/[-－‐―─~〜]/g, "ー").replace(/z/g, "Z").replace(/\s/g, "");
  }
  const chars = (w) => Array.from(w);
  /** g=緑 y=黄 b=灰。同じ字が複数あるときは答えに含まれる個数までしか色を付けない */
  function judge(guess, ans) {
    const g = chars(guess), a = chars(ans), r = Array(LEN).fill("b"), rest = {};
    for (let i = 0; i < LEN; i++) { if (g[i] === a[i]) r[i] = "g"; else rest[a[i]] = (rest[a[i]] || 0) + 1; }
    for (let i = 0; i < LEN; i++) if (r[i] !== "g" && rest[g[i]] > 0) { r[i] = "y"; rest[g[i]]--; }
    return r.join("");
  }
  function answerPool(gens) {
    const ranges = (gens && gens.length ? gens : DEFAULTS.gens).map((i) => GENS[i]);
    return NAMES.filter(([no]) => ranges.some(([a, b]) => no >= a && no <= b)).map((x) => x[1]);
  }

  // ---------- 進行 ----------
  function loadSettings() {
    let s; try { s = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(LS.settings) || "{}") }; } catch { s = { ...DEFAULTS }; }
    // 選択肢にない値（古い保存など）は既定に戻す
    for (const k of ["mode", "target", "rounds", "maxGuesses"]) if (!CHOICES[k].includes(s[k])) s[k] = DEFAULTS[k];
    s.turnSec = DEFAULTS.turnSec; // 持ち時間は60秒固定（本人の指示で設定をなくした）
    return s;
  }
  function makeState() {
    return { seq: 0, phase: "setup", players: {}, order: [], settings: loadSettings(), round: 0, starter: -1, turn: 0, turnAt: 0, guesses: [], reveal: null, roundWinner: null, champion: null, history: [] };
  }
  function seatedNames(s) { return s.order.map((p) => s.players[p]?.name || "?"); }
  function newRound(s) {
    const pool = answerPool(s.settings.gens);
    let cand = pool.filter((w) => !secret.used.includes(w));
    if (!cand.length) { secret.used = []; cand = pool; }
    secret.answer = cand[Math.floor(Math.random() * cand.length)];
    secret.used.push(secret.answer);
    secret.cands = s.settings.evade ? pool.slice() : null; // 回避モード：まだお題になりうる名前
    s.round++;
    s.starter = (s.starter + 1) % s.order.length;
    s.turn = s.starter; s.turnAt = Date.now();
    s.guesses = []; s.reveal = null; s.roundWinner = null; s.phase = "play";
  }
  /** 回避モード：回答 w に対して、残る候補が一番多くなる色の並びを選び、お題をそこへ逃がす。
   *  同数なら緑・黄の少ない並び（ヒントの少ない方）。全部緑は、候補が w だけになったときしか選ばない。 */
  function evade(w) {
    const groups = new Map();
    secret.cands.forEach((c) => { const m = judge(w, c); if (!groups.has(m)) groups.set(m, []); groups.get(m).push(c); });
    const hint = (m) => [...m].reduce((a, x) => a + (x === "g" ? 2 : x === "y" ? 1 : 0), 0);
    let best = null;
    for (const [m, list] of groups) {
      if (m === "ggggg" && groups.size > 1) continue;
      if (!best || list.length > best[1].length || (list.length === best[1].length && hint(m) < hint(best[0]))) best = [m, list];
    }
    secret.cands = best[1];
    secret.answer = best[1][Math.floor(Math.random() * best[1].length)];
    return best[0];
  }
  function endRound(s, winnerPid) {
    s.left = secret.cands && !winnerPid ? secret.cands.length : null; // 回避モードで当てられなかったとき、残っていた候補の数
    s.reveal = secret.answer; s.roundWinner = winnerPid || null; s.phase = "result";
    s.history.push({ round: s.round, answer: secret.answer, winner: winnerPid ? s.players[winnerPid]?.name : null, used: s.guesses.length });
    if (winnerPid) s.players[winnerPid].score = (s.players[winnerPid].score || 0) + 1;
    if (isCoop(s)) { if (s.round >= s.settings.rounds) s.phase = "over"; }
    else if (winnerPid && s.players[winnerPid].score >= s.settings.target) { s.phase = "over"; s.champion = winnerPid; }
  }
  function nextTurn(s) {
    if (s.guesses.length >= s.settings.maxGuesses) return endRound(s, null);
    s.turn = (s.turn + 1) % s.order.length; s.turnAt = Date.now();
  }
  const isHostSide = () => mode === "local" || mode === "host";
  /** pid の人が今の手番か（ローカルでは誰が押しても手番の人の操作） */
  function isTurnOf(s, pid) { return s.phase === "play" && (mode === "local" || s.order[s.turn] === pid); }

  function applyAction(s, a, pid) {
    const host = pid === myPid; // ホスト本人（ローカルは常に true）
    switch (a.type) {
      case "guess": {
        if (!isTurnOf(s, pid)) return { ok: false, error: "あなたの番ではありません" };
        const w = toKata(a.word);
        if (chars(w).length !== LEN) return { ok: false, error: "5文字のポケモン名を入れてください" };
        if (!NAME_SET.has(w)) return { ok: false, error: `「${w}」は5文字のポケモン名にありません` };
        if (s.guesses.some((g) => g.word === w)) return { ok: false, error: `「${w}」はもう出ています` };
        const who = s.order[s.turn];
        const marks = secret.cands ? evade(w) : judge(w, secret.answer);
        s.guesses.push({ pid: who, name: s.players[who].name, word: w, marks });
        if (marks === "ggggg") endRound(s, who); else nextTurn(s);
        return { ok: true, marks };
      }
      case "pass": case "timeout": case "skip": {
        if (s.phase !== "play") return { ok: false, error: "回答中ではありません" };
        if (a.type === "pass" && !isTurnOf(s, pid)) return { ok: false, error: "あなたの番ではありません" };
        if (a.type !== "pass" && !host) return { ok: false, error: "部屋を作った人だけができます" };
        if (a.type === "timeout" && s.turnAt !== a.turnAt) return { ok: false }; // 二重発火よけ
        const who = s.order[s.turn];
        s.guesses.push({ pid: who, name: s.players[who].name, pass: a.type === "pass" ? "パス" : a.type === "timeout" ? "時間切れ" : "飛ばし" });
        nextTurn(s);
        return { ok: true };
      }
      case "next": {
        if (s.phase !== "result") return { ok: false, error: "まだ次の問題へは進めません" };
        if (!host && !s.order.includes(pid)) return { ok: false, error: "観戦中は進められません" };
        newRound(s); return { ok: true };
      }
      case "start": {
        if (!host) return { ok: false, error: "部屋を作った人だけが開始できます" };
        if (s.phase !== "setup") return { ok: false };
        if (!s.order.length) return { ok: false, error: "席に座っている人がいません" };
        if (!answerPool(s.settings.gens).length) return { ok: false, error: "出題する世代を選んでください" };
        s.order.forEach((p) => { s.players[p].score = 0; });
        s.round = 0; s.starter = -1; s.history = []; s.champion = null; secret.used = [];
        newRound(s); return { ok: true };
      }
      case "reset": {
        if (!host) return { ok: false, error: "部屋を作った人だけができます" };
        s.phase = "setup"; s.guesses = []; s.left = null; s.reveal = null; s.champion = null; s.round = 0;
        Object.values(s.players).forEach((p) => { p.score = 0; });
        return { ok: true };
      }
      case "settings": {
        if (!host || s.phase !== "setup") return { ok: false };
        const v = { ...(a.settings || {}) }; delete v.turnSec;
        s.settings = { ...s.settings, ...v };
        localStorage.setItem(LS.settings, JSON.stringify(s.settings));
        return { ok: true };
      }
      case "sit": case "stand": {
        if (s.phase !== "setup" && a.type === "stand") return { ok: false, error: "席を立つのはゲーム開始前だけです" };
        const target = a.pid && host ? a.pid : pid;
        if (!s.players[target]) return { ok: false };
        s.order = s.order.filter((p) => p !== target);
        if (a.type === "sit") {
          if (s.order.length >= MAX_SEATS) return { ok: false, error: "席は4つまでです" };
          s.players[target].score = s.players[target].score || 0;
          s.order.push(target); // 途中から座った人は手番の最後に入る
        }
        if (mode === "local" && a.type === "stand") delete s.players[target];
        return { ok: true };
      }
      case "move": { // 席順を入れ替える（ホストのみ）
        if (!host || s.phase !== "setup") return { ok: false };
        const i = s.order.indexOf(a.pid), j = i + (a.dir || 0);
        if (i < 0 || j < 0 || j >= s.order.length) return { ok: false };
        [s.order[i], s.order[j]] = [s.order[j], s.order[i]];
        return { ok: true };
      }
      case "rename": {
        const target = a.pid && (host || mode === "local") ? a.pid : pid;
        const name = String(a.name || "").trim().slice(0, 12);
        if (!s.players[target]) return { ok: false };
        if (!name) return { ok: false, error: "名前を入れてください" };
        if (Object.entries(s.players).some(([id, p]) => id !== target && p.name === name)) return { ok: false, error: `「${name}」はもう使われています` };
        s.players[target].name = name;
        s.guesses.forEach((g) => { if (g.pid === target) g.name = name; });
        return { ok: true };
      }
      case "addLocal": {
        if (mode !== "local") return { ok: false };
        const name = String(a.name || "").trim().slice(0, 12);
        if (!name) return { ok: false, error: "名前を入れてください" };
        if (s.order.length >= MAX_SEATS) return { ok: false, error: "4人までです" };
        const id = "L" + Math.random().toString(36).slice(2, 7);
        s.players[id] = { name, score: 0, online: true }; s.order.push(id);
        return { ok: true };
      }
    }
    return { ok: false, error: "不明な操作です" };
  }

  function act(a) {
    if (!state) return { ok: false, error: "ゲームが始まっていません" };
    if (mode === "client") {
      if (a.type === "guess") { // 手元で先に確かめて、すぐ知らせる
        const w = toKata(a.word);
        if (chars(w).length !== LEN) return report({ ok: false, error: "5文字のポケモン名を入れてください" });
        if (!NAME_SET.has(w)) return report({ ok: false, error: `「${w}」は5文字のポケモン名にありません` });
        if (state.guesses.some((g) => g.word === w)) return report({ ok: false, error: `「${w}」はもう出ています` });
      }
      hostConn && hostConn.send({ type: "action", action: a, pid: myPid });
      return { ok: true, sent: true };
    }
    const r = applyAction(state, a, myPid);
    if (r.ok) commit(); else report(r);
    return r;
  }
  function report(r) { if (r && !r.ok && r.error) toast(r.error); return r; }
  function commit() { state.seq++; state.sentAt = Date.now(); state.ver = APP_VER; broadcast(); render(); }
  function broadcast() { if (mode === "host") conns.forEach((c) => c.open && c.send({ type: "state", state })); }

  // 時間切れはホストが判定する
  setInterval(() => {
    if (!state || !isHostSide() || state.phase !== "play" || !state.settings.turnSec) return;
    if (Date.now() - state.turnAt >= state.settings.turnSec * 1000) {
      const r = applyAction(state, { type: "timeout", turnAt: state.turnAt }, myPid);
      if (r.ok) commit();
    }
  }, 300);

  // ---------- 通信（codename と同じ仕組み） ----------
  function genCode() { const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; return Array.from({ length: 5 }, () => A[Math.floor(Math.random() * A.length)]).join(""); }
  function myName() { return ($("#nameInput").value.trim() || "名無し").slice(0, 12); }
  const RELAY_URL = "wss://broker.emqx.io:8084/mqtt";
  const RELAY_NS = "pokewordle-v1/";
  const P2P_WAIT_MS = 5000, RELAY_WAIT_MS = 12000;
  const relayTopic = (code) => RELAY_NS + code;
  let relay = null;
  function relayConnect(will) {
    if (!window.mqtt) return null;
    return mqtt.connect(RELAY_URL, { connectTimeout: 8000, reconnectPeriod: 3000, clean: true, will });
  }
  const PJS_CHUNK = 4000, PJS_CID = "pw-relay";
  function pjsReady(p) { return !!(p && p.open && p.socket && p.socket._socket && p.socket._socket.readyState === 1); }
  function pjsSend(p, dst, obj) {
    if (!pjsReady(p)) return false;
    const s = JSON.stringify(obj), n = Math.ceil(s.length / PJS_CHUNK) || 1, id = Math.random().toString(36).slice(2, 9);
    for (let k = 0; k < n; k++) {
      p.socket.send({ type: "CANDIDATE", dst, payload: { type: "data", candidate: { candidate: "" }, connectionId: PJS_CID, relay: { id, k, n, d: s.slice(k * PJS_CHUNK, (k + 1) * PJS_CHUNK) } } });
    }
    return true;
  }
  function pjsListen(p, onMsg) {
    const parts = new Map();
    p.socket.on("message", (m) => {
      const r = m && m.type === "CANDIDATE" && m.payload && m.payload.connectionId === PJS_CID && m.payload.relay;
      if (!r) return;
      if (p._lostMessages) p._lostMessages.delete(PJS_CID);
      let s = r.d;
      if (r.n > 1) {
        const key = m.src + "/" + r.id, a = parts.get(key) || [];
        a[r.k] = r.d; parts.set(key, a);
        if (a.filter((x) => x != null).length < r.n) return;
        parts.delete(key); s = a.join("");
      }
      let obj; try { obj = JSON.parse(s); } catch { return; }
      onMsg(obj, m.src);
    });
  }

  // ---------- 新しい版を全員に反映 ----------
  // ホストが「新しいゲーム」を押すと index.html を取り直して app.js の ?v= を比べる。違えば、席と設定を残して
  // ホストは読み込み直し（同じ部屋コードで部屋を作り直す）、参加者には reload を送って同じ部屋に入り直してもらう。
  const RESUME = "pw_resume", REJOIN = "pw_rejoin";
  async function newerVersion() {
    try {
      const html = await (await fetch(location.pathname + "?nocache=" + Date.now(), { cache: "no-store" })).text();
      const latest = (html.match(/app\.js\?v=([\w-]+)/) || [])[1];
      return APP_VER && latest && latest !== APP_VER ? latest : null;
    } catch { return null; }
  }
  function reloadAllForUpdate() {
    const keep = { mode, code: roomCode, players: JSON.parse(JSON.stringify(state.players)), order: [...state.order], settings: state.settings, at: Date.now() };
    sessionStorage.setItem(RESUME, JSON.stringify(keep));
    conns.forEach((c) => c.open && c.send({ type: "reload" }));
    toast("新しい版を読み込み直しています…");
    setTimeout(() => { location.href = location.pathname + (mode === "local" ? "" : "?r=" + roomCode); }, 900);
  }
  /** 「新しいゲーム」：新しい版があれば全員に反映してから、無ければそのまま席と設定の画面へ */
  async function newGame() {
    if (await newerVersion()) return reloadAllForUpdate();
    act({ type: "reset" });
  }
  function restoreInto(s, resume) {
    Object.values(resume.players).forEach((p) => { p.score = 0; if (resume.mode !== "local") p.online = false; });
    s.players = resume.players; s.order = resume.order.filter((p) => s.players[p]);
    s.settings = { ...s.settings, ...resume.settings, turnSec: DEFAULTS.turnSec };
  }

  function startLocal(resume) {
    mode = "local";
    state = makeState();
    if (resume) { restoreInto(state, resume); sessionStorage.removeItem(RESUME); return enterGame(); }
    const n = $("#nameInput").value.trim();
    if (n) applyAction(state, { type: "addLocal", name: n }, myPid);
    enterGame();
  }
  function startHost(resume) {
    if (!window.Peer && !window.mqtt) return lobbyMsg("通信ライブラリが読み込めませんでした。「この端末だけで遊ぶ」は使えます。");
    roomCode = resume ? resume.code : genCode();
    lobbyMsg("部屋を作っています…");
    const T = relayTopic(roomCode);
    const ready = () => {
      if (mode === "host") return;
      mode = "host";
      state = makeState();
      if (resume) {
        restoreInto(state, resume); sessionStorage.removeItem(RESUME);
        state.players[myPid] = { ...(state.players[myPid] || {}), name: myName(), score: 0, online: true };
        if (!state.order.includes(myPid) && state.order.length < MAX_SEATS) state.order.unshift(myPid);
      } else {
        state.players[myPid] = { name: myName(), score: 0, online: true };
        state.order = [myPid];
      }
      enterGame();
    };
    const relayConn = (pid, send) => {
      let c = conns.find((x) => x._relay && x._pid === pid);
      if (!c) { c = { _relay: true, _pid: pid, open: true }; conns.push(c); }
      c.send = send;
      return c;
    };
    if (window.Peer) {
      peer = new Peer(PEER_PREFIX + roomCode);
      peer.on("open", () => {
        ready();
        pjsListen(peer, (m, src) => {
          if (!m || !m.pid) return;
          const pid = String(m.pid);
          if (m.type === "bye") { const c = conns.find((x) => x._relay && x._pid === pid); if (c) dropConn(c); return; }
          onHostData(relayConn(pid, (x) => pjsSend(peer, src, x)), m);
        });
      });
      peer.on("connection", (c) => {
        conns.push(c);
        c.on("data", (m) => onHostData(c, m));
        c.on("close", () => dropConn(c));
      });
      peer.on("disconnected", () => { try { peer.reconnect(); } catch {} });
      peer.on("error", (e) => {
        // 読み込み直した直後は前の部屋のIDがまだ残っていることがある。少し待って取り直す
        if (resume && e.type === "unavailable-id" && mode !== "host") { lobbyMsg("部屋を作り直しています…"); sessionStorage.setItem(RESUME, JSON.stringify(resume)); setTimeout(() => location.reload(), 2000); return; }
        if (mode !== "host") lobbyMsg("接続エラー: " + e.type); else console.warn("peer error", e.type);
      });
    }
    relay = relayConnect({ topic: T + "/host", payload: JSON.stringify({ type: "bye" }), qos: 0, retain: false });
    if (relay) {
      relay.on("connect", () => { relay.subscribe(T + "/up"); ready(); });
      relay.on("message", (topic, buf) => {
        let m; try { m = JSON.parse(buf.toString()); } catch { return; }
        if (!m || !m.pid) return;
        const pid = String(m.pid);
        if (m.type === "bye") { const c = conns.find((x) => x._relay && x._pid === pid); if (c) dropConn(c); return; }
        onHostData(relayConn(pid, (x) => relay.publish(T + "/down/" + pid, JSON.stringify(x))), m);
      });
    }
  }
  function dropConn(c) {
    conns = conns.filter((x) => x !== c);
    if (c._pid && state && state.players[c._pid]) { state.players[c._pid].online = false; commit(); }
  }
  function onHostData(c, m) {
    if (!m || typeof m !== "object") return;
    if (m.type === "hello") {
      c._pid = String(m.pid);
      const p = state.players[c._pid];
      if (p) { p.online = true; p.name = String(m.name || p.name).slice(0, 12); }
      else {
        state.players[c._pid] = { name: String(m.name || "名無し").slice(0, 12), score: 0, online: true };
        if (state.order.length < MAX_SEATS) state.order.push(c._pid); // 空いていれば、ゲームの途中でも自動で座る（手番の最後に入る）
      }
      commit();
    } else if (m.type === "action") {
      const r = applyAction(state, m.action || {}, c._pid);
      if (r.ok) commit(); else if (r.error) c.send({ type: "error", error: r.error });
    }
  }
  function startClient(code) {
    if (!window.Peer && !window.mqtt) return lobbyMsg("通信ライブラリが読み込めませんでした。");
    code = code.trim().toUpperCase();
    if (!code) return lobbyMsg("部屋コードを入れてください");
    roomCode = code;
    lobbyMsg("つないでいます…");
    const hostId = PEER_PREFIX + code, T = relayTopic(code);
    let via = null;
    const reached = { mqtt: false, pjs: false };
    const onData = (m, path) => {
      if (!m) return;
      if (m.type === "state") {
        if (via === "relay" && !hostConn) hostConn = path === "pjs" ? { send: (x) => pjsSend(peer, hostId, { ...x, pid: myPid }) } : { send: (x) => relay.publish(T + "/up", JSON.stringify({ ...x, pid: myPid })) };
        if (m.state.sentAt) clockOffset = Date.now() - m.state.sentAt;
        if (m.state.seq < (state?.seq ?? -1)) return; // 中継の2経路で古いのが後から届いたとき
        // ホストの方が新しい版なら、自分も読み込み直してそろえる（同じ部屋・同じ席のまま）
        if (APP_VER && m.state.ver && m.state.ver !== APP_VER) {
          const tries = Number(sessionStorage.getItem("pw_verReload") || 0);
          if (m.state.ver > APP_VER && tries < 2) {
            sessionStorage.setItem("pw_verReload", String(tries + 1));
            sessionStorage.setItem(REJOIN, JSON.stringify({ code, n: 0 }));
            location.href = location.pathname + "?r=" + code;
            return;
          }
        } else sessionStorage.removeItem("pw_verReload");
        sessionStorage.removeItem(REJOIN);
        const first = !state; state = m.state; if (first) enterGame(); else render();
      } else if (m.type === "reload") {
        sessionStorage.setItem(REJOIN, JSON.stringify({ code, n: 0 }));
        toast("新しい版を読み込み直しています…");
        setTimeout(() => { location.href = location.pathname + "?r=" + code; }, 300);
      } else if (m.type === "error") toast(m.error);
      else if (m.type === "bye") toast("部屋を作った人との接続が切れました");
    };
    const useRelay = () => {
      if (via) return;
      via = "relay"; hostConn = null;
      lobbyMsg("中継サーバー経由でつないでいます…");
      const sayHelloPjs = () => { if (pjsSend(peer, hostId, { type: "hello", pid: myPid, name: myName() })) reached.pjs = true; };
      if (peer) { if (peer.open) sayHelloPjs(); else peer.on("open", sayHelloPjs); }
      relay = relayConnect({ topic: T + "/up", payload: JSON.stringify({ type: "bye", pid: myPid }), qos: 0, retain: false });
      if (relay) {
        relay.on("connect", () => {
          reached.mqtt = true; mode = "client";
          relay.subscribe([T + "/down/" + myPid, T + "/host"], () => relay.publish(T + "/up", JSON.stringify({ type: "hello", pid: myPid, name: myName() })));
        });
        relay.on("message", (topic, buf) => { let m; try { m = JSON.parse(buf.toString()); } catch { return; } onData(m, "mqtt"); });
      }
      mode = "client";
      setTimeout(() => {
        if (state) return;
        // 新しい版への読み込み直しの途中なら、部屋を作った人の画面が戻るまで何度か入り直す
        const rj = JSON.parse(sessionStorage.getItem(REJOIN) || "null");
        if (rj && rj.code === code && rj.n < 6) {
          sessionStorage.setItem(REJOIN, JSON.stringify({ code, n: rj.n + 1 }));
          lobbyMsg("部屋を作った人の画面が戻るのを待っています…");
          return setTimeout(() => location.reload(), 1500);
        }
        if (!reached.mqtt && !reached.pjs) lobbyMsg("中継サーバーにもつながりませんでした。別の回線（スマホのモバイル回線など）で開き直してください。");
        else lobbyMsg("部屋が見つかりません。部屋を作った人がページを開いたままか確認してください。");
      }, RELAY_WAIT_MS);
    };
    if (!window.Peer) return useRelay();
    peer = new Peer();
    const timer = setTimeout(useRelay, P2P_WAIT_MS);
    peer.on("open", () => {
      pjsListen(peer, (m) => onData(m, "pjs"));
      if (via) return;
      const c = peer.connect(hostId, { reliable: true });
      c.on("open", () => {
        if (via) return c.close();
        via = "p2p"; clearTimeout(timer);
        hostConn = c; mode = "client";
        c.send({ type: "hello", pid: myPid, name: myName() });
      });
      c.on("data", (m) => onData(m, "p2p"));
      c.on("close", () => { if (via === "p2p") toast("部屋を作った人との接続が切れました"); });
    });
    peer.on("disconnected", () => { if (via === "relay") { try { peer.reconnect(); } catch {} } });
    peer.on("error", (e) => { if (!via && e.type !== "peer-unavailable") { clearTimeout(timer); useRelay(); } });
  }

  // ---------- 画面 ----------
  function lobbyMsg(t) { $("#lobbyMsg").textContent = t; }
  let toastTimer;
  function toast(t) { const el = $("#toast"); el.textContent = t; el.classList.remove("hidden"); clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.add("hidden"), 2600); }
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  function enterGame() {
    localStorage.setItem(LS.name, myName());
    $("#lobby").classList.add("hidden");
    $("#game").classList.remove("hidden");
    $("#btnNew").classList.toggle("hidden", mode === "client");
    $("#btnRename").classList.toggle("hidden", mode === "local");
    if (mode !== "local") {
      const url = location.origin + location.pathname + "?r=" + roomCode;
      $("#roomInfo").innerHTML = `部屋コード <code>${roomCode}</code> <button id="btnCopyUrl">招待URLをコピー</button>`;
      $("#btnCopyUrl").onclick = () => copyInvite();
      history.replaceState(null, "", "?r=" + roomCode);
    } else $("#roomInfo").textContent = "この端末だけで遊んでいます";
    render();
  }

  function inviteUrl() { return location.origin + location.pathname + "?r=" + roomCode; }
  async function copyInvite() {
    const url = inviteUrl();
    try { await navigator.clipboard.writeText(url); toast("招待URLをコピーしました"); }
    catch { // クリップボードが使えないブラウザ向け
      const ta = document.createElement("textarea"); ta.value = url; document.body.appendChild(ta); ta.select();
      const ok = document.execCommand("copy"); ta.remove();
      toast(ok ? "招待URLをコピーしました" : "コピーできませんでした。URLを長押しでコピーしてください");
    }
  }
  let lastKey = "";
  function render() {
    if (!state) return;
    const s = state, host = isHostSide();
    renderSeats(s);
    const setup = s.phase === "setup";
    $("#setup").classList.toggle("hidden", !setup);
    $("#play").classList.toggle("hidden", setup);
    if (setup) renderSetup(s, host);
    else { renderBoard(s); renderResult(s, host); renderInput(s); }
    renderStatus();
    // 自分の番が来たら音と入力欄へ
    const key = s.phase + "/" + s.round + "/" + s.guesses.length;
    if (key !== lastKey) {
      const mine = s.phase === "play" && mode !== "local" && s.order[s.turn] === myPid;
      if (mine) { chime(880); $("#guessInput").focus(); }
      if (s.phase === "result" || s.phase === "over") chime(s.roundWinner ? 1320 : 330);
      if (mode === "local" && s.phase === "play") $("#guessInput").focus();
      lastKey = key;
    }
  }
  function renderSeats(s) {
    const el = $("#seats");
    el.innerHTML = s.order.map((pid, i) => {
      const p = s.players[pid] || {}, sc = p.score || 0;
      const pips = isCoop(s) ? "" : Array.from({ length: s.settings.target }, (_, k) => `<i class="${k < sc ? "on" : ""}"></i>`).join("");
      const cur = s.phase === "play" && s.turn === i;
      return `<div class="seat ${cur ? "cur" : ""} ${p.online === false ? "off" : ""} ${pid === myPid && mode !== "local" ? "me" : ""} ${s.champion === pid ? "champ" : ""}">
        <div class="seat-name">${esc(p.name)}${p.online === false ? "（切断）" : ""}</div>
        <div class="pips">${pips}</div><div class="score">${isCoop(s) ? (sc ? `正解${sc}` : "") : sc + "pt"}</div>
        ${cur ? `<div class="tbar"><b id="tbar"></b></div>` : ""}</div>`;
    }).join("");
    const watchers = Object.keys(s.players).filter((p) => !s.order.includes(p));
    if (watchers.length && mode !== "local") {
      const host = isHostSide(), free = s.order.length < MAX_SEATS;
      el.insertAdjacentHTML("beforeend", `<div class="watchers">観戦：${watchers.map((p) => esc(s.players[p].name) + (free && (host || p === myPid) ? ` <button data-sitnow="${p}">${p === myPid ? "参加する" : "座らせる"}</button>` : "")).join("、")}${free ? "" : "（席は4つとも埋まっています）"}</div>`);
      el.querySelectorAll("[data-sitnow]").forEach((b) => (b.onclick = () => act({ type: "sit", pid: b.dataset.sitnow })));
    }
  }
  function timeLeft() {
    const s = state;
    if (!s || s.phase !== "play" || !s.settings.turnSec) return null;
    const now = Date.now() - (mode === "client" ? clockOffset : 0);
    return Math.max(0, s.settings.turnSec - (now - s.turnAt) / 1000);
  }
  let lastBeep = -1;
  function renderStatus() {
    const s = state, el = $("#status");
    if (!s) return;
    if (s.phase === "setup") { el.textContent = mode === "client" ? "部屋を作った人が開始するのを待っています" : "席と設定を決めて「ゲーム開始」"; return; }
    const used = s.guesses.length, max = s.settings.maxGuesses;
    const cleared = s.history.filter((x) => x.winner).length;
    let t = (s.settings.evade ? "回避　" : "") + (isCoop(s) ? `協力　第${s.round}/${s.settings.rounds}問　クリア ${cleared}　回答 ${used}/${max}` : `第${s.round}問　回答 ${used}/${max}`);
    if (s.phase === "play") {
      const who = s.players[s.order[s.turn]]?.name || "?";
      const left = timeLeft();
      const mine = mode !== "local" && s.order[s.turn] === myPid;
      t += `　${mine ? "あなたの番" : esc(who) + " さんの番"}`;
      if (left != null) {
        t += `　残り <b class="${left <= 10 ? "warn" : ""}">${Math.ceil(left)}</b> 秒`;
        const bar = $("#tbar"); if (bar) bar.style.width = (left / s.settings.turnSec * 100) + "%";
        const sec = Math.ceil(left);
        if ((mine || mode === "local") && sec <= 5 && sec > 0 && sec !== lastBeep) { lastBeep = sec; chime(600, 0.06); }
      }
    } else if (s.phase === "result") t += "　この問題は終了";
    else if (s.phase === "over") t = isCoop(s) ? `ゲーム終了：${s.round}問中 ${cleared}問クリア` : `ゲーム終了（全${s.round}問）`;
    el.innerHTML = t;
  }
  setInterval(renderStatus, 250);

  function renderSetup(s, host) {
    const seats = s.order.map((pid, i) => {
      const p = s.players[pid];
      const ctrl = host ? `<button data-mv="${pid}" data-d="-1" ${i ? "" : "disabled"}>↑</button><button data-mv="${pid}" data-d="1" ${i < s.order.length - 1 ? "" : "disabled"}>↓</button>` : "";
      const out = (host || pid === myPid) ? `<button data-stand="${pid}">${mode === "local" ? "削除" : "席を立つ"}</button>` : "";
      const rn = mode === "local" ? `<button data-rn="${pid}">名前</button>` : "";
      return `<li><span class="no">${i + 1}</span>${esc(p.name)}${p.online === false ? "（切断）" : ""} ${ctrl}${rn}${out}</li>`;
    }).join("");
    const watchers = Object.keys(s.players).filter((p) => !s.order.includes(p));
    const w = watchers.map((pid) => `<li>${esc(s.players[pid].name)} ${(host || pid === myPid) && s.order.length < MAX_SEATS ? `<button data-sit="${pid}">座る</button>` : ""}</li>`).join("");
    $("#setupSeats").innerHTML = `<h3>席（最大4人・この順で回答）</h3><ol class="seat-list">${seats || "<li>まだ誰もいません</li>"}</ol>` +
      (mode !== "local" && watchers.length ? `<h3>観戦</h3><ul class="seat-list">${w}</ul>` : "") +
      (mode !== "local" ? `<div class="invite"><h3>招待URL</h3><div class="invite-row"><input id="inviteUrl" readonly value="${esc(inviteUrl())}"><button id="btnInviteCopy" class="blue">コピー</button>${navigator.share ? `<button id="btnInviteShare">共有</button>` : ""}</div><p class="hint">このURLを送ると、開いた人が空いている席に座ります（部屋コード <b>${roomCode}</b> を「入る」に入れても可）。</p></div>` : "");
    if ($("#btnInviteCopy")) { $("#btnInviteCopy").onclick = copyInvite; $("#inviteUrl").onclick = (e) => e.target.select(); }
    if ($("#btnInviteShare")) $("#btnInviteShare").onclick = () => navigator.share({ title: "ポケモン5文字ワードル対戦", text: "部屋に入ってね", url: inviteUrl() }).catch(() => {});
    $("#setupSeats").querySelectorAll("[data-mv]").forEach((b) => (b.onclick = () => act({ type: "move", pid: b.dataset.mv, dir: Number(b.dataset.d) })));
    $("#setupSeats").querySelectorAll("[data-rn]").forEach((b) => (b.onclick = () => askName("新しい名前", "変える", (n) => act({ type: "rename", pid: b.dataset.rn, name: n }), null, s.players[b.dataset.rn].name)));
    $("#setupSeats").querySelectorAll("[data-stand]").forEach((b) => (b.onclick = () => act({ type: "stand", pid: b.dataset.stand })));
    $("#setupSeats").querySelectorAll("[data-sit]").forEach((b) => (b.onclick = () => act({ type: "sit", pid: b.dataset.sit })));
    $("#localAdd").classList.toggle("hidden", mode !== "local" || s.order.length >= MAX_SEATS);
    // 設定
    const st = s.settings;
    const fill = (sel, vals, cur, fmt) => { sel.innerHTML = vals.map((v) => `<option value="${v}" ${v === cur ? "selected" : ""}>${fmt(v)}</option>`).join(""); sel.disabled = !host; };
    $("#setEvade").checked = !!st.evade; $("#setEvade").disabled = !host;
    fill($("#setMode"), CHOICES.mode, st.mode, (v) => (v === "coop" ? "協力（全員で当てる）" : "対戦（先にポイントを取る）"));
    fill($("#setTarget"), CHOICES.target, st.target, (v) => v + "ポイント");
    fill($("#setRounds"), CHOICES.rounds, st.rounds, (v) => v + "問");
    $("#setTarget").parentElement.classList.toggle("hidden", isCoop(st));
    $("#setRounds").parentElement.classList.toggle("hidden", !isCoop(st));
    fill($("#setMax"), CHOICES.maxGuesses, st.maxGuesses, (v) => v + "回");
    $("#setGens").innerHTML = GENS.map((_, i) => `<label><input type="checkbox" data-gen="${i}" ${st.gens.includes(i) ? "checked" : ""} ${host ? "" : "disabled"}>${i + 1}</label>`).join("") +
      ` <small>（${answerPool(st.gens).length}匹から出題。回答はどの世代の名前でも可）</small>`;
    $("#setGens").querySelectorAll("[data-gen]").forEach((c) => (c.onchange = () => {
      const gens = [...$("#setGens").querySelectorAll("[data-gen]:checked")].map((x) => Number(x.dataset.gen));
      act({ type: "settings", settings: { gens } });
    }));
    $("#btnStart").classList.toggle("hidden", !host);
    $("#setupMsg").textContent = host ? (s.order.length ? `${s.order.length}人で始めます` : "席に1人以上必要です") : "";
  }

  function tiles(word, marks) {
    return chars(word).map((c, i) => `<span class="tile ${marks ? marks[i] : "typing"}">${esc(c)}</span>`).join("");
  }
  function renderBoard(s) {
    const rows = [];
    s.guesses.forEach((g, i) => {
      rows.push(`<div class="row ${g.pass ? "pass" : ""}"><span class="who">${i + 1}. ${esc(g.name)}</span><span class="tiles">${g.pass ? `<span class="passmsg">${g.pass}</span>` : tiles(g.word, g.marks)}</span></div>`);
    });
    if (s.phase === "play") {
      const draft = canInput(s) ? toKata($("#guessInput").value) : "";
      const cs = chars(draft).slice(0, LEN);
      const cells = Array.from({ length: LEN }, (_, i) => `<span class="tile ${cs[i] ? "typing" : "empty"}">${esc(cs[i] || "")}</span>`).join("");
      rows.push(`<div class="row now"><span class="who">${s.guesses.length + 1}. ${esc(s.players[s.order[s.turn]]?.name || "")}</span><span class="tiles" id="draftRow">${cells}</span></div>`);
    }
    const restN = s.settings.maxGuesses - rows.length;
    for (let k = 0; k < restN; k++) rows.push(`<div class="row rest"><span class="who">${rows.length + 1}.</span><span class="tiles">${Array.from({ length: LEN }, () => `<span class="tile empty"></span>`).join("")}</span></div>`);
    $("#board").innerHTML = rows.join("");
  }
  function updateDraft() {
    const el = $("#draftRow"); if (!el) return;
    const cs = chars(toKata($("#guessInput").value)).slice(0, LEN);
    el.innerHTML = Array.from({ length: LEN }, (_, i) => `<span class="tile ${cs[i] ? "typing" : "empty"}">${esc(cs[i] || "")}</span>`).join("");
  }
  function renderResult(s, host) {
    const el = $("#result");
    if (s.phase !== "result" && s.phase !== "over") { el.classList.add("hidden"); return; }
    el.classList.remove("hidden");
    const w = s.roundWinner ? s.players[s.roundWinner]?.name : null;
    let h = s.left > 1 ? `<div class="ans">逃げ切られました。残っていた候補は <b>${s.left}匹</b>（たとえば ${esc(s.reveal)}）</div>` : `<div class="ans">正解は <b>${esc(s.reveal || "?")}</b></div>`;
    if (isCoop(s)) h += `<div>${w ? `🎉 クリア！（${esc(w)} さんが${s.guesses.length}回目で正解）` : "クリアならず…"}</div>`;
    else h += `<div>${w ? `${esc(w)} さんが正解！ +1ポイント` : "誰も当てられませんでした（得点なし）"}</div>`;
    if (s.phase === "over" && isCoop(s)) {
      const ok = s.history.filter((x) => x.winner), avg = ok.length ? (ok.reduce((a, x) => a + x.used, 0) / ok.length).toFixed(1) : "-";
      h += `<div class="champ-msg">${s.round}問中 ${ok.length}問クリア</div><div>クリアした問題の平均回答回数 ${avg}回</div>`;
      h += `<details open><summary>出題の記録</summary><ol class="final">${s.history.map((x) => `<li>${esc(x.answer)}　${x.winner ? "○ " + esc(x.winner) + "（" + x.used + "回目）" : "× 正解なし"}</li>`).join("")}</ol></details>`;
      if (host) h += `<button id="btnAgain" class="big green">同じメンバーでもう一度</button>`;
    } else if (s.phase === "over") {
      const ranking = [...s.order].sort((a, b) => (s.players[b].score || 0) - (s.players[a].score || 0));
      h += `<div class="champ-msg">🏆 ${esc(s.players[s.champion]?.name)} さんの優勝！</div>`;
      h += `<ol class="final">${ranking.map((p) => `<li>${esc(s.players[p].name)}　${s.players[p].score || 0}pt</li>`).join("")}</ol>`;
      h += `<details><summary>出題の記録</summary><ol>${s.history.map((x) => `<li>${esc(x.answer)}　${x.winner ? esc(x.winner) + "（" + x.used + "回目）" : "正解なし"}</li>`).join("")}</ol></details>`;
      if (host) h += `<button id="btnAgain" class="big green">同じメンバーでもう一度</button>`;
    } else if (host || s.order.includes(myPid)) h += `<button id="btnNext" class="big green">次の問題へ</button>`;
    else h += `<div class="hint">次の問題を待っています</div>`;
    el.innerHTML = h;
    const nb = $("#btnNext"); if (nb) { nb.onclick = () => act({ type: "next" }); setTimeout(() => nb.focus(), 0); }
    const ab = $("#btnAgain"); if (ab) ab.onclick = newGame;
  }
  function canInput(s = state) { return s && s.phase === "play" && (mode === "local" || s.order[s.turn] === myPid); }

  // キーボード（50音順。列＝行、上から段）
  const KBD = [
    ["アイウエオ", "カキクケコ", "サシスセソ", "タチツテト", "ナニヌネノ", "ハヒフヘホ", "マミムメモ", "ヤ ユ ヨ", "ラリルレロ", "ワ ンー "],
    ["ガギグゲゴ", "ザジズゼゾ", "ダヂヅデド", "バビブベボ", "パピプペポ", "ァィゥェォ", "ャュョッ ", "♀♂2Zヴ"],
  ];
  function letterStates(s) {
    const st = {}, rank = { g: 3, y: 2, b: 1 };
    s.guesses.forEach((g) => { if (!g.word) return; chars(g.word).forEach((c, i) => { const m = g.marks[i]; if (!st[c] || rank[m] > rank[st[c]]) st[c] = m; }); });
    return st;
  }
  function buildKbd() {
    const el = $("#kbd");
    el.innerHTML = KBD.map((blk) => `<div class="kblock">${blk.map((col) => chars(col).map((c) => c === " " ? `<span class="key blank"></span>` : `<button class="key" data-k="${c}">${c}</button>`).join("")).join("")}</div>`).join("") +
      `<div class="kblock ctrl"><button class="key wide" data-k="BS">⌫ 1字消す</button><button class="key wide" data-k="CLR">全部消す</button><button class="key wide go" data-k="GO">回答</button></div>`;
    el.querySelectorAll("[data-k]").forEach((b) => (b.onclick = () => {
      const k = b.dataset.k, inp = $("#guessInput");
      if (!canInput()) return;
      if (k === "BS") inp.value = chars(inp.value).slice(0, -1).join("");
      else if (k === "CLR") inp.value = "";
      else if (k === "GO") return submit();
      else if (chars(toKata(inp.value)).length < LEN) inp.value = toKata(inp.value) + k;
      onInputChange();
    }));
  }
  function renderInput(s) {
    const can = canInput(s);
    $("#inputArea").classList.toggle("disabled", !can);
    $("#inputArea").classList.toggle("hidden", s.phase !== "play");
    $("#guessInput").disabled = !can; $("#btnGuess").disabled = !can; $("#btnMic").disabled = !can; $("#btnPass").disabled = !can;
    if (!can) $("#guessInput").value = "";
    $("#guessInput").placeholder = can ? (mode === "local" ? `${s.players[s.order[s.turn]]?.name} さん：ポケモン名（ひらがな可）` : "ポケモン名（ひらがなでも可）") : "ほかの人の番です";
    const st = letterStates(s);
    $("#kbd").querySelectorAll("[data-k]").forEach((b) => { b.classList.remove("g", "y", "b"); if (st[b.dataset.k]) b.classList.add(st[b.dataset.k]); });
  }
  function onInputChange() { updateDraft(); }
  function submit() {
    if (!canInput()) return;
    const w = $("#guessInput").value;
    const r = act({ type: "guess", word: w });
    if (r.ok) $("#guessInput").value = "";
  }

  // ---------- 音声入力 ----------
  // ブラウザの音声認識（Chrome・Edge・Safari）。聞き取った候補を一番近い5文字のポケモン名に直して入力欄に入れる。
  // 送信はしない（聞き違いで1回分を失わないよう、回答ボタンで確定する）。
  function editDist(a, b) {
    a = chars(a); b = chars(b);
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
    for (let j = 1; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    return d[a.length][b.length];
  }
  // 「メス」「オス」「ツー」「ゼット」など読みで言われたものを記号に寄せる
  function spokenToName(t) {
    return toKata(t).replace(/[。、！？!?.,\s]/g, "")
      .replace(/(メス|女の子)$/, "♀").replace(/(オス|男の子)$/, "♂")
      .replace(/(ツー|ツウ|2)$/, "2").replace(/(ゼット|ゼッド|Z)$/i, "Z");
  }
  function bestNames(heard) {
    const all = NAMES.map((x) => x[1]), scores = new Map();
    heard.forEach((h) => {
      const k = spokenToName(h);
      if (!k) return;
      all.forEach((w) => { const d = editDist(k, w); if (!scores.has(w) || d < scores.get(w)) scores.set(w, d); });
    });
    return [...scores.entries()].sort((a, b) => a[1] - b[1]).slice(0, 6);
  }
  let rec = null;
  function startVoice() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) return toast("このブラウザは音声入力に対応していません（Chrome・Edge・Safari で使えます）");
    if (!canInput()) return toast("自分の番のときに使えます");
    if (rec) { rec.stop(); return; }
    rec = new SR();
    rec.lang = "ja-JP"; rec.maxAlternatives = 5; rec.interimResults = false;
    const btn = $("#btnMic");
    btn.classList.add("on"); btn.textContent = "🎤 聞いています…";
    rec.onresult = (e) => {
      const heard = Array.from(e.results[0]).map((r) => r.transcript);
      const best = bestNames(heard);
      if (!best.length) return toast("聞き取れませんでした");
      const [w, d] = best[0];
      if (d > 2) { toast(`「${heard[0]}」に近い名前が見つかりませんでした`); return; }
      $("#guessInput").value = w; onInputChange();
      toast(`「${w}」を入れました。合っていれば「回答」`);
    };
    rec.onerror = (e) => { if (e.error === "not-allowed") toast("マイクの使用が許可されていません"); else if (e.error !== "aborted" && e.error !== "no-speech") toast("音声入力エラー: " + e.error); };
    rec.onend = () => { rec = null; btn.classList.remove("on"); btn.textContent = "🎤 音声"; };
    rec.start();
  }

  let actx = null;
  function chime(freq = 880, dur = 0.15) {
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      const o = actx.createOscillator(), g = actx.createGain();
      o.frequency.value = freq; o.type = "sine";
      g.gain.setValueAtTime(0.15, actx.currentTime); g.gain.exponentialRampToValueAtTime(0.001, actx.currentTime + dur);
      o.connect(g).connect(actx.destination); o.start(); o.stop(actx.currentTime + dur);
    } catch {}
  }

  // ---------- 名前の入力 ----------
  /** 名前を聞くダイアログ。決定で onOk(名前)、やめるで onCancel */
  function askName(title, okText, onOk, onCancel, initial) {
    $("#nameDlgTitle").textContent = title;
    $("#btnNameOk").textContent = okText;
    const inp = $("#nameDlgInput");
    inp.value = initial != null ? initial : ($("#nameInput").value || localStorage.getItem(LS.name) || "");
    $("#nameDlg").classList.remove("hidden");
    setTimeout(() => { inp.focus(); inp.select(); }, 0);
    const close = () => $("#nameDlg").classList.add("hidden");
    $("#btnNameOk").onclick = () => {
      const n = inp.value.trim().slice(0, 12);
      if (!n) return toast("名前を入れてください");
      close(); onOk(n);
    };
    $("#btnNameCancel").onclick = () => { close(); onCancel && onCancel(); };
    inp.onkeydown = (e) => { if (e.key === "Enter" && !e.isComposing) $("#btnNameOk").click(); };
  }
  function joinWithName(code) {
    code = String(code || "").trim().toUpperCase();
    if (!code) return lobbyMsg("部屋コードを入れてください");
    askName(`部屋 ${code} に入ります。名前を入れてください`, "入る", (n) => {
      $("#nameInput").value = n; localStorage.setItem(LS.name, n);
      startClient(code);
    }, () => lobbyMsg("名前を入れて「入る」を押してください"));
  }
  function renameMe() {
    if (mode === "local") return toast("この端末だけのときは、開始前の席の一覧から名前を変えられます");
    const cur = state.players[myPid]?.name || myName();
    askName("新しい名前", "変える", (n) => {
      $("#nameInput").value = n; localStorage.setItem(LS.name, n);
      act({ type: "rename", name: n });
    }, null, cur);
  }

  // ---------- 起動 ----------
  function init() {
    const rl = RULES().map((r) => `<li>${esc(r)}</li>`).join("");
    $("#rulesList").innerHTML = rl;
    $("#nameInput").value = localStorage.getItem(LS.name) || "";
    $("#btnCreate").onclick = () => startHost();
    $("#btnJoin").onclick = () => joinWithName($("#joinCode").value);
    $("#joinCode").onkeydown = (e) => { if (e.key === "Enter") joinWithName($("#joinCode").value); };
    $("#btnRename").onclick = renameMe;
    $("#btnLocal").onclick = () => startLocal();
    $("#btnLocalAdd").onclick = () => { if (act({ type: "addLocal", name: $("#localName").value }).ok) { $("#localName").value = ""; $("#localName").focus(); } };
    $("#localName").onkeydown = (e) => { if (e.key === "Enter" && !e.isComposing) $("#btnLocalAdd").click(); };
    $("#btnStart").onclick = () => act({ type: "start" });
    $("#setEvade").onchange = (e) => act({ type: "settings", settings: { evade: e.target.checked } });
    $("#setMode").onchange = (e) => act({ type: "settings", settings: { mode: e.target.value } });
    $("#setRounds").onchange = (e) => act({ type: "settings", settings: { rounds: Number(e.target.value) } });
    $("#setTarget").onchange = (e) => act({ type: "settings", settings: { target: Number(e.target.value) } });
    $("#setMax").onchange = (e) => act({ type: "settings", settings: { maxGuesses: Number(e.target.value) } });
    $("#btnGuess").onclick = submit;
    $("#btnMic").onclick = startVoice;
    $("#btnPass").onclick = () => { if (canInput() && confirm("パスしますか？（1回分を消費します）")) act({ type: "pass" }); };
    $("#guessInput").addEventListener("input", onInputChange);
    $("#guessInput").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) submit(); });
    $("#btnNew").onclick = () => { if (state.phase === "setup" || confirm("今のゲームをやめて、席と設定の画面に戻りますか？")) newGame(); };
    $("#btnRules").onclick = () => { $("#rulesList2").innerHTML = RULES(state ? state.settings : DEFAULTS).map((r) => `<li>${esc(r)}</li>`).join(""); $("#rulesDlg").classList.remove("hidden"); };
    $("#btnRulesClose").onclick = () => $("#rulesDlg").classList.add("hidden");
    buildKbd();
    const r = new URLSearchParams(location.search).get("r");
    const resume = JSON.parse(sessionStorage.getItem(RESUME) || "null");
    if (resume && Date.now() - resume.at < 120000) {
      if (resume.mode === "local") return startLocal(resume);
      if (resume.mode === "host" && resume.code === r) return startHost(resume);
    }
    if (r) {
      $("#joinCode").value = r;
      // 新しい版への読み込み直しで戻ってきたときは聞かずにそのまま入る
      const rejoin = JSON.parse(sessionStorage.getItem(REJOIN) || "null");
      if (rejoin && rejoin.code === r.toUpperCase()) startClient(r);
      else joinWithName(r);
    }
  }
  init();

  // ---------- AI・テスト用 ----------
  window.pokeWordle = {
    state: () => state, mode: () => mode, act, judge, toKata,
    answer: () => (isHostSide() ? secret.answer : null),
    names: () => NAMES.map((x) => x[1]),
    voiceMatch: (heard) => bestNames([].concat(heard)),
  };
})();
