if (window.self !== window.top) {
    throw new Error("[BitPerfect] Skip iframe");
}

try {
    Object.defineProperty(document, 'hidden', { value: false, writable: false });
    Object.defineProperty(document, 'visibilityState', { value: 'visible', writable: false });
    document.addEventListener('visibilitychange', (e) => e.stopImmediatePropagation(), true);
    window.addEventListener('blur', (e) => e.stopImmediatePropagation(), true);
    window.addEventListener('pagehide', (e) => e.stopImmediatePropagation(), true);
} catch(e) {}

// ★ ページ本体ワールドへの可視性スポーフ（根本対策）。
//   上のブロックは content script の分離ワールド（Xray）でしか効かず、
//   ページ側スクリプトが読む document.hidden / visibilityState は実値の
//   ままだった（イベントリスナだけは実ターゲットに付くため、一部は
//   遮断できていた可能性がある）。YouTube Music 自身の JS が可視性を
//   読んで再生を止める経路には届いていなかった、というのが従来の穴。
//   ここでは Firefox の正攻法である window.wrappedJSObject 経由で
//   実物の document / Document.prototype を書き換え、ページ側から
//   見た値を hidden=false / visibilityState='visible' /
//   hasFocus()=true にする。script 要素の差し込みはページの CSP で
//   弾かれ得るため採らない（wrappedJSObject は CSP の対象外）。
//   あわせてページ側で実際にどう見えているかを読み戻し、変化した
//   ときだけ visibilityProbe としてネイティブへ送る。実機の logcat で
//   「スポーフがページ側に届いているか」を判定するための材料。
let lastVisibilityProbeSent = "";
function applyPageWorldVisibilitySpoof() {
    try {
        const pageWindow = window.wrappedJSObject;
        if (!pageWindow || !pageWindow.document) return;
        const pageDocument = pageWindow.document;
        Object.defineProperty(pageDocument, 'hidden', {
            get: function() { return false; },
            configurable: true
        });
        Object.defineProperty(pageDocument, 'visibilityState', {
            get: function() { return 'visible'; },
            configurable: true
        });
        if (pageWindow.Document && pageWindow.Document.prototype) {
            pageWindow.Document.prototype.hasFocus = function() { return true; };
        }
        pageDocument.addEventListener('visibilitychange', (e) => e.stopImmediatePropagation(), true);
        pageWindow.addEventListener('blur', (e) => e.stopImmediatePropagation(), true);
        pageWindow.addEventListener('pagehide', (e) => e.stopImmediatePropagation(), true);
    } catch(e) {}
}

function readPageWorldVisibility() {
    try {
        const pageWindow = window.wrappedJSObject;
        if (!pageWindow || !pageWindow.document) return null;
        const pageDocument = pageWindow.document;
        return {
            hidden: pageDocument.hidden,
            visibilityState: pageDocument.visibilityState,
            hasFocus: (typeof pageDocument.hasFocus === 'function') ? pageDocument.hasFocus() : null
        };
    } catch(e) {
        return null;
    }
}

function sendVisibilityProbe() {
    if (!port) return;
    const probe = readPageWorldVisibility();
    if (!probe) return;
    const key = probe.hidden + '|' + probe.visibilityState + '|' + probe.hasFocus;
    if (key === lastVisibilityProbeSent) return;
    lastVisibilityProbeSent = key;
    postNativeMessage({
        type: "visibilityProbe",
        hidden: probe.hidden,
        visibilityState: probe.visibilityState,
        hasFocus: probe.hasFocus
    });
}
applyPageWorldVisibilitySpoof();
setInterval(sendVisibilityProbe, 5000);

