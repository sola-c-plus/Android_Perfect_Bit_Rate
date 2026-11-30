package com.example.perfectbitrate

import android.app.Activity
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.Log
import org.json.JSONObject
import org.mozilla.geckoview.GeckoResult
import org.mozilla.geckoview.GeckoRuntime
import org.mozilla.geckoview.GeckoRuntimeSettings
import org.mozilla.geckoview.GeckoSession
import org.mozilla.geckoview.GeckoSessionSettings
import org.mozilla.geckoview.GeckoView
import org.mozilla.geckoview.WebExtension
import java.util.concurrent.atomic.AtomicBoolean

class GeckoSessionController(
    private val activity: Activity,
    private val geckoView: GeckoView,
    private val listener: Listener
) {
    interface Listener {
        fun onFlush()
        fun onPcm(pcmBytes: ByteArray, inBitMode: String)
        fun onCodec(codec: String, rate: Int)
        fun onMetadata(title: String, artist: String, artworkUrl: String)
        fun onProgress(currentMs: Long, durationMs: Long, isPlaying: Boolean)
        // ★ progress 通知に付随するページ側メディア診断（位置停滞の原因
        //   切り分け用）。onProgress の直後に同じメッセージから呼ばれる。
        //   mediaStallAgoMs は直近の waiting/stalled からの経過 ms（-1 = なし）。
        fun onProgressDiag(
            audioCtxState: String,
            readyState: Int,
            networkState: Int,
            mediaStallEvent: String,
            mediaStallAgoMs: Long
        )
        fun onState(isPlaying: Boolean)
        fun onPlaybackIntent(wantsPlaying: Boolean)
        fun isDarkTheme(): Boolean
        fun isAdBlockEnabled(): Boolean
        // ★ コンテンツプロセスのクラッシュ（kind="crash"）/ キル（kind="kill"）検知。
        //   セッションは GeckoView 側で既に閉じられている。復旧判断は MainActivity 側で行う。
        fun onContentProcessGone(kind: String)
    }

    companion object {
        // ★ プロセス寿命で保持する唯一の GeckoRuntime。Activity ごとに生成される
        //   本クラスのインスタンス間で共有し、プロセス内では最大1回だけ create() する。
        //   Runtime には終了 API が無い前提のため、onDestroy でも破棄しない。
        private var sharedRuntime: GeckoRuntime? = null

        // ★ ensureBuiltIn の決着を待つ上限。これを超えたら拡張なしで初期読み込みへ進む
        //   （installExtensionAndLoad のタイムアウトフォールバック用）。
        private const val EXTENSION_INSTALL_TIMEOUT_MS = 8_000L
    }

    private lateinit var geckoSession: GeckoSession
    private var geckoRuntime: GeckoRuntime? = null
    private var activePort: WebExtension.Port? = null

    var canGoBack: Boolean = false
        private set

    // ★ 直近の「カット系コマンド」（next / prev / seek）の送信時刻。
    //   ページ宛コマンドは全て sendCommand / sendSeek を通るため、ここで
    //   記録すればアプリ側のあらゆるユーザー操作（画面ボタン・通知・
    //   メディアセッション・Vol ロックの音量キー曲送り・シーク）を
    //   一箇所で捕捉できる。ウォッチドッグは resume_audio / play しか
    //   送らないため、この記録がユーザー操作で汚染されることはない。
    //   MainActivity の onFlush が、ページ由来 flush を「ユーザー操作に
    //   伴う即カット」か「自動遷移（キューをドレイン）」か判別するのに使う。
    @Volatile
    var lastCutCommandAtMs: Long = 0L
        private set

    fun canGoBack(): Boolean = canGoBack

    fun goBack(): Boolean {
        if (canGoBack) {
            geckoSession.goBack()
            return true
        }
        return false
    }

    // ★ 拡張からのメッセージ受け口。セッション再生成時も同じデリゲートを使い回し、
    //   新セッションに対しても installExtensionAndLoad() で登録し直す。
    private val messageDelegate = object : WebExtension.MessageDelegate {
        override fun onMessage(nativeApp: String, message: Any, sender: WebExtension.MessageSender): GeckoResult<Any>? {
            safeToJson(message)?.let { handleIncomingMessage(it) }
            return GeckoResult.fromValue(JSONObject())
        }

        override fun onConnect(port: WebExtension.Port) {
            activePort = port
            sendAdBlock(listener.isAdBlockEnabled())
            sendWebTheme(listener.isDarkTheme())

            port.setDelegate(object : WebExtension.PortDelegate {
                override fun onPortMessage(message: Any, port: WebExtension.Port) {
                    safeToJson(message)?.let { handleIncomingMessage(it) }
                }
                override fun onDisconnect(port: WebExtension.Port) {
                    if (activePort == port) activePort = null
                }
            })
        }
    }

    fun init() {
        // ★ GeckoRuntime はプロセス内で1つだけしか作れない（create() の二重呼び出しは
        //   例外になる、というのが Mozilla 公式の仕様）。フォアグラウンドサービスが
        //   プロセスを残すため、スワイプ終了後に Activity だけが再生成され、init() が
        //   同一プロセスで再度走ることがある。その場合は companion object で保持した
        //   既存 Runtime を再利用し、create() はプロセス初回のみに限定する。
        //   runtimeSettings が適用されるのはその初回生成時だけだが、これは現行仕様
        //   （＝プロセス内で Runtime 設定は不変）どおりで、PR #60 の目的は損なわない。
        geckoRuntime = sharedRuntime ?: run {
            val runtimeSettings = GeckoRuntimeSettings.Builder()
                .consoleOutput(true)
                .aboutConfigEnabled(true)
                .build()

            // ★ 以前は build した runtimeSettings を渡さず getDefault() を使っていたため、
            //   ランタイム設定が一切効かない構造だった。create() に切り替えて設定を実際に
            //   適用する（設定内容自体は従来の build のまま変えていない）。
            GeckoRuntime.create(activity, runtimeSettings).also { sharedRuntime = it }
        }
        openSession()
    }

    // ★ セッションの生成 → open → View へのアタッチ → 拡張インストール → 初期ナビゲーション。
    //   起動時（init）と再生成（recreateSession）で全く同じ手順を踏むための共通処理。
    private fun openSession() {
        val runtime = geckoRuntime ?: return

        val sessionSettings = GeckoSessionSettings.Builder()
            .usePrivateMode(false)
            .userAgentMode(GeckoSessionSettings.USER_AGENT_MODE_MOBILE)
            .viewportMode(GeckoSessionSettings.VIEWPORT_MODE_MOBILE)
            .allowJavascript(true)
            .build()

        val session = GeckoSession(sessionSettings)
        session.setPriorityHint(GeckoSession.PRIORITY_HIGH)

        session.navigationDelegate = object : GeckoSession.NavigationDelegate {
            override fun onCanGoBack(session: GeckoSession, canGoBack: Boolean) {
                this@GeckoSessionController.canGoBack = canGoBack
            }
        }

        session.permissionDelegate = object : GeckoSession.PermissionDelegate {
            override fun onContentPermissionRequest(
                session: GeckoSession,
                perm: GeckoSession.PermissionDelegate.ContentPermission
            ): GeckoResult<Int>? {
                if (perm.permission == GeckoSession.PermissionDelegate.PERMISSION_AUTOPLAY_AUDIBLE ||
                    perm.permission == GeckoSession.PermissionDelegate.PERMISSION_AUTOPLAY_INAUDIBLE
                ) {
                    return GeckoResult.fromValue(GeckoSession.PermissionDelegate.ContentPermission.VALUE_ALLOW)
                }
                return null
            }
        }

        // ★ コンテンツプロセスの異常終了（クラッシュ / OS によるキル）を検知する。
        //   GeckoView 121 では ContentDelegate に onCrash / onKill の両方がある
        //   （geckoview 121.0.20231230165955 の実物で確認）。発火時点でセッションは
        //   GeckoView 側で close 済みのため、ここでは記録と通知のみ行い、再生成の
        //   判断（再生意思・クールダウン）は MainActivity 側に委ねる。
        //   openSession() 経由で再生成後の新セッションにも毎回設定される。
        session.contentDelegate = object : GeckoSession.ContentDelegate {
            override fun onCrash(session: GeckoSession) {
                Log.e("GeckoController", "★ Content process crashed")
                listener.onContentProcessGone("crash")
            }

            override fun onKill(session: GeckoSession) {
                Log.e("GeckoController", "★ Content process killed")
                listener.onContentProcessGone("kill")
            }
        }

        geckoSession = session
        canGoBack = false

        session.open(runtime)
        geckoView.setSession(session)
        session.setActive(true)
        session.setFocused(true)
        session.setPriorityHint(GeckoSession.PRIORITY_HIGH)

        installExtensionAndLoad()
    }

    // ★ WebExtension をインストールし、デリゲート登録後に YouTube Music へ遷移する。
    //   セッション側の setMessageDelegate はセッション毎に必要なため、再生成時も必ず通る。
    //   ★ 初期読み込みを ensureBuiltIn の成否に人質に取らせないための防御を含む:
    //     GeckoResult が成功/失敗どちらのコールバックも呼ばれないまま宙に浮くと、
    //     ランタイムは起動するのにページだけが永遠に読み込まれない（実機で発生）。
    //     そのため「読み込みは1回だけ」を保証するガードをこの呼び出し毎に用意し、
    //     成功（null 含む）・失敗・タイムアウトの全経路から読み込みへ進める。
    //     ガードとタイマーは呼び出し毎に作るため、セッション再生成時も新セッションの
    //     初期読み込みは従来どおり1回だけ行われる。
    private fun installExtensionAndLoad() {
        val runtime = geckoRuntime ?: return

        val extensionLocation = "resource://android/assets/yt_capture_extension/"
        val extensionId = "yt_capture@example.com"

        val initialLoadGuard = AtomicBoolean(false)
        val mainHandler = Handler(Looper.getMainLooper())

        // ★ 初期ページを1回だけ読み込む。最初にここを通った経路がタイマーを解除し、
        //   後から決着した経路（遅れて戻った成功コールバック等）は読み込みを繰り返さない。
        //   タイマー Runnable 本体はこの関数の後で作るため、受け口だけ先に宣言しておく。
        var extensionInstallTimeout: Runnable? = null
        fun loadInitialPageOnce() {
            if (!initialLoadGuard.compareAndSet(false, true)) return
            extensionInstallTimeout?.let { mainHandler.removeCallbacks(it) }
            activity.runOnUiThread {
                geckoSession.loadUri("https://music.youtube.com")
            }
        }

        // ★ タイムアウトフォールバック: 制限時間内に ensureBuiltIn が決着しなければ、
        //   拡張なしで先にページを読み込む（名前付き Runnable にし、決着側から解除できるようにする）。
        val timeoutRunnable = Runnable {
            Log.w("GeckoController", "★ Extension install timeout, loading page without waiting")
            loadInitialPageOnce()
        }
        extensionInstallTimeout = timeoutRunnable
        mainHandler.postDelayed(timeoutRunnable, EXTENSION_INSTALL_TIMEOUT_MS)

        runtime.webExtensionController
            .ensureBuiltIn(extensionLocation, extensionId)
            .accept({ extension ->
                if (extension != null) {
                    Log.i("GeckoController", "★ Extension install settled (ensureBuiltIn success)")
                    activity.runOnUiThread {
                        extension.setMessageDelegate(messageDelegate, "browser")
                        geckoSession.webExtensionController.setMessageDelegate(extension, messageDelegate, "browser")
                        loadInitialPageOnce()
                    }
                } else {
                    // ★ 従来はここで無言のまま読み込みもされず真っ黒画面になっていた。
                    //   拡張が無い状態でもページ自体は読み込む（捕捉は働かないが画面は出る）。
                    Log.w("GeckoController", "★ Extension install settled with null extension, loading page anyway")
                    loadInitialPageOnce()
                }
            }, { e ->
                Log.e("GeckoController", "WebExtension error", e)
                loadInitialPageOnce()
            })
    }

    // ★ セッション再生成: 現セッションを閉じ、起動時と同一手順で新規セッションを作り直す。
    //   ページ reload では復旧しない PCM 全途絶（セッション寿命に紐づく捕捉経路の死に、
    //   アプリ再起動でのみ直る事象）に対する最終復旧段として MainActivity の
    //   ウォッチドッグから呼ばれる。失敗しても例外を外へ漏らさず false を返す
    //   （呼び出し側はそこで打ち切り、通常利用を壊さない）。
    fun recreateSession(): Boolean {
        if (geckoRuntime == null || !::geckoSession.isInitialized) {
            Log.w("GeckoController", "★ Session recreate skipped (not initialized)")
            return false
        }
        return try {
            Log.w("GeckoController", "★ Recreating Gecko session")
            activePort = null
            try {
                geckoSession.close()
            } catch (e: Exception) {
                Log.w("GeckoController", "★ Old session close failed", e)
            }
            openSession()
            Log.w("GeckoController", "★ Gecko session recreated")
            true
        } catch (e: Exception) {
            Log.e("GeckoController", "★ Session recreate failed", e)
            false
        }
    }

    fun sendCommand(command: String) {
        if (command == "next" || command == "prev") {
            lastCutCommandAtMs = System.currentTimeMillis()
        }
        try {
            activePort?.postMessage(JSONObject().apply { put("command", command) })
        } catch (e: Exception) {
            Log.e("GeckoController", "sendCommand error: $command", e)
        }
    }

    fun sendSeek(positionMs: Long) {
        lastCutCommandAtMs = System.currentTimeMillis()
        try {
            activePort?.postMessage(JSONObject().apply {
                put("command", "seek")
                put("position", positionMs)
            })
        } catch (e: Exception) {
            Log.e("GeckoController", "sendSeek error", e)
        }
    }

    fun sendWebTheme(isDark: Boolean) {
        try {
            activePort?.postMessage(JSONObject().apply {
                put("command", "setWebTheme")
                put("theme", if (isDark) "dark" else "light")
            })
        } catch (e: Exception) {}
    }

    fun sendAdBlock(enabled: Boolean) {
        try {
            activePort?.postMessage(JSONObject().apply {
                put("command", "setAdBlock")
                put("enabled", enabled)
            })
        } catch (e: Exception) {}
    }

    fun reload() {
        try {
            sendCommand("resume_audio")
        } catch (e: Exception) {}
        geckoSession.reload()
    }

    fun onPause() {
        geckoSession.setActive(true)
        geckoSession.setFocused(true)
        geckoSession.setPriorityHint(GeckoSession.PRIORITY_HIGH)
    }

    fun onStop() {
        geckoSession.setActive(true)
        geckoSession.setFocused(true)
        geckoSession.setPriorityHint(GeckoSession.PRIORITY_HIGH)
    }

    fun onDestroy() {
        activePort = null
        geckoSession.close()
    }

    private fun safeToJson(msg: Any?): JSONObject? {
        return when (msg) {
            is JSONObject -> msg
            is String -> try { JSONObject(msg) } catch (e: Exception) { null }
            is Map<*, *> -> try { JSONObject(msg) } catch (e: Exception) { null }
            null -> null
            else -> try { JSONObject(msg.toString()) } catch (e: Exception) { null }
        }
    }

    private fun handleIncomingMessage(msg: JSONObject) {
        when (msg.optString("type")) {
            "flush" -> listener.onFlush()
            "pcm" -> {
                val base64Pcm = msg.optString("pcm", "")
                if (base64Pcm.isNotEmpty()) {
                    val inBitMode = msg.optString("bitMode", "float32")
                    try {
                        val pcmBytes = Base64.decode(base64Pcm, Base64.NO_WRAP)
                        if (pcmBytes != null && pcmBytes.isNotEmpty()) {
                            listener.onPcm(pcmBytes, inBitMode)
                        }
                    } catch (e: Exception) {
                        Log.e("GeckoController", "PCM decode error", e)
                    }
                }
            }
            "codec" -> {
                // ★ codec フィールド欠落時の既定も未検出「—」（実コーデック名で偽らない）
                val codec = msg.optString("codec", "—")
                val rate = msg.optInt("sampleRate", 0)
                listener.onCodec(codec, rate)
            }
            "meta" -> {
                val title = msg.optString("title", "YouTube Music")
                val artist = msg.optString("artist", "")
                val artwork = msg.optString("artwork", "")
                listener.onMetadata(title, artist, artwork)
            }
            "progress" -> {
                val current = msg.optLong("current", 0L)
                val duration = msg.optLong("duration", 0L)
                val isPlaying = msg.optBoolean("playing", false)
                listener.onProgress(current, duration, isPlaying)
                // ★ 診断情報（content.js が載せている場合のみ意味を持つ）。
                //   欠落時は既定値で通知し、切り分け不能として扱えるようにする。
                listener.onProgressDiag(
                    msg.optString("audioCtxState", "unknown"),
                    msg.optInt("readyState", -1),
                    msg.optInt("networkState", -1),
                    msg.optString("mediaStallEvent", ""),
                    msg.optLong("mediaStallAgoMs", -1L)
                )
            }
            "visibilityProbe" -> {
                // ★ ページ本体ワールドから読み戻した可視性スポーフの実測値
                //   （content.js が wrappedJSObject 経由でページ側の実物を
                //   読んだ値）。content.js 側で値が変化したときだけ送られて
                //   くるため、ここでは受け取るたびにそのままログへ残す。
                //   logcat のこの行が hidden=false / visibilityState=visible /
                //   hasFocus=true なら、スポーフがページ側に届いている証拠に
                //   なる（Listener へは上げず、診断ログに閉じる）。
                val hidden = msg.optBoolean("hidden", true)
                val visibilityState = msg.optString("visibilityState", "unknown")
                val hasFocus = msg.opt("hasFocus")?.toString() ?: "absent"
                Log.i(
                    "GeckoController",
                    "★ Visibility probe (page world): hidden=$hidden visibilityState=$visibilityState hasFocus=$hasFocus"
                )
            }
            "state" -> {
                val isPlaying = msg.optBoolean("playing", true)
                listener.onState(isPlaying)
                // ページ側の再生意思（state 通知に含まれている場合のみ）。
                // ページ UI の操作も含めた意思の追跡に使う（MainActivity 側参照）。
                if (msg.has("userWantsPlaying")) {
                    listener.onPlaybackIntent(msg.optBoolean("userWantsPlaying", true))
                }
            }
        }
    }
}