let port = null;
let lastCodecName = "";
let lastCodecSentAt = 0;
let lastUnmappedCodecLogKey = "";
let adBlockEnabled = true;
let userWantsPlaying = false;
let lastUserGestureAt = 0;
// ★ ページ UI の意図的ポーズ判定ウィンドウ: 'pause' イベント直前この時間以内に
//   ページ内ユーザー操作（pointerdown / keydown 等）があれば、ユーザーのポーズと
//   みなして再生意思を落とす。操作が無い 'pause' は Gecko / OS 都合の強制ポーズ
//   として意思を維持する（詳細は attachAudioPipeline の 'pause' リスナ参照）。
const USER_GESTURE_PAUSE_WINDOW_MS = 500;
// ★ メディア滞留イベントの記録（診断用）。要素の 'waiting' / 'stalled' は
//   データ不足で再生が止まった瞬間に発火するため、位置停滞が「ページ都合の
//   ポーズ / AudioContext サスペンド（原因A）」か「メディアデータの滞留
//   （原因B）」かをアプリ側で切り分ける材料になる。progress 通知に載せて送る。
let lastMediaStallEvent = "";
let lastMediaStallAt = 0;
let mediaStallEventCount = 0;
let detectedStreamRate = 48000;
let isWhiteThemeActive = false;

let audioCtx = null;
let processor = null;
let virtualDest = null;
let currentMediaElement = null;

let cachedBuffer = null;
let cachedView = null;
let cachedBytes = null;

function getTransferBuffers(sizeInBytes) {
    if (!cachedBuffer || cachedBuffer.byteLength !== sizeInBytes) {
        cachedBuffer = new ArrayBuffer(sizeInBytes);
        cachedView = new DataView(cachedBuffer);
        cachedBytes = new Uint8Array(cachedBuffer);
    }
    return { buffer: cachedBuffer, view: cachedView, bytes: cachedBytes };
}

const itagMap = {
    '251': { name: 'Opus 160kbps (48k)', rate: 48000 },
    '250': { name: 'Opus 70kbps (48k)', rate: 48000 },
    '249': { name: 'Opus 50kbps (48k)', rate: 48000 },
    '141': { name: 'AAC 256kbps (44.1k)', rate: 48000 },
    '140': { name: 'AAC 128kbps (44.1k)', rate: 48000 },
    '139': { name: 'AAC 48kbps (44.1k)', rate: 48000 },
    '256': { name: 'AAC 256kbps (HQ 44.1k)', rate: 48000 },
    '258': { name: 'AAC 384kbps (5.1ch 44.1k)', rate: 48000 },
    '172': { name: 'Vorbis 192kbps (WebM 44.1k)', rate: 48000 },
    '171': { name: 'Vorbis 128kbps (WebM 44.1k)', rate: 48000 }
};

const SMART_INVERT_CSS = `
    html {
        filter: invert(1) hue-rotate(180deg) !important;
        background-color: #000000 !important;
    }
    img,
    video,
    canvas,
    [style*="background-image"],
    [style*="background: url"] {
        filter: invert(1) hue-rotate(180deg) !important;
    }
    picture {
        filter: none !important;
    }
    ytmusic-logo img,
    a.ytmusic-logo img,
    .logo.ytmusic-logo,
    img[src*="on_platform_logo_dark"] {
        filter: saturate(400%) contrast(120%) !important;
    }
    tp-yt-iron-overlay-backdrop,
    iron-overlay-backdrop {
        opacity: 0.35 !important;
    }
`;

let whiteStyleElement = null;
function updateWebWhiteTheme(enable) {
    isWhiteThemeActive = enable;
    if (enable) {
        if (!whiteStyleElement) {
            whiteStyleElement = document.createElement('style');
            whiteStyleElement.id = 'bp-ytm-smart-invert';
            whiteStyleElement.textContent = SMART_INVERT_CSS;
            document.head?.appendChild(whiteStyleElement);
        }
    } else {
        if (whiteStyleElement) {
            whiteStyleElement.remove();
            whiteStyleElement = null;
        }
    }
}

let adStyleElement = null;
function updateAdBlockStyles(enable) {
    if (enable) {
        if (!adStyleElement) {
            adStyleElement = document.createElement('style');
            adStyleElement.id = 'bp-adblock-style';
            adStyleElement.textContent = `
                .video-ads, .ytp-ad-module, .ytp-ad-overlay-container,
                ytmusic-player-ad-slot-renderer, #player-ads,
                .ytp-ad-message-container, iron-overlay-backdrop {
                    display: none !important;
                    pointer-events: none !important;
                }
            `;
            document.head?.appendChild(adStyleElement);
        }
    } else {
        if (adStyleElement) {
            adStyleElement.remove();
            adStyleElement = null;
        }
    }
}
updateAdBlockStyles(true);

function safeAdSkip() {
    if (!adBlockEnabled) return;
    const skipBtn = document.querySelector('.ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-skip-ad-button');
    if (skipBtn) {
        try { skipBtn.click(); } catch(e) {}
    }

    const player = document.querySelector('#movie_player') || document.querySelector('.html5-video-player');
    const isAd = player?.classList.contains('ad-showing') || player?.classList.contains('ad-interrupting');
    const video = currentMediaElement || document.querySelector('video');

    if (isAd && video) {
        video.playbackRate = 8.0;
        if (!isNaN(video.duration) && video.duration > 0 && video.currentTime < video.duration - 0.5) {
            video.currentTime = video.duration - 0.2;
        }
    } else if (video && video.playbackRate > 1.0) {
        video.playbackRate = 1.0;
    }
}
setInterval(safeAdSkip, 1000);

function forceFullVolume() {
    const video = currentMediaElement || document.querySelector('video');
    if (video && video.volume < 1.0) {
        video.volume = 1.0;
    }
}
setInterval(forceFullVolume, 2000);

function keepPlayingInBackground() {
    const video = currentMediaElement || document.querySelector('video') || document.querySelector('audio');
    if (video && video.paused && userWantsPlaying && !video.ended) {
        video.play().catch(() => {});
    }
    if (audioCtx && (audioCtx.state === 'suspended' || audioCtx.state === 'interrupted')) {
        audioCtx.resume().catch(() => {});
    }
}
setInterval(keepPlayingInBackground, 1500);

function getAudioContext() {
    if (!audioCtx || audioCtx.state === 'closed') {
        const AudioContextClass = window.AudioContext || window.webkitAudioContext;
        audioCtx = new AudioContextClass({ latencyHint: 'playback' });
    }
    if (audioCtx.state === 'suspended' || audioCtx.state === 'interrupted') {
        audioCtx.resume().catch(() => {});
    }
    return audioCtx;
}

function scanStreamCodec() {
    let detectedName = "";
    let detectedRate = 48000;

    try {
        const entries = performance.getEntriesByType('resource');
        // ★ 全件を新しい順に走査する。以前は最新20件だけだったため、ページの
        //   リソース読み込みが多いと音声セグメントのエントリが窓の外へ押し
        //   出され、曲ごとに検出できたりできなかったりした。
        for (let i = entries.length - 1; i >= 0; i--) {
            const url = entries[i].name;
            if (url.includes('videoplayback')) {
                const matchItag = url.match(/[?&]itag=(\d+)/);
                if (matchItag && matchItag[1] && itagMap[matchItag[1]]) {
                    detectedName = itagMap[matchItag[1]].name;
                    detectedRate = itagMap[matchItag[1]].rate;
                    break;
                }
                if (url.includes('mime=audio%2Fwebm') || url.includes('mime=audio/webm')) {
                    detectedName = 'Opus 160kbps (WebM 48k)';
                    detectedRate = 48000;
                    break;
                } else if (url.includes('mime=audio%2Fmp4') || url.includes('mime=audio/mp4')) {
                    detectedName = 'AAC (MP4 44.1k)';
                    detectedRate = 48000;
                    break;
                }
                // videoplayback なのに itag 表にも mime 判定にも掛からない場合は
                // 切り分け用に一度だけログへ残す（同じ組み合わせでは再出力しない）。
                const logKey = (matchItag ? matchItag[1] : 'noitag') + '|' + (url.match(/[?&]mime=([^&]+)/)?.[1] || 'nomime');
                if (logKey !== lastUnmappedCodecLogKey) {
                    lastUnmappedCodecLogKey = logKey;
                    console.log('[BitPerfect] Unmapped stream URL: itag/mime = ' + logKey);
                }
                break;
            }
        }
        // ★ クリアは走査が終わってから、バッファが上限（既定150件）へ近づいた
        //   ときだけ。以前は40件超で無条件に消していたため、まだ走査窓に
        //   入っていないエントリまで消え、その曲では二度と検出できなかった。
        if (entries.length > 120) {
            performance.clearResourceTimings();
        }
    } catch(e) {}

    if (!detectedName) return;

    const changed = detectedName !== lastCodecName || detectedRate !== detectedStreamRate;
    // ★ 取りこぼし回復: 変化がなくても、再生中なら15秒に一度は同じ値を
    //   再送する。ネイティブ側は未検出表示へリセットされることがあり
    //   （モード往復時の初期化など）、変化時のみ送信だと表示が未検出の
    //   まま固定されてしまうため。ポーズ中（Local モード中を含む）は
    //   再送しない。
    const now = Date.now();
    const heartbeatDue = now - lastCodecSentAt >= 15000
        && currentMediaElement && !currentMediaElement.paused && !currentMediaElement.ended;
    if (changed || heartbeatDue) {
        lastCodecName = detectedName;
        detectedStreamRate = detectedRate;
        lastCodecSentAt = now;

        postNativeMessage({
            type: "codec",
            codec: detectedName,
            sampleRate: detectedStreamRate
        });
    }
}
setInterval(scanStreamCodec, 1000);

function bytesToBase64(bytes) {
    let binary = '';
    const len = bytes.byteLength;
    const chunkSize = 8192;
    for (let i = 0; i < len; i += chunkSize) {
        const sub = bytes.subarray(i, Math.min(i + chunkSize, len));
        binary += String.fromCharCode.apply(null, sub);
    }
    return btoa(binary);
}

function attachAudioPipeline(mediaEl) {
    if (!mediaEl) return;
    if (currentMediaElement !== mediaEl) {
        currentMediaElement = mediaEl;

        const onTrackChanged = () => {
            scanStreamCodec();
            postNativeMessage({ type: "flush" });
            const ctx = getAudioContext();
            if (ctx && (ctx.state === 'suspended' || ctx.state === 'interrupted')) {
                ctx.resume().catch(() => {});
            }
        };
        mediaEl.addEventListener('loadstart', onTrackChanged, { passive: true });
        mediaEl.addEventListener('loadedmetadata', onTrackChanged, { passive: true });
        mediaEl.addEventListener('emptied', onTrackChanged, { passive: true });

        // ★ 'pause' イベントの扱い。ページ UI のポーズと Gecko / OS 都合の強制ポーズを
        //   ここで判別する。prototype フック（下の origPause 上書き）は content script の
        //   分離ワールドでしか効かず、ページ側スクリプトからの pause() 呼び出しは
        //   捕捉できないため、ページ UI のポーズを伝える唯一の手がかりはこのイベントと
        //   直前のユーザー操作の有無になる。
        //   - 直近 USER_GESTURE_PAUSE_WINDOW_MS 以内にページ内ユーザー操作があれば
        //     意図的ポーズとみなし、再生意思を落とす（keepPlayingInBackground や
        //     ウォッチドッグに即座に再開されないようにする）。
        //   - 操作が無ければ強制ポーズとして意思を維持し、keepPlayingInBackground の
        //     再開とアプリ側ウォッチドッグの段階復旧が届くようにする（従来はここで
        //     無条件に意思が落ち、両経路とも止まる二重ロックになっていた）。
        //   ネイティブ 'pause' コマンド経由では handleNativeMessage が先に意思を
        //   落としてから pause() を呼ぶため、この判定と競合しない。
        //   state 通知には現在の意思も含め、アプリ側がページ側の意思を追跡できるようにする。
        mediaEl.addEventListener('pause', () => {
            if (userWantsPlaying && Date.now() - lastUserGestureAt <= USER_GESTURE_PAUSE_WINDOW_MS) {
                userWantsPlaying = false;
            }
            postNativeMessage({ type: "state", playing: false, userWantsPlaying: userWantsPlaying });
        }, { passive: true });

        mediaEl.addEventListener('play', () => {
            userWantsPlaying = true;
            postNativeMessage({ type: "state", playing: true, userWantsPlaying: userWantsPlaying });
        }, { passive: true });

        // ★ 自然終了は「再生を続けたい意思なし」として扱い、終了した要素を
        //   ウォッチドッグ等に蘇生させない。
        mediaEl.addEventListener('ended', () => {
            userWantsPlaying = false;
            postNativeMessage({ type: "state", playing: false, userWantsPlaying: userWantsPlaying });
        }, { passive: true });

        // ★ 滞留イベントの記録（診断用）: 発火した種類と時刻を保持し、
        //   progress 通知でアプリ側へ送る（宣言箇所のコメント参照）。
        const onMediaStall = (evt) => {
            lastMediaStallEvent = evt.type;
            lastMediaStallAt = Date.now();
            mediaStallEventCount++;
        };
        mediaEl.addEventListener('waiting', onMediaStall, { passive: true });
        mediaEl.addEventListener('stalled', onMediaStall, { passive: true });
    }

    try {
        const ctx = getAudioContext();
        if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
            ctx.resume().catch(() => {});
        }

        if (!mediaEl._bpSourceNode) {
            try {
                mediaEl._bpSourceNode = ctx.createMediaElementSource(mediaEl);
            } catch(e) {
                return;
            }
        }

        const sourceNode = mediaEl._bpSourceNode;
        if (!sourceNode) return;

        if (!processor || processor.context !== ctx) {
            processor = ctx.createScriptProcessor(4096, 2, 2);
            processor.onaudioprocess = function(e) {
                if (mediaEl.paused || mediaEl.ended) return;
                if (!userWantsPlaying) {
                    userWantsPlaying = true;
                    postNativeMessage({ type: "state", playing: true, userWantsPlaying: userWantsPlaying });
                }
                if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
                    ctx.resume().catch(() => {});
                }

                const inL = e.inputBuffer.getChannelData(0);
                const inR = e.inputBuffer.getChannelData(1);
                const len = inL.length;

                const totalBytes = len * 8;
                const { view, bytes } = getTransferBuffers(totalBytes);

                for (let i = 0; i < len; i++) {
                    view.setFloat32(i * 8, inL[i], true);
                    view.setFloat32(i * 8 + 4, inR[i], true);
                }

                const base64Pcm = bytesToBase64(bytes);

                postNativeMessage({
                    type: "pcm",
                    pcm: base64Pcm,
                    sampleRate: detectedStreamRate,
                    bitMode: "float32"
                });
            };
        }

        if (!virtualDest || virtualDest.context !== ctx) {
            virtualDest = ctx.createMediaStreamDestination();
        }

        try { sourceNode.disconnect(); } catch(e) {}
        try { processor.disconnect(); } catch(e) {}

        sourceNode.connect(processor);
        processor.connect(virtualDest);

    } catch(e) {
        console.error("[BitPerfect] Attach error", e);
    }
}

const origPlay = HTMLMediaElement.prototype.play;
HTMLMediaElement.prototype.play = function() {
    const mediaEl = this;
    userWantsPlaying = true;
    scanStreamCodec();
    attachAudioPipeline(mediaEl);
    getAudioContext();
    postNativeMessage({ type: "state", playing: true, userWantsPlaying: userWantsPlaying });
    return origPlay.apply(this, arguments);
};

const origPause = HTMLMediaElement.prototype.pause;
HTMLMediaElement.prototype.pause = function() {
    userWantsPlaying = false;
    postNativeMessage({ type: "state", playing: false, userWantsPlaying: userWantsPlaying });
    return origPause.apply(this, arguments);
};

function findAndAttachVideo() {
    const video = document.querySelector('video') || document.querySelector('audio');
    if (video) {
        if (video !== currentMediaElement || !video._bpSourceNode) {
            attachAudioPipeline(video);
            scanStreamCodec();
        }
    }
}
setInterval(findAndAttachVideo, 1000);

const observer = new MutationObserver(() => {
    findAndAttachVideo();
    if (isWhiteThemeActive && !document.getElementById('bp-ytm-smart-invert')) {
        updateWebWhiteTheme(true);
    }
});
observer.observe(document.documentElement, { childList: true, subtree: true });

function handleNativeMessage(msg) {
    const cmd = (typeof msg === 'string') ? msg : (msg && msg.command ? msg.command : '');
    const video = currentMediaElement || document.querySelector('video') || document.querySelector('audio');

    if (cmd === 'setWebTheme') {
        updateWebWhiteTheme(msg.theme === 'light');
    } else if (cmd === 'heartbeat' || cmd === 'resume_audio') {
        getAudioContext();
        if (video) {
            attachAudioPipeline(video);
            if (video.paused && userWantsPlaying) {
                video.play().catch(() => {});
            }
        }
    } else if (cmd === 'play') {
        userWantsPlaying = true;
        getAudioContext();
        if (video) {
            video.muted = false;
            video.volume = 1.0;
            attachAudioPipeline(video);
            if (video.paused) {
                video.play().catch(() => {});
            }
        }
    } else if (cmd === 'pause') {
        userWantsPlaying = false;
        if (video && !video.paused) {
            video.pause();
        }
    } else if (cmd === 'next') {
        document.querySelector('.next-button')?.click();
        postNativeMessage({ type: "flush" });
    } else if (cmd === 'prev') {
        document.querySelector('.previous-button')?.click();
        postNativeMessage({ type: "flush" });
    } else if (cmd === 'seek' && msg.position !== undefined) {
        if (video) video.currentTime = msg.position / 1000.0;
        postNativeMessage({ type: "flush" });
    } else if (cmd === 'setAdBlock' && msg.enabled !== undefined) {
        adBlockEnabled = msg.enabled;
        updateAdBlockStyles(msg.enabled);
    }
}

function connectNativePort() {
    try {
        port = browser.runtime.connectNative("browser");
        port.onMessage.addListener(handleNativeMessage);
        // ★ 接続（再接続を含む）が済んだ時点で、ページ側ワールドの
        //   可視性スポーフ実測値を一度送る（document_start 時点では
        //   ポート未接続で送れないため、ここが初回送信の起点になる）。
        sendVisibilityProbe();
        port.onDisconnect.addListener(() => {
            port = null;
            setTimeout(connectNativePort, 1000);
        });
    } catch(e) {
        port = null;
        setTimeout(connectNativePort, 1000);
    }
}
connectNativePort();

function postNativeMessage(data) {
    if (!port) {
        connectNativePort();
    }
    if (port) {
        try {
            port.postMessage(data);
        } catch(e) {
            port = null;
            connectNativePort();
        }
    }
}

function syncPlaybackProgress() {
    const video = currentMediaElement || document.querySelector('video');
    if (video && !isNaN(video.duration) && video.duration > 0) {
        postNativeMessage({
            type: "progress",
            current: Math.floor(video.currentTime * 1000),
            duration: Math.floor(video.duration * 1000),
            playing: !video.paused,
            // ★ 診断情報（位置停滞の原因切り分け用）: AudioContext の状態、
            //   要素の readyState / networkState、直近の滞留イベント。
            //   アプリ側は値の変化時だけログに残す（送信自体は既存の
            //   progress と同じ1秒周期で、追加の通信は発生しない）。
            audioCtxState: audioCtx ? audioCtx.state : "none",
            readyState: video.readyState,
            networkState: video.networkState,
            mediaStallEvent: lastMediaStallEvent,
            mediaStallAgoMs: lastMediaStallAt > 0 ? Date.now() - lastMediaStallAt : -1,
            mediaStallCount: mediaStallEventCount
        });
    }
}
setInterval(syncPlaybackProgress, 1000);

function checkMetadata() {
    if (navigator.mediaSession && navigator.mediaSession.metadata) {
        const meta = navigator.mediaSession.metadata;
        let artworkUrl = (meta.artwork && meta.artwork.length > 0) ? meta.artwork[meta.artwork.length - 1].src : "";
        postNativeMessage({
            type: "meta",
            title: meta.title || "YouTube Music",
            artist: meta.artist || "",
            artwork: artworkUrl
        });
    }
}
setInterval(checkMetadata, 1500);

['click', 'touchstart', 'touchend', 'pointerdown', 'keydown'].forEach(evt => {
    document.addEventListener(evt, () => {
        // ★ ページ UI の意図的ポーズ判定用に、最終ユーザー操作時刻を記録する
        //   （'pause' イベントリスナが USER_GESTURE_PAUSE_WINDOW_MS と照合する）。
        lastUserGestureAt = Date.now();
        getAudioContext();
        findAndAttachVideo();
    }, { passive: true, capture: true });
});