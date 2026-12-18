# Fluxer 状態ログ（単一記録）

2026-12-16 13:20 JST 質問裁定により、要件書・仕様書 §0.5「現在の状態」ログをここへ移管した。状態ログは工程記録であり、両書には参照のみ残す。§0.5の確定構成・門・実機受入順序は両書に残る。移管範囲は移管時点の「現在の状態」全文（1,448行）で、内容は削除していない。以後の状態追記はここへ行い、現行HEAD・最新成功・監査判定・実機門の要約は工程表と両書の参照行で示す。

- Windows arm64 レンダラentry未実行診断（対象HEAD `3d62ea09` に対する
  未コミット修正、未ビルド・実機未検証）: Windows 2026.1216.54
  （run 49724185494）はx64成功（337,939,144 bytes、レンダラ段階
  entry→storage→runApp→confirm-call→confirmed全到達）、arm64は
  breadcrumb windowReady→expired・レンダラconsole段階ゼロ（entry
  すら無し）・confirm棄却ログ無しで、候補は①レンダラbootstrap
  停止（JS entry未実行／ページ読込失敗）に一意化され高・実信号1。
  静的には根本原因を一意化できず、監査有限条件に従い診断を実装:
  証明モード時はメイン側webContentsライフサイクル全イベントを
  URL・isMainFrame・isLoading・現在URL付きで記録し、プロトコルは
  document（index）要求の受付・応答status・所要時間と
  bootStatePrewarmed／bootSession各待機の決着を記録し、期限切れ
  診断にisLoading／isLoadingMainFrame／現在URLを含める。次診断
  ビルドartifactで候補（ナビ未commit・index応答待ち／チャンク
  評価停止／GPUハング）を一意化し名指し段階を根本修正する。
  証明モードのみdisable-gpu不可、証明定義緩和なし、arm64未証明の
  間は診断ビルドのみ。実機全門未了。

- Windows arm64 rendererConfirmed診断（対象HEAD `589ef3d3` に対する未コミット修正、
  未ビルド・実機未検証）: Windows 2026.1216.53（run 49721456451）はx64成功
  （337,937,668 bytes）、arm64は診断artifact回収に成功し停止段階を
  rendererConfirmed未到達と名指しした（breadcrumb entry→storage-configured→
  bootstrap-imported→app-ready→windowReady→expired、missingHops=
  rendererConfirmed/proofRenderer/rendererSandboxed）。監査有限条件に従い、
  confirmLaunch棄却理由（untrusted sender／main window不在／sender不一致／
  origin不一致）をメインログへ名指しし、証明モード時はレンダラconsoleを
  メインログへ転送してレンダラ段階（entry／boot-frame-settled／
  domain-migration-done／storage-start／storage-done／runApp-start／
  runApp-done／confirm-preload-absent／confirm-call／confirm-resolved／
  confirm-rejected／bootstrap-error）を記録する。confirm前倒しはせず証明
  意味は不変。次診断ビルドで候補（レンダラbootstrap停止／confirm棄却／
  preload不在）を一意化し、名指し段階を根本修正する。実機全門未了。

- Windows CIテスト移植性修正（対象HEAD `78dea455` に対する未コミット修正、
  未ビルド・実機未検証）: Windows 2026.1216.52（run 49720911948）は
  両archともJS unit tests段で失敗した。startup-proof-workflow.test.mjsの
  UploadステップregexがLF前提で、Windows CRLFチェックアウト
  （text=auto、eol未指定）で不一致となった。診断artifact回収自体は
  成功（490／492 bytes、manifest中身表示あり）だが、arm64停止段階の
  名指しは未達で系統は閉じていない。監査有限クリア条件に従い、
  workflow読込直後にCRLF→LF正規化し、全assertとextractFunctionを
  正規化済み文字列で実行する（regex自体は緩めない）。合成CRLF入力でも
  同じassertと関数抽出が通る回帰テストを追加した。再発防止として
  workflow／テキスト読込テストは改行正規化を規約とする。証明定義緩和
  なし、arm64未証明の間は診断ビルドのみ。次は対応表付き再監査→
  診断ビルド1回でartifactから停止段階名指し。実機全門未了。

- Windows CI診断回収修正（対象HEAD `03567c6f` に対する未コミット修正、
  未ビルド・実機未検証）: Windows 2026.1216.51（run 49717398942）は
  x64成功（337,938,641 bytes）、arm64はSandboxed launch proofで失敗し
  同一系統3回目となった。breadcrumb（872 bytes）・diagnostic
  （633 bytes）・stdout（8,950 bytes）は実在したが中身がCIログへ
  出ず停止段階を名指しできなかった。三回詰まり裁定（2026-12-16
  13:43 JST、質問）により診断回収をartifact化した。両workflowは
  証明ステップ後に `if: always()` で回収し、attempt-manifest
  （実行コマンド・開始終了時刻・終了コード・runner arch）と
  breadcrumb／diagnostic／stdout／stderr／proof／dataログを
  ワークスペース配下へ集め、絶対パス・バイト数・中身をCIログと
  ジョブサマリ（UTF8、約900KB上限）へ二重出力し、
  `if-no-files-found: error`・隠しファイル明示で診断artifactを
  アップロードする。artifact自体が空・欠落なら停止段階は
  「回収ステップ」と名指しする。主原因はPowerShell関数内の素
  Get-Contentが戻り値へ吸われ中身がログへ出なかったことで、
  Test-StartupProofの素Get-Contentも戻り値配列化による証明合否
  汚染があり得たため、表示は全てWrite-Host（Get-Content
  -LiteralPath -Raw -Encoding UTF8）へ統一し、pwsh fixture回帰
  （proof存在＋不一致で単一真偽・必ず失敗、表示到達）を追加した。
  証明定義緩和なし、arm64未証明の
  間は診断ビルドのみ。次は対応表付き再監査（診断ビルド1回可の
  判定）→診断ビルドで停止段階名指し。実機全門未了。

### 現在の状態（2026-12-16）

- **現行HEADの正はこの1行だけである: 対象HEAD `b841aeeb` に対する
  未コミット修正まで。Windows最新ビルド2026.1216.40（x64、
  337,683,793 bytes、HEAD `7bc707de`）成功、Linux最新ビルド
  2026.1216.40（332,986,507 bytes、HEAD `09e6eea1`）成功・CIスモーク証明通過、
  Windows共通影響・監査中高修正は未ビルド、実機全門未了。本文書の他の
  HEAD記載は履歴・監査対象であり現行HEADではない。**

- Windows CI失敗修正（対象HEAD `b841aeeb` に対する未コミット修正、
  未ビルド・実機未検証）: Windows 2026.1216.50（run 49713835722）は
  x64成功（337,934,999 bytes）、arm64はSandboxed launch proofで
  失敗し、診断ファイル・main.log・stdout/stderrはいずれも中身が
  無かった（同一系統2回目）。監査有限クリア条件に従い最速
  breadcrumbを実装した。LaunchEntryはBootstrap import前に
  `FLUXER_STARTUP_PROOF_FILE` を直接読み、証明ファイル隣へ
  entry／bootstrap-imported／storage-configured／app-ready／
  windowReady／rendererConfirmed／proofRenderer／expiredの各段階を
  同期追記する（getAppMetrics・logger・portable設定に非依存、
  書込エラーはfd 2へ同期出力）。StartupProofの診断はmetrics取得を
  別tryとし、例外でもmetricsError付きで診断を残し、書込失敗も
  fd 2へ出す。両workflowは失敗時にproof／diagnostic／.tmp／
  breadcrumbの有無・Length・LastWriteTime・生内容とroot一覧を
  CIログへ表示する。証明定義は緩和しない。次ビルドで停止段階を
  名指しして根本修正する。実機全門未了で、ビルド成功・テスト緑を
  実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- Windows CI失敗修正（対象HEAD `27e0e09b` に対する未コミット修正、
  未ビルド・実機未検証）: Windows 2026.1216.49（run 49710215273）は
  x64全ステップ通過（artifact 337,935,199 bytes、起動証明含む）、
  arm64はSandboxed launch proofで失敗した（90秒生存、proof未生成、
  stdout/stderr空）。静的調査ではarm64固有原因を特定できず、
  監査有限クリア条件1（診断到達）を実装した。StartupProofは
  arm時と各ホップ遷移時にproofファイル隣へ診断ファイル
  （`.diagnostic.json`、hops・missingHops・metrics・platform/arch・
  経過時間）を書き、windowReady／rendererConfirmed未成立でも
  60秒期限でexpired診断を残す（証明自体は止めず、遅い起動でも
  後から証明が成立し得る）。診断は証明ではなく、検証器は
  proofファイルのみ読む。両workflowは失敗時に診断ファイルと
  `data/` 配下アプリログ末尾をCIログへ表示する。次ビルドで
  止まったホップを名指しして根本修正する。証明定義は緩和しない。
  実機全門未了で、ビルド成功・テスト緑を実機保証と書かない。
  HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- Windows CI失敗修正（対象HEAD `0db3407e` に対する未コミット修正、
  未ビルド・実機未検証）: Windows 2026.1216.48は両archとも
  Build unpacked appを通過し、Package portable ZIPで
  `RendererSourceShaMismatchError`（renderer刻印
  `37871899914e73d02f71994207c364d57fcf0b2b` に対し期待値
  証明済みbranch tip `34cc4c43fe4f058d34a6b11a967edc49c1b50158`）
  で失敗した。原因は `workflow_dispatch` の `GITHUB_SHA` が
  チェックアウトした `inputs.sha` ではなくworkflowのある
  mainブランチのコミットを指し、renderer刻印・証明アンカーが
  それを優先していたこと。sourceShaアンカーは明示
  `SOURCE_SHA`／`FLUXER_SOURCE_SHA`、無ければチェックアウトの
  HEADとし、`GITHUB_SHA` はアンカーに使わない（build-desktop／
  build／rspack刻印／package-portable／release-check共通）。
  両workflowのビルド段は証明済みbranch tipを `SOURCE_SHA`
  として渡し、package側 `--source-sha` と同一SHAを刻印する。
  不一致は今後も名前付き失敗とし、証明を弱めない。
  実機全門未了で、テスト緑を実機保証と書かない。HEAD表記は
  §0.5「現在の状態」冒頭の1行を正とする。

- Windows CI失敗修正（対象HEAD `1de7f988` に対する未コミット修正、
  未ビルド・実機未検証）: Windows 2026.1216.47は両archとも
  Build unpacked appで、shell import閉包証明が
  `dist/engine/AccountEngine.cjs` の `node:assert` importを
  app.asar node_modulesに無い外部依存として拒否して失敗した。
  原因は `module.builtinModules` が大半のbuiltinを裸表記
  （`assert`、`fs/promises`）で列挙し `node:` 形式を含まないため、
  `node:` 接頭辞付きspecifierがbuiltin判定を外れること。
  shell import閉包証明は、`node:` 接頭辞付きは接頭辞あり・なし
  どちらの表記が `builtinModules` にあってもbuiltinとし
  （`node:sqlite` 等の接頭辞必須builtin含む）、裸specifierは
  裸表記で列挙された場合だけbuiltinとすること
  （`fs/not-a-builtin`、`node:not-a-builtin`、裸の `test` は
  従来どおり欠落外部依存として拒否し、証明を弱めない）。
  実機全門未了で、テスト緑を実機保証と書かない。HEAD表記は
  §0.5「現在の状態」冒頭の1行を正とする。

- Windows CI失敗修正（対象HEAD `2a45a5f4` に対する未コミット修正、
  未ビルド・実機未検証）: Windows 2026.1216.46は両archとも
  renderer証明と`build.mjs`通過後に
  `[package:dir] electron-builder is not installed`で失敗した。
  原因はpnpmレイアウトではなく、electron-builder
  27.0.0-alpha.8の`package.json` `exports`が`.`と`./internal`
  だけを公開し`./package.json`を含まないため、
  `require.resolve('electron-builder/package.json')`が正しい
  インストールでも`ERR_PACKAGE_PATH_NOT_EXPORTED`になること。
  `package:dir`は`cli.js`自体を、pnpmがリンクする
  `fluxer_desktop/node_modules/electron-builder/cli.js`
  （Windowsではjunction）から解決し、無ければ公開main entry
  （`dist/index.js`）の解決先パッケージルートから辿り、
  どちらも無ければ探したパスを名指しして失敗すること。
  Windows `.cmd`シム回避（Nodeで`cli.js`を直接起動）は維持する。
  実機全門未了で、テスト緑を実機保証と書かない。HEAD表記は
  §0.5「現在の状態」冒頭の1行を正とする。

- Windows CI失敗2系統修正（対象HEAD `6a64ad7c` に対する未コミット修正、
  未ビルド・実機未検証）: Windows 2026.1216.45の実dist renderer証明は
  通過した（2664 files、2663 sha256-verified assets、digest
  `850a00dedbeb`）。x64のBuild unpacked app失敗は、`package:dir`も
  workflowもstudio-engineをビルドせずbeforePack証明だけが
  `dist-bin/studio-engine.exe`を要求する配線欠落であり、
  `package:dir`はelectron-builder実行前に、パッケージ対象
  platform/archから導出したRust target（Windows
  x64=`x86_64-pc-windows-msvc`、Windows
  arm64=`aarch64-pc-windows-msvc`、Linux
  x64=`x86_64-unknown-linux-gnu`等）を明示してstudio-engineを
  ビルドし、検証付きで`native/studio-engine/dist-bin/`へ配置しなければ
  ならず、エンジン欠落・arch不一致のままパッケージを通してはならない
  （CI・ローカル共通の順序とし、beforePack/afterPackのarch一致証明は
  維持する）。arm64のJS unit tests失敗2件は実装欠陥ではなくテストの
  順序前提であり、gate ack証明のテストはready到達を証明とみなさず、
  対象routeのack到着を待ってから不一致・終了時の破棄を検証し、
  エンジン終了は壁時計ではなく証明確立後の決定的トリガーで起こすこと
  （遅いランナーでも順序が崩れないこと）。実機全門未了で、テスト緑を
  実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- Windows CIテスト失敗修正（対象HEAD `2fd34d3e` に対する未コミット修正、
  未ビルド・実機未検証）: Windows 2026.1216.43のJS unit tests失敗30件は
  テストfixtureの移植性が原因で、偽エンジンはWindowsでは`.cmd`ラッパー
  経由で同じNodeスクリプトを起動し（POSIXは実行可能スクリプトのまま）、
  エンジンspawnは明示上書きの`.cmd`／`.bat`だけshell経由とし配布
  `studio-engine.exe`は直接起動のままである。package-verifyの
  ディレクトリexec bit検証はUnix modeを記録するホストでのみ行い
  （win32ホストでは検証器自体がskipする小項目だけを分岐）、ZIPの
  exec bit検証はfixtureがUnix modeとcreator hostを明示記録して
  全ホストで維持する。実機全門未了で、テスト緑を実機保証と書かない。
  HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- Windows CI失敗2件修正（対象HEAD `e5c573fc` に対する未コミット修正、
  未ビルド・実機未検証）: Windows 2026.1216.44のx64テスト失敗
  （slow plug-in loadがeditor-creation deadlineを消費）は、作成期限の
  起点が「作成開始（editor-opening）」である仕様に対し、要求送信時の
  バックストップが作成予算だけで武装され、エンジンspawn遅延で
  plugin-loading信号が届く前に満了していたことが原因である。
  バックストップ予算は起動期限＋作成期限とし、editor-openingで
  作成予算だけに再武装、読込中は読込側期限が所有する形へ戻す。
  arm64のBuild unpacked app失敗は、desktop renderer生成が
  browserconfig.xml／manifest.jsonへshellプレースホルダ
  `{{STATIC_CDN_ENDPOINT}}` を出していたためshared-renderer証明が
  実distを拒否したもので、生成側でdesktopはプレースホルダでなく
  ローカル`/web/...`参照を出す（web/は証明ツリー内に同梱・掲載済みで、
  実行時書き換え結果と同一）。証明側の外部参照・プレースホルダ拒否は
  弱めず、browserconfig形状fixture（ローカル通過、
  プレースホルダ／外部／欠落拒否）で固定する。
  実機全門未了で、テスト緑を実機保証と書かない。
  HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- 監査中高6系統の核心修正（対象HEAD `a2819456` に対する未コミット修正、
  未ビルド・実機未検証、監査クリア条件の有限化1〜6に対応）:
  1. unproven停止はグラフ評価前にoverlap-unproven＋実効would-sound
  （グラフ計画と同一判定: solo／故障・読込silent／Bus下流／合算ゲイン／
  capture実働）で追加入力を除外し、証明回復で自動復帰する。停止／解除は
  名前付き状態＋カウンタで診断・ミキサーへ到達し、両direct tupleは
  `unproven / both-direct-tracks-live` として受理してPCM proven gateで
  停止を継続する（Masterのみ253継続）。
  2. 画面共有抑止報告は静的import単一所有者がpublish前に抑止意図を送り、
  mainリース（窓束縛・main seq・失効）→engine適用ack＋full echo
  （liveSharing／screenShareAudioDirect／identity／main seq）を期限付きで
  受けてからpublishする。満了・不一致は名前付き失敗＋カウンタでpublishを
  保留し、開始／停止／復元／内部故障／窓破棄はfinallyへ集約、定期再報告で
  リースを更新する。
  3. retiringはmic／追加入力も旧join証明まで置換spawnを抑止して名前付き
  無送信とし、reap後に自動spawnする（生マイク迂回なし）。captureイベントは
  世代刻印し旧世代破棄を計数、episode／満了／回復・source・count・reaped・
  pending ageはbridgeState・診断・ミキサー警告へ到達する。
  4. 設定診断はMaster／共有PCM・rate／jitter／gap・worklet・sender実数、
  gate ack全カウンタ＋最終ack年齢＋lastError＋lastMismatchReason、
  合流／stop総数、不完全報告破棄を表示し、欠落は「不明」で測定0と区別する。
  5. 未評価期限のwantedはmain単一スナップショット（三条件・世代・seq・
  単調受信時刻）で、fallback定義を持たない。輸送`audioShareWanted`は
  mainスナップショットで上書きし（unknownはfail-closedでfalse、
  `audioShareWantedState`でmeasured idleと区別）、rendererは
  stateだけを消費する。placeholderも同一定義で作り、suppression
  nullでもepisode・カウンタ・wantedを輸送する（報告年齢は未測定）。
  初期unknown／報告なし／wanted不明にも名前付き期限＋カウンタを持ち、
  明示idleは鮮度切れでも警告・チップを出さない。鮮度は単調時計で
  判定し、seqは世代を跨いでも単調順序で旧seqを棄却する。
  6. shared-rendererはmodule-map生成を全asset＋index／versionへ拡大し、
  build.sourceShaを刻印する（desktop productionで欠落は名前付き失敗）。
  3実装の1回検証で全ファイル掲載＋hash・集合一致・index hash・sourceSha
  完全一致・meta完全一致＋単一化・link／CSS参照掲載・カウンタ関係を示し、
  prune欠落は許可リスト内のみ許容する。
  母集団は前回中高6系統＋対応表の行に固定し、同系統の新規箇所は
  次回候補へ回す。監査通過前ビルド禁止は維持する。

- 監査中高修正（診断到達／未評価期限到達、対象HEAD `9c88a6a7` に対する未コミット修正、未ビルド・実機未検証）: 診断到達は決定可能なcalc四則（inset・mask-size・filter opacity/brightness/contrast含む）を評価し、箱の外に全体が位置するpolygon・rect/xywh（round付き含む）・circle/ellipse、legacy clipのauto辺で空になる軸、maskのnone層・層別mask-modeリスト（luminance, luminance）・oklch/oklab/lab/lch/colorの全透明/全黒stopを可視とせず、到達カウンタ（意図／到達／満了／上書き）と試行数で証拠を出す。未評価期限は世代変更時にmainアンカーが古ければ連続上限（2×期限）の起点も戻して次世代churnで時間を回復させず、episodeを開始しない部分タプル／wanted不明経路でもmainのepisode・満了カウンタを丸ごと採用し（満了のみでepisode 0と読ませない）、保持pendingの継続が期限を超えていればexpiredフラグ前でもチップ・警告・診断で`proof-not-evaluated-timeout`と名指しする。実機全門未了で、ビルド成功・テスト緑を実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- 監査中高修正（抑止報告／unproven停止／retiring世代、対象HEAD `9c88a6a7` に対する未コミット修正、未ビルド・実機未検証）: 抑止報告のepisode前進財源は遷移カウンタのみとし（blocked／resumed増分、stale満了と証明世代前進は各2倍まで、not-evaluated／proof-staleからの初回Proven入場1回分）、同一verdict再評価と破棄verdict churnではepisode跳躍を賄えず、抑止episodeのstarted／released増分には抑止世代前進を必須として、違反は全体破棄＋保持Proven即時降格とする。retiring pending age（最古／共有）はreaped join増分なしに若返らず、単調時計アンカー固定で緩やかな若返りも蓄積させず、reaped後は次点pendingへ再アンカーする。Discord共有backlog排水の残量は測定値を記録し、leave／destroyedで排水ハンドルを落とす前に破棄／共有カウンタへ精算し、残量読取手段が無い排水を証明済み空とみなさない。Masterのみ253継続、TotalMix経路不変、減衰再送なし、証明不能は停止＋理由明示。実機全門未了で、ビルド成功・テスト緑を実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- 監査中高修正（shared-renderer証明、対象HEAD `9c88a6a7` に対する未コミット修正、未ビルド・実機未検証）: shared-renderer証明は掲載済みextra HTMLだけでなくSVG/XML/XSLT文書自身の参照閉包も証明し、文書内のimage/script href・style参照・xml-stylesheet処理命令・XSLT document()の外部／欠落参照を拒否して相対参照は文書自身のディレクトリで解決しlinked資産として数える。xml-stylesheet／document()で到達するSVG/XML/XSLTはmodule-map掲載＋sha256一致を必須とし、splashのSVG/XML/XSLT文書にも同じPI／document()検査を適用してsplash参照カウンタへ数える。SVG image要素のdata:SVGは画像文脈としてinertとし、共有ヘルパー3実装（build／build-desktop／package-verify）のバイト一致を維持する。実機全門未了で、ビルド成功・テスト緑を実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- 監査中高修正（診断到達／未評価期限到達／抑止報告／unproven停止／shared-renderer／retiring世代、対象HEAD `7f2d7126` に対する未コミット修正、未ビルド・実機未検証）: 診断到達はmask-sizeをレイヤー単位で判定し（片層ゼロは可視、.0/calc(0)全層ゼロは不可視）legacy clip空rectを可視とせず、settled結果・試行数は上限付き履歴で後続intent settle後も敗北表面へ届き、アンカー前の到達claimは満了計上・検索の窓内時計後退は元期限で再開し、ミキサーengine-statusポーリング所有はパネルunmountを跨いで単一ownerがカウンタ・snapshot・in-flightを保持する。未評価期限はmain満了カウンタを回復/inner-staleレポートで採用する際に計上済みとして二重計上せず、明示idleは時計後退後もローカル有効化フォールバックに勝ち、コード欠落＋shareableの部分タプルはmain・rendererとも時計を保持して開始せず、mainのnull観測は順序トークンを進めない。抑止報告は、proofStops＋live captureが成功spawn数を超える・stale満了が評価回数を超える矛盾タプル、code／世代／遷移カウンタ不変のまま再評価だけで進むepisode跳躍、stoppingからspawn試行増分なしのdirectLive復帰、diagnostics間でreaped join増分を超えるproofStops増分、同一seqでretiring証拠だけ差し替えた報告を受理せず全体破棄＋保持Proven即時降格とし、Discord共有backlogの共有フラグは証明済み空排水かfresh resource置換でのみ消去する。shared-renderer証明は、data:SVGを画像文脈でのみinertとし、form/button/input formaction・SMIL付け替え・param経由を含むdocument文脈の未掲載SVG/XML、掲載済みextra HTMLとsplash extra文書自身の参照、param codebase/filenameとSMILイベントハンドラ付け替えを拒否し、shell import閉包は全distスクリプトからコメント前置・import.meta.resolveを含め収集してbare exports/main/subpath・#imports・相対ディレクトリmainの実ターゲット（unpacked実在・integrity含む）まで解決し、拡張子なしバイナリhelperのexec bitをdir/ZIPで証明する。Masterのみ253継続、TotalMix経路不変、減衰再送なし。実機全門未了で、ビルド成功・テスト緑を実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- 監査中高修正（診断到達／未評価期限到達／抑止報告／unproven停止／shared-renderer／retiring世代、対象HEAD `2c4ef4bb` に対する未コミット修正、未ビルド・実機未検証）: 診断到達は小数ゼロ・単純calcの退化clip形状、brightness(0)/contrast(0)/opacity(.0)のfilter、全透明HSL maskを可視とせずmaskはレイヤー単位で判定し、claim敗北表面もsettled結果と試行数を取得でき、無スコープ放棄・検索clearは別表面の新intentを殺さず、診断read期限カウンタはunmount後も永続ownerへ計上され、ミキサーengine-statusポーリング所有は表示切替で分裂しない。未評価期限は評価済みidleもexplicit idleを記録し部分タプルでidleガードを回避できず、main満了カウンタの初出・回復レポート採用で二重計上も喪失もせず、内側staleレポートはepisodeを終了/再開できず、main trackerは順序外観測を無視しnot-evaluated＋測定age矛盾をblockedとして終える。抑止報告は評価カウンタ不変のままproof ageが若返る鮮度捏造、遷移カウンタ無しのepisode跳躍、proofStopsがreapedを超えるretiring証拠捏造を受理せず全体破棄＋保持Proven即時降格とする。shared-renderer証明はSVG script/style内foreign template、SMIL srcset/imagesrcset/ping/srcdoc retarget、applet URL属性を検査し、shell import閉包はbare external・行コメント・非Nodeスキームまで含め、ZIP extra fieldは許可リスト外を拒否しversion-needed local/central一致を必須とし、実行ファイルのexec bitとパッケージ内symlink解決を証明しrelease-checkはchmodで起動不能を隠さない。Masterのみ253継続、TotalMix経路不変、減衰再送なし。実機全門未了で、ビルド成功・テスト緑を実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- 監査中高修正（診断到達／未評価期限到達／抑止報告／unproven停止／shared-renderer／retiring世代、対象HEAD `6577763a` に対する未コミット修正、未ビルド・実機未検証）: 診断到達は面積0 polygon・半径0 ellipse・全透明/全黒mask等の退化paintと、クリップ祖先で消えた領域のヒットを可視とせず、遮蔽された保持コピーより着地済み重複コピーを優先し、表面マウントだけでは他表面のpending/検索意図をsettleせず、期限延長は他表面タイマーの旧snapshot満了に敗北せず、settled済みpendingは検索着地を待たせない。未評価期限は明示idle直後のローカル有効化フォールバック再開始でリセットせず、保持staleスナップショットの初回観測でも名前付き満了とカウンタへ到達し、矛盾タプル（判定欠落＋shareable、測定年齢付きnot-evaluated）で期限をリセット/延長しない。抑止報告は遷移カウンタ関係（code変更・blocked/resumed/stale/unproven入場・capture出現・spawn失敗/停止の増分整合）とretiring診断タプル整合を満たす場合のみ受理し、違反・後退は全体破棄＋保持中Proven即時降格とする。unproven停止は送信停止後・拒否された共有フレームも共有破棄カウンタへ計上し、Discord resource再構築失敗時に旧handle・共有フラグ・dirty印を保持する。shared-renderer証明はSVG script/style子マークアップとentityデコード後CSSを検査し、CSS `attr(type(<image>))` を拒否しつつimage-set/cross-fadeのtype文字列と@namespace URIを誤拒否せず、ZIP Unicode Path extra・disk-start・未対応flagの名前差し替えを拒否し、release-checkは証明したパッケージ全体をstageして証明済み実行ファイルと同一相対パスを起動し旧ログで起動証明を満たさない。retiring世代のreaped/pending証拠は後退させず診断・bridgeへ到達する。Masterのみ253継続、TotalMix経路不変、減衰再送なし。実機全門未了で、ビルド成功・テスト緑を実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- 監査中高修正（unproven停止／retiring世代、対象HEAD `05900626` に対する未コミット修正、未ビルド・実機未検証）: retiring captureの5秒超未証明停止は最古1件だけでなくsourceごとに名前付き失敗として報告し、回復は期限超過が全て解消した時だけ解除する。共有captureは停止完了まで代替を開始せず直接音声共有を止めたままである旨、mic／ミキサー入力は代替開始済みで旧スレッド終了のみ未確認である旨を区別して明示し、retiring数・reaped joinカウンタ・最古pending ageが証拠となる。captureイベントgateがpoisonしても停止要求とretiringイベント破棄はpanicせず継続する。Discordでは旧joinのplayerが遅れて出すerror／idleが後継送信を止めず（世代guard）、証明喪失flushのresource再構築失敗は例外を外へ漏らさず理由明示の送信停止とし、排水後の残量読取失敗も共有フラグと汚れたresource印を残して再開させない。Masterのみ253は継続しTotalMix経路は不変、減衰再送は行わない。実機全門未了で、ビルド成功・テスト緑を実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- 監査中高修正（shared-renderer証明、対象HEAD `05900626` に対する未コミット修正、未ビルド・実機未検証）: shared-renderer証明は、HTML `<noscript>` をスクリプト有効時のraw textとして読み要素マークアップ入りnoscriptを拒否し（引用符内・入れ子raw要素内の `</noscript>` で早期終了して後続が実働する形を証明にしない）、template／integration point内を含む `<plaintext>` 以降をテキストとしてentry証明に使わず、`annotation-xml` のencodingは空白なし完全一致の場合だけintegration pointとする。CSSの `image-set()`／`cross-fade()` 内 `var()`・`attr()` 間接参照（varフォールバック文字列含む）と型付き `attr(... url)`、SMIL `animateColor`、`<object><param name="movie">` の読み込み参照、大文字Xの数値entityを検査する。splashは `index.css`／`symbol.svg` だけでなく `dist/splash` 下の全CSS／SVGの参照閉包とscript不在を証明し、shell import閉包はtemplate literal・ブロックコメント・`require.resolve`・`new URL(..., import.meta.url)` のchunk参照まで含める。ZIPは展開されないdirectory entry含め全entryのlocal headerとcentral recordの名前・flags・方式・サイズ一致を必須とし、mode typeは通常file／directory／symlinkで末尾スラッシュと一致させる。input→stage digestの除外は対象OSで実際に上書きするportable fileだけとし（win/macでLinux用fileを除外しない）、`data/.keep` symlinkは書込み前にリンク自体を除去する。共有ヘルパー3実装（build／build-desktop／package-verify）のバイト一致はテストで機械確認し、証明カウンタ（file／verified asset／entry／linked／CSS参照／shell file・import・splash参照／tree file・symlink・directory・byte／reconciled entry）とdigest接頭辞をbuild最終段・shared-assets・beforePack engine・input→stage→ZIP・afterPack・release-check結果の各段へ出す。実機全門未了で、ビルド成功・テスト緑を実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- 監査中高修正（診断到達／未評価期限到達／抑止報告、対象HEAD `05900626` に対する未コミット修正、未ビルド・実機未検証）: 診断到達は退化clip-path（round付きinset・同一点polygon・空rect/xywh）、積算filter opacity、mask-size 0、contain:paintクリップ、大部分が遮蔽された着地を可視とせず、検索意図は終了後の同一一致集合で復活せず（満了は再表示・到達後の手動折りたたみと競合しない、新規セクションのみ上限内で再開）、死んだ世代の試行は計数もlast-seen更新もせず、他表面がclaimしたループは止まり、期限後の放棄・beginは上書きでなく満了カウンタへ到達し、非有限時刻はNaN期限を作らない。診断取得は所有世代トークンで遅延settleが後継所有を消さず、破棄カウンタは生存表面へ通知され、未来の最終試行時刻で取得が凍結しない。未評価期限はmain・rendererともwanted中の未知placeholder／判定欠落でもエピソードを開始して期限満了・カウンタへ到達し（判定欠落は名前付き未証明警告、満了は`proof-not-evaluated-timeout`）、同着時刻・順序不明スナップショットはエピソードを終了・再錨せず、負のmainカウンタは基準にせず、main満了判定は単調時計の実効時刻で行う。抑止報告は判定語と証拠（除外ID・経路・ピーク・direct状態）の明示矛盾、unwanted／評価0／理由付きProven、測定年齢付きnot-evaluatedを証明として表示せず設定行・ミキサーチップ・警告で同一にunproven／blockedへ降格し、指紋・material keyの除外IDはJSON符号化でカンマ入りIDの曖昧性を除く。実機全門未了で、ビルド成功・テスト緑を実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- 監査中高修正（担当A、対象HEAD `c6272927` に対する未コミット修正、未ビルド・実機未検証）: 設定セクション到達は、展開済みコンテンツの可視性（不透明度積・clip-path・filter・content-visibility）に加え、スクロールコンテナ／ウィンドウとの読み取り可能な重なり、クリップ祖先（入れ子スクローラ・モーダルpane含む）、および他表面による遮蔽が無いことまでを証明とし、pending意図はタブ同一性（scope）込みで単一ownerが期限・試行・到達/満了/上書きカウンタを保持する。検索到達も共有ownerが保持し、アンマウントやマッチ集合churnで期限・カウンタをリセットせず、延長は錨+2×期限を上限とし、pending所有者がスクロールを握る間の着地待ちは同上限まで満了を保留する。未評価期限はmainとrendererの単一トラッカーが所有し、古い/順序逆転した表面スナップショットはエピソードを開始・終了・再錨せず、main満了カウンタの増加は即時に満了として表示され、wanted不明と非有限時刻は期限をリセットも無期限化もしない。実機全門未了で、ビルド成功・テスト緑を実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- 監査中高修正（担当B、対象HEAD `c6272927` に対する未コミット修正、未ビルド・実機未検証）: 抑止・分離証明スナップショットは、proof codeとreasonの閉じた対応、proof-staleのage形状（未計測または期限超）、generation/episodeがreport seq以下であること、duplicate seqの全フィールド指紋一致、未来でないemission stamp、seq連続性（ギャップは破棄・降格・再同期し次連続報告で回復）を全て満たす場合にのみ受理し、鮮度は単調時計で測って壁時計ステップで証明を延長しない。破棄された診断報告はcapture age・stalledラッチ・retiring証拠を一切動かさず、retiring停止の最古pending ageとsourceは診断およびbridgeへ到達し、5秒超の未証明停止は名前付き失敗として報告され回復で解除される。Discordの証明喪失flushはstream backlogだけでなくplayer/encoder消費済みフレームを含むsend resource自体を破棄して再primeし、share含有backlogのtrim・排水はshare破棄として計上され、汚れたresourceは再開されない。Masterのみ253とTotalMix経路は不変であり、減衰再送は行わない。実機全門未了で、ビルド成功・テスト緑を実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- 監査中高修正（担当C、対象HEAD `c6272927` に対する未コミット修正、未ビルド・実機未検証）: shared-renderer証明は、index.html をブラウザのトークナイザと同じ規則で読む：コメント・bogus comment・引用符内・doctype 内のマークアップ、script-data double-escaped 状態内の meta/entry、HTML空白でない文字で区切られたタグは証明にならず、HTML template 内容のみが完全 inert で、foreign content 内 template・SVG/MathML/noscript 内容は実働として全参照・ハンドラを検査し、integration point・breakout タグ・CDATA・self-closing の扱いもパーサに合わせる。CSS参照はコメントと文字列をトークンとして読み、文字列中のコメント開始で後続 url() を隠せず、文字列中の url() は読み込まれないものとして扱う。shell placeholder（CSP nonce・static-CDN・media）は shell が置換する形式以外（entity 符号化含む）を拒否し、SVG presentation 属性と SMIL retarget の url() も局所ファイルへ解決しなければならない。digest連鎖は renderer・shell・executable・engine・whole-tree の全てで beforePack→afterPack→input→stage→ZIP→release-check staged まで同一定義で突き合わせ、各段階が file/verified-asset/entry/linked/CSS参照・shell import/splash・tree file/symlink/byte counter と digest 接頭辞を記録する。実機全門未了で、ビルド成功・テスト緑を実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- 監査中高修正（担当A、対象HEAD `811bfc2e` に対する未コミット修正、未ビルド・実機未検証）: 診断到達の証明は祖先opacityの積・全面clip-path・overflow hidden/clipラッパーのスリバー・窓外/横スリバーを可視とせず、スクロール先は展開済みコピーを優先する。pending意図は表面切替が期限を跨いでも元アンカーで再開して名前付き満了し、2倍期限超の放置・時刻ずれ・期限後の放棄/別セクション/検索クエリ変更は上書きでなく満了カウンタへ到達させ、絞り込みタイマーの遅延着地は到達でなく満了として数える。検索は一致集合が空のまま戻らなくても期限タイマーで満了し、旧クエリの警告を残さない。wanted中 `not-evaluated` は明示wanted=false（idle）がローカル有効化フォールバックに勝ち、shareable矛盾はpendingでなくエピソードを終え、mainのnull/不明コード下idleで時計を戻さず/事前満了させず、過去のmain満了数が次の満了計数を抑止せず（遅れて開いた表面の二重計数もしない）、証明スナップショット欠落中もミキサーチップが期限tickで `proof-not-evaluated-timeout` へ到達する。実機全門未了で、ビルド成功・テスト緑を実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- 監査中高修正（担当B、対象HEAD `811bfc2e` に対する未コミット修正、未ビルド・実機未検証）: 抑止報告は32フィールド完全でも、未知の証明code、Proven／not-evaluatedに理由が乗る形、wantedでない／画面優先／抑止中の評価済みverdict（blocked含む）、verdictと理由・証拠の形の不一致（signal形のstructural、idsとdirect併存のunproven、停止中をdirect-in-forceとみなすsignal／structural）、証明喪失停止がspawn試行を超える・episodeがblocked+resumedに満たない・現在のblocked／proof-stale／unprovenが未計数のカウンタ関係違反を矛盾として全体破棄し、同一seqで内容が差し替わった報告とepisode前進なしの証明code変化はstale／不完全破棄計数のうえ保持中Provenを即時降格して鮮度内のbus2／252転送を続けず（同一内容の重複・旧seq再送は破棄計数のみ）、Masterのみ253は継続しTotalMix経路不変・減衰再送なし。unproven停止のDiscord共有混入backlogは共有フラグをアダプタ所有とし、player error／idle・サーバーミュート・切断／destroyed・送信証明失敗・再join時のstream再構築・leave／disconnect・gate閉／gate ack失敗・アプリ終了の全停止経路で共有カウンタへ排水計数し、未受理フレームでフラグを立てず、gate閉後に届いた共有フレームでも排水してフラグを残さない。停止要求済みエンジンプロセスは要求時点で証明を破棄し、そのPCM・抑止報告・gate ackを旧世代として破棄計数する。retiring captureのjoin証拠は実際に開始したスレッドだけをreaped／証明喪失停止カウンタへ数え、spawn失敗handleで停止証明を捏造せず、reapedカウンタはmain所有の累積としてエンジン再起動・stale診断報告で後退／消失させず、診断のcaptureフレーム・retiring数・停止pending年齢も受理済み報告からだけ更新する。実機全門未了で、ビルド成功・テスト緑を実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする（対象HEAD正本は `811bfc2e`）。

- 監査中高修正（担当A、対象HEAD `05db53c9` に対する未コミット修正、未ビルド・実機未検証）: 診断到達のpending意図はdesktop／mobile共通の単一所有者で世代・単一期限5秒・試行／到達／満了／上書きカウンタを保持し、表面切替（モバイル境界の再マウント）で期限・カウンタを再開せず、検索は一致集合が空へchurnしても同クエリの期限アンカーを保ち、pending所有中も着地を仮定せずビューポート内実在で証明し、後段到達で古い満了警告を消す。到達証明は横方向画面外・下端スリバー・画面外コンテナ・ほぼ透明な祖先を可視とせず、入れ子重複アコーディオンのトグル／コンテンツで偽陽性・偽陰性にしない。wanted中 `not-evaluated` の継続はmainが全受理報告で測る単一所有トラッカー（年齢・エピソード・満了カウンタを診断スナップショットへ載せる）とrendererトラッカーの二重所有で、表面未表示でも進み、遅れて開いた表面はmain年齢で既に満了として `proof-not-evaluated-timeout` をチップ・警告・診断へ出し、不明なwanted／世代欠落・世代churnで時計を戻さず連続上限2倍期限で必ず満了し、証明スナップショット欠落時も満了カウンタを届ける。idleは期限対象外。実機全門未了で、ビルド成功・テスト緑を実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- 監査中高修正（担当B、対象HEAD `05db53c9` に対する未コミット修正、未ビルド・実機未検証）: 抑止報告は32フィールド完全でも、wantedでない／画面優先／抑止中のProven、評価回数0の評価済みverdict、spawn試行0のlive capture・証明喪失停止、世代／seq 0を矛盾として全体破棄し、seqが進みながら世代・episode・累積カウンタ・発信時刻が後退する報告はstale破棄計数のうえ保持中Provenを即時降格して鮮度内のbus2／252転送を続けず（重複・旧seqの再送は従来通り破棄のみ）、Masterのみ253は継続しTotalMix経路不変・減衰再送なし。unproven停止のDiscord共有混入backlogはleave・disconnect・トークン消去／差替でもアダプタ停止前に共有カウンタで排水して共有フラグを残さず、送信終了の全経路でフラグを消し、排水／破棄カウンタは再joinで後退させない。retiring captureは停止要求とイベント発行を同一gateで直列化して旧世代イベントが後継へ割り込まず、再構築と同tickの証明喪失停止・自己終了した共有captureの停止もretiring経由でjoin時に証明喪失停止／reapedカウンタへ到達させる。実機全門未了で、ビルド成功・テスト緑を実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- 監査中高修正（担当C、対象HEAD `05db53c9` に対する未コミット修正、未ビルド・実機未検証）: shared-renderer証明は `<template>` 内のみ完全inertとし、`<svg>`／`<math>`／`<noscript>` 内はdesktop証明（boot-state meta・実行可能entry）に使えない一方でload参照・event handler・inline scriptは通常markup同様に検査し（自己閉鎖 `<svg/>` は実際に閉じる）、全要素のURL属性、CSS comment除去・escape decode後の `@import`／`url()`／string `image-set()`、meta CSP・非UTF-8 charset、実bytesと合わないSRI integrity、`type="module;charset=..."` の非entry化、boot-state metaの形式欠落・競合を拒否する。asarはpickle header fieldの完全一致と4byte padding後の実data開始位置（Electronが読む位置）で読み、shellはsplash必須・相対import閉包・tree全体digestを証明し、digest連鎖はrendererに加えshell／executable／engineをbeforePack→afterPack、input→stage→ZIP、release-checkのstaged copyまで束縛する。ZIPは全entryの暗号化・非対応圧縮方式と、Windows抽出で剥がれて証明済みファイルへ上書きされる末尾ドット等・win/macのcase／normalization重複を拒否する。3実装（package-verify／build／build-desktop）の共通helperは同一文で同期する。実機全門未了で、ビルド成功・テスト緑を実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。
- 監査中高修正（担当C、対象HEAD `811bfc2e` に対する未コミット修正、未ビルド・実機未検証）: shared-renderer証明はshell自身の読み方と一致させる。boot-state metaはshellがraw走査で最初に読む二重引用符形式で証明形式と一致しなければならず（コメント内meta先行・単一引用符・entity形式は不可）、signed-in preload JSONとmedia preconnectはshellがstamp／除去する正確な形式のみ、{{STATIC_CDN_ENDPOINT}} placeholderは置換後に平文ローカルpathになる形のみ許可する。全要素の汎用 `src`、SMIL `animate`／`set` によるhref／src付け替え、無視される `href` 併記のinline script、画像文脈外のSVG `data:` 文書、最強algorithmが合わないSRI integrityを拒否し、証明済みstylesheet自身の `@import`／`url()`／`image-set()` 全候補の閉包もtree内へ解決させる。pruneはprune前証明に対する削除のみの部分集合とし、splash文書・CSS・SVG参照は `dist/splash` 内解決・script無し、shell bundleの絶対／host path importを拒否し、asar packed entryのarchive内範囲・block単位integrity・`dist/` case重複を証明する。ZIPはlocal recordがarchiveを正確に敷き詰めること（orphan local・prepend stub・重なり不可）、ZIP64 extra fieldと非UTF-8／UTF-8 flag無し非ASCII名の拒否、backslash区切りはWindows PowerShell形状のみ、file／symlink entryが他entryの祖先にならないこと、必須entryが通常fileであること、Linux開示をZIP bytes自体で証明し、stage照合はsize+CRCでなくbyte一致とする。全体tree digestでinput→stage（strip対象と追加portable fileを除く）・stage→ZIP・beforePack engine→afterPack・release-check package→staged copyを束縛し、証明カウンタ（file／verified asset／entry／linked／CSS参照／shell import／splash参照／tree file・symlink・byte／reconciled entry）を各段ログとrelease-check結果へ出す。3実装（package-verify／build／build-desktop）の共通helperは同一文で同期する。実機全門未了で、ビルド成功・テスト緑を実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とし、本修正の対象HEAD正本は `811bfc2e` とする。

- 監査中高6系統再修正（対象HEAD `3476d9fe` に対する未コミット修正、未ビルド・実機未検証）: 診断到達は重複IDの到達可能コピーを走査し、展開・コンテンツ可視（高さ・visibility・祖先opacity）・矛盾トグルなし・スクロールビューポート着地までを証明とし、モバイルroot/content・検索churn・手動遷移でも親所有の単一期限5秒・世代・消費1回を維持し満了は名前付き失敗とカウンタで出す。wanted中の音声共有 `not-evaluated` は単一所有トラッカーでエンジン／証明世代束縛エピソードの継続を測り、2500ms超過で `proof-not-evaluated-timeout` の名前付き失敗へ降格してチップ・診断へ継続・期限・満了回数を出し、idleは正常な空状態として期限対象外、unknownでは時計を戻さず、評価なしのshareable主張はblockedとする。抑止報告は32フィールド完全でもlive captureの停止逃れ・verdictと証拠の矛盾・proof年齢とcodeの矛盾・世代だけ進みepisodeが進まない報告を全体破棄し、保持中Provenは `suppression-report-incomplete` へ即時降格して鮮度内の転送を続けず、発信時刻後退はstale破棄計数する。unproven停止はDiscord共有混入backlogをProvenでない全遷移・gate閉・送信停止・再構築で排水計数し、旧エンジンプロセスのPCMは子束縛で破棄計数する（Masterのみ253は継続、TotalMix経路不変、減衰再送なし）。retiring captureは証明世代変化でもepisodeを進め、micリングを世代ごとに分け、停止要求後の旧イベントを破棄し、全retiringをjoinして停止実証カウンタとpending年齢を診断へ出す。shared-renderer証明はブラウザ寄りHTML tokenizerで実行可能entry・全load参照・extra HTML・Windows path smuggle・hardlinkを検査し、asar/unpackedをmergeせずunpacked実treeとshell本体の版・channelを証明し、ZIPは実inflated bytesのsize/CRCとlocal/central一致を検証し、input→stage→ZIPとbeforePack→afterPackのdigest連鎖を必須化する。実機全門未了で、ビルド成功・テスト緑・スモーク合格を実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- 監査中高6系統修正（対象HEAD `ea854920` に対する未コミット修正、未ビルド・実機未検証）: 診断到達は要素存在＋アコーディオン展開（トグル真かつcontentマウント・可視rects）で証明し、重複ID・敵対的id・検索全一致・モバイル遷移でも単一期限5秒・世代・消費1回で、満了は名前付き失敗と到達カウンタ（意図／到達／満了／上書き）を画面へ出す。分離証明チップは実効証明年齢（内蔵年齢＋保持時間）で判定し、未測定年齢・未来時刻・不正応答・ポーリングハングでは証明済み表示を凍結せず失効・降格し、ポーリング／診断取得カウンタは表面切替で後退しない。画面共有抑止報告は32フィールド完全スナップショットのみ受理し、矛盾タプル・カウンタ関係違反・未来発信は全体破棄計数、鮮度は発信時刻アンカーとし、停止進行中（blocked＋live＋stopping）は受理して停止実証を届ける。unproven停止はキャプチャ停止を非ブロッキング化しjoin完了時だけ停止カウンタを増やし、PCMはFXP2証明episode刻印でmainが新鮮Proven完全タプル＋episode一致のbus2／252だけ転送し、Discord共有混入backlogは遷移・blocked・失効で破棄計数する（Masterのみ253は継続、TotalMix経路不変、減衰再送なし）。shared-renderer証明はコメント内meta・外部参照・base/meta refresh・大文字SW・case重複・バックスラッシュ経路を拒否し、js/cssはツリー全体でmodule-map掲載＋sha256一致、梱包前beforePackでも証明し、証明カウンタ（digest／件数）を各段で出す。Windows／Linuxテスト段はpackageごとに分割し各スイートの終了コードを段へ伝播させ、appテスト失敗（lingui macro shim、explicit guard強制報告、廃止プリセット型違反除去）を緑化する。実機全門未了で、ビルド成功・テスト緑・スモーク合格を実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- 監査中高修正（担当A、対象HEAD `8d7c79d9` に対する未コミット修正、未ビルド・実機未検証）: reconcileには全体期限10秒を置き、満了した旧reconcileの後段判断をエピソードで破棄して最新状態をドレインし、滞留（実行中／保留の経過、最大所要、期限満了、孤児ハンドル）をカウンタで常時読めるようにする。sender probeのrejectはtimeoutと区別して数え・名付け（`master-sender-probe-failed`）、診断は設定＞スタジオの音声ブリッジ診断へ到達させる。gate開放後の無言は empty-but-valid として生存証明（PCM・描画・sender前進）で主張を維持し、可聴証明は発話で別途成立させる。2秒期限でfail-closedするのは描画不一致・描画停止のみとし、gate解除時は即時再証明する。フリップ（指定・抑止・ルーティング）ではactivation／probe世代を進め、旧トラック・リング内旧PCM・測定窓・鮮度・worklet証拠を持ち越さず、着地した旧publishは自己unpublishする。publish／unpublish／mute・unmute／worklet生成は各2.5秒で束縛し、期限満了を数え・名付けてバックオフ再試行で回復し、遅延着地publishは即unpublishして二重化しない。実機全門未了で、ビルド成功・スモーク合格を実機保証と書かない。

- 監査中高修正（担当B、対象HEAD `8d7c79d9` に対する未コミット修正、未ビルド・実機未検証）: 入力レベル理由は単一所有カウンタで理由別に入口（エピソード）数と評価数を数え、設定メニューの入力レベル項目と下部チップのツールチップ／aria-labelへ到達させる（両表面の二重観測で入口を二重計上しない）。Stereo Mix（ステレオ ミキサー／What U Hear）captureは再生デバイス全体のミックスで自再生音との分離を証明できないため、rendererとエンジン（`stereo-mix-unproven`）の両証明所有者が全再生経路で名前付きブロックし、候補ラベルにも共有不可と明示する。端末身元 `deviceName` は選択・保存・エンジンparseまで保持し汎用名の裏でも判定する。IF/TotalMixループバックペアとアプリ出力は従来どおり証明済みとし、ミキサー追加入力としてのStereo Mix利用は変えない。音声共有分離証明の世代と世代破棄カウンタは bridgeState・型・ミキサーパネル警告文まで到達させ、ポーリングキーにも含める。実機全門未了で、ビルド成功・スモーク合格を実機保証と書かない。

- 監査中高修正（担当C、対象HEAD `8d7c79d9` に対する未コミット修正、未ビルド・実機未検証）: Discord global 429の待ちは履歴だけでなく送信系（チャンネル送信・DM送信・メッセージ編集・Botアクション）にも伝播し、待ち時間内の送信はRESTを発行せず名前付き拒否（retry_after＋global付き、下書き保持）とし、残り待ち時間と送信遮断件数を状態・診断カウンタで常時読める。`--use-shared-renderer`は再利用する`dist/renderer`へ必須エントリと`sw.js`不在の検査を必ず行い、古い／Web版レンダラーを成功ビルドで出荷しない。通知DMはサーバー未選択・別サーバー選択中でも送信でき、選択サーバーは解決ヒントに過ぎず、共通サーバーを証明（ヒント→探査、10007は探査へフォールスルー）してから宛先証明済みDMチャンネルへ送り、解決＋送信は試行1・終端1で数える。実機全門未了で、ビルド成功・スモーク合格を実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- 監査中高4系統修正（対象HEAD `3d231ff9` に対する未コミット修正、
  未ビルド・実機未検証）: 診断は報告鮮度を現在値の証明に含め、古い報告・
  取得期限満了・未取得・ブリッジ不在・取得失敗を区別して名前付きで示し、
  欠落カウンタを0や「なし」に捏造せず、検索・サイドバー・ディープリンクから
  折り畳みセクションを開いて到達できる。音声共有分離証明は指定・経路・
  端末名・自プロセス等の同一性に世代束縛し、鮮度は評価開始時刻から数え、
  期限超過・未測定・矛盾タプルは名前付き停止とし、世代・破棄カウンタを
  UIへ届ける。画面共有抑止報告は部分報告で抑止状態を捏造せず、世代・seq
  後退を破棄して計数し、判定は同一報告内の実信号証拠と照合して矛盾すれば
  未証明へ降格し、経路数・ピークはMaster到達可聴性で数え、欠落ピークを
  無音・0dBとしない。shared-rendererは版をBUILD_VERSION（未設定時はdev）に
  アンカー照合し、旧版・混在チャンク・Web版を名前付きで拒否し、源泉側
  build:desktopも同じ正の証明を行う。実機全門未了で、ビルド成功・
  スモーク合格を実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の
  1行を正とする。

- 監査中高6系統修正（対象HEAD `21b399ff` に対する未コミット修正、
  未ビルド・実機未検証）: reconcile期限満了後の旧実行（zombie）は
  episode・activation・probe世代の即時無効化で後段判断・開始割当・
  publish・再試行予約の全てを破棄し（破棄・遅延決着を計数）、
  pending無しでも上限付き再試行で最新状態をドレインし、waiterは
  episode単位で解放する。孤児ハンドルstopは単一飛行＋バックオフで
  継続し、残存中は明示無送信で二重主張を遮断する。gate開閉churnでは
  mismatch蓄積を閉で折り込み・開で保持し、短いPTTタップ反復でも
  再証明期限へ到達する。遷移は同期通知で即時再武装・再証明し、
  無言はempty-but-validのまま可聴証明は実信号のみで成立する。
  音声ブリッジ診断は設定セクションとして登録・検索・初期表示し、
  全分岐でカウンタ所有者を直接読んで更新し、未知と0を区別する。
  音声共有分離証明はミキサー常時チップで判定・世代・破棄等の
  カウンタまで通常操作で確認でき、欠落を0と表示しない。
  画面共有抑止は判定（signal-proven／structural／unproven／none）・
  理由・世代・報告seq・開始／解除／未証明カウンタ・鮮度を
  エンジン→main→IPC→ミキサー表示まで到達させ、未証明・古い報告は
  二重化可能性として明示し、欠落ピークを信号証明と表示しない。
  `--use-shared-renderer`は正のデスクトップ証拠（必須エントリ・
  boot-state・module-map一致・参照実在とdigest・sw不在・symlink禁止）で
  証明し、検査後差し替え・元先重なり・Web偽装を名前付き失敗とする。
  実機全門未了で、ビルド成功・スモーク合格を実機保証と書かない。
  HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- 監査中高9件＋高2修正（対象HEAD `4708304a` に対する未コミット修正、
  未ビルド・実機未検証）: senderはgate開放後もworklet描画内容まで
  証明し、描画無音のままMaster主張を残さない。jitterは単発ギャップで
  即無送信化せず、持続的不正だけを名前付き失敗とし、判定カウンタを
  状態・診断へ到達させる。入力レベル理由は下部表示にも出し、未測定と
  真の無音を混同しない。音声共有分離証明は世代に束縛し、旧世代の証明で
  共有を開始・継続しない。証明前publishは旧PCMに依存せず、鮮度のある
  内容証明後にのみ公開する。リスナー配送には期限を置き、期限内に配送が
  証明できなければ名前付き明示無送信とする。Discord DMは会計を
  コード別に数え、global 429を通常の失敗と区別してretry_afterに従う。
  Discord履歴の子フィールド劣化は無言で落とさず、劣化箇所を名前付きで
  表示・記録し、履歴全体は可能な範囲で表示する。`build:desktop`直接経路は
  `fluxer_app/scripts/build-desktop.mjs`が単一所有者として
  `FLUXER_DESKTOP_RENDERER=true`等を固定し、成果物に`sw.js`が混入すれば
  発生源で名前付き失敗とする（呼出側の重複指定は無害）。文書HEAD正本は
  §0.5「現在の状態」冒頭の1行とし、旧共有記述（出力デバイス直接共有を
  一律不可とする記述）は確定構成の「出力も選択可能、ただし分離証明できる
  場合のみ」へ置換済みとして読む。実機全門未了であり、ビルド成功を
  解消扱いしない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- 監査中高7件修正（対象HEAD `bfc4de44` に対する未コミット修正、
  未ビルド・実機未検証）: PTT押下中再読込で採用した開gateは
  未証明として2秒期限を持ち、既知報告が無ければ
  `ptt-adopted-open-expired`でフェイルクローズし、未知解放でも
  閉じる。sender内容証明は全無音・worklet未描画・worklet無音・
  PCMレート／jitter未測定を名前付き失敗とし、ゲート閉の意図的
  無音だけを許可して開放後2秒以内の可聴再証明を要求する。
  50ms超jitterギャップは即`pcm-jitter-invalid`等で
  フェイルクローズし、クリーンな500ms窓完了まで回復しない。
  下部入力レベル0は通話／publication／トラック／analyser／
  ゲート／真の無音等の理由を区別して表示し、`silent`は
  全ホップ生存証明時のみ主張する。音声共有spawn失敗は
  対象未出現・スレッド起動失敗とも250ms→5s上限バックオフで
  継続再試行し、指定・経路・証明変化で即時再試行する。
  分離証明は250ms周期で継続再評価し、評価後1000msを超えた
  `Proven`は`proof-stale`で失効してキャプチャ・直接送信を
  止め、新鮮な証明で自動再開する。Discord DMは送信前に
  member本人性とDM type／recipientを照合し、証明不能な
  `member.send()`経路を使わず、解決失敗をRESTコード別
  カウンタで表示・記録する。証拠カウンタはPTT期限満了、
  worklet描画、jitter不正、共有証明鮮度・失効・spawn試行／失敗、
  DMコード別失敗を常時読める。実機全門未了で、ビルド成功・
  スモーク合格を実機保証と書かない。HEAD表記は§0.5「現在の状態」
  冒頭の1行を正とする。

- 監査全機能再判定・未通過の修正（対象HEAD `18122147` に対する
  未コミット修正、未ビルド・実機未検証。高1: sender probeハング）:
  sender probe（getStats）は1回500msで束縛し、期限内に決着しない
  probeは破棄してprobeTimeoutsカウンタへ数える（遅延決着は世代
  トークンで捨て、新しい証明状態を上書きしない）。Master証明
  ループはprobeを残り証明予算で束縛するため、全probeがハングしても
  証明期限（2秒）で名前付き無送信（master-sender-unproven）へ落ち、
  fail-closed条件の再確認も止まらない。主張中Masterのsender
  stall期限（1.5秒）はprobe完了ではなくwatchdog tickで評価する
  ため、probeハング・失敗・凍結値のいずれでも期限で
  master-sender-stalledとして無送信化し、バックオフ後に再証明して
  回復する。直接音声共有のprobeと有効化、bridge設定フリップも
  同じく期限で束縛し、ハングでin-flightが固まって再試行・無効化が
  止まらない。証拠カウンタはMaster／共有activation countersの
  probeTimeoutsで常時読める。実機全門未了で、ビルド成功・
  スモーク合格を実機保証と書かない。HEAD表記は§0.5「現在の状態」
  冒頭の1行を正とする。

- 監査中高10件＋高4修正（対象HEAD `3ee78d11` に対する未コミット修正、
  未ビルド・実機未検証）: gate証明期限は最初の未証明報告にアンカーし
  同一報告は合流、交互churnでも期限で名前付き失敗としてラッチする
  （無限リセットなし）。音声共有分離証明カウンタは1Hz診断経由で
  世代跨ぎ累積しIPC・ミキサー警告へ到達する。playbackRouteは単一導出・
  単一所有とし、native/main/IPC/renderer全段のack echo一致を証明条件に
  含め、未知時は部分報告で保持値を上書きしない。エンジン証明破棄・
  spawn失敗は名前付き無送信ラッチ＋共有ブロックとし、spawn再試行は
  クラッシュ予算と分離して上限付きバックオフで継続する。PTTは再読込・
  hydration前は未知として部分報告し、保持PTTゲートを初期値で開けない。
  Master／直接共有はPCM内容・実測レート・AudioContext実48kHz証明前に
  publishせずmuted開始し、証明／意図フリップは対象トラックのみ
  unpublish/republishしてbridge再起動でMasterを落とさない。PCM停止・
  sender異常は短い期限・即時probeでfail-closedし、sender証明は
  bytes増加だけでなく対象busのPCM内容前進を必須とする。jitter／PCM
  レートはbus毎メーターで実測し不正は名前付き失敗とする。Discord DM
  宛先解決は段階（guild/member/user/create-dm/no-path）とRESTコード付き
  名前付き失敗として表示・記録し、下書きを保持する。証拠カウンタは
  gate合流・期限満了・証明破棄・spawn・PTT上書き防止、共有証明評価・
  停止・再開、publish・activation・PCM内容、DM解決試行・成功・失敗・
  プローブ失敗を常時読める。実機全門未了で、ビルド成功・スモーク合格を
  実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- 監査全機能再判定・未通過の修正（対象HEAD `b963900b` に対する
  未コミット修正、未ビルド・実機未検証。高1・中高10）:
  再読込で初期値gateが保持中のミュート／ブロックを上書きする経路を
  塞いだ。rendererのgate各項目は所有者がこのページで報告するまで
  未知とし、初期値（false）を送らず部分報告で省略してmainの保持値を
  残し、ownerスナップショットから未知項目を採用する。再生経路のみの
  報告（モジュール読込時のautorun）もack付きとし、その応答で保持中の
  ミュート／ブロックを採用する。明示ミュートラッチが未知の計算ゲートは
  `explicitGateKnown=false` を付け、mainは保持中のミュートをその報告では
  解かず、既知の報告でのみ解く（fail-closed）。入力同期の初回状態は
  初期値と同値でも必ず報告し、再読込後に保持されたブロックが
  解消報告なしで残らない。証拠カウンタは部分報告数・採用項目数・
  未知explicit報告数（renderer）と上書き防止数（main、
  gateAck応答・engineStatus）で常時読める。実機全門未了で、
  ビルド成功・スモーク合格を実機保証と書かない。HEAD表記は§0.5
  「現在の状態」冒頭の1行を正とする。

- .40実機不具合修正（対象HEAD `72e53609` に対する未コミット修正、
  未ビルド・実機未検証。2026-12-16 05:41 JST報告: テスト返しの断裂、
  Fluxer音声がVCで送れない、下部マイク入力レベル0）:
  ゲートack失敗ラッチは5秒間隔で再報告して自己回復し、参加直後の
  一過性失敗で通話中ずっと無送信に固定しない（fail-closedと明示表示は
  維持）。bridge AudioContextが開始後にsuspendしたらsender証明を
  無効化しresumeを試行する（無音パケットのカウンタ増加で証明通過・
  Master主張しない）。下部マイク入力レベルはMaster OUT
  （studio bridgeトラック）を優先して読み、Analyser用contextの
  suspend時はresumeする。publish／Master OUTモニターのリングに
  40ms、マイクテスト返しに120msのjitter prebufferを置き、standing
  fill 0による恒常的underrun（断裂）を止める。音声共有の出力選択と
  プラグイン名称統一は上記確定構成のとおり。実機全門未了で、
  ビルド成功・スモーク合格を実機保証と書かない。HEAD表記は§0.5
  「現在の状態」冒頭の1行を正とする。

- .40実機不具合追加修正＋監査未通過分（対象HEAD `c8b56e94` に対する
  未コミット修正、未ビルド・実機未検証。2026-12-16 05:52 JST報告:
  設定画面スクロール固定が稀に外れる、Discordチャット/DM履歴取得不能
  「t.calues is not a function」、Discord DM送信不能）:
  履歴は変換ホップで停止していた。discord.jsの`Message.reactions`は
  CollectionでなくReactionManager（`.cache`がCollection）であり、
  `.values()`呼び出しが全履歴で例外になっていた。実形状へ修正し、
  取得応答は境界で型検証して想定外は名前付き失敗とし、空履歴と
  区別する。DMは`member.send`の未束縛呼び出しでREST発行前に落ちて
  いたため、`createDM()`→`send()`の束縛ホップへ修正し、50007
  （DM閉鎖/ブロック）と50278（共通サーバーなし）をコード付きで
  区別表示・記録する。スクロール固定はDocument単位の単一所有者
  （refcount＋世代トークン、解放冪等）へ一本化し、シート/メディアを
  閉じても設定モーダルの固定が外れない。gate ack失敗ラッチは
  main `StudioEngine`単一所有とし、完全echo・2段階回復・停止時保持・
  attempts/successes/failures/recoveriesカウンタで証明する。
  Windows .41ビルド失敗はworkflow同期で消えた
  `FLUXER_DESKTOP_RENDERER: 'true'`が原因で、workflow復元に加え、固定の正は
  `fluxer_app/scripts/build-desktop.mjs`（`build:desktop`直接経路の単一所有者）
  とし再発を止める。実機全門未了で、ビルド成功・
  スモーク合格を実機保証と書かない。HEAD表記は§0.5「現在の状態」
  冒頭の1行を正とする。

- 監査全機能再判定・未通過の修正（対象HEAD `2464cf7b` に対する
  未コミット修正、未ビルド・実機未検証。高4系統・中高5）:
  gate報告の順序はmain `StudioEngine`所有の単調waitトークンだけで
  決め、renderer `gateSeq`は診断専用とする。再読込でseqが巻き
  戻っても最新報告をsupersededにせず、巻き戻りは
  `gateSeqRegressions`に記録する。gate waitは直列化し、
  provisional lift中も回復を主張せず（failed維持）、新waitは
  liftを即時ロールバックして証明済み回復を潰さない。エンジン
  ackは子プロセス束縛・単調範囲内のみ受理し、stale ackは
  `staleEngineAcks`に記録して破棄する。音声共有の分離証明の
  所有者はエンジン単一とし、再生経路（既定/explicit/unknown）を
  受けて常時再判定する。証明前・証明喪失時はキャプチャせず
  理由を明示し、証明復帰で自動再開する。保存有効のまま再起動、
  Discord単独送信、共有中の既定出力切替でも再判定し、自再生音を
  再送しない。アプリ出力とIF/TotalMixループバック入力ペアは
  構造上証明済みとして全再生経路で共有できる。Master activationは
  証明前を明示無送信（送信確認中）とし、主張はunmute＋sender
  カウンタ増加＋証明中の新規PCM到達の証明後のみとする。条件悪化
  （gate ack失敗・固定入力故障・sync未解決・PCM停止・再接続・
  切断）は主張中・証明中を問わず同期的に主張取消・track無効化・
  名前付き理由publishで即時fail-closedとし、旧接続の主張・証明を
  跨がせない。watchdogはhandle所有とし世代交代で死なせず、
  stop失敗handleはretiredとして再主張しない。カウンタ証拠
  （gate attempts/successes/failures/recoveries/superseded/
  provisionalRollbacks/staleEngineAcks/gateSeqRegressions、
  音声共有証明evaluations/blocked/resumed、activation
  attempts/proofs/failures/aborts）を状態に同梱する。実機全門
  未了で、ビルド成功・スモーク合格を実機保証と書かない。
  HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- Windowsビルド前監査中高5件修正（対象HEAD `ee173bec` に対する未コミット修正、
  未ビルド・実機未検証）: エディタopen/closeは最新意図を単一所有者とし
  作成中の再openは合流のみで二重作成をキューしない（認証ポップアップは
  止めず、キャンセル後の再ポップアップ・ブラックリスト化なし、遅れて
  開けば回復）。プラグインDropは音声ループで実行せず退役スレッドで行い
  再構築・unloadで全トラック／通話を止めない（当該トラックのみ無音、
  ドライ通過なし）。Windows CIは出荷ZIPをスイッチなしで起動し
  StartupProof証明ファイルの内容検証でのみ合格とし、`--no-sandbox`診断は
  合格にしない（ワークフローのmain同期が必要）。ZIP検証は全エントリと
  ステージ済みフォルダを双方向照合し、`data/`配下は空の`.keep`のみ許可、
  全ネイティブバイナリのarchを対象と厳密一致で確認して不一致は明示失敗
  とする。実機全門未了。

- Windows監査再判定・未通過の修正（対象HEAD `8903d43e` に対する
  未コミット修正、未ビルド・実機未検証。高1・中高1）:
  ポータブルZIPの構造は全OSで単一の包みフォルダ
  `Fluxer-Portable-<platform>-<arch>/` を正とし、Windows梱包
  （`CreateFromDirectory`）も `includeBaseDirectory` で同じ構造を
  作る。ZIP検証は包みフォルダの無いアーカイブルート配置を
  梱包時点で明示失敗とし、CI起動証明が展開先で
  `Fluxer.exe` を見つけられず到達不能になる形を出荷しない。
  Windows CIは `ref`／`sha` 入力でビルド対象コミットを固定し
  （既定 `portable-phase1`、`sha` は40桁一致必須）、
  `--source-sha` と `BUILD_VERSION` を梱包へ渡す。アップロード前に
  ZIPファイル名・包みフォルダ・`BUILD-METADATA.json`
  （name／platform／arch／version／sourceSha／Electron種別開示）・
  `.sha256` サイドカー（実ハッシュとファイル名）・成果物名
  （短縮SHA付き）を全て照合し、不一致は明示失敗で
  アップロードしない。メタデータの name／version 不一致は
  梱包検証でも明示失敗とする。ワークフローのmain同期が必要。
  実機全門未了で、ビルド成功・スモーク合格を実機保証と書かない。
  HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- Windows監査再判定・未通過の修正（対象HEAD `03267b30` に対する
  未コミット修正、未ビルド・実機未検証。高1・中高1）:
  Windows CI照合はZIPエントリ名をバックスラッシュ→スラッシュへ
  正規化した名前で照合し、`BUILD-METADATA.json` も正規化名で
  検索する（Windows `ZipFile` のバックスラッシュ形状で
  `GetEntry` が外れて起動証明へ到達不能になる形を出荷しない）。
  ワークフローはdispatch元であるmainへ同期し、同期スクリプトが
  main上のblob SHAとHEAD内容のblob SHA一致を証明してから
  dispatchする。不一致は明示失敗とし、旧ワークフローで
  無言ビルドしない。実機全門未了で、ビルド成功・スモーク合格を
  実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の
  1行を正とする。

- Windows監査再判定・未通過の修正（対象HEAD `b08ce8d1` に対する
  未コミット修正、未ビルド・実機未検証。高0・中高1）:
  ビルド対象の同一性を証明してからdispatchする。同期スクリプトは
  同期後の対象ブランチHEADコミットを取得し、そのツリー全体を
  ローカルHEADツリーと照合する（GitHub直コミットでGitHub側が正の
  3ファイルと、ビルドブランチに無い上流ワークフローのみ許容差分とし、
  ブランチだけに残る余分ファイルは削除して同一化する）。許容外の
  差分・欠落・余分は明示失敗でdispatchしない。dispatchは
  `ref`＝対象ブランチ、`sha`＝証明済みブランチHEADコミットを渡し、
  ワークフロー側のcheckout一致確認と合わせて、証明したツリー以外を
  無言ビルドしない。実機全門未了で、ビルド成功・スモーク合格を
  実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の
  1行を正とする。

- Windows監査再判定・未通過の修正（対象HEAD `2b987a2b` に対する
  未コミット修正、未ビルド・実機未検証。高0・中高1）:
  同一性証明の許容差分を無制限にしない。GitHub直コミット3ファイルは
  ローカル／リモート両blob SHAを固定値で照合し、同期で上書きせず、
  どちらかが変われば明示失敗とする。欠落許容は上流ワークフローの
  明示リストの部分集合のみ、余分ファイル削除は固定blobの既知残存
  2件のみとし、それ以外は削除せず明示失敗とする。SPEC.mdも
  Linuxブランチへ同期し許容差分にしない。手動dispatch迂回を塞ぐ:
  両ワークフローで `sha` 必須・`ref` は対象ブランチ固定の選択肢とし、
  checkoutしたSHAが対象ブランチ先端と一致しない場合は明示失敗で
  ビルドしない。実機全門未了で、ビルド成功・スモーク合格を
  実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の
  1行を正とする。

- 設計確定。門0はWindowsビルド2026.1215.22（x64、337,606,347 bytes）、
  門1は2026.1215.23（x64、337,602,857 bytes）、門2は2026.1215.24
  （x64、337,602,025 bytes）、門3は2026.1215.25
  （x64、337,618,055 bytes）、門4は2026.1215.26
  （x64、337,619,381 bytes）、門5は2026.1215.27
  （x64、337,619,728 bytes）が成功したが、いずれも**実機未検証**であり、
  門合格／発見可能／実機確認済みとは書かない。門0〜5レビューは条件付き
  合格で、レビュー修正第1弾（高・中高＋裁定2点）はWindowsビルド
  2026.1215.28（x64、337,621,801 bytes）成功・実機未検証。
  レビュー修正第2弾（中項目）はWindowsビルド2026.1215.29
  （x64、337,622,076 bytes）成功・実機未検証。レビュー修正第3弾
  （低項目＋仕上げ）はWindowsビルド2026.1215.30
  （x64、337,621,289 bytes）成功・実機未検証。2026.1215.31
  （x64、337,623,536 bytes）成功・実機未検証。
  2026.1215.32（x64、337,625,361 bytes、HEAD `e0c1257f`）成功・実機未検証。
  当時のWindows最新は2026.1215.39（履歴。x64、337,640,931 bytes、HEAD `091c429f`、
  .37実機修正（入力双方向同期、In1初期未割当、設定ミキサー操作、
  レイテンシー分散、ナロー統一、メーターボタン削除、プリセット削除、
  Bus1表記統一、警告詳細と選択プルタブ競合）、.37再確認残件修正、
  .38再確認残件修正（入力同期仮ガード、語幹誤判定、列挙所有者
  一本化、文書.38反映、プリセット保存文言・設定案内文・死に経路／
  検索語の整理、固定センド警告の実状態化補完、パネル警告
  ポップオーバー協調と回帰テスト）を含む）ビルド成功・
  GitHubアップロード済み・実機未検証。Linux CI最新成功は
  427,106,599 bytes（ZIP二重化解消を実測。実機未確認）。
  .39最終チェック残件のコード修正（列挙エラー重複、世代管理、
  死に経路・検索語、固定センド常時点灯、ポップオーバー回帰
  テスト、例外時仮ガード残留、プラグイン節案内文、文書.39表記・
  中段・後段矛盾の解消）は未ビルド・実機未検証であり、
  門合格ではない。例外時も仮ガードは残留せず、非仮ガード＋
  明示表示へ落ちて標準側で同じ機器を選べば回復できる。
  監査ビルド前判定（対象HEAD `2468cebc`、母集団は.39残件に固定、
  高・中高ゼロ、修正済み1・一部7）の残件修正も未ビルド・実機
  未検証である: verifyハングは上限でinFlightを解除し仮ガードを
  降格して明示無送信＋回復案内とし、遅延解決した旧attemptは
  状態・ガード・プロファイルを汚染しない。列挙のinFlightは世代・
  ブリッジ差替によらずsettleで解除し、列挙エラー詳細の表示
  所有者はMaster I/O検出行のみで同期メッセージへ重複させない。
  Bus1入力サマリーは固定／追加入力チェーンの故障／
  プラグイン読込中を反映して無音フィーダーを外す（Bus1自身の故障／読込中は送り元表示を消さず
  Bus1の！バッジで示す）。ポップオーバーはパネル警告詳細・
  カラーパレット含め外側クリックで閉じ、回帰テストで固定する。
  旧センド送り先ピッカー・Bus入力セレクタ等の死に経路は削除し、
  文書中段の旧記述は§0.5へ揃えた。
  監査再判定残件3件の修正（削除済み機能の旧コメント・履歴見出し・
  検索語の整理、固定センド二重化警告とBus1入力サマリーへの
  プラグイン読込中無音の反映、文書中段・後段のドライ通過／
  DAW複数選択／マイクテスト旧経路記述の§0.5への整合）は
  HEAD `de9bc3be` に含まれ、未ビルド・実機未検証である。
  読込中（loading）のフィーダーは故障と同様に無音として扱い、
  サマリーと警告は実状態と一致させる。
  2026-12-16 00:00 JST実機報告（対象2026.1215.39: ボイスチャンネルへ
  声が届かない、ミキサー上のアウトプットと標準アウトプットが
  同期していない）への修正はHEAD `de9bc3be` に含まれ、
  未ビルド・実機未検証である。入力同期の受動検証（参加・再照合）は、
  ブラウザ側ラベル空（権限未付与）・列挙の一時失敗・同名曖昧でも、
  プロファイルの固定ソースとvoiceFxが既に同一機器で合意し
  （列挙がある場合はその機器が実在し）明示選択が進行中でなければ、
  同期済みの固定機器で送信を継続する。ただし明示選択の失敗ガードが
  その選択IDに残る間と、標準選択IDが前回解決済み検証から変わった
  場合はこのフォールバックを使わず、名前解決できるまで明示無送信
  とし、古い機器から黙って送らない（定期再検証で名前解決できれば
  回復する）。故障時無送信＋
  明示表示・生マイクバイパスなしは維持する。通話中に同期未解決の
  間は定期再検証し、解決すればMasterを再publishする（参加時の一時
  失敗で無送信に固定しない）。参加時はサーバー／権限ミュートを含む
  実効ミュート／PTTゲートを再報告し、前回通話の閉じたゲートが
  新しい通話を無音化しない。アウトプットは、ミキサー側に
  「再生アウトプット」選択を置き、標準出力デバイス設定と同一状態
  （単一の真実）で双方向同期する。再生アウトプットは相手の声・
  Discord受信・Monitor／マイクテスト返し・PTT SEの再生先であり、
  送信Master OUT（送信信号そのもの）とも、音声共有アウトプット
  （共有する音声の指定、ミキサー上で「音声共有アウトプット／
  音声共有未指定」と明示）とも別概念で混同しない。画面に見える
  選択と実際の再生先は一致させる。
  監査再判定残件（入力同期2件）修正（未ビルド・実機未検証）:
  再起動後の初回受動検証は、メモリ内の前回解決基準が無いため、
  プロファイル合意だけでは送信継続しない。名前解決成功時に
  標準選択ID・合意機器・ブラウザgroupを結ぶ証明
  （voiceFx.standardMicSync）をデバイス同期と同一の
  プロファイル書込みで永続化し、再起動後は現在の標準選択IDと
  合意機器が証明と一致する場合のみラベル空・列挙失敗・同名曖昧でも
  送信を継続する（.39の声が届かない修正はこの証明がある場合に維持）。
  証明が無い旧プロファイル、閉じている間に選択が変わった場合、
  証明が別機器を指す場合は名前解決できるまで明示無送信＋
  選び直し案内とし、定期再検証で名前解決できれば証明を書いて回復する。
  保存IDが列挙に無く実効表示が既定ルートになる場合もフォールバック
  せず明示無送信とする（ラベルが読めれば実効表示の機器で名前解決する）。
  既定／通信ルート選択は再起動後、列挙したルート行のgroupが証明と
  一致する場合のみ継続し、ルート付け替え・列挙不能では無送信とする。
  初回検証の開始時点で未証明状態は明示無送信として表示し、
  検証待ちを打ち切った参加処理が旧機器をpublishしない。
  新デバイス接続プロンプトでの入力切替とドメイン移行の自動
  リマップも、設定・音声メニュー・ミキサーと同じく明示選択ガードを
  書込み前に立て、書込み後に検証を通す。検証なしに旧／新機器で
  送信する経路は残さない。故障時無送信＋明示表示・
  生マイクバイパスなしは維持する。
  今回の監査重点修正（明示選択永続ガード、ゲート報告一本化、
  Master unmute失敗表面化、合意フォールバックの選択不変証明）と、
  アウトプット表示面の統一（ミキサー再生アウトプットは標準設定・
  音声メニューと同一の整形済みデバイス一覧・既定／通信の畳み込み・
  ラベル空時フォールバックで表示する）は未ビルド・実機未検証である。
  Master OUTゲートは全体ミュート・実効ミュート（サーバー／権限／
  deafen）・explicit mute・PTTを含む単一計算（StudioVoiceGate）で
  全経路から報告し、弱い報告がサーバーミュート等を上書きして
  開けない。Master publicationのunmute失敗時はMaster有効と主張
  せず明示無送信（master-unmute-failed）としてバックオフ再試行する。
  Discord履歴は直近20件のみ取得し、取得ボタン・再取得・右クリックに
  20件を明示し、MessageContent未許可時は本文が空になる理由を履歴欄に
  表示し、権限不足は不足権限名、取得失敗・時間切れはエラーと再取得
  ボタンを表示して無言で空にせず、空・失敗のキャッシュは次回表示で
  再取得する（2026-12-16実機報告③対応、未ビルド・実機未検証）。
  監査再判定残件（遅いDiscord履歴取得の破棄）修正: 履歴取得は
  チャンネルごとに直列の単一フライトとし、通常表示は実行中の取得へ
  合流し、明示取得・新着無効化・静かな定期更新（force）は実行中の
  取得を世代で破棄せず、完了直後に始まるtrailing force取得を1件だけ
  予約する（予約中の追加forceは合流し、明示取得はクリック後の
  スナップショットで必ずDiscordへ届く）。遅く返った成功結果は
  表示（表示中チャンネルの場合）とキャッシュへ必ず反映し、後続の
  trailing結果が着地した時点で上書きする（古い結果が新しい表示を
  上書きすることはない）。キャッシュ無効化は意図の時点でだけ行い、
  trailing開始時に着地済み成功を消さない。失敗はtrailing再取得が
  予約済みの初回だけその再取得へ委ねてローディングを保持し、
  繰り返しの失敗・再取得なしの失敗はエラー＋再取得を表示する。
  main側SWRキャッシュも、無効化で切り離された旧取得が実行中の間は
  世代行を保持し、遅い旧結果が新しいキャッシュを上書きしない。
  直近20件・MessageContent未許可理由・権限不足名・空／失敗
  キャッシュの次回再取得は維持する（未ビルド・実機未検証）。
  通話ミキサーパネル本体は設定モーダルより背面（モーダル層−2）に
  置き、ミキサーを開いたまま設定を開いても設定が最前面で操作でき、
  設定画面ミキサーのポップオーバーだけが設定モーダルより前面
  （popout層）で操作できる（同④対応、未ビルド・実機未検証）。
  2026-12-15 21:21 JST実機報告（RME Babyface Pro、標準・ミキサー両方で
  「Analog (1+2) (RME Babyface Pro)」表示なのに同期失敗で送信停止）を受け、
  同一機器判定を修正した（2026.1215.37に含む・実機未検証）。
  同期は世代管理し、古い非同期結果が新しい選択を巻き戻さず、
  標準側の明示変更で古いミキサーガードは解除される（.37再確認
  残件修正、2026.1215.38に含む・実機未検証）: Chromiumの
  default/communications/物理行は同一エンドポイントとして畳み（物理行優先、
  同名の別物理機器は曖昧のまま推測しない）、役割接頭辞（Default/
  Communications/既定/通信）とUSB VID:PID接尾辞を正規化で除去し、
  ミキサー選択ガードは表示名の厳密一致ではなく標準ラベルをWASAPI
  エンドポイントIDへ解決して同一判定する（プロファイル書込み前に判定し、
  別機器なら無送信＋明示表示を維持）。古い保存IDは設定画面の実効表示
  （既定ルート機器）と同じ機器で検証する。
  Windows版コンプリートとは、門0〜5実装＋レビュー修正＋ビルド成功を
  指し、実機確認は未了である。門合格は実機確認後にのみ付ける。
  門5後は長時間安定性（ソーク）と実機受け入れが残る。
  監査再判定残件の他項目修正（対象HEAD `a19bd923` に対する未コミット分、
  未ビルド・実機未検証）: 再生アウトプット選択の回帰テスト
  （標準出力との双方向同期、既定／通信畳み込み済み一覧、
  ラベル空フォールバック、音声共有アウトプットとの区別）を
  追加し、デバイス選択の純粋モデルを切り出して標準設定と
  同一整形を固定する。削除済み機能の死に経路（旧プリセット
  上限定数、未使用ミキサーCSS、旧z-index上書き）を削除し、
  保存済み`mixerPresets`／`mixerNarrow`／`mixerWideMeters`は
  保持のみで表示・配線しない。設定モーダルとミキサー
  ポップオーバーの重なりは、通話ミキサーのポップオーバーを
  モーダル層より背面（バックドロップはパネル層、メニューは
  モーダル直下）に置き、設定画面ミキサーのポップオーバー
  だけをpopout層で前面とし、同時1つ協調と外側クリック
  閉鎖を維持して回帰テストで固定する。
  監査残件修正（系統C・その他、対象HEAD `957d1729` に対する
  未コミット分、未ビルド・実機未検証）: 対象HEAD `957d1729`（履歴）で、当時のWindows最新ビルド2026.1215.39（履歴、HEAD
  `091c429f`）より後の修正はすべて未ビルドである（本文書の
  旧HEAD記載は履歴であり現行HEADではない）。再生
  アウトプットの保存IDが列挙に無い場合、保存選択を黙って
  既定へ書き換えず保持し、実効再生だけ既定ルートとして
  ミキサー・標準設定・音声メニュー共通文言「選択した出力が
  未検出のため既定で再生中（選択は保持）」を明示する。
  機器が再接続すれば保存選択が自動で再適用される。内蔵
  エディタは複数開いた際に重なりをカスケードで避け、
  前面順序は全ストリップ・両画面共通で管理してクリックで
  前面化する。VST3スキャンは有限のハードタイムアウト
  （10分）でハングを明示エラー化し、明示再スキャン時は
  60秒以上継続中の保留スキャンを終了して再実行できる
  （ブラックリスト化しない。カタログ読取は起動も終了も
  しない）。削除済み経路を現行のように書くコメント
  （Monitorセンド・汎用バス・voice/liveメーター・
  スキャンのブラックリスト候補等）は現行構成へ揃えた。
  監査残件修正（系統A・入力同期の陳腐ID証明汚染、対象HEAD
  `957d1729` に対する未コミット分、未ビルド・実機未検証）:
  陳腐な標準選択ID（列挙に無く実効表示が既定ルート）で
  実効ルートを名前解決しても、その機器を陳腐IDへ結ぶ証明
  （voiceFx.standardMicSync）は書かず消去し、陳腐IDの
  セッション内基準も立てない。証明は選択ID自体が列挙に
  在り自らのラベルで解決した場合のみ書く。既定行が無い
  列挙では任意の先頭行を実効表示として解決しない。
  陳腐ID・group矛盾で否認された既存証明は受動検証時に
  パージし基準も落とすため、後の列挙失敗・ラベル空で
  旧機器へフォールバックしない。voiceFx.inputDeviceIdと
  食い違う証明はプロファイル移行時に落とす。ラベルが
  読める間の実効ルート名前解決による送信と、故障時
  無送信＋明示表示・生マイクバイパスなしは維持する。
  監査再判定・未通過の中残件修正（対象HEAD `b0bda69f` に対する
  未コミット分、未ビルド・実機未検証）: 対象HEAD `b0bda69f`（履歴）で、当時のWindows最新ビルド2026.1215.39（履歴、HEAD
  `091c429f`）より後の修正はすべて未ビルドである。
  (1) 証明パージ失敗時tombstone: 否認された証明はパージ書込みを
  試みる前に選択ID単位のtombstoneを記録し（localStorageへ
  best-effortミラー）、パージ書込み・読取・証明置換が失敗しても
  残った証明を列挙失敗・ラベル空時のフォールバック根拠に
  使わない。解除は名前解決で新しい証明が実際に書かれた時と
  保存証明を再証明した時のみ。ミラーが効かない移行・再起動では
  列挙できる最初の検証が再否認して再記録する。
  (2) 履歴ゲート総期限: main側履歴ゲートは待機者ごとに受付から
  応答まで20秒、renderer側連続フライトは40秒の総期限を持ち、
  満了時は明示タイムアウトエラー＋再取得表示でゲートを解放し、
  無期限ローディングにしない。遅い結果はキャッシュ・表示を
  上書きしない。期限内の遅い成功は従来どおり反映する。
  (3) Discord受信／Monitor陳腐sink既定起動: 保存再生sinkが
  未検出ならDiscord受信・Monitor・マイクテスト返し・PTT SEは
  既定ルートで起動し、保存選択は保持して表示文言と実効再生を
  一致させる。機器再接続で保存機器へ自動再適用し、開始直前に
  機器が消えた場合も既定へフォールバックして鳴らす。
  (4) 内蔵エディタ面別z: 設定画面ミキサーから開いた内蔵
  エディタは設定モーダルより前面（popout層）で操作でき、
  通話ミキサーから開いたエディタは設定モーダルより背面に
  回り設定を最前面で操作できる。前面順序・カスケード・
  クリック前面化は維持する。
  監査再判定・未通過の残件修正（対象HEAD `c53fba5a` に対する
  未コミット分、未ビルド・実機未検証）: 対象HEAD `c53fba5a`（履歴）で、当時のWindows最新ビルド2026.1215.39（履歴、HEAD
  `091c429f`）より後の修正はすべて未ビルドである。
  判断優先順位は2026-12-16 01:15 JSTに機能 ＞ 安定性 ＞
  ポータブル性 ＞ 軽量・低CPU/メモリへ変更し、§1と低スペック節の
  旧順序表記は除去した。確定条件（故障時無送信＋明示表示、
  見えているチェーン＝実際の信号の流れ、削除決定の再提案禁止、
  実機未確認を解消扱いしない）は変更なし。
  (1) 証明tombstone復活経路: 否認・未確定の証明チェック
  （pending）を選択ID単位で記録し、プロファイル読取・書込み・
  purge失敗、合意不一致、検証キャッシュ、ミラーcap／書込み失敗、
  ミキサー同期成功のいずれでも否認証明が復活して旧機器へ
  フォールバックしない。解除は名前解決で新しい証明が実際に
  書かれた時と保存証明を正当に再証明した時のみ。
  (2) 列挙失敗時の陳腐sink: 空・失敗列挙は未検出として扱い、
  保存再生選択は保持したまま実効再生は既定ルートとし、共通文言
  「選択した出力が未検出のため既定で再生中（選択は保持）」と
  実効再生を一致させる。列挙に機器が戻れば自動再適用する。
  (3) 履歴ゲートrenderer期限はタイマー遅延時も壁時計で執行し、
  期限満了後の合流・loading残留・遅延結果反映をしない。
  (4) 内蔵エディタrankは面別に算出し、帯域（設定面・通話面）を
  越えず、閉鎖・再オープン・複数同時追加でも前面順序が崩れない。
  (5) VST3スキャンのハードタイムアウト・明示再スキャンは
  プロセスツリーを終了して保留を明示エラーで確定し、同一
  モジュールの二重スキャンと遅延結果のキャッシュ汚染をしない。
  ブラックリスト化しない。カタログ読取は起動も終了もしない。
  (6) 新デバイスプロンプト経由の入力切替は実コンポーネント経路の
  テストでガード→書込み→検証順序を固定し、検証例外時も即時に
  明示無送信＋選び直し案内へ降格する。
  監査残件修正（スキル文書ドライ通過矛盾、対象HEAD `8a7a2af5`、
  未ビルド・実機未検証）: 対象HEAD `8a7a2af5`（履歴）で、当時のWindows
  最新ビルド2026.1215.39（履歴、HEAD `091c429f`）より後の修正はすべて
  未ビルドである（本文書の旧HEAD記載は履歴であり現行HEADではない）。
  スキル文書でプラグイン故障・読込中・未認可時にドライ通過を現行設計
  として述べる記述は§0.5へ揃えた: 故障スロットのあるトラックだけ
  無音＋！バッジと理由、ドライ通過しない、手動バイパスは可。

  監査残件修正（履歴明示取得保証、未ビルド・実機未検証）:
  Discord履歴の明示取得（履歴ボタン／再取得／右クリック）は
  静かな定期更新・新着無効化のforceと区別してrenderer→IPC→
  mainゲートまで配線し、失敗バックオフを回避して保留中の
  バックオフ開始を即時起こし、総期限はハング取得の放棄＋
  自身の待機枠まで保証して、バックオフ・総期限・
  single-flight・trailing合流・pollのいずれでも未発行のまま
  捨てられない。必ずクリック後のスナップショットで発行され
  結果が表示されるか、明示エラー＋再取得表示になる。
  合流した静かな取得は明示へ格上げされ格下げされない。
  直近20件固定・MessageContent未許可理由・権限不足名・
  無言で空にしない表示は維持する。

- 門0の標準マイク送信は標準土台の復旧であり、**最終形の故障時バイパスではない**。
  門1で固定トラック→Masterへ差し替える継ぎ目は、送信モード判定
  （`StudioSendPolicy` の `VOICE_SEND_GATE`）と、それを受ける
  `StudioBridgeLifecycle`／メディア実行アダプタの1系統に限定する。
- 現在のコードとプロファイルには旧構造（多数トラック／Bus、旧Master
  インサート等）が保存値として残るが、表示も配線もしない。旧内蔵名称・μsは
  門3でi名称・msへ移行した。門5でも実行時プロファイル射影と表示側の
  最小構成選択で、固定1本・
  追加入力1本・ステレオBus1本・Masterメーターだけへ隔離し、使えないUIを
  表示しない。保存済み割当は削除しない。
  旧構造が残っていることを、最終形が実装済みである根拠にしない。
- 停止時点の未コミット変更は隔離済みであり、再設計の土台に使わない。
- Linux（2026-12-15、Windowsコンプリート後）: `portable-linux`と
  `portable-phase1`の差分はSPEC.mdとLinux固有3ファイル
  （`capture_linux.rs`、`vst3_linux.rs`、`portable-linux.yml`）だけだったが、
  共通変更のper-file同期で配線側（main/capture/vst3）が上書きされ、
  Linux固有ファイルは未配線の孤児になっていた。今回、固定1・追加入力1・
  ステレオBus1・Masterメーターのみの最小構成のまま配線し直した。
  キャプチャはPipeWire（Pulse互換層）／PulseAudio、出力はmonitor
  ループバック、アプリ出力はpw-record＋自ツリー除外、VST3は.so
  ホスト＋X11エディタ（IRunLoop未実装。エディタ位置・常時最前面は
  当初Linuxでは未適用だったが、後述の修正（.34以降）でEWMH
  `_NET_WM_STATE_ABOVE`＋位置保存・復元を実装した。実WMでの適用は
  未検証）。libpulseは同梱せず実行時dlopenとし、無い環境では
  エンジンが起動した上で明示エラーを出す（黙って落ちない）。
  Waylandではドラッグ範囲指定を表示しない（ポータルが選択を所有し
  クロップ対象が無いため）。エンジンテスト102件合格・release
  ビルド・list-audio・ready/pongはこのLinux環境で確認済み。
  実デスクトップ音声・実VST3/JUCEエディタ・Wayland共有・CI成果物の
  実機確認は未了で、Windowsの結果をLinux対応済みと書かない。
  Linux CI初回は、検証がproductFilename（Fluxer）を実行ファイル名として
  探し小文字fluxerと不一致で失敗したため、検証側をfluxerへ合わせた
  （package-portable.mjsと一致）。Linux CI最新成功は427,106,599 bytes
  （旧861,488,394 bytesは置換済み）。CI成功は実機確認ではない。
  Linux残件の現状（コード修正は.34以降に含む・実機未検証。CI・実機で
  確認するまで解消・門合格と書かない）:
  (a) Linux CIは対象SHA固定を実装した（`workflow_dispatch`の`sha`
  40桁指定が`ref`より優先、checkout後HEAD一致を検証し、不一致は失敗。
  成果物名とZIP内`BUILD-METADATA.json`に解決済みHEADを記録し、
  パッケージ後にも照合する）。ただし既存の861,558,526 bytes成果物は
  固定前のもので対応SHA不明のまま。(b) ZIP二重化は.33でupload対象を
  ZIP＋SHAのみへ修正済み。(c) stock Electron同梱を開示する（自前
  ビルドではない）。開示はZIP内`BUILD-METADATA.json`と同梱
  `LINUX-STARTUP.md`にも入れ、欠落時はCIが失敗する。stock置換は
  未実装。(d) プラグインエディタ常時最前面・位置保存はX11/EWMHで
  実装した（初期状態`_NET_WM_STATE_ABOVE`、開いたままの切替は
  client message、閉じる時に位置を保存し次回クランプして復元。
  設定変更は開いているエディタへ即時送信する。Windowsも同じ）。
  ただしXvfb（WMなし）で確認できたのはEWMH要求側のみで、実WM
  （KWin/Mutter等）・XWaylandでの適用、装飾分だけ位置がずれる
  可能性、EWMH非対応WMでは最前面が無視される点は未検証・残件。
  (e) 起動サンドボックス: 同梱`fluxer-launcher.sh`はサンドボックス
  有効で起動し`--no-sandbox`を既定にしない。user namespace制限時は
  警告と案内のみ出す。AppArmorプロファイル雛形と起動案内
  `LINUX-STARTUP.md`を同梱する。CIにxvfbヘッドレス起動スモークを
  入れた（サンドボックス有効で25秒生存または正常終了で合格。
  サンドボックスのみ失敗は明示警告＋診断用`--no-sandbox`試行で
  切り分け、両方失敗時のみCI失敗）。スモーク合格は実機保証ではない。
  Ubuntu 24.04実機でのサンドボックス有効起動・AppArmor雛形の実効性は
  未検証。(f) glibc検査を配布ZIPへ適用した（ZIP内`fluxer`・
  `chrome-sandbox`・`studio-engine`・`*.so*`・`*.node`の
  `.gnu.version_r`を直接読み、最大`GLIBC_2.39`超過またはELF無しは
  失敗しZIPを残さない。単体確認は
  `scripts/check-portable-glibc.mjs`）。最低環境はUbuntu 24.04相当
  （glibc 2.39）で、下位環境での起動は検証済みと書かない。
  セクションヘッダの無いELF（sstrip等）は文字列走査へフォールバック
  する。(g) 別ペア実送信を実装した: ソースと同レイアウトで全
  チャンネル取得し選択ペアだけをローカル抽出する（サーバー側
  リミックスは恒等、他ペアを混ぜない）。レイアウトを検証できない
  場合（pactl不在・ソース不在・未知／重複位置・長不一致・範囲外・
  32ch超）は明示エラー＋無送信＋再試行とし、別ペアを黙って録らない。
  例外は他ペアが存在しない場合のみ（モノラル、2chでマップ無し、
  pactl不在時の既定デバイスのペア1-2）。monitorループバックは
  設計上ステレオダウンミックスのまま。実サーバーの恒等リミックスと
  実IFの別ペア音声は未検証。設定UIのペア開始は最大62まで表示
  できるがLinuxは32chまでで、超過は明示エラー＋無送信になる
  （表示制限はプラットフォーム情報が要るため判断残件）。
  レイアウト解決はキャプチャ試行ごとに`pactl`を実行し（最大3秒
  タイムアウト）、pactlが固まる環境では開始・停止がその分遅れ得る。
  (h) ドリフト補正をPulse／pw-record両経路へ適用した（Windowsと
  同じ`DriftController`、目標240フレーム＝5ms）。reader上限は
  ソース別2・全体12へ変更し、上限時は明示エラー＋再試行、空けば
  自動回復する。停止後に旧断片が再利用リングへ入る競合と
  pw-record子プロセス／スレッドのリークも修正した。いずれも
  VM合成・単体テストの範囲で、実PipeWire/Pulse音声は未検証。
  効率実測（2026-12-15、このLinux環境・エンジン単体、実デスクトップ
  ではない）: 起動からready中央値1.30ms、list-audio中央値1.38ms
  （pactl不在を正直に報告）、待機10秒CPU 0.000%・RSS 3,372KiB不変。
  合成ソーク120秒（固定／追加入力／Bus各チェーンに内蔵4種＝計12、
  メーター60fps、Discord送信、キャプチャはPulseサーバー不在で無音）で
  CPUは1コアの4.80%から2.45%へ、RSSは7,328KiBで横ばい（増加なし）、
  PCMフレーム欠落なし、クラッシュなし。改善は、確定した恒等EQの
  素通し、無音ブロックの状態解析進行、ゲート／コンプの線形しきい値
  比較、メーターピークの再計算削減による。音の結果を変えない意図の
  変更だが、合成ソークの範囲の話であり実信号・実機で音が不変とは
  保証しない（言い過ぎを避ける）。
  未測定: 実デスクトップでの起動時間、待機・通話中CPU／メモリ、
  実信号での処理負荷、実VST3負荷、画面共有エンコード負荷、低スペック
  実機での値。これらを測ったとは書かない。
- Linux配布・起動系統の残件修正（対象HEAD `7bc707de` に対する未コミット分、
  Windows 2026.1216.40成功後、未ビルド・実機未検証）: Linux固有として、
  ZIP生成でシンボリックリンクをリンクのまま格納し（`zip -y`＋
  `verbatimSymlinks`）、レガシー`fluxer_desktop -> fluxer`の実体二重化と
  ビルド機絶対パスへの書換えを止める。glibc検査は拡張子なしヘルパー
  （`chrome_crashpad_handler`等）も対象にし、ZIP内`fluxer`・
  `studio-engine`・`chrome-sandbox`・ランチャーの実行権限、
  `chrome-sandbox`同梱、`LINUX-STARTUP.md`のstock Electron／glibc 2.39
  開示、AppArmor雛形の`userns`許可、メタデータのglibc上限・最低環境を
  パッケージ時に証明する（欠落・削除は失敗）。ランチャーはシンボリック
  リンク／PATH経由でも実体横の`fluxer`を起動し、setuidビットだけでは
  なく所有者がrootでない`chrome-sandbox`と欠落を警告する（サンドボックス
  有効が既定、`--no-sandbox`は診断のみ、という原則は不変）。Linux CIは
  `pnpm install --frozen-lockfile`で対象SHAの再現性を守り、ZIPの
  SHA-256照合と、試行ごとに分離したヘッドレス起動スモークを行う。
  Windows流用可能として、`BUILD-METADATA.json`（対象SHA・Electron種別
  開示）の検証を全OSのポータブルZIPへ広げ、ZIP重複エントリ・パッケージ
  外へ逃げるシンボリックリンク・ZIP64を明示失敗にする。文書・手順として
  `LINUX-STARTUP.md`から`PORTABLE.md`の音声要件・既知制限へ案内し、
  AppArmorプロファイルのパスに空白がある場合の引用を両文書と雛形に
  明記した。いずれもVM合成パッケージ・単体テストの範囲であり、実機
  サンドボックス起動・AppArmor実効性・CI成功・実デスクトップ確認では
  ない。GLIBCXX等のglibc以外の版要件は未検査のままである。
- Linux UI・プラットフォーム系統の残件修正（対象HEAD `7bc707de` に対する
  未コミット分、Windows 2026.1216.40成功後、未ビルド・実機未検証）:
  Linux固有として、画面共有は実効セッションで判定する（Waylandデスクトップ
  でも`--ozone-platform=x11`（flags設定含む）ならXWaylandクライアントとして
  通常ピッカー＋範囲指定を使い、ポータルへ委譲して先頭ソースを無言共有
  しない。検証不能な相対`WAYLAND_DISPLAY`はWaylandと判定しXWaylandの
  `DISPLAY`へ誤判定しない）。ポータル解決は85秒期限（rendererの90秒期限の
  内側）を持ち、期限後の遅延成功は破棄して共有せず、空・エラー・時間切れを
  区別して明示する。画面／ウィンドウのポータル希望は次の要求だけに15秒
  有効で、開始がポータル到達前に失敗しても次の共有へ漏れない。範囲指定は
  ピッカーに加え設定の画面共有節と設定検索でもWaylandでは表示せず
  （保存済み範囲は保持）、設定のVST3追加フォルダ例はOS別パスにする。
  VST3は素の`.so`モジュールもスキャンで発見し、バンドル内`.so`の更新で
  スキャンキャッシュが失効する。エディタはX11/EWMH最前面・位置保存を維持し、
  閉じる時に`_NET_FRAME_EXTENTS`分を差し引いて装飾分の再オープンずれを
  止め、Waylandのみ（XWaylandなし）・DISPLAY空白・X11非対応エディタは
  日本語で明示エラーにして音声処理は止めない。PTT既定キーはWindowsのみ
  右CtrlでLinuxは未割当のまま（Waylandポータルは修飾キー単独を扱えず、
  割当済みに見せて無言失敗させない。設定で未割当と表示し、右Ctrlを
  割り当てればevdev/X11経路で使える）。Windows流用可能として、ポータブル
  判定が不明（取得失敗）の間は自動起動トグル・検索・既定有効化を一切
  行わず、ポータブルでは自動起動の無効化・Flatpak修復でもホスト登録
  （通常版の`.desktop`／Runキー）を触らない。文書・手順として本段落を
  両文書へ同一文で置く。いずれもVM単体テスト（セッション判定・ポータル
  期限／希望失効・.soスキャン、Xvfb下EWMH最前面・位置・frame extents
  読み取り）の範囲であり、実Waylandコンポジタ／ポータル共有、実WM
  （KWin/Mutter等）での最前面・位置適用、実VST3 .soエディタ、実機
  設定表示の確認ではない。
- Linux監査残件修正（音声キャプチャ系統、対象HEAD `201d5e51` に対する
  未コミット修正、未ビルド・実機未検証）: (1) 追加入力停滞期限:
  追加入力が入力デバイス（エンドポイント）選択の間、固定入力と
  同じフレーム到達証明（開始猶予2.5秒、フレーム途絶1.5秒）で
  期限内に名前付き故障（kind `capture-stalled`、フレーム数・
  最終フレーム経過付き）としてそのストリップだけ無音＋！バッジ・
  理由表示にし、固定・Bus1・Master OUT・通話は継続する
  （Master無送信にはしない）。無音サンプルが届く間は故障に
  せず、フレーム再開で回復し、ミュート／OFF／抑制／割当変更で
  表示が消える場合は回復と主張せず解除として区別する。表示は
  既存の追加入力警告条件（選択・ルーティング有り、ミュート／
  OFF／抑制でない）に従い、集約無音警告は停滞表示を上書き
  しない。出力ループバック（Linuxモニター）／アプリ出力
  （pw-record）は無音時にフレームが来ないのが空だが有効な
  状態のため停滞故障にせず、キャプチャ自体のエラー／再試行と
  送信中の無音警告で名前付ける。1Hz診断にも追加入力の
  フレーム数・経過・停滞ラッチを出す。(2) ペア例外範囲:
  Linuxチャンネルペア抽出の例外を絞り直した。モノラルと
  2ch（マップ無し・未知・重複含む、他ペアが存在しない）は
  ペア1-2の通常ステレオ要求を維持して無送信にせず、既知の
  2chマップは正確抽出する。検証不能時の通常ステレオ例外は
  既定デバイスのペア1-2だけとし、名前付きデバイスは
  pactl不在・失敗・未列挙でも明示エラー＋再試行とする
  （多チャンネルIFの全ペアを黙ってダウンミックスしない）。
  サンプル仕様欠落を2chと推測せず、マップ単独で検証できる
  場合は抽出し、仕様とマップの不一致・両方不明は明示
  エラーとする。上記Linux残件(g)の例外・表示上限の記述は
  本段落で置換する。設定UIのペア開始上限はLinuxでは30
  （32ch上限）、Windowsでは62とし、音声共有のペア候補も
  同じ上限で制限する。Linux上限を超える保存値は保持した
  まま設定に明示し、キャプチャは上限を名指しした明示
  エラーで無音とする（別ペア代替なし）。いずれも単体テスト
  の範囲であり、実PipeWire/Pulse・実IF別ペア・実機表示の
  確認ではない。
- 画像／絵文字キャッシュは単独クリアを.33に含めビルド成功・実機未検証。
  上限値は未決定で未実装（アプリ所有キャッシュが無くChromium任せ。
  上限実装済みと書かない。UIはクリア専用表示で上限値を主張しない。
  決定待ち: 上限値／対象範囲／追い出し方式／ポータブル容量予算との
  関係／使用量表示の要否。数値は勝手に決めない）。

- .32再確認残件のWindows優先修正は2026.1215.33
  （HEAD `038d0923`）に含まれビルド成功・GitHubアップロード済み・
  実機未検証: サーバーdeafen時も
  Discord受信／Monitor／マイクテスト返しを無音化。プラグイン読込中は
  スロット面に「読込中…」バッジ（故障！と区別、読込中はそのトラック無音）。
  フィードバック実効上限-12dBは、外部VST3内部ゲインもチェーン出力の
  ピーク実測ガードで制限する（ピーク基準。広帯域RMSのみの増幅は
  ピーク天井＋クレスト低減分までが保証範囲）。自己キャプチャ表示へ
  内蔵インサートゲインを反映。Monitorとマイクテスト返しの二重再生を一本化。
  画像／絵文字キャッシュは単独クリアを実装（再ダウンロード可能な
  HTTPキャッシュのみ。ログイン・設定は保持）。上限値は未決定で未実装。
  Linux成果物のZIP二重化はupload対象をZIP＋SHAのみへ修正（Windowsは
  二重化なし）。設定説明文の意味欠落3点（範囲指定手順、Busインサート、
  フリーズ・バイパス保持）を簡潔に復元。getStateハング合流・警告、
  複数main保存残留、旧wasapi表示判定、警告常時残留を修正。
  Linux固有残件はその後再開し、上記Linux残件(a)〜(h)のとおり
  コード修正済み（.34以降）・実機未検証。
- .33再確認レビュー残件（警告常時表示、外部VST3増幅ガードのRMS限界と
  Bus合算後測定、getStateのteardown/WM_CLOSE迂回、旧wasapi移行、
  Monitor重複、Discord新着遅れ最大約10秒）はコード修正済み（.34以降）・
  実機未検証であり、門合格ではない。警告！バッジは正常時（通常
  アイドル・未選択入力・情報メモ）には出ず、異常時のみ実際の発生
  ストリップに理由付きで出る。増幅ガードはピークとRMSの両方を
  上限化し、Busは寄与別（ループ成分／その他）に合算前測定する。
  ただし自己キャプチャ経由Bus＋外部プラグイン構成では固定センドの
  外部増幅も内蔵上限に抑えられ、ピーク/RMS両上限未満の周波数選択的
  増幅は個別に保証しない（上限到達後は静的-12dB帰還で減衰。
  割当・保存ゲインは不変）。getStateの永続化キャプチャはteardown/
  WM_CLOSE含めゲート経由に統一したが、コントローラUI同期用の
  getStateは未ゲート（同一UIスレッド直列実行のため見送り。ハング時の
  ウォッチドッグ帰属は不正確になり得る）。画像キャッシュ上限値は
  未決定・未実装のままで、UIはクリア専用表示と一致している。
  旧グループ無しwasapi-loopbackは名前ヒントで正規化され（TS／
  エンジン同一規則）、Monitor重複とDiscord新着遅れ（Gatewayイベントで
  開いているチャンネルを即時更新、10秒ポーリングはフォールバック）は
  修正済み。いずれも実機確認後にのみ解消・門合格とする。
- VM実地試験の発見（2026-12-15、Ubuntu 24.04.5／glibc 2.39、
  pactl・pw-record不在のVM。疑似確認であり実機確認ではない）:
  現行ソースのエンジンは起動・list-audio（pactl不在を明示）・合成
  serve（最小構成レベル・キャプチャ明示エラー・正常終了）を確認。
  古い`dist-bin/studio-engine`（12-14生成）が残っており旧構成の
  イベントを出したため、staleなdist-binをHEADの証拠にしないこと
  （文書・手順）。パッケージングはエンジンの鮮度を再ビルド／検証
  する前提で扱う。エンジンREADMEの旧記述（Linux stub・旧バス・
  ドライ通過）は現行へ更新した。

- 監査残件修正（系統B・Discord履歴、対象HEAD `957d1729` に対する
  未コミット分、未ビルド・実機未検証）: main側履歴RESTは
  チャンネルごとに直列化し（通常は実行中へ合流、forceは
  合流するtrailing1件だけ予約）、無効化・poll・新着・明示取得が
  並行RESTを積まない。待機上限15秒でエラー＋再取得を表示しても
  実行中RESTの枠は保持し、45秒で放棄してゾンビとして数え
  （全体上限4件、到達時は新規RESTを発行せず混雑エラー＋再取得）、
  遅延結果は破棄する。discord.jsのmessages.fetchに
  AbortSignalが無いため発行済みREST自体は止められず、上限と
  破棄で有界化する。一時的失敗（レート制限・ネットワーク・
  時間切れ）は次回実開始を5秒→30秒上限で指数バックオフし、
  未ログイン・権限不足等の決定的失敗は遅らせない。切断・
  無効化・トークン差替時は予約を発行せず取り消しエラーとし、
  実行中はゾンビ化して遅延結果を捨て、セッションが変わった
  取得は次のREST段へ進まない。renderer側pollは固定10秒間隔を
  やめ、失敗で10秒→20秒→40秒→80秒→120秒上限へバックオフし
  （成功で復帰）、新着refreshもバックオフと最小間隔1秒を守る。
  明示取得はどちらも迂回する。履歴single-flightは20秒で
  放棄でき（明示放棄も可）、待機者へエラー＋再取得を表示して
  trailing／次回取得を解放し、放棄済み取得の遅延結果は
  表示・キャッシュへ反映しない。直近20件・失敗はエラー＋
  再取得・無言で空にしない原則は維持する。

- 監査残件修正（Discord送信の画面依存停止・固定入力故障、未ビルド・
  実機未検証）: Discord送信のMaster OUT部分の無送信条件（入力同期
  未解決・明示選択ガード・固定入力キャプチャ故障）はDiscordモード
  画面のmount/unmountに依存せず常時効く。同期状態の所有者が遷移
  ごとにエンジンへ報告し、固定キャプチャ故障はmainが合成して、
  エンジンのMasterゲートが即時遮断する（旧機器からのランプ漏れ
  なし）。画面を閉じても旧機器から送らず、解決・回復で同じ送信の
  Master部分が自動再開する。固定チェーン故障／プラグイン読込中は
  従来どおりそのトラックだけ無音で他トラックと通話は継続し、
  Discord tapにも同じ無音が効く。指定出力の直接音声共有はMasterを
  通らない別経路として遮断対象に含めず、画面共有直接音声は
  Discordへ加えない（§0.5の分離を維持）。

- 全機能自己確認・監査残件修正（対象HEAD `a5b24cba` に対する未コミット分、
  未ビルド・実機未検証）: 対象HEAD `a5b24cba`（履歴）で、当時のWindows最新
  ビルド2026.1215.39（履歴、HEAD `091c429f`）より後の修正はすべて未ビルド
  である（本文書の旧HEAD記載は履歴であり現行HEADではない）。
  機能＞安定性＞ポータブル性＞軽量・低CPU/メモリで、要件書・仕様書・
  設定UI・画面上の全操作・ショートカット・保存済み設定を母集団に
  音声とDiscordチャット履歴を重点確認し、使えない・届かない・残存を
  修正した。音声は、固定入力キャプチャがデバイス変更等で作り直されて
  成功したら回復を照合して旧エラーの無送信を解除し、Masterは
  publication unmute成功後にのみ送信中と主張し（再起動中は主張を降ろす）、
  unmute失敗は並行照合で多重計上せず上限15秒バックオフで再試行を
  継続して回復可能とし、group観測不能な名前解決で既存group付き証明を
  格下げ上書きしない（null証明は弱い証明で、既定／通信ルートの
  再起動フォールバックは証明しない）。フリーズは固定・追加入力・Bus1の
  トラック名右クリックで操作でき操作方法を表示し、メーター表示は
  計測点の実態と一致させ、手動テスト用Activity死に経路は削除した。
  Discordは、Bot自身のメッセージ削除をManageMessages無しでも表示・
  実行でき、手入力ユーザーID DMと開いたDMの下書き・送信入口を統一し、
  DM直近20件履歴を表示して読めた後に未読を消し、ログイン完了・
  サーバー追加／削除で一覧が追随し未ログイン・トークン削除で旧表示を
  消し、操作パネルは表示中チャンネル（ボイス内蔵チャット・DM含む）を
  対象とし、概要の未取得を「なし」と表示せず、フォーラム／メディアは
  通常投稿・履歴不可を明示し、全体ミュート等でMasterゲートが閉じたら
  Discord面へ理由を表示し、ログインは有界時間で失敗理由を表示する。
  共有・通話は、音声共有候補をアプリ出力・IF／TotalMixループバック
  入力ペア・出力デバイスとし、出力デバイスは分離証明できる場合のみ
  共有して証明不能なら理由表示のうえ開始せず（旧「候補のみ」記述は置換済み）、DM切断は鳴動停止HTTPに塞がれず、
  セルフdeafenで画面共有音声も止め、参加・カメラ・共有停止失敗を
  UIに明示し、音声共有のみ共有中はON表示で停止できる。
  ショートカットは保存済み優先PTT（通常PTTとして動作）を発見・
  個別解除でき、全解除は非表示・レガシー含め本当に全解除し、競合
  検出はdisable marker含む全カスタムで判定する。設定は、画像／絵文字
  キャッシュ単独クリアが検索着地先で到達でき、ポータブルで効かない
  自動起動を表示せず、開発者設定深リンクが着地し、プラグイン警告
  段数は固定／追加入力／Bus1の外部VST3のみを数え、設定検索は
  可視性変化に追随する。いずれも実機・実Discord確認後にのみ解消・
  門合格とし、ビルド成功を解消扱いしない。

- 監査全機能判定・未通過の修正（対象HEAD `c735eaf3` に対する未コミット分、
  未ビルド・実機未検証）: Discord中央パネルは既定格納のまま、
  結果が中央にある明示操作はすべて中央を開く（チャンネル／
  スレッド／ボイス／DM行クリック、右クリックの開く・履歴更新・
  DM・ボイス参加、通知ジャンプ、明示履歴取得、常設の
  「操作を開く／格納」）。履歴は取得・保存・描画を分けて証明し、
  UIはクリック意図でなく着地した取得証明（件数・最新ID・時刻、
  キャッシュ保存と同時）で状態表示する。格納中もヘッダー下に
  取得中／取得済み（未描画）／空（有効）／失敗理由＋再取得を
  区別して表示し、取得できても見えない経路を残さない。
  権限不足表示は全表面で「Botに権限「…」がありません。
  Discord側でBotのロール／チャンネルの権限上書きに権限を
  足してください。」へ統一し（能力行列・右クリック無効理由・
  履歴・ボイス・各アクション）、右クリック無効項目は理由を
  項目内とaria-labelに表示する。HEAD表記は§0.5「現在の状態」
  冒頭の1行を正とし、他は履歴・対象HEADとして読む。
  実機・実Discord確認後にのみ解消・門合格とし、ビルド成功を
  解消扱いしない。

- 監査全機能再判定・未通過の修正（対象HEAD `5635a7d2` に対する
  未コミット分、未ビルド・実機未検証。高9・中高4）:
  Discord履歴は取得・保存・描画を分けて証明し、SWRキャッシュ回答は
  元の取得時刻とキャッシュ／stale区別で表示して新規取得と主張しない
  （時刻不明は不明と表示）。描画済みは中央展開後にDOMの件数・最新
  メッセージIDが取得証明と一致した場合のみ主張し、開いただけ・不一致は
  区別して再取得を表示し、未読バッジは描画証明一致時にのみ消す。
  ログイン・切断・トークン変更・サーバー切替は履歴世代を進めて飛行中
  取得を放棄し、旧セッション／旧サーバーの遅延結果・証明・キャッシュを
  新側へ混入させない。右クリック無効項目は全表面で理由を項目内と
  aria-labelに表示し（理由なし無効・全無効で開かないメニューを残さず）、
  キーボードでも理由へ到達できる。Discord 429はretry_afterを尊重し、
  明示取得も回避せず上限45秒までキューして発行するか、上限超は残り待ちを
  明示して未取得エラー＋再取得とし、無言失敗・無限リトライ・
  ゾンビ化をしない。直近20件・権限不足名・MessageContent未許可理由・
  明示取得保証・single-flight／ゲート／バックオフは維持する。
  VC参加は全経路で接続証明（LiveKit RoomEvent.Connected）到達か、
  名前付き失敗状態＋日本語理由表示＋再参加導線のどちらかで必ず終わり、
  無言return・無期限の接続中表示・証明前の接続中主張はしない。各ホップに
  期限を持つ（ランタイム読込15秒、teardown待ち10秒、ボイスサーバー応答
  5秒、E2EE初期化10秒、room connect15秒、roomReady後の接続証明10秒）。
  範囲指定共有はオーバーレイ読込10秒・範囲選択5分・設定保存／フラグ復旧
  各15秒の期限を持ち、満了・失敗時は理由を表示して何も共有せず、
  キャンセルでは何も共有しない。画面共有の開始・停止・切替・設定反映は
  単一mutation所有者を通し世代トークンと操作時点からの期限（表示開始／
  切替90秒、デバイス30秒、停止15秒、設定30秒）を持ち、置換された保留は
  成功扱いにせず、期限切れ開始の遅延成功は最新意図が停止ならロールバック
  停止して失敗表示後に共有を残さない。インサートフリーズ／解除は表示中
  スロット（固定・In1・Bus1）の項目だけを対象とし非表示スロットの保存項目を
  破棄せず、凍結中の挿入・複製・コピー・トグルは意図を記録／編集して
  実スロットは無効のまま、置換は意図移転・削除は自項目のみ、保存・再起動を
  跨いでも解除でき、項目なしスナップショットは凍結なしへ正規化する。
  Fluxer Master送信の主張はpublication／unmute成功ではなくLiveKit sender
  実在・publication unmuted・sender track live・outbound-rtp bytes／packets
  増加の証明に基づき、0バイト・停滞は明示無送信
  （master-sender-unproven／stalled）＋バックオフ再試行とし再起動時も同一
  証明を通す。Discord Mix送信の「中」主張はDAVE遷移後にOpusパケットが
  実際に送出され（packetsPlayed増加＋最終送出時刻）Master PCMが入った証明に
  基づき、送出前は「証明待ち」、期限内未証明・送出停滞は明示失敗＋無送信と
  する。ミュート／PTT／masterSendBlockedゲート変更はrenderer→main→
  ネイティブエンジンのack（適用値エコー）で確定し、ackなしを適用済みと
  主張せず、期限・失敗時は再試行のうえフェイルクローズ（Master非活性化＋
  明示無送信、Discord送信停止／開始拒否、直接音声共有は別経路で不停止）と
  する。故障時無送信＋明示表示・生マイクバイパスなし、プラグイン故障は
  当該トラックのみ無音、Discord／Fluxer egress独立は維持する。
  実機・実Discord確認後にのみ解消・門合格とし、ビルド成功を解消扱いしない。

- 監査全機能再判定・未通過の修正（対象HEAD `7862ac47` に対する
  未コミット分、未ビルド・実機未検証。高3・中高9）:
  固定入力キャプチャはフレーム停滞（無音ではなくフレーム自体が
  来ない）を期限内に明示故障＋無送信とし、回復を検知して再開する。
  直接音声共有（bus2）はMaster証明と混同せず、publish／sender
  bytes増加等の到達証明を持ち、未証明・停滞は明示失敗とする。
  画面共有直接音声有効時の音声共有直接出力・同一出力追加入力の
  抑止は実信号で証明し、抑止中表示と実信号を一致させ、解除で復帰する。
  Monitor／マイクテスト返し（Master OUTそのもの）の再生停滞は
  検知して明示し、無言で止まらない。Discordメッセージ編集は
  Bot自身のメッセージのみ入口・実行・結果反映・失敗表示を持ち、
  他者は理由付きで不可とする。Discord受信は復号量と再生sink到達量を
  分けて証明し、停滞・sink失敗を明示してdeafen無音と区別する。
  未読／通知バッジは描画証明一致時に取得スナップショット以前の分だけ
  消去し、格納中・描画前の抑制や古い証明による復活をしない。
  履歴証明は世代厳密一致・鮮度再判定・直近20件ID列一致で主張し、
  明示取得は期限内に結果表示か明示エラー＋再取得で必ず終わる
  （429合算キュー・タイマー遅延時の壁時計執行を含む）。
  hiddenチャンネルは権限判定不能時にfail-closedで隠し理由を表示する。
  Discord送信／編集は期限・世代・単一フライトを持ち、期限切れは
  届いた可能性を明示して二重送信を防ぐ。HEAD表記は§0.5
  「現在の状態」冒頭の1行を正とする。故障時無送信＋明示表示・
  生マイクバイパスなし、直近20件・権限不足名・MessageContent
  未許可理由は維持する。実機・実Discord確認後にのみ解消・門合格とし、
  ビルド成功を解消扱いしない。


- 監査全機能再判定・未通過の修正（対象HEAD `4ffca39b` に対する
  未コミット分、未ビルド・実機未検証。高0・中高2）:
  Discord送信証明は汚染を排除する: 無音プライムのOpusパケットは
  基準後に送出されても証明に数えず、PCMは送信ストリームへ実際に
  渡せた分だけ数え、DAVE遷移の発見・再遷移・パケットカウンタの
  後退では旧証明を破棄して再基準化し、証明待ちへ戻す。
  Discord受信証明も汚染を排除する: rendererのsinkフレーム数は
  累積カウンタのため、参加・退出後の最初の報告は基準値としてのみ
  扱い、前回参加のフレームでは今の受信を証明しない。基準を超えた
  増加だけがsink到達証明になる。Discordボイス参加は全段階合計
  45秒の総期限を持ち、各段階は残り予算だけを使い、満了は日本語の
  明示失敗＋再参加導線で終わる。接続中は参加ボタンが取り消しに
  なり、取り消しで旧参加が復活しない。送信・受信の表示は
  「送信中（Opus送出確認済み）」「受信中」と証明状態を明示し、
  意図だけで「中」と主張しない。HEAD表記は§0.5「現在の状態」
  冒頭の1行を正とする。故障時無送信＋明示表示・生マイク
  バイパスなしは維持する。実機・実Discord確認後にのみ解消・
  門合格とし、ビルド成功を解消扱いしない。


- 監査全機能再判定・未通過の修正（対象HEAD `d67e5aa7` に対する
  未コミット分、未ビルド・実機未検証。高0・中高1）:
  共有rollback／範囲フラグ復旧の失敗を無言にしない。期限切れ・
  停止後に遅れて開始した画面共有のrollbackは15秒期限を持ち、
  停止証明（画面共有publication／自ストリーム無し）が取れた場合
  のみ停止済みとし、失敗・期限切れ・停止未証明・rollback経路
  無しは「画面共有がまだ続いている可能性」のモーダルで明示する。
  範囲共有の失敗時に範囲共有／音声共有フラグを復旧できなかった
  場合は、開始失敗の表示に加えて復旧失敗と影響（次の通常共有の
  範囲切り取り・音声共有の有効残留の可能性）と設定確認の案内を
  表示する。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。
  故障時無送信＋明示表示・生マイクバイパスなしは維持する。
  実機確認後にのみ解消・門合格とし、ビルド成功を解消扱いしない。

- Linux音声キャプチャ／エンジン残件修正（対象HEAD `7bc707de`に
  対する未コミット分、未ビルド・実機未検証。VM実地試験:
  Ubuntu 24.04.5／glibc 2.39、PipeWire/Pulseサーバーと
  pw-record/pw-dump/pactl不在、libpulse有。fakeツール合成を
  含む疑似確認であり実機確認ではない）: 【Linux固有】列挙は
  pactl不在・故障・固着のいずれでもpw-dumpでアプリ一覧を返し
  （pactl到達不能時はlist系を省略し総期限9秒で有界化、固着
  pactlの列挙はVM実測12.09秒→3.04秒）、pw-dumpの対象判定は
  `Stream/Output/Audio`完全一致とし同一PIDのVideoノードを
  数えも狙いもしない。自ツリー除外はエンジン自身の子孫も
  含める（エンジン孤児化時も）。libpulseのdlopen失敗は
  キャッシュせず、実行中の導入でもキャプチャ再試行で回復
  する。レイアウト解決／pw-dump実行はキャプチャ停止で即時
  終了し、固着ツールが設定変更・終了を塞がない（VM実測で
  shutdown遅延約2.2秒→ほぼ即時）。【Windows流用可能】回復
  証明は実信号とする: エンドポイント入力とアプリ出力は初回
  実フレームがリングへ入った後にのみ`capture-recovered`を
  出し、ストリームが開いただけ・部分フレームでは固定入力
  エラー／明示無送信を解除しない。出力モニターは無音sinkで
  フレームが来ないのが正常な空のため開通を証明とし、停滞
  エンドポイントの期限故障とは区別する。【文書・手順】
  staleなエンジンバイナリを現行HEADの証拠にしない。
  実PipeWire/Pulseサーバー、実IF別ペア、実アプリ出力の
  到達、Waylandは未検証で、実機確認後にのみ解消・門合格と
  し、ビルド成功を解消扱いしない。

- Linux監査残件修正（サンドボックス起動証明・ozone hint、対象HEAD
  `201d5e51`に対する未コミット修正、未ビルド・実機未検証）:
  (1) Ubuntu 24.04サンドボックス起動証明: Linux CIのヘッドレス
  スモークは、サンドボックス有効起動を証明できなければ失敗する。
  まず同梱ランチャーのままサンドボックス有効で起動し、失敗したら
  ZIP同梱`fluxer.apparmor.profile`のパスを展開先`fluxer`の絶対
  パスへ調整して`/etc/apparmor.d/fluxer`へインストールし
  `apparmor_parser -r`で読み込んでからサンドボックス有効で再試行
  する（`LINUX-STARTUP.md`／`PORTABLE.md`の利用者案内と同じ手順。
  両文書にもCI証明条件を明記した）。どちらかで25秒生存または
  正常終了した場合のみ合格とし、両方失敗・プロファイル欠落・
  調整／インストール／読み込み失敗のいずれでもCIを失敗させる。
  `--no-sandbox`試行は診断ログのみで通過条件にしない。本項は
  上記Linux残件(e)の「サンドボックスのみ失敗は警告＋診断で
  切り分け、両方失敗時のみCI失敗」という旧CI通過条件を置換する。
  Ubuntu 24.04 CIランナーでのAppArmorインストール実効性と実機
  サンドボックス起動（プロファイル有無とも）は未検証であり、
  スモーク合格を実機保証と書かない。
  (2) ozone hint無言共有: 実効セッション判定は
  `--ozone-platform`だけでなく`--ozone-platform-hint`（flags設定
  含む）と`ELECTRON_OZONE_PLATFORM_HINT`も入力とし、優先順位は
  明示`--ozone-platform`＞hintスイッチ＞環境変数hint＞デスク
  トップセッションとする。`hint=x11`はWaylandデスクトップでも
  XWaylandとして通常ピッカー＋範囲指定を使い、ポータル経路で
  列挙先頭ソースを無言共有しない。`hint=auto`はセッションに
  従い、`hint=wayland`はWaylandセッションでのみWaylandとする
  （X11／不明セッションでポータル扱いにして無言共有する経路を
  作らない）。認識できない非空値はWaylandへ解決せず不明として
  明示ピッカー経路にする。DisplayMedia／PlatformInfo／
  RegionSelectOverlay／GlobalShortcutsIpc（ポータル親ウィンドウ
  種別）／LinuxAudioCaptureは単一の読み取り・判定
  （`ozoneSelectionFromCommandLine`／
  `resolveEffectiveLinuxSessionType`）を共有し、呼び出し側が
  `--ozone-platform`だけを見る経路を残さない。グローバル
  ショートカットのポータル要否はデスクトップセッションのまま
  とする（XWaylandクライアントでもWaylandデスクトップでは
  ポータル／evdevが要るため）。優先順位は単体テストで固定した。
  実Waylandコンポジタでのhint指定起動・共有は未検証であり、
  実機確認後にのみ解消・門合格とし、ビルド成功を解消扱いしない。
- Linux監査残件修正（VST3エディタ期限・文書HEAD正本、対象HEAD
  `201d5e51` に対する未コミット分、未ビルド・実機未検証）:
  VST3エディタ作成は30秒の期限を持ち、期限の単一所有者は
  Electron（`EDITOR_OPEN_TIMEOUT_MS`、ネイティブは
  `EDITOR_OPEN_TIMEOUT_SECS`で鏡写し）とする。Windows側にも
  エディタ作成期限は無かった（状態取得watchdogのみ）ため
  両OS共通で、送信から30秒以内に`editor-opened`／
  `editor-failed`が無ければ名前付き失敗
  `editor-open-timeout`として状態・ミキサー！バッジへ
  表面化し、保留主張を解除して再試行可能にする。ベンダー
  GUI作成はプロセス内で殺せず認証ポップアップ待ちに上限を
  設けないため、期限満了でも作成・ポップアップは止めず
  エンジンを保持し、遅れて開けば失敗表示を消して回復する。
  期限はブラックリスト登録に使わない。Linuxでは作成ハングが
  共有ロックを保持しても音声ループ側の開く／最前面切替が
  ロック待ちで止まらず、期限超過後の再試行は同じ名前付き
  失敗で即答し、二重のエディタスレッドは作らない。
  プラグイン破棄時のエディタスレッド待ちは3秒で打ち切り、
  ハング時はオブジェクトを漏らして離脱し音声・通話を
  止めない（Windowsの3秒ackと同型）。プラグイン故障時の
  当該トラックのみ無音＋！バッジ、ドライ通過なし、手動
  バイパス可は維持する。文書HEAD正本は§0.5「現在の状態」
  冒頭の1行へ統一し、旧HEAD・旧Windows最新表記は履歴と
  分かる形にした。実VST3エディタのハング・認証
  ポップアップ・実機表示は未検証であり、ビルド成功を
  解消扱いしない。HEAD表記は§0.5「現在の状態」冒頭の
  1行を正とする。

- Linux監査再判定・未通過の修正（サンドボックス起動証明信号・
  文書HEAD正本、対象HEAD `dac78075` に対する未コミット分、
  未ビルド・実機未検証）: CIスモークの合格信号を「25秒生存
  または終了コード0」から、アプリ自身が書く起動証明ファイル
  （`FLUXER_STARTUP_PROOF_FILE`指定時のみ）へ強めた。証明は
  メインウィンドウ表示、レンダラのIPC起動確認、
  `--no-sandbox`スイッチ不在、レンダラプロセスがOSレベル
  サンドボックス有効と報告することの全てが揃った場合にのみ
  書かれ、CIは証明ファイルの存在と内容を検証する。生存・
  終了コード0だけ（スプラッシュ固着、レンダラ消失、
  サンドボックス無言無効）では合格にしない。
  `--no-sandbox`診断実行は証明を書かず合格にならない。
  文書HEAD正本は§0.5「現在の状態」冒頭の1行を対象HEAD
  `dac78075` へ更新した。実機サンドボックス起動とCI実証明は
  未検証であり、スモーク合格を実機保証と書かない。HEAD表記は
  §0.5「現在の状態」冒頭の1行を正とする。


- Linux再ビルド失敗の修正（起動証明の成立条件、対象HEAD
  `c5c1bc63` に対する未コミット分、未ビルド・実機未検証）:
  最新ワークフロー初実行（run 49628040777）は、AppArmor
  プロファイル導入後にアプリが起動しメインウィンドウ表示と
  レンダラIPC起動確認まで届いたが、証明が書かれず失敗した。
  原因は証明条件の設計不整合で、メインウィンドウのレンダラは
  上流設計で意図的に `webPreferences.sandbox: false`
  （preloadが `process.argv`／`process.platform` に依存）のため
  OSレベルサンドボックス有効を報告できず、条件が原理的に
  成立しなかった。メインウィンドウのサンドボックス姿勢は変えず、
  証明が有効化された場合（`FLUXER_STARTUP_PROOF_FILE`指定時）に
  限り、非表示の証明専用レンダラ（`sandbox: true`、preloadなし、
  Nodeなし、`about:blank`）を生成し、そのレンダラがOSレベル
  サンドボックス有効と報告することを証明条件とした。これにより
  出荷バイナリのChromiumサンドボックス機構（namespace／SUID／
  AppArmor userns経路）が当該環境で実際に効くことを実証する。
  証明ファイルには `proofRenderer: true` とサンドボックス有効
  プロセス種別一覧を含め、CIはそれも検証する。期限満了時は
  全プロセスの種別とサンドボックス状態をログへ出し、証明専用
  レンダラは証明書込み後または期限満了時に破棄する。
  `--no-sandbox`診断実行が証明にならない原則は不変。CI実証明と
  実機サンドボックス起動は未検証であり、スモーク合格を実機保証と
  書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。


- Linux監査再判定・未通過の修正（CI証明ペイロードの
  `proofRenderer` 欠落、対象HEAD `de2cda0d` に対する
  未コミット分、未ビルド・実機未検証）: CIワークフローは
  証明ファイルに `proofRenderer: true` を必須としていたが、
  アプリ側ペイロードがその項目を書いておらず、CI証明が
  原理的に必ず失敗する状態だった。ペイロード生成を単一関数へ
  集約し、CI必須項目（`proof`・`windowReady`・
  `rendererConfirmed`・`rendererSandboxed`・`proofRenderer`・
  `noSandboxSwitch`）を全て書くことと、サンドボックス有効
  プロセス種別一覧を含めることを単体テストで固定した。
  あわせて `proofRenderer` は意図ではなく、証明専用レンダラ
  自身の読込が解決し生存していることをホップとして証明した
  場合にのみ主張し、読込失敗・破棄では主張しない。
  `--no-sandbox`診断実行が証明にならない原則は不変。
  CI実証明と実機サンドボックス起動は未検証であり、スモーク
  合格を実機保証と書かない。HEAD表記は§0.5「現在の状態」
  冒頭の1行を正とする。
- Linux再ビルド失敗の修正（起動証明のLinux実信号、対象HEAD
  `77158568` に対する未コミット分、未ビルド・実機未検証）:
  run 49631560585は証明ステップのみ失敗し、AppArmor
  プロファイル導入後にメインウィンドウ表示・レンダラIPC起動
  確認・証明専用レンダラ読込まで届いたが
  `rendererSandboxed: false` のまま期限満了した。原因は
  Electronの `ProcessMetric.sandboxed` がdarwin/win32専用
  （electron.d.tsの `@platform darwin,win32`）で、Linuxでは
  常に未定義のため、証明条件が原理的に成立しなかったこと。
  Linuxの証明信号を証明専用レンダラ自身の `/proc` 実証へ
  置換した: ブラウザプロセスと異なるPID・ネットワーク
  namespace（Chromium Linuxサンドボックス第1層。namespace
  経路・SUID経路共通）＋seccomp-bpf有効（
  `/proc/<pid>/status` の `Seccomp: 2`、第2層）。user
  namespaceの分離はnamespace経路でのみ生じるため必須とせず
  証拠として記録し、NoNewPrivsも記録する。`/proc` が読めない
  場合は不明として証明にしない（フェイルクローズ）。
  darwin/win32は従来のmetrics信号のまま。証明ファイルには
  Linux証拠（`linuxSandbox`）を含め、CI必須項目は不変。
  `--no-sandbox`診断実行が証明にならない原則は不変。
  CI実証明と実機サンドボックス起動は未検証であり、スモーク
  合格を実機保証と書かない。HEAD表記は§0.5「現在の状態」
  冒頭の1行を正とする。

- Windows共通影響チェック（対象HEAD `09e6eea1` に対する未コミット修正、
  未ビルド・実機未検証）: StartupProofは`FLUXER_STARTUP_PROOF_FILE`未設定時に
  即終了しWindows通常起動へ影響しない。証明有効時のWindows経路は
  `ProcessMetric.sandboxed`で判定し、期限はメインウィンドウ表示＋レンダラIPC
  確認から20秒とする。証明専用ウィンドウはメイン閉鎖・終了開始で破棄し、
  書込み過性失敗は期限まで再試行する。package-verify全OS検証はWindows ZIP
  （ルート直下・バックスラッシュ名・DOS属性）で成立し、大文字小文字のみ異なる
  重複（win32）、ドライブ／UNC／バックスラッシュ形式のリンク脱出、ZIPコメント内
  EOCD誤認を明示失敗にする。`--platform windows`等の別名は入口で正規化し、
  対象外platform/archは早期に明示エラーとする。追加入力停滞判定はエンドポイント
  選択のみに適用し、出力ループバック／アプリ出力の無音時フレーム無しは停滞故障に
  しない。名前付きエラーで上限付きバックオフ再試行中は停滞期限を凍結し分類済み
  案内を上書きしない。次のオープン試行には開始猶予2.5秒を全量与え、停滞ラッチは
  フレーム再開でのみ回復とする。VST3エディタ作成期限30秒は作成開始から測り、
  読込中は読込側期限（60秒）が所有する。作成中の再オープンは二重作成をキューせず
  期限内は合流、期限後は`editor-open-timeout`で即答する。認証ポップアップは止めず
  遅れて開けば回復し、期限はブラックリストに使わず音声・通話は継続する。
  実Windows・実WASAPI無効化・実認証ポップアップ・実機表示は未検証であり、
  ビルド成功を解消扱いしない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- 監査全機能再判定・未通過の修正（bridge reconcile chain無期限滞留、
  対象HEAD `3b878d4c` に対する未コミット分、未ビルド・実機未検証）:
  reconcileは単一所有者で直列化＋合流し、実行中1件＋pending1件
  （最新状態）を超えて積まない。状態push churnで古いフルreconcile
  （移行・検証・開始/停止期限の再実行）が無制限に滞留し、切断停止や
  フェイルクローズ反転が末尾で無期限に遅れる経路を閉じた。合流・開始・
  完了・失敗はカウンタで証拠化しvoice-send状態へ同梱する。
  voice-sendリスナー（標準マイクpublish/unpublish）配送も単一所有者
  最新勝ちで合流し、呼び出し側は2秒期限で解放される。期限内に配送が
  証明できないactivationは`voice-send-listener-timeout`の名前付き
  明示無送信＋バックオフとし、未証明の標準マイク除去の背後でMasterを
  主張しない。陳腐化した状態は配送せず、配送timeout・合流は数える。
  activation待機も最新意図1件へ合流し、再帰チェーン増殖を止める。
  bridge側send-active遷移も最新意図キューへ合流し、ハングした
  mute/unmute/publishの背後に陳腐化遷移を積んで再生しない
  （track.enabled即時無音化は不変、合流はpublishカウンタへ）。
  bridge開始/停止リトライは上限で放棄せず15秒上限バックオフで継続し、
  切断時cleanupもリトライ対象とし、停止失敗を数える。固定入力音量移行の
  単一フライトと標準マイク有効化の単一フライトにも期限（各10秒/15秒）を
  置き、ハングした下層IPC/デバイス取得が以後の全入口を毒化しない。
  期限切れは数えて名前付き失敗とし、遅延着地は世代/冪等性で捨てる。
  実機・実LiveKit・実デバイス未検証であり、ビルド成功を解消扱いしない。
  HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。

- 監査中高修正（対象HEAD `9dee1466` に対する未コミット修正、未ビルド・実機未検証）: 設定セクション到達は単一所有者・期限5秒・世代・消費1回で管理し、到達証明は要素存在＋アコーディオン展開済みとし、満了は名前付き失敗 `settings-section-navigation-timeout` を画面表示する。分離証明・抑止チップは実効報告年齢（報告内年齢＋レンダラ保持時間）で期限判定し、年齢超過・未測定のProvenはフラグによらず失効・降格し、ポーリング期限2秒・世代・カウンタで凍結を防ぐ。抑止報告は全フィールド完全スナップショットのみ受理し、部分・矛盾・seq/世代/カウンタ後退報告は全体破棄して計数し鮮度を更新しない。証明は実効年齢1000ms期限で失効し、新鮮なProvenでない限り直接共有PCM（bus2）とDiscord共有混入PCM（bus252）はmainで破棄・計数し、Masterのみ（bus253）は止めない。キャプチャ停止は実証カウンタで示す。shared-renderer証明は版アンカー（BUILD_VERSION）必須とし、欠落は名前付き失敗、梱包段でも梱包内レンダラーを再証明する。テストはfluxer_app／fluxer_desktop双方の通常実行経路とCIへ配線し、到達をファイル数・テスト数で証明する。実機全門未了で、ビルド成功・スモーク合格を実機保証と書かない。HEAD表記は§0.5「現在の状態」冒頭の1行を正とする。


- 2026-12-16 Windows 2026.1216.55（run 49727786538、対象HEAD `5d1dcbdc`）診断ビルド失敗: x64成功337,939,460 bytes、arm64はindex配信・did-navigate 200・did-finish-load到達でもレンダラentry未実行、高・実信号1。通常ビルド／アップロード停止・診断ビルドのみ。証明モード全資産要求記録・NOT_FOUND常時警告・インラインnonceバンドル前マーカー＋error/unhandledrejection捕捉・void import catch段階記録を未コミット分として実装中。実機全門未了。

- 2026-12-16 Windows 2026.1216.56（run 49731390193、対象HEAD `14184398`）診断ビルド失敗: x64成功337,939,923 bytes、arm64はinline-pre-bundle・index-entry到達、全資産23件200、エラー無しでもindexMain import未決着でentry未到達、高・実信号1、同一系統escalation。通常ビルド／アップロード停止・診断ビルドのみ。heartbeat5秒＋indexMain直接import16件逐次eagerマーカー（経過ms付き）を未コミット分として実装中。次は対応表付き再監査→診断ビルド1回で停止モジュール名指し→根本修正。実機全門未了。

- 2026-12-16 Windows 2026.1216.57（run 49734644418、対象HEAD `18494586`）診断ビルド失敗: x64成功337,947,765 bytes、arm64はZodJitless／AbortSignalPolyfill／DomainMigrationPreMount完了後、RuntimeConfigEffects import-start elapsedMs=34で停止しheartbeatゼロ＝同期評価ブロックと名指し完了、高・実信号1。通常ビルド／アップロード停止・診断ビルドのみ。RuntimeConfigEffects直接依存6件（InstanceSnapshotStore／RuntimeConfig／RuntimeDocumentBranding／RestTransport／NativeUtils／mobx）を現import順に逐次eagerマーカー（開始・完了・経過ms、heartbeat継続）で二分する診断を未コミット分として実装中。次は対応表付き再監査→診断ビルド1回で停止依存1件名指し、または全6件完了でEffects本体と確定→根本修正。実機全門未了。

- 2026-12-16 Windows 2026.1216.58（run 49738092888、対象HEAD `52709545`）診断ビルド失敗: x64成功337,948,495 bytes、arm64はInstanceSnapshotStore／RuntimeConfig／RuntimeDocumentBranding完了後、RestTransport import-start elapsedMs=35で停止しheartbeatゼロ＝同期評価ブロックの停止依存がRestTransportと名指し完了、高・実信号1、監査未通過。通常ビルド／アップロード停止・診断ビルドのみ。RestTransportの値import依存15件を現import順に逐次eagerマーカー（開始・完了・経過ms、heartbeat継続）で二分する診断を未コミット分として実装中。次は対応表付き再監査→診断ビルド1回で停止依存1件名指し、または全15件完了でRestTransport本体と確定→根本修正。実機全門未了。

- 2026-12-16 Windows 2026.1216.59（run 49741728197、対象HEAD `40c4ae60`）診断ビルド失敗: 両archともRestTransport/lingui-core-macro段で停止しheartbeatゼロ。macroはコンパイル時変換で実行時importが決着しない診断人工物と確定し、高・実信号1（arm64 RestTransport同期停止未解消）＋中高・証明診断1、監査未通過。通常ビルド／アップロード停止・診断ビルドのみ。macro段除去（他14件順序不変）とmacro／型のみ／コンパイル時変換除外の機械検査を未コミット分として実装中。次は対応表付き再監査→診断ビルド1回でRestTransport本体判定→根本修正。実機全門未了。

- 2026-12-16 Windows 2026.1216.60（run 49746600770、対象HEAD `780b1ce4`）診断ビルド失敗: x64成功337,950,481 bytes、arm64はRestTransport値import14件全完了後、本体import-startで停止しheartbeatゼロ＝本体トップレベル停止と確定、高・実信号1、監査未通過。通常ビルド／アップロード停止・診断ビルドのみ。本体内部マーカー（body-start／class-defined／http-generated／body-end）でコンパイル・codeCache生成とトップレベル実行を分離する診断を未コミット分として実装中。次は対応表付き再監査→診断ビルド1回で停止1点名指し→根本修正。実機全門未了。

- 2026-12-17 Windows 2026.1216.61（run 49823981657、対象HEAD `969bbb98`）診断ビルド失敗: x64成功337,950,801 bytes、arm64はRestTransport本体先頭マーカーbody-start未出力で停止し、評価未開始＝コンパイル／codeCache生成側と確定、高・実信号1、監査未通過。通常ビルド／アップロード停止・診断ビルドのみ。併存三要因（bypassHeatCheck／プロトコルcodeCache／eagerコンパイルpreamble）のうち全関数コンパイルを評価前に強制するpreambleを主因と名指しし、製品仕様として除去する構造修正（遅延コンパイル＋codeCache維持、再追加機械検査付き）を未コミット分として実装中。次は対応表付き再監査→診断ビルド1回でarm64 proof全項目＋x64継続を確認→根本修正閉鎖判断。実機全門未了。

- 2026-12-17 Windows 2026.1216.62（run 49829476980、対象HEAD `ded16aaf`）診断ビルド失敗: x64成功337,943,890 bytes、arm64はeagerコンパイルpreamble除去後もRestTransport本体先頭マーカーbody-start未出力で停止継続し、preamble主因説は棄却、高・実信号1、監査未通過。通常ビルド／アップロード停止・診断ビルドのみ。次の一変数として`v8CacheOptions: 'bypassHeatCheck'`を製品仕様として既定の`'code'`へ戻す分離修正（再追加機械検査付き）を未コミット分として実装中。次は対応表付き再監査→診断ビルド1回でbody-start到達判定→主因確定固定とx64起動影響計測、なお停止ならプロトコル`codeCache: true`除去が次変数。実機全門未了。

- 2026-12-17 Windows 2026.1216.63（run 49834928039、対象HEAD `cbf0f11c`）診断ビルド失敗: x64成功337,945,040 bytes、arm64はbypassHeatCheck既定化後もRestTransport本体先頭マーカーbody-start未出力で停止継続し、preamble説に続きbypassHeatCheck説も棄却、高・実信号1、監査未通過。通常ビルド／アップロード停止・診断ビルドのみ。次の一変数としてプロトコル`codeCache: true`特権を製品仕様として除去する分離修正（再追加機械検査付き）を未コミット分として実装中。次は対応表付き再監査→診断ビルド1回でbody-start到達判定→特権根本固定とx64起動影響計測、なお停止ならキャッシュ系三要因全棄却としてチャンク分割／CDPプロファイルへ。実機全門未了。

- 2026-12-17 Windows 2026.1216.64（run 49840688185、対象HEAD `a80d7c50`）診断ビルド失敗: x64成功337,944,946 bytes、arm64はcodeCache特権除去後もRestTransport本体先頭マーカーbody-start未出力で停止継続し、キャッシュ系三要因（preamble・bypassHeatCheck・codeCache特権）全棄却、高・実信号1、監査未通過。通常ビルド／アップロード停止・診断ビルドのみ。証明モード時CDP Debugger.pauseスタック取得（25秒未確認時、callFramesを診断へ、idle-timeout判定付き）を未コミット分として実装中。次は対応表付き再監査→診断ビルド1回で停止対象1点名指し→構造修正。実機全門未了。

- 2026-12-17 Windows 2026.1216.65（run 49846002605、対象HEAD `6be76b1e`）診断ビルド失敗: x64成功337,944,641 bytes、arm64はCDP idle-timeout（未決着promise側）だがheartbeat無出力と矛盾し根本未確定、高・実信号1、監査未通過。通常ビルド／アップロード停止・診断ビルドのみ。RestTransportを初期チャンクから二分する診断専用分割（body-start・heartbeat ticks・CDP同時記録）を未コミット分として実装中。次は対応表付き再監査→診断ビルド1回で停止追随側名指し→構造修正（分割は除去）。実機全門未了。

- 2026-12-17 Windows 2026.1216.66（run 49851813251、対象HEAD `919f3cfd`）診断ビルド失敗: x64成功337,947,624 bytes、arm64はRestTransport二分後もbody-start未到達で停止は初期チャンク規模ではなくRestTransport側チャンクへ追随と名指し、高・実信号1、監査未通過。通常ビルド／アップロード停止・診断ビルドのみ。RestTransport内部二分（初期化部を別モジュール・別チャンク化しinitマーカー、heartbeat ticks・CDP・body-start同時記録）を未コミット分として実装中。次は対応表付き再監査→診断ビルド1回で停止追随側名指し→構造修正（診断分割は除去）。実機全門未了。
- 2026-12-17 Windows 2026.1216.67（run 49857192081、対象HEAD `b7ade41f`）診断ビルド失敗: arm64はinit-start未出力で停止は初期化半分へ追随と名指し、高・実信号1、監査未通過。通常ビルド／アップロード停止・診断ビルドのみ。初期化部内部二分（定数／Set側とmsg／Logger側を別モジュール・別チャンク化しinit／init-msgマーカー、heartbeat ticks・CDP・body-start同時記録）を未コミット分として実装中。次は対応表付き再監査→診断ビルド1回で停止追随側1点名指し→構造修正（診断分割は除去）。実機全門未了。

- 2026-12-17 Windows 2026.1216.68（run 49862639803、対象HEAD `32e51668`）診断ビルド失敗: x64成功337,946,449 bytes、arm64はinit-end到達・init-msg-start未出力で停止はmsg／Logger半分へ追随と名指し、高・実信号1、監査未通過。ユーザー指示（2026-12-17 02:43 JST）により都度診断ビルドを繰り返さず通し構造修正（msg descriptor・Logger遅延生成、診断分割・Init/InitMsg・RestTransport固有診断段/マーカー除去）を未コミット分として実装中。次は対応表付き通し監査→合格後最小ビルドでarm64 proof通過確認→通常ビルド／アップロード判断。実機全門未了。
- 2026-12-17 Windows 2026.1216.69（run 49889363861、対象HEAD `0f61a7c1`）最小ビルド失敗: x64成功337,939,651 bytes、arm64はRestTransport importがlingui macro未変換エラー（macro executed outside compilation）でrejectされ根本明示、高・実信号1、監査未通過。通し構造修正（RestTransportから@lingui/core/macro import完全除去・plain MessageDescriptor化・Logger遅延生成維持・機械検査追加）を未コミット分として実装中。次は対応表付き通し監査→合格後最小ビルドでarm64 proof通過確認→通常ビルド／アップロード判断。実機全門未了。
- 2026-12-17 監査未通過（対象HEAD `cb1b30bb`）: RestTransport単体のmacro除去では984件のmacro使用ファイルへ停止が移るのみで、根本はarm64ビルド（windows-11-arm）でlingui SWC macro変換が欠落すること、高・実信号1。通し構造修正として、レンダラーJSはarch独立であることを利用しx64ジョブで一度だけ共有レンダラーをビルド（build.mjs --shared-assets）して全archが同一の証明済みdist/rendererを梱包する方式へportable-release／portable-linux両ワークフローを変更（package:dir --use-shared-renderer経由、version/sourceShaアンカー再証明維持）し、未変換macroスタブ（being executed outside the context of compilation／@lingui/core/macro）を.jsで検出して名前付き失敗RendererUntransformedMacroErrorとするガードを証明三実装（build.mjs／build-desktop.mjs／package-verify.cjs、共有ヘルパーbyte同一）へ追加する分を未コミット分として実装中。次は対応表付き通し監査→合格後最小ビルドでarm64 proof通過確認→通常ビルド／アップロード判断。実機全門未了。

- 2026-12-17 .70実機NG対応（06:30〜06:39 JST報告）: 現行要約: 最新成功はWindows／Linuxとも2026.1216.70（Windows run 49894777375 x64 337,939,974・arm64 335,790,706 bytes、Linux run 49900177591 333,190,099 bytes、系統閉鎖）。2026-12-17 06:30〜06:39 JST実機NG（no-publication・Master不達、Discord受信不達/断裂、音声共有カード不表示、設定ミキサーメーター無反応）＋UI指示（Discord色Fluxer統一・格納削除常時展開・DM別窓・PTT横ミキサーその横DM・上部重複削除・PTT文字削除）への通し修正をHEAD `47e48574` に対する未コミット分として実装（自己回復reconcile・stale publication再publish・hopカウンタ、Discord単一PLC・speaking互換・無音キープアライブ、音声共有カード到達証明、設定可視ゲート再束縛・面別メーター証明）。次は対応表付き06通し監査→合格後最小ビルド。実機全門未了。
- 2026-12-17 Linux実地試験・修正・バグ検出・最適化専用（07:15・07:17 JST指示、当時はLinuxビルド／アップロードなし。2026-12-18 13:15 JST訂正によりGitHubビルド／アップロード禁止・ローカルビルド可）: VMでcargo test --release 162 passed/1 ignored、desktop script tests 42 pass/1 skip（pwsh不在）、list-audioはpactl不在を正直に報告（libpulse既定捕捉は可）、アイドルソーク20秒RSS 3,520kB・CPU 2ticks／5秒RSS 3,356kB・0ticks、shutdown正常。環境不足: pactl/pw-record/pw-dump/pw-cli/pipewire/pipewire-pulse/wireplumber不在のため実PipeWire捕捉・null sink試験は未実施（方法は公開CI実践から蒸留: 単一dbusセッション＋null sink＋既知トーン＋monitor捕捉、コード転載なし）。導入: hidden/linux-fieldtest.sh（環境確認＋試験＋ソーク一括、49.7秒）。警告18件はWindows専用ヘルパーのLinux dead_codeで実バグではない。最適化は計測なしに採用せず。実機全門未了。

- 2026-12-17 Linux実地試験環境: PipeWire 1.0.5/wireplumber 0.4.17/pulseaudio-utils 16.1をユーザー領域へ展開（hidden/pipewire-env、システム導入なし・Linuxビルドなし）。headless dbus+null sink+440Hzトーン+monitor捕捉証明2回再現（parec nonzero136,987・peak2,896・439.9Hz、pw-record nonzero191,680・439.9Hz、engine list-audio error null・render fluxer_test検出）。実HW/Wayland/実VST3/engine PCM捕捉は未証明。

- 2026-12-17 Linux PipeWire engine PCM実捕捉証明（VM疑似、実機ではない、Linuxビルドなし）: hidden/pipewire-env/run-engine-proof.sh＋engine_driver.pyでconfigure（追加入力render-loopback deviceId=fluxer_test→Master）＋activity inCall、440Hzトーン再生。bus1 Master OUT packets1434 frames344160 nonzeroL192008 peak0.1990 rms0.1005 seg4.00s est443.6Hz、additionalCaptureFrames379996。バグ検出なし、repo変更なし。未証明: 実HW/Wayland/実VST3。

- 2026-12-17 07:45 JST実機NG＋追加指示通し修正（HEAD c662e865未コミット、未ビルド）: 送信トラックなし（回復dedupe積み重ねが根本、publish再駆動・muted先行publish・強制bridge再起動・engine予算枯渇後再試行・到達カウンタ）、音声共有黒画面0fpsビデオ＋音声（実共有優先・重複なし・到達証明{videoPublished,audioPublished,subscribed,tileRendered}）、設定がたつき（1Hz揮発診断全体再描画をmaterial gate＋揮発10秒周期・contain・バンクmemo・render counter）、Discord受信（参加時自動有効化・在室者事前購読・Manual維持・リシンク・2フレームプリバッファ・到達段UDP→sink表示）、ユーザー別音量0–200%実PCM、VCバッジ非保持（履歴再生/退出/切断で復活なし）、VC非接続インチャット、スレッド（アクティブ取得・返信）。次は06深部監査→合格後最小ビルド。実機全門未了。

- 2026-12-17 Linux実地試験第2回（ビルドなし、HEAD 5b1120ac未コミット修正）: PipeWire proof再現（parec 439.8Hz nonzero126,764、engine PCM bus1 packets1434 frames344160 peak0.1957 rms0.0950 est444.0Hz seq欠落なし）、cargo162合格、desktop42合格/1skip。バグ検出: アイドルRSS 120秒で3444→3544kB単調増加（約0.9kB/s、77MB/日換算）。MALLOC_ARENA_MAX=1で平坦・=2で増加継続からglibc arena断片化と判定、根本はshare_proof_watcherが捕捉不要時も50ms毎にshare_proof_identity()文字列を生成する割当churn。必要時のみ生成へ修正、修正後RSS 3556kB平坦（40秒確認、60秒完走待ち）、cargo162合格。clippy未導入で実行不可。最適化はこの計測済み1件のみ採用。実HW/Wayland/実VST3未証明、実機全門未了。

- 2026-12-17 Linux実地試験第3回（ビルドなし、HEAD 46ac8102、未コミット修正）: 590秒ソーク（10秒間隔60サンプル）アイドルRSS 3332kBで60–230秒完全平坦、後半ページ回収で2532→2452kBへ低下、単調増加なし、CPU 61ticks（約0.10%）、threads3・fds3不変、shutdown正常。inCall（デバイスなし）RSS 7308→3748kB低下で増加なし、CPU 769ticks（約1.3%）。前回RSS churn修正（46ac8102）の持続を確認。PipeWire engine PCM再現: bus1 packets1434 frames344160 nonzeroL191962 peak0.1990 rms0.0964 seg4.00s est443.7Hz seq0..1433欠落なし、additionalCaptureFrames379410、Masterメーター最大-14.0dBで反応確認（固定トラックは既定ソース=monitorのため-15.1dB、環境要因）。バグ検出・修正: 非UTF-8 stdin行でengine無言終了（while let Some(Ok(line))がlines()のErrをEOF扱い）→read_command_line（バイト読み・lossy変換でinvalid JSONエラー継続・64MiB超はドレインして名前付きエラー）へ置換、単体テスト追加。証明: 不正入力列（非UTF-8→garbage→ping）で生存・error×2・pong、cargo test 163 passed/1 ignored、cargo check --target x86_64-pc-windows-gnu合格、desktop script 42 pass/1 skip。実HW/Wayland/実VST3未証明、実機全門未了。次は対応表付き06監査。

- 2026-12-17 Linux実地試験第4回（ビルドなし、HEAD 4a8bbd5a、未コミット修正）: engine configファズ（seed固定変異configure600件・activity変異・strips5000/sources2000/routes5000巨大配列・深さ5000ネスト・非UTF-8/巨大行）で生存・pong×3・shutdown exit 0、RSSは巨大profile parse後のarena高水位で頭打ち（単調増加なし）。バグ検出・修正: parse_mixer_input_sourcesの重複排除（inputs.iter().any）とfrom_profileのstrip→capture選択がO(n²)。計測: sources 2,000件pong 0.033秒・10,000件0.631秒・30,000件5.114秒（コマンドループブロック）→HashSet dedupe＋HashMap索引でsources+strips各30,000件0.329秒。意味不変（重複idは先勝ち・追加入力はstrip順先頭）を単体テスト追加で固定、cargo test 164 passed/1 ignored、cargo check --target x86_64-pc-windows-gnu合格、desktop script 42 pass/1 skip。PipeWireデバイス切替/消失回復（固定プリアンプ0で分離、null sink×2）: baseline到達（nonzero192,017・peak0.0222、monitor peak0.088×-12dB上限一致）、sink削除で追加入力無音化（nonzero4,587=残響のみ、sinks/sources列挙から消失確認）、同名sink再追加で再configureなしに捕捉回復（nonzero191,970）、fluxer_test2へ切替（192,104）・戻し（191,741）とも到達、engine生存・shutdown正常。実HW/Wayland/実VST3未証明、実機全門未了。次は対応表付き06監査。

- 2026-12-17 Linux実地試験第5回（ビルドなし、HEAD 4475a480、修正なし）: PipeWire null sinkをrate=44100/48000/96000で生成（pactl listで各レート確認）、各レートの440Hzステレオトーン（振幅0.25）をrender-loopback追加入力→Master OUTで捕捉（固定プリアンプ0で分離）。全レート48kHz出力packets約1334・frames約320k・seq欠落0、L/Rともnonzero約191.8k・peak0.0628（0.25×-12dB実効上限0.251一致）・rms0.0344・seg4.00s・推定443.4〜444.6Hzで、44.1/96kHzでもピッチずれ・無音・ノイズなし。ステレオ分離（48kHz）: L440/R880同時でL推定443.8Hz・R推定884.2Hz、Lのみ440でR nonzero0・peak0、Rのみ880でL nonzero0・peak0、クロストークなし。プラグインなしチェーンのレイテンシ: 1秒無音+2秒トーンのバーストでpaplay起動+1.0sから最初の非零PCM到達まで推定41ms（paplay/PipeWireバッファ含む上限値）、engine診断は捕捉リング約4〜6ms・engineProcessMsMax0.29ms未満・tickLateMs0。バグ検出なし、修正なし。試験ドライバはhidden/pipewire-env/rate_stereo_driver.py。実HW/Wayland/実VST3未証明、実機全門未了。次は対応表付き06監査。

- 2026-12-17 Linux実地試験第6回（ビルドなし、HEAD 08a153b1、修正なし）: 内蔵プラグインiEQ/iGATE/iCOMP/iLIMITのDSP・Bus1経路・mute/soloをengine configure＋440Hzトーン（null sink、固定プリアンプ0で分離）で証明、全22ケースpackets1134・frames272160・seq欠落0。render-loopback経路（実効ゲイン上限-12dB天井、baseline peak0.0222/steady rms0.0157）: iEQ LP200Hz/24dB/octでrms0.0007（約-27dB）、iGATE閾値-6dB・range-120dBでnonzero0完全無音、閾値-60dBでbaseline一致素通し、iCOMP閾値-40dB/ratio10/knee0でrms0.0024（約-16dB圧縮）、iLIMIT gain+24dB/ceiling-12dBでpeak0.0041、Bus1メイン経由到達（baseline一致）、Bus mute・入力muteでnonzero0、solo入力到達、固定トラックsoloで追加入力nonzero0、Solo Safe付きで到達。capture経路（IFループバック相当・上限対象外、baseline peak0.0884/rms0.0625）: iEQ outputTrim-12dBとiLIMIT gain-12dB（リミッターOFF）がともにpeak0.0222/rms0.0157へ正確に-12dB、iLIMIT gain+24dB/ceiling-12dB/attack0.01msでpeak0.2601（約-11.7dB、ceiling近傍へ制限）、Bus1 fader-6dB・入力fader-6dBがともにpeak0.0443/rms0.0313へ半減。render-loopback経路でtrim/gain/faderの減衰が上限天井に吸収され総量-12dB一定になる現象は、フィードバック実効ゲイン上限-12dB（天井）の仕様通りであり減衰自体はcapture経路で正確に効くことを確認、修正不要。試験ドライバはhidden/pipewire-env/plugin_driver.py。実HW/Wayland/実VST3未証明、実機全門未了。次は対応表付き06監査。

- 2026-12-17 Linux実地試験第7回（ビルドなし、HEAD 37995b47、修正なし）: 直接音声共有bus2・Discord PCM bus252/253分離・ゲート/PTTミュートをengine configure＋activity（inCall/liveSharing/discordSending）＋440Hzトーン（null sink monitor、capture経路peak0.0884/steady rms0.0625、固定プリアンプ0）で証明、全9ケース。共有ON（audioShareOutput=capture fluxer_test.monitor）: bus1 pkts1110・nonzero0完全無音（同一出力の追加入力はsuppressedSourceIds=[input-1]で抑制、二重化なし）、bus2 pkts1110・nonzero191,714・peak0.0884・seq欠落0・proof episode1・audioShareCaptureLive true、Discordはbus252のみ（pkts1110・nonzero191,714、253なし）。共有OFF: bus1到達（nonzero192,022）、Discordはbus253のみ（2/252なし）。PTTゲート（pushToTalkGated）・masterSendBlocked・全体ミュート（voiceSendMuted）はMaster OUTを完全無音化（bus1 nonzero0、共有なし時は253もnonzero0、ランプ漏れなし）し、直接共有は対象外でbus2/252到達（nonzero約191.8k）。画面共有direct優先（screenShareAudioDirect＋同一出力）: 音声共有停止（bus2/252なし・captureLive false）、追加入力抑制でbus1/253無音。render-loopback指定（fluxer_test）の直接共有は分離証明で拒否（bus2なし・captureLive false・suppressed空）、同一音はMaster経由bus1/253到達（nonzero191,773）。Discord seqは252/253共通連番で遷移時のみ見かけ欠落1（仕様通り）。試験ドライバはhidden/pipewire-env/share_gate_driver.py。実HW/Wayland/実VST3未証明、実機全門未了。次は対応表付き06監査。
- 2026-12-17 Linux実地試験第8回（ビルドなし、HEAD 8cc7a71b、バグ2件修正）: アプリ出力pw-record経路の全滅根本2件を発見・修正。(1) pw-record引数--rawはPipeWire 1.0.5でunrecognized option（stdout "-"＋rate/channels/format指定でraw PCMになるため除去）。(2) pw-dumpがグラフ変化時に第2JSON配列を追記しserde parseがtrailing charactersで失敗（先頭値のみparseするparse_pw_dump化＋単体テスト）。修正後: 対象paplay（二重forkでengine兄弟でない実アプリ相当）440Hz→Master OUT bus1 pkts991・nonzero232,465・peak0.0884・rms0.0625・est440.0Hz・gaps0。440+880同時再生で440対象のみ到達（est439.7Hz、peak同一、分離証明）。自己除外全拒否・bus1無音: engine自身pid・祖先（driver）・pid0・不在pid999999・名前不一致（PID再利用検出）。兄弟サブツリー拒否は設計通り（Electronヘルパー想定、試験では二重forkで回避）。合成VST3 FakeGain.vst3（Audio Module＋Controller 2クラス、classId 1111…/2222…）スキャン成功（バンドル・単体.so両方、exit0）。不良系: exportなし・null factory・ModuleEntry false・非ELF・不在パスは名前付きJSONエラーexit1、クラッシュfactoryはスキャン子プロセスのみsegfault exit139（使い捨て隔離が機能）。試験ドライバhidden/pipewire-env/app_output_driver.py・fake_vst3.c。実HW/Wayland/実VST3未証明、実機全門未了。次は対応表付き06監査。

- 2026-12-17 Linux実地試験第9回（ビルドなし、HEAD f59efd49、修正なし）: 合成VST3チェーン内load/process・process失敗隔離・クラッシュ回復を証明。合成モジュールFakeProcess.vst3（fake_vst3_process.c、3クラス: FakeHalf classId3131… gain0.5/latency128、FakeFail 3232… process戻り値失敗、FakeCrash 3333… process時segfault）スキャンexit0・3クラス列挙。追加入力capture経路（fluxer_test.monitor、440Hz、固定プリアンプ0）baseline packets1134・nonzero191,925・peak0.0884・steady rms0.0625・seq欠落0。FakeHalf挿入でpeak0.0442・rms0.0312へ正確に半減、plugin-loaded（latencySamples128・in/out2ch・bus各1）、bypassでpeak0.0884復帰。FakeFail単独: nonzero0完全無音・engine生存・load-failed（process() returned failure stage=process、backoff再試行、not blacklisted）反復。FakeFail＋固定トラック（プリアンプ100%）: peak0.1768・rms0.1250・nonzero191,791で固定分のみ到達し他トラック継続（ドライ通過なし）。FakeCrash＋固定: engineがsignal11で終了、PCM packets0（in-process processクラッシュはengineごと落ちる設計で、回復はElectron再起動＋犯人特定/繰り返しブラックリスト/ランタイム隔離）。クラッシュ後再起動（プラグインなし）で到達回復（nonzero198,783、トーン残響含む）。単体用FakeDouble.vst3（gain2・1クラス、-DGAIN/-DNCLASSES）で既存fake_plugin_loads_processes_and_rejects_wrong_class_id合格（latency128・2倍・誤classId拒否）、cargo test --release 165 passed/1 ignored。試験ドライバhidden/pipewire-env/vst3_process_driver.py・run-vst3-process.sh。実HW/Wayland/実VST3未証明、実機全門未了。次は対応表付き06監査。

- 2026-12-17 Linux実地試験第10回（HEAD f236ec41、修正なし・Linuxビルドなし）: StudioEngine＋DiscordBotAdapter単体208合格。クラッシュstrike/再起動/runtime隔離（保存blacklist不変）/予算枯渇再試行/watchdog、Discord reorder・再購読・PLC単層・ユーザー別音量、合成Opus 50パケット復号到達（48,000 frames・440.0Hz・peak0.2525）。実機全門未了。

- 2026-12-17 Linux実地試験第11回（HEAD 68e6dede、修正なし・Linuxビルドなし）: レンダラpublication合成LiveKitモック（StudioBridgeLifecycle/Tracks・VoiceInputLevelReason）、設定がたつきmaterial gate/render counter（MixerRenderStability: 揮発のみ60poll適用≤cadence上限）、黒画面共有（AudioSharePlaceholderVideo: captureStream(0)黒canvas・ScreenShare publish・到達証明カウンタ、VoiceCallTrackPartition）を単体6ファイル78件合格で証明。実機・実LiveKit・相手側表示未検証、実機全門未了。次は対応表付き06監査。

- 2026-12-17 Linux実地試験第12回（HEAD e3e3ffff、未コミット修正 dsp.rs＋SPEC、Linuxビルドなし）: 15分ソーク（PipeWire null sink、render-loopback→Master OUT、60秒毎440Hz 4秒トーン、30秒間隔サンプル）。RSS 7,820〜7,828kB→330秒で2,948kBへ回収後870秒まで完全平坦、threads9・fds11不変、bus1 packets179,842・frames43,162,080・nonzeroL2,684,495・peak0.0222（-12dB上限一致）・seq欠落表示9（lastseq179,852）、exit0。CPUは19,755ticks/870秒=約22.7%/core持続で、スレッド別ではcapture-linux-voice/input各約3,700ticksが主消費。根本: ドリフト補正ppmが高速経路閾値（1ppm）を超えるとResampler windowed-sincが毎出力フレーム33tap×（sin+cos×2）=99超越関数を計算（Windows捕捉も同一経路）。修正: SincKernelでBlackman窓とsin/cos(pi*cutoff*k)をcutoff毎に事前計算し、角度加法定理で毎フレームsin_cos 1回（超越関数2回）へ削減。数学的に同一で、直接式との等価性テスト（cutoff 1.0/0.5/0.75×frac 5点、誤差<1e-12）追加。180秒再計測: CPU 785ticks/150秒=約5.2%/core（約4.3倍改善）、bus1 packets36,000・frames8,640,000・peak0.0222同一・gaps0、exit0。cargo test --release 166 passed/1 ignored、cargo check --target x86_64-pc-windows-gnu合格、desktop script 42 pass/1 skip（pwsh不在）。editor経路: 未知slot=unknown-slot（既知一覧付き）、内蔵=設定UI案内、無効=not-loaded、外部（DISPLAY未設定）=ui-thread名前付き失敗、slotId欠落/数値/空=unknown-slot、close/always-on-top未知でも生存、shutdownでplugin-state保存・exit0。config極値: 40 inserts・30MB state・不正base64・重複slotId（固定/追加/Bus同id）・gain 1e308・黒リスト巨大でも生存・pong・正常終了。重複slotIdのeditor対象は固定チェーン優先（UI生成idは一意のため通常発生しない残存として記録）。試験ドライバhidden/pipewire-env/soak_driver.py・run-soak.sh。実HW/Wayland/実VST3未証明、実機全門未了。次は対応表付き06監査。

- 2026-12-17 クリティカル重点修正（12:16 JST指示、HEAD 322cf9d8未コミット・未ビルド）: 現行要約: 最新成功はWindows 2026.1216.74（run 49958130751 x64 337,950,521・arm64 335,802,074 bytes）／Linux 2026.1216.70（run 49900177591 333,190,099 bytes、Linuxは実地試験・修正・バグ検出・最適化専用で、GitHubビルド／アップロードは禁止するがローカルビルドは可）。クリティカル重点（2026-12-17 12:16 JSTユーザー指示: Master OUTがボイスに乗ること・Discord受信安定）監査指摘M1/M2/D1/D2/D5への未コミット修正（HEAD 322cf9d8、未ビルド）: M1 PCM不在が続くMasterは5秒後にmuted先行publishで存在を確保し活性化は証明ゲート維持（共有は鮮度必須のまま）、M2/D5 PCM宛先ウィンドウはvoice activity所有者のみがclaimし設定/DM等の後登録でMaster＋Discord受信PCMが無言で奪われない（pcmRoutingカウンタ露出）、D2 reorder deliver例外で現パケットを再pushしない（exactly-once、receiveDeliverErrors）、D1 SSRC上限evict/終了時のbuffered破棄をreceiveReorderDroppedPacketsで名前付き計数。証明: DiscordBotAdapter 112 tests・StudioPcmBridge 27 tests・desktop tsc合格。次は対応表付き06深部監査→合格後最小ビルド。実機全門未了、実機NG台帳未閉。
- 追加修正: 追加: DAVE遷移でreorder破棄（旧epoch配達による購読破壊防止）、deafen解除で受信自動再開＋gateway状態をstale cacheで上書きしない、背景スロットリング無効化、worklet reprime 60→300ms、多人数ミックスソフトニー、SSRC distinct診断。
- Master追加: ended trackはstaleとして再publish、signal-restart/E2EE再publishは同一MSTの新publicationをadoptし重複・停止を防ぎ、context resumeはsuspended以外も対象。

- 2026-12-17 12:37 JST 敵対監査A/B通し修正（未コミット・未ビルド、HEAD cbb87f39）: 敵対監査A/B追加修正（未コミット・未ビルド）: A1 proof-stale×PCM不在でもM1 muted先行publish到達・episode開始固定、A2 bridge開始時publish kick＋worklet失敗時muted-only開始・rejection evict、A3 活性化連続失敗3回でバス再起動＋PCM不在中unmute阻止、A4 activeDesired実態再照合250ms、A8/B5 PCM宛先はvoice所有者のみclaim（初回登録claim・タイトル推測fallback廃止、未claimは計数drop）、B1 購読失敗の名前付き計数＋世代束縛backoff再試行、B2 再接続epoch境界クリア＋resync＋handler冪等化、B3 deliver例外は当該のみ計数し後続継続・released実数、B4 宣言lossへ正確位置PLC挿入（credit相殺）、B6 queue cap30・stall債務catchup返済・flush遅延。ホップ計数露出。証明: StudioPcmBridge 34・DiscordBotAdapter 121 tests、desktop tsc合格。 実機全門未了。

- 2026-12-17 フェーズゼロ精査: Master H1/H2/MH1-3、Discord C1-C12修正（未コミット・未ビルド）。app94・Engine98・Discord129・Worklet15合格。実機全門未了。

- 2026-12-17 Discord受信残件修正（HEAD `98b91d05` に対する未コミット分、未ビルド・実機未検証）: (1) worklet統計転送: overflow/trim/非有限（非有限はdelta新設）をrenderer累積→IPC `discordReceivePlaybackReport`→main `receiveWorkletOverflowFrames`/`receiveWorkletTrimmedFrames`/`receiveWorkletNonFiniteSamples`（baseline-delta、episode reset）へ転送し、LatencyDiagnostics snapshot/log/表示とDiscordモード受信診断行にも露出。従来はrenderer止まりでmain状態からring破棄が見えなかった。(2) 未知SSRC回復: 受信中のみ300ms・20pkt/SSRC・32SSRC上限で保留（50ms poll）、SSRC→user mapping到着時に先行購読＋前方欠落conceal＋順序通り配達し `receiveUnknownSsrcHeld/Recovered/ExpiredPackets` で計数（held=recovered+expired+保留中）。期限切れ・再接続epoch・teardownは未知SSRC＋期限切れとして計数し旧epoch配達しない。既知SSRC・未購読はretry-pendingでない場合に配達前購読し初回パケット破棄を回避。(3) Opus FEC: 宣言欠落の最終フレームのみ次パケットのin-band FECで回復するtoken方式（120ms期限、carrier無data・stream解放・次欠落でPLC代替、順序保持）。ただし現行opusscript 0.1.1は `decode(buffer)` のみでdecode_fec引数が無いため本番ではFEC不可を `receiveFecUnavailableFrames` に計数しPLC concealmentが立つ。decodeFecを持つデコーダへ替われば自動で有効化され、回復/PLC代替/失敗/破棄は名前付き計数。証明: DiscordBotAdapter 135 tests・app対象（LatencyDiagnostics/StudioWorkletSource/StudioLocalMonitor）38 tests・desktop tsc合格。実機全門未了、ビルド成功を解消扱いしない。

- 2026-12-17 Master証明残件: Master証明残件修正（未コミット・未ビルド）: worklet描画フレーム/可聴フレーム（-80dBFS）/ピーク計数で証明を可聴到達まで延長し、destination track ended/muted・context時計停止を名前付きfail-closed、sender bytesはlocalEgressと改名しSFU受信確認ではない限界を明示、stats陳腐化/カウンタリセットはrebaselineで回復（proofRebaselines計数）。証明: voice/studio 334 tests合格。実機全門未了。
- 2026-12-17 マイクテスト単独PCM宛先: マイクテスト単独PCM宛先修正（HEAD `0d20b07a` に対する未コミット・未ビルド）: PCM宛先claimはvoice（通話）優先・mic-test単独claim可とし、voice競合時はmic-testを名前付き拒否（`pcm-target-voice-priority`）して通話終了時に復帰、設定/DM等の非claim登録は従来通り奪取不可。ready期限は2.5秒から20秒（エンジン冷起動上限15秒＋捕捉・初フレーム）へ延長し、標準入力未解決／期限切れPCM未到達／開始失敗／PCM停止を別理由名・別文言で表示。ホップ計数は`pcmRouting`（claim種別・拒否・preempt・復帰・bus1転送先別・mic-test中no-target drop）とmic-test `hopCounters`（初フレーム待ち・受付/棄却フレーム・描画報告）へ露出。証明: PcmTargetClaim 8 tests・app対象19 tests・desktop tsc合格。実機全門未了。

- 2026-12-17 Discord受信ゼロPCM宛先: Discord受信ゼロPCM宛先修正（HEAD `8528de2e` に対する未コミット・未ビルド）: PCM宛先claim入口行列をvoice＞discord＞mic-testへ拡張し、Discord参加／受信開始の所有ウィンドウがclaim（参加前にclaim、失敗時解放、退出／切断／受信OFF／非同期ボイス終了で解放、所有者消失時は状態ポーリングで未claim時のみ再claim）する。mic-testはdiscord競合時に名前付き拒否（`pcm-target-discord-priority`）され奪取できず、Fluxer voice退出時はmic-testより先にdiscordへ復帰し、discord退出後にmic-testへ復帰する。bus252ホップ計数（転送先別forwarded・no-target drop・target-destroyed drop）を`pcmRouting`へ露出。証明: PcmTargetClaim 15 tests（行列1〜5）・desktop tsc合格。実機全門未了、実機NG台帳未閉。

- 2026-12-17 Discord通知既読・未読判定: Discord通知既読・未読判定（2026-12-17 14:23 JSTユーザー指示、HEAD `8528de2e` に対する未コミット・未ビルド）: メンション／DM／サーバー追加通知は既読・未読を判定し、ログイン外の間も含めて保持する。mainがポータブルdataへ通知台帳（`discord-notifications.json`、上限50件、原子的書込、失敗は名前付き計数）を永続化し、対象を開いた／画面上にあった通知は既読化されて再起動・再ログインの再生で再バッジしない。ログアウト／切断では台帳を消さず、次回ログイン時の追いつき走査（チャンネル別メッセージwatermark＋既知サーバー／DMチャンネル、走査上限200チャンネル・取得20件、初見は基準seedのみ）でログイン中に到着したメンション／既知相手DM／サーバー追加を未読として判定する。通知OFF期間は台帳・watermarkを空にして再判定せず、トークン入替／削除で台帳を消す。VC通知バッジ非保持とは別扱いで、ボイス通知は従来通りライブのみ・台帳に入れない。限界: 初見の相手からのDMはログイン中にBot APIで列挙できず追いつき対象外。証明: DiscordBotAdapter 136 tests・DiscordChatModel 52 tests・desktop tsc合格。実機全門未了、実機NG台帳未閉。

- 2026-12-17 PCM宛先ハブ: PCM宛先ハブ（2026-12-17 14:34 JSTユーザー指示・06指摘、HEAD `13202b12` に対する未コミット・未ビルド）: 単一Master OUTを宛先ごとに複製せず、bus毎宛先表（bus1 Master=voice＞mic-test、bus2直接共有=voice、bus252 Discord受信=discord＞voice）で分配し、discord claimはbus1/bus2宛先を決めずFluxer回路を吸わない。同種claimは先行所有者が勝ち第二ウィンドウは名前付き拒否（`pcm-target-same-kind-owner`）＋standby復帰で無条件置換しない。処理順序はFluxer優先（bus1/2同期転送、Discord送信tapは1 microtask遅延・順序保持・上限1000で超過は計数drop）。activityは窓所有（inCall/mic-test所有窓以外からの退出・gate・停止報告は名前付き競合計数で拒否、所有窓破壊で自旗のみ解除しエンジン再駆動、UI/メーター可視はsource×窓別）。入口行列1〜10＋activity所有4件をPcmTargetClaim 16 testsで証明、desktop tsc合格。実機全門未了、実機NG台帳未閉。

- 2026-12-17 フェーズゼロ新規監査A-1〜A-5/B-1〜B-4対応（HEAD 991baf7c、未コミット・未ビルド）: フェーズゼロ新規監査対応（06高2中高9中4、HEAD `991baf7c` に対する未コミット・未ビルド）: A-1 muted先行publishはpublish前にLocalAudioTrackをmute＋isMuted検証しAddTrack muted:true・sender disabledで開始、publish後も検証し不可ならfail-closed unpublish、リング側feed gateがmute確認前PCMをdrop・muted中無音置換・検証済みunmute後のみ実サンプルを通しmute失敗時も無送信。A-2 Master workletにstanding入力ASRCサーボ（±500ppm、Catmull-Rom補間、±100ppm×600秒合成でunderrun/trim/overflow 0）。A-3 Master専用AudioContext化＋statechange/devicechange/時計監視でcontext喪失時に再生成・muted再publish・意図復元再証明（48kHz不一致は1回再生成、2回目明示no-send）。A-4 gate epoch変化でworkletリングflush＋旧epoch drop計数しmute/PTT尾漏れを切る。A-5 seq/engineGeneration/gate epoch/gateOpenをmain→rendererへ伝播し未スタンプ/重複/逆転/旧epochをdrop計数、sender証明にchannelCount・duration/energy決定的ネガティブを追加。B-1 @discordjs/voice 0.19.2・opusscript 0.1.1を正確ピンし起動時形状契約probe（不一致は名前付き終端失敗・受信ブロック、counter契約はready判定）。B-2 RTP timestamp解析で欠落をフレーム化（最大3フレーム/パケット）、DTX無音分類、SSRCアンカー話者オフセット（RTCP不在のため絶対同期は不可と明記、再生FIFO維持）。B-3 opusscriptはdecode_fec到達不能でFEC不可を明記し偽FECなし、空入力デコードのlibopus PLCを実測採用（挿入フレームのみ計数、フォールバック計数）。B-4 適応jitter窓（p98スプレッド+20ms、30〜200ms、ギャップ時計は欠落seq束縛）。証明: app studio 348・Discord 158・desktop対象100 tests、desktop tsc合格。実機・実Discord・実SFU未確認、実機NG台帳未閉。

- 2026-12-17 B-5/B-6対応（HEAD 84dc0346に対する未コミット・未ビルド）: B-5はDiscord公式Voiceドキュメント（gateway v8、Select Protocolはアドレス/ポート/暗号モードのみ、RTCP/RTX/再送の交渉なし、AEAD rtpsizeにSRTCP鍵付け定義なし）と固定@discordjs/voice 0.19.2実コード（UDP送信はkeepalive/IP discovery/暗号化音声のみ、receiverは非Opus PT破棄）でNACK不可を確定し、投機的平文RTCP送信は禁止。損失天井（並び替え待ち30〜200ms・保持25pkt・宣言欠落最大3frame/pkt・隠蔽挿入+credit+FEC保留=宣言欠落・話者キュー30frame・PLC減衰3+無音2で破棄）をDISCORD_RECEIVE_LOSS_CEILINGへ固定し、receiveNackAvailable=false/receiveNackRequestsSent=0/receiveRtcpPackets/receiveUnrecoverableLostFramesを状態とDiscordモード診断へ露出。B-6は全話者フレーム（実音声/PLC/音量0含む）が合算前に話者別ゲイン→非有限0化→[-1,1]クリップを必須通過し、PLC元も浄化保存、話者別ピーク/underrun/非有限/クリップ診断と合計を露出。異常話者（NaN+5.0）隔離テスト含むDiscordBotAdapter 140・DiscordReceiveTimeline 22 tests合格、desktop tsc合格。実機・実Discord未確認、実機NG台帳未閉。

- 2026-12-17 A-6〜A-9対応（HEAD 84dc0346に対する未コミット・未ビルド）: A-6合成Masterトラック（userProvided・Microphone source）はvendored LiveKitのswitchActiveDevice除外＋setDeviceId/restart no-opでgetUserMedia実マイクへ置換されず同一性維持（単体2件）。A-7希望320kbps+RED+stereo+DTX無効をチャンネル上限（ギルド機能クランプ、接続時＋チャンネル編集時に配線）内へRED→ビットレート→stereo順で劣化（384k=REDのみ落とし320k維持、96/64k=上限まで下げstereo維持、32k=mono化）、実測ビットレート・RED実態（交渉mimeType）・plan/劣化をsender証明と診断へ露出。A-8 Master最終天井-1dBFSサンプルピーク（ソフトニー、TPではない）をミュート/PTTゲート後に適用し+6dB合算ピーク≤天井を単体証明、Discord合算にも同一天井、クリップは天井作動・メーターは天井後。A-9 main→renderer PCMはcredit（未ack8/窓・bus）+drop-oldestキュー4+preload消費後ack+250msリース回復で背圧制御し、200ms停滞で古い28フレーム破棄計数・回復時滞留最大12フレーム（60ms）を単体証明、pcmRouting.pcmCreditへ露出。証明: app studio+publish 360 tests・desktop studio 268 tests・cargo test --release 167 passed/1 ignored・desktop tsc合格（app tscは生成物欠落の既存エラーとOOMで未完）。要約文の更新は並行B作業との競合回避のため親へ委ね、両文書は規範節のみ同一文で更新。実機・実SFU未確認、実機全門未了。

- 2026-12-17 Linux実地試験第13回: Linux実地試験第13回（2026-12-17、HEAD `526434d4`、未コミット・Linuxビルドなし、VM疑似証明）: Master最終天井をPipeWire実駆動で証明（固定センターモノ+5.94dBFS入力でbus1/Discord bus253ともピーク0.891244≤0.891251・超過0、膝下0.5は0.499972で透過、render-loopbackは-12dB上限ちょうど0.125588、ゲート閉で完全無音、cargo 167合格）。PCMスタンプはengine stdout seq 0..7910単調・欠落重複逆転0・ゲート遷移で再始動なし、世代/gate epochはmainスタンプを単体＋配線追跡で確認（実Electron未確認）。ASRCサーボは実生成worklet合成±100/±500ppm×600秒でunderrun/trim/overflow 0、対照open-loopは枯渇。200ms停滞後の積分巻き上げバグ（starved凍結条件がtrickle回復で不成立、積分-427→+374・再整定約480秒）を実測し、ヒステリシス積分凍結ラッチで修正（停滞後積分84.8で学習継続、回帰テスト追加、worklet 21 tests合格）。天井CPU 0.04〜0.24%・ASRC約0.4〜3.0%/core（VMノイズあり）。180秒ソークRSS平坦・threads9/fds11不変・CPU約5.4%/core・欠落1。実HW・実Discord・実機ASRC未確認、実機NG台帳未閉。

## 2026-12-17 Linux実地試験第14回（HEAD be497e7d、未コミット・Linuxビルドなし）
- bus252共有合算天井: 2 null sink正規経路、生合算1.861→ピーク0.891251以下・超過0、全サンプル再構成誤差7.1e-08、PTT閉/膝下対照済み。合算前sanitize±1.5プラトー実バグ（100,018サンプル平坦化）修正、cargo 168合格。bus2は±1.0のみで天井なし＝04裁定残件。bus252番号はエンジンstdout=Discord送信合算、IPC=Discord受信再生の別ドメイン。
- StudioEngine parse層スタンプ断言12 tests新設。gate-ack仮解除中スタンプ開バグとbus253破棄無計数修正。stamp14/StudioEngine98/credit・claim21、desktop tsc合格。Discord 253/252 gateスタンプ不在は意味論裁定残件、discordMasterPcmDroppedFramesのStudioIpc転送残件。
- 600秒ソークRSS平坦・threads9/fds11・CPU約5.4%/core、seq欠落12はドライバパーサ欠陥でエンジン帰属未断定。1時間ソーク未実施。VM疑似証明のみ、実機NG台帳未閉・実機全門未了。

## 2026-12-17 Linux実地試験第15回（HEAD ce313d9f、未コミット・Linuxビルドなし）
- Linux実地試験第15回（2026-12-17、HEAD `ce313d9f`、未コミット・Linuxビルドなし、VM疑似証明）: bus253破棄計数をStudioIpc `pcmRouting`へ配線し、mainパーサ無言だった破損ヘッダ再同期・破棄バイト・未知バス・コールバック例外を名前付き計数、Discord遅延フラッシュ1件例外で残り全喪失する実バグを例外隔離で修正、bus2ゲート落ち/送信オフDiscord無言ドロップ計数（128 tests・tsc合格、pcmRouting表示消費者は未確認で表示主張なし）。soakドライバ増分パーサ欠陥（未完成パケット破棄）を共有fxp2_parserで修正し合成全分割5809通り等で証明、300秒PipeWire再走seq 0..58594欠落重複逆転0・バイト厳密一致・短読み17回でも無欠落で第14回欠落12はドライバ帰属確定（300秒bus1のみ）、RSS 7,076kB平坦・threads9/fds11・CPU約5.8%/core。bus2 -1dB天井は裁定メモ用意（現状維持推奨・二重整形注意）し04裁定/io判断待ちで未実装、253/252ゲート刻印不在とMaster上流sanitize ±1.5平坦化も設計裁定残件。実HW・実Discord未確認、実機NG台帳未閉。

- 2026-12-17 Linux実地試験第16回（HEAD 7f43ab87、未コミット・Linuxビルドなし）:Linux実地試験第16回（2026-12-17、HEAD `7f43ab87`、未コミット・Linuxビルドなし、VM疑似証明）: pcmRouting表示消費者を新設（共有契約StudioPcmRoutingContract単一源泉＋パーサ、producer 1本化し登録副作用のないengine statusにもsnapshot、設定「音声ブリッジ診断」6行で宛先bus1/2/252・転送/宛先なし・破損再同期・遅延例外・credit破棄を表示、核カウンタ0常時表示・malformedは0埋めせず名前付き未知、material key除外でがたつき回帰防止）。Discord遅延フラッシュをDiscordPcmDeferredQueue単体化し実挙動10 tests（例外隔離・上限流入破棄・Fluxer同期優先・送信再確認）。バグ修正: targetStealsPreventedポーリング回数化→窓/エピソード毎1回、applied=0 ackがcredit lease延命、logger例外隔離漏れ。1200秒マルチバスソーク（1時間ではない）bus1 227,571・bus2 191,563・252+253結合227,571全seq欠落重複逆転0・garbage0、共有ON/OFF/復帰3切替のみ、競合区間t60-300sは実時間不足（総12,429pkt）だがt300-1140sは不足16pkt、RSS平坦・CPU約6.7%/core。Rust実バグ3件修正: リサンプラsinc→高速路で既出16フレーム再送＋入力レート4k-768kクランプ、補償遅延線再有効化で陳腐音声最大2秒再生、申告レイテンシ溢れ/報告不一致（飽和加算＋96,000単一定数）。証明: desktop631・app studio361・cargo170 tests、desktop tsc合格。裁定残件（bus2天井・±1.5・253/252刻印）未変更、1時間ソーク・実描画・実HW・実Discord未確認、実機NG台帳未閉。

## 2026-12-17 Linux実地試験第17回（HEAD 9d8fb42e、未コミット・Linuxビルドなし）
- クリーン900秒ソーク（1時間ではない。ドライバ `~/workspace/fluxer-portable/hidden/pipewire-env/soak_round17_driver.py`、ログ同所 `round17-soak900-clean.log`）: 定常t30-900 bus1 173,997/174,000pkt（不足3pkt=15ms、17ppm）、26/29区間が厳密6000、tickLate最大4.66ms、全バスseq欠落/重複/逆転0、252+253 179,985、998,877,264 bytes=515,949×1936厳密一致、garbage/invalid 0。RSS位相平坦8,176→8,500kB（段差は再構成時のみ）、threads/fds 12/15へ復帰、エンジンCPU 7.40%/core。ホスト負荷3.88まで上がっても区間厳密だったため第16回不足は並行コンパイル/テスト競合へ帰属。厳密な不足0は未証明。遅れティック再同期は設計上、遅れた分だけ音声時間を恒久的に失う（追いつきバーストで陳腐音声を再生しない代償）。無音ギャップの帰属はpaplay 120秒WAV境界とt600/t720再構成が重なり曖昧なまま。
- Rust: `editor_load_attempts` を上限256・挿入順にし、構成中署名（最大48）は保護、追い出しは `editorLoadAttemptEvictions` で計数。TickLateStats累計カウンタ（回数・合計ms・喪失ティック、区間最大 `tickLateMs` は従来通り）。実バグ2件: 内蔵バイパスの陳腐状態（無音入力でEQ尾ピーク0.49982473→修正後0.0、gate/compもリセット）、補償遅延線がidle/不在中に凍結し最大2秒の陳腐音声を再生し得た→liveな線のみ保持。最適化は計測して不採用: グラフキャッシュ割当 10.21-10.31→10.38-10.49µs/blockで悪化したため差し戻し。cargo 174合格/2 ignored。
- TSミラー（最終化）: `tickLateCount`/`tickLateTotalMs`/`tickLateLostTicks`/`editorLoadAttempts`（現在件数であり累計ではない）/`editorLoadAttemptEvictions` を StudioEngine.ts の型・latency-diagnosticsパーサwhitelist（欠落は未知のまま0捏造なし、小数/負/文字列カウンタは項目単位で破棄、合計msのみ小数可）・保持（破棄報告では後退/消滅しない）・設定のレイテンシ診断へ配線。表示は喪失/追い出しがある時だけ「エンジン起動後累計」1行（区間値と誤標記しない、0/未報告は非表示）、material keyはlatencyDiagnostics除外のままでがたつき回帰なし。パーサ現在/欠落/malformed＋表示テスト追加（StudioEngine 99・LatencyDiagnostics/MixerRenderStability 19 tests合格、desktop tsc合格）。
- TSバグ10件: claim再要求の偽 `claimed:true`、steals-prevented計数の捏造、releaseKind復帰の無計数、credit overAck計数、pcmRouting契約の不可能なバス種別/小数カウンタ、Discordユーザー別音量一括同期 merge→replace、通知台帳診断消費者＋`loadFailures`/`catchupSkippedCapChannels`/`sinkExceptions`、placeholder `requestFrame` 欠落時のfail-closed、設定material key衝突のJSON構造化＋時計逆行時のdue、worklet `partialFrameSamples` 計数。
- TS最適化採用: FXP2パーサ magic fast path＋整列 `Float32Array.slice`。20,000pkt中央値 1pkt/chunk 203.7→121.8ms、8: 200.9→104.2ms、32: 230.9→74.5ms。VMノイズが大きく実節約は<約0.5%/coreで、主価値は二次走査の除去。証明: desktop 683/685（DiscordCache実時間flake2件、再走36/36）・app 582・desktop tsc合格。
- 残件: 裁定3件（bus2天井・±1.5・253/252刻印）未変更、通知読込失敗ラッチの保存が既存台帳を上書きし得る（現状計数のみ）、catchup 20件超の順序未検証、1時間ソーク未実施、実HW/Wayland/実VST3/実Discord/実Electron未確認、実機NG台帳4件未閉・実機全門未了。ビルド可否は2026-12-17 15:07 JST指示（問題点が残る間ビルドへ移らない）により、裁定残件が残るため06監査/04裁定の判定後。VM疑似証明のみで実機合格扱いしない。

## 2026-12-17 Linux実地試験第18回（HEAD d8fad777、未コミット・Linuxビルドなし）
- Linux実地試験第18回（2026-12-17、HEAD `d8fad777`、未コミット・Linuxビルドなし、VM疑似証明）: 第17回残件2件（通知台帳読込失敗ラッチの上書き、catchup 20件超の順序未検証）に対応（上書きと順序は閉鎖、20件上限の限界は下記残件として計数）。通知台帳読込失敗: 読めなかったディスク台帳を既定値で上書きしない不変条件化。破損JSONは原本を一意な`.corrupt-…`へ隔離（既存隔離を上書きしない）してからのみ新規書込可、隔離rename失敗時は保存ブロック継続、破損バイト内の未読は部分JSON推測で救済せず手動回復のみ。IO失敗（ENOENT以外の読込失敗）は保存をブロック＋計数し、保存前・catchup時の再試行で読めたらその間のメモリ上通知とディスク台帳をmerge（一時ロックで旧未読も新通知も失わない）。未読込中はlive watermarkを未判定区間の先へ進めず、catchup走査自体を計数してスキップ（基準seedで未判定区間を飛び越えない）。明示破棄（トークン削除／通知OFF）のみ未読込ファイルの上書きを許し、後の読込で破棄済みを復活させない（トークン削除はDMチャンネル含み、後の通知OFFで降格しない）。カウンタ追加: `loadIoFailures`/`loadCorruptQuarantined`/`loadQuarantineFailures`/`loadRecoveredAfterFailure`（実際にparseできた回復のみ）/`savesBlockedUnloaded`/`catchupSkippedLedgerUnloaded`/`catchupTruncatedChannels`/`catchupPossiblyTruncatedChannels`。catchup順序: 導入済みdiscord.js契約はREST配列順のCollection複写のみで返却順も`after`ページのアンカーも約束しないことを実コードで確認し、ページをid dedupe＋snowflake明示ソート（等号0を返す全順序`compareDiscordSnowflakes`、旧comparatorは0を返さなかった）してから判定、watermarkは取得最大id。シャッフル／逆順／重複入りページで判定同一。20件上限の限界は分離命名: truncated（満杯ページ最大がlastMessageId未満、watermarkは取得最大までで次回ログイン再開＝遅延であって喪失ではない）、possibly-truncated（満杯でlastMessageId到達または比較不能。ちょうど20件と最新アンカーで下部ギャップを隠すページは契約上区別不能。watermarkを止めると毎ログイン同じページで進まないため取得最大まで進め、隠れたギャップがあれば再判定されない喪失として計数しcompleteと報告しない）。隣接修正: 履歴`listDiscordMessages`の`reverse()`（最新順前提・未検証。最古順ページは逆表示、シャッフルは崩れたまま）を同一`compareDiscordSnowflakes`による最古順明示ソート`sortDiscordHistoryMessagesForDisplay`へ置換（意図した表示順は維持、安定ソートで同idは取得順保持、桁違いsnowflakeで辞書順と逆になるケース含むテスト追加）。Rustバグ: pw-dumpフォールバック列挙が素のJSON parseで、グラフ変化時の第2配列追記（trailing characters）でアプリがピッカーから消えた→`parse_pw_dump`経由。列挙ツール出力上限stdout 64MiB／stderr 64KiB（EOFまで排水し子を詰まらせず、超過は切り詰め列挙を完全とparseせず名前付き拒否、不正UTF-8はlossyで列挙全体を捨てない）。VST3 MemoryStream: ベンダー制御seekのi64溢れ（debug panic／release巻き戻り）を飽和＋状態上限クランプ、write上限判定の飽和加算、終端外0バイト読込で範囲外ポインタを形成しない（Linux実テスト、WindowsミラーはCI未検証）。base64: パディング後のゴミ（接合された尾）と途中切断quantumを拒否し、接頭辞を保存状態として無言復元しない。TSバグ: LowSpecCapsの遅着getStateスナップショットがpush済み状態（自動劣化）を巻き戻した→push後はスナップショット不適用。IntersectionObserverは1コールバック内の複数レコードで最古`entries[0]`を読んでいたため、フレーム内に出て戻るとメーターが死んだままラッチ→最新レコード使用。証明: cargo 178合格・DiscordBotAdapter 151 tests（150＋履歴ソート1）・app対象LowSpecCaps/DynamicDisplayVisibility 11 tests・desktop tsc合格（app自前のvitestはローカル未導入でdesktopのvitestバイナリ＋app設定で実行、正規app vitestはCI）。残件: 裁定3件（bus2天井・±1.5・253/252刻印）未変更、possibly-truncatedの隠れギャップ喪失は計数のみで回復なし、破損台帳内の未読は手動回復のみ、1時間ソーク未実施、実HW/Wayland/実VST3/実Discord/実Electron未確認、実機NG台帳4件未閉・実機全門未了。ビルド可否は2026-12-17 15:07指示により裁定残件が残るため06/04判定後。

## 2026-12-17 Linux実地試験第19回（HEAD 2a4f5967、未コミット・Linuxビルドなし）
- Linux実地試験第19回（2026-12-17、HEAD `2a4f5967`、未コミット・Linuxビルドなし、VM疑似証明）: StudioUiState書込黙殺を修正（IPC前pending消去＋catch黙殺＋{ok:false}/{persisted:false}未検査、読込失敗をuiState無しと誤認して陳腐ミラー上書き、load前patchでload不走行/キー喪失）。確認定義を明示し失敗snapshotを新変更の下へ保持、有限backoff 1/2/4/8秒・5試行上限、localStorageジャーナルで終了後も次回再生（他窓バイト不消去・quota/破損計数）、読込不明時は一切書かず移行は積極的不在のみ、設定診断1行へカウンタ/理由（値なし）。入口行列22 tests。EQ切替は単発type/enable/slope既存10msフェードで無クリック実証する一方、バイパス0.357（傾斜55倍）・フェード中再切替0.136・無効セクション変更の沈み込み・低域f32係数平滑化永久停止（DC0.2467停止）の実バグ4件を統一クロスフェード（現在ブレンド→新チェーン10ms、ドライ恒等、レイテンシ0）＋停止スナップで修正し通常傾斜水準・無効変更サンプル完全一致・低域目標正確到達、定常チェックサム不変。追加入力OFF内蔵状態凍結とencode_pcm_frame固定前提（u16巻き戻り）も修正。TSバグ: VST3スキャンキャッシュLRU逆転、キャッシュ破棄保存失敗で旧復活、同一classId複製への無条件付け替え＋保存失敗無音、SWR同期throwでpendingリーク、Monitor/プレースホルダタイマーリーク2件。dead TS ResamplerはSPEC明記の参照実装のため削除せず。証明: StudioUiState22含む91・desktop55・app17・cargo182合格/2 ignored、desktop tsc合格。残件: 裁定3件（bus2天井・±1.5・253/252刻印）、StudioEngine stdin backpressure設計、コンプ/ゲート/VST3バイパス瞬時、1時間ソーク未実施、実HW/Wayland/実VST3/実Discord/実Electron未確認、実機NG台帳4件未閉・実機全門未了。ビルド可否は2026-12-17 15:07指示により裁定残件が残るため06/04判定後。

## 2026-12-17 Linux実地試験第20回（HEAD a521779a、未コミット・Linuxビルドなし）
- Linux実地試験第20回（2026-12-17、HEAD `a521779a`、未コミット・Linuxビルドなし、VM疑似証明）: StudioEngine stdin背圧を有界ライター化（write false後はdrainまで最新意図のみ、configure/activity/always-on-top/ping各1・editorスロット別最終意図64上限名前付き拒否、flush順序configure→activity→editors→aot→ping、shutdownは終端で即書込、世代破棄非再生、stdinBackpressure計数露出。実子プロセス600ms未読で保留3件・回復後最新のみ、11 tests、対象125 tests）。バイパスクロスフェードをiCOMP/iGATE/iLIMIT/VST3へ拡張（共通BypassMix 10ms・生ドライ・レイテンシ0・収束ビット同一、段差0.19〜1.0→通常傾斜約0.0065、フェード中故障はfail-closed無音でドライ漏れなし、収束バイパスではVST3未実行、ロード時バイパス初回unbypass穴も修正、cargo 187合格/2 ignored）。バグ4件: LinuxプラグインパスへWindows大小文字/バックスラッシュ規則誤適用、VST3 bundle fingerprintが壊れたsymlink1件で全滅＋moduleinfo更新不可視、括弧付きclassIdブラックリスト不一致、Linuxツールtimeoutをヘルパーのパイプ保持で突破。残件: 裁定3件（bus2天井・±1.5・253/252刻印）、レイテンシ補償ディレイ変更フェード、EQホット信号継ぎ目、リミッタenable即時、stdin診断UI消費者、1時間ソーク未実施、実HW/Wayland/実VST3/実Discord/実Electron未確認、実機NG台帳4件未閉・実機全門未了。ビルド可否は2026-12-17 15:07指示により裁定残件が残るため06/04判定後。

- 2026-12-17 Linux実地試験第21回（HEAD `d59f0af8` に対する未コミット・Linuxビルドなし）: レイテンシ補償ディレイ再ターゲットを同一バッファ内タップ10ms smoothstepクロスフェード化（段差最大1.0000→≤0.0066、確定後サンプル正確・ビット同一、チェーン後タップのみでドライ混入なし）＋補償ライン常時駆動で初回有効化の無音・段差解消、EQホット信号継ぎ目0.5000→0.0016（±1.5境界不変）、リミッタenable/disableをdB線形10msフェード、ゲートrangeを既存平滑化へ、cargo 190合格/2 ignored。engine stdin背圧診断UI消費者: 共有契約StudioEngineStdinContract＋parser（malformedは名前付き未知・ゼロ埋め禁止・改名はコンパイルエラー）、既存engineStatus読みへ相乗りし設定音声ブリッジ診断へ2行（17種到達可能・material key除外・行数不変でがたつき防止）、app新規11・desktop stdin13 tests、desktop tsc合格。バグ3系統: エディタキュー32件無言ドロップを最新意図＋最古追い出し名前付きイベントへ、editor_options無制限成長剪定＋位置ラップ拒否、範囲共有クロップを真の交差化し未選択領域配信・NaN通過をfail-closed。残件: 裁定3件（bus2天井・±1.5境界・253/252刻印意味論）、範囲共有凍結フレーム継続配信の裁定、ライン年齢超補償の到達段差、1時間ソーク未実施、実HW/Wayland/実VST3/実Discord/実Electron描画未確認、実機NG台帳4件未閉・実機全門未了。ビルド可否は2026-12-17 15:07指示により裁定残件が残るため06/04判定後。

- 2026-12-17 Linux実地試験第22回（HEAD `88d052c2` に対する未コミット・Linuxビルドなし）: Linux実地試験第22回（HEAD `88d052c2` に対する未コミット・Linuxビルドなし）: 範囲共有クロップnull/ソース映像なし時は凍結フレームを配信せず最後の有効寸法で黒塗り＋名前付き状態（black-crop-invalid/black-source-unavailable/ended-source）＋カウンタ公開、自動復帰、ソース終了は明示終了（RegionCrop 12 tests）。Rust: iEQ HP/LP共振ピークをフィードバック/自己キャプチャ静的上限へ計上しLoopGainGuard負allowanceを拘束（-12dB保証のEQ単独破りを閉鎖）、Linux VST3無音プラグインの前ブロック再生を出力事前ゼロ化＋silence flag尊重で解消、param editキュー最新意図合体、プラグイン自己申告バス/クラス数上限、configure/activityのプロファイル再パース一本化でconfigure約2.6倍・activity約18倍（計測採用）、cargo 195合格/2 ignored・windows-gnu check合格。TS: DM解決失敗コード別Mapを64件上限＋other集約＋非負安全整数のみ受理、共有IntersectionObserver同一コールバック二重購読/古い解除/observe例外残留を修正、FloatingUnreadIndicatorsの観測集合をMutationObserverで現在子要素へ常時一致、Viewport再生登録例外ロールバック（DiscordBotAdapter 153・SharedIntersectionObserver 7 tests、desktop tsc合格）。残件: 裁定3件（bus2天井・±1.5境界・253/252刻印意味論）、範囲共有黒塗り状態の送信者UIバッジ未実施、Linux VST3 performEdit未配線・kIoChanged形状再読なし、prefetch無言破棄・SWR429保持行上限、1時間ソーク未実施、実HW/Wayland/実VST3/実Discord/実Electron描画未確認、実機NG台帳4件未閉・実機全門未了。ビルド可否は2026-12-17 15:07指示により裁定残件が残るため06/04判定後。

- 2026-12-17 Linux実地試験第23回（HEAD `353c754d` に対する未コミット・Linuxビルドなし）: Linux実地試験第23回（HEAD `353c754d` に対する未コミット・Linuxビルドなし）: Linux VST3 performEditを配線（分離型コントローラのエディタ編集が破棄されinputParameterChangesがnullだった→パラメータ毎最新意図合体キュー経由でsample 0点としてプロセッサへ、try_lock+swapで音声スレッド非ブロック、非有限編集は共有キューで破棄し最後の有限意図保持）。VST3 processの毎ブロック割当（通常ステレオ4割当/ブロック）を事前確保バッファ＋パラメータ変更プールで定常状態ホスト側割当0へ（ピーク超過時のみ一度成長し保持、ベンダ内部割当は対象外、Windows側は従来通り）。aux出力全チャンネル単一スクラッチ共有の上書き、poll_latency_changeのnull逆参照とkIoChanged無視（バス数再読・チャンネル1..=8クランプ・バッファ再構築）、バッファ長不足panicをfail-closedへ。pw-record対象消失は実測で無言無音より悪く、孤児化したpw-recordが既定ソースへ再リンクして再起動アプリ/モニター/マイクを誤捕捉し続けた→node.dont-reconnect=trueで対象死・不存在時に名前付き終了、1秒周期validator（serial+PID+class+リンク状態+identity+自己ツリー再検査、無効で子をkill/reapし有界backoff再解決）、確認前音声は有界保留し未確認の無音を健全証明にしない、対象はserialのみ（名前/id再利用・serial 0拒否、最低serial決定的選択）、PID identity（start-time+comm）でPID再利用誤捕捉を拒否し新PID再起動は自動捕捉せず再選択を明示、子プロセスは全経路kill+wait、相対PATH実行拒否。TS: Discord prefetch破棄/失敗を名前付き計数（queue上限64・空id・warming失敗・セッション跨ぎqueueクリア、hover失敗計数）、SWR 429保持行上限256で有効なnotBeforeを落とさない（期限切れ優先追放、全行有効時は最早期限をgate全体へ統合し計数）、SwrCache同時ロード後の上限超過残留をsettle時再evict＋背景更新失敗計数、範囲共有黒塗りの送信者UIバッジ（1秒持続後のみ理由名表示、VoiceControlBar隔離チップ＋ミキサー警告＋設定診断固定1行、material key除外でがたつき防止）。証明: cargo 209合格/2 ignored・desktop DiscordCache41+DiscordBotAdapter155・app RegionCrop14+StudioBridgeDiagnostics62+MixerRenderStability7 tests、desktop tsc合格、git diff --check合格。残件: 裁定3件（bus2天井・±1.5境界・253/252刻印意味論）、Linux input_events/process_context null（テンポ依存プラグイン）、Windows VST3毎ブロック割当、pw-record validatorの間接リンク/同一アプリ二重捕捉時の検出限界・新PID自動再捕捉は名前保持の設計判断、1時間ソーク未実施、実HW/Wayland/実VST3/実Discord/実Electron描画未確認、実機NG台帳4件未閉・実機全門未了。ビルド可否は2026-12-17 15:07指示により裁定残件が残るため06/04判定後。

- 2026-12-17 18:26 JST クリティカル再現ハーネス構築（HEAD c1a9b6d6、未コミット・未ビルド）: `hidden/critical-harness/` にSFU合成・PCM注入（FXP2）・RTP再生（13シナリオ＋JSONL）・計数回収（断線候補名指し）・がたつき計測（material-gateモデル＋実機layout-shiftスニペット）を構築、`run-all.mjs` 5系統全合格（exit 0）。合成証明のみ、実機NG台帳4件（Master不達/Discord受信/共有画面/がたつき）未閉・実機全門未了。共有画面は合成対象外。次は対応表付き06再監査。

- 2026-12-17 Windows適用（HEAD 6adc48cbに対する未コミット・未ビルド）: Linux rounds 13-23知見のWindowsミラー精査で、共有単一源（MemoryStream seek・バス/クラス上限・blacklist正規化・ceiling/ASRC/stamp/hub）は適用済みを確認。実gapを修正: VST3 process毎ブロック割当を事前確保＋パラメータ変更プールへ（try_lock+swap、auxゼロ埋め削除、null/短バッファfail-closed、異常バス数時は旧形状維持）、チャンネル数1..=8クランプ、param edit poison継続、process loopback対象同定（pid+生成時刻+イメージ名、全再open前再検証＋1秒watch、終了/pid再利用/同定不能/自ツリーは名前付き終端拒否・既定代替なし）。ハーネスrun-all.mjs 5系統全合格（合成のみ）。証明: windows-gnu check（--tests含む）合格・Linux cargo 209合格/2 ignored・git diff --check合格。Windows実行・実プラグイン・実WASAPI未検証、実機NG台帳4件未閉・実機全門未了。次は対応表付き06再監査、全通過後にのみビルド判断。

- 2026-12-17 .83ビルド失敗診断（run 50023167483、未コミット・再ビルドなし）: 両arch JS unit tests Step9でStudioEngine.stamp.test.ts:435のみ失敗（app853合格・desktop723合格/1失敗）。根本は製品でなくテスト絶対値断言で、Windows .cmdラッパーkill後にnode孫プロセスが陳腐PCM chunkを出し続けstaleEnginePcmChunksDroppedがx64 46・arm64 43となった（陳腐破棄は作動）。注入前後を同期測定し厳密に+1を断言へ修正し、疑似エンジンはstdin EOFで終了。証明: stamp 15 tests・desktop tsc合格。実機NG台帳4件未閉・実機全門未了、再監査全通過後にのみ再ビルド。
- 2026-12-17 ツリーkill終了証明追加（HEAD 1cf50a35に対する未コミット・再ビルドなし）: respawnテストは疑似エンジン実pid（Windows .cmd背後のnode孫）を記録し、Windowsはtaskkill /PID <wrapper> /T /F、POSIXは直接SIGKILLでツリーを殺し、ラッパー終了かつ記録pid不存在を証明してから再起動世代を見る（孤児PCM注入なし、陳腐注入は差分厳密+1維持・下限緩和なし）。同型点検: 外部killする実プロセス試験は当該テストのみで、StudioEngine.test.tsの疑似エンジンは自らexit／shutdownコマンドで終了（250ms、killタイマ2000ms前）、StudioEngineStdin.test.tsはnode直接起動、絶対値1断言は合成注入のみ。証明: stamp 15 tests・desktop tsc合格（Linux実走、Windows taskkill経路はCI未検証）。実機NG台帳4件未閉・実機全門未了、再監査全通過後にのみ再ビルド。
- 2026-12-17 同型sweep（HEAD b8d20240に対する未コミット・未ビルド）: ラッパーspawnはStudioEngine.test.ts疑似エンジン（30件、Windows .cmd）とstamp respawnテストの2系統、外部killはstampのみ、Stdinはnode直接起動。StudioEngine.test.tsのafterEachに実pid記録＋stdin EOF終了＋生存時ツリーkill（Windows taskkill /T /F・POSIX SIGKILL）＋全記録pid不存在証明を追加し、孤児孫プロセスの後続汚染を構造的に排除。絶対カウンタは実プロセス経由では下限/差分化済み（spawnRetries>=1・restartCount>=5等）で、残る絶対値は合成注入・純粋関数のみ。証明: 対象3ファイル127 tests合格（Linux実走、Windows taskkill経路はCI未検証）。実機NG台帳4件未閉・実機全門未了。

- 2026-12-17 Linux実地試験第24回（HEAD `5d8674e6` に対する未コミット・Linuxビルドなし）: Linux実地試験第24回（HEAD 5d8674e6に対する未コミット・Linuxビルドなし）: Linux VST3 processのinput/output_events・process_context nullを空IEventList＋実ProcessContext（48kHz・120BPM・4/4・サンプル前進・bar floor）へ、0バス時もinputs/outputs非null化。リサンプラfast↔sincの17フレームレイテンシ段差がドリフト制御リミットサイクル（600秒1205遷移）を生んでいたのを両モード定常17フレーム（0.35ms）へ統一し2遷移へ、sinc内側ループ約13%・graph plan 110→14ns等の計測最適化採用。TSバグ4件: Discord通知台帳watermark/DM無制限をLRU 1000/200＋破棄計数・診断表示＋削除チャンネル掃除、subscribe失敗latchで受信/バッジ永久死を成功後latchへ、画面共有leaseタイマー残留停止、SessionScheduler originマップ剪定。証明: cargo 214合格/2 ignored・desktop 158・app対象115 tests・desktop tsc合格。残件: 裁定3件（bus2天井・±1.5境界・253/252刻印意味論）、Linux IHostApplication未移植・MIDI未配線、Windows bar_position追随、1時間ソーク未実施、実HW/Wayland/実VST3/実Discord/実Electron未確認、実機NG台帳4件未閉・実機全門未了。

- 2026-12-17 Linux実地試験第25回（HEAD `275a4073` に対する未コミット・Linuxビルドなし）: Linux実地試験第25回（HEAD 275a4073に対する未コミット・Linuxビルドなし）: Linux VST3 IHostApplicationをWindows実装から移植（getName/createInstance IMessage・IAttributeList、IPlugInterfaceSupport、factory setHostContext、component/controller initializeへ同一host、IConnectionPoint両方向connect/disconnect、結合型controller二重terminate修正、hostContext診断）。ProcessContextを共有モジュールへ一本化しWindows bar_position_music 0.0固定をLinux同一の小節頭floorへ追随（他フィールド乖離なし、saturating加算統一）。TSバグ3件: FavoritesCopier同一設定reconfigureで実行中コピー結果が無言破棄され再投入されないlatch、GatewayClient heartbeat_interval無クランプ（極小/タイマ範囲超で洪水）を1000〜300000msへ、DesktopInstanceCertificates problemsマップ無制限を256上限＋最古破棄へ。証明: cargo 218合格/2 ignored・desktop vitest 733・desktop tsc合格・windows-gnu check合格。残件: 裁定3件（bus2天井・±1.5境界・253/252刻印意味論）、Linux MIDI未配線・IPlugFrame/IRunLoop未実装、DesktopTrustedCertificates worker timeoutなし（未証明）、1時間ソーク未実施、実HW/Wayland/実VST3/実Discord/実Electron未確認、実機NG台帳4件未閉・実機全門未了。

- 2026-12-17 音声デバッグ欄（未コミット・未ビルド）: 音声デバッグ欄（2026-12-17 20:50 JSTユーザー提案、未コミット・未ビルド）: 開発者モードのユーザー右クリック「ユーザーをデバッグ」直下に非操作の音声デバッグ欄を表示し、送信トラック有無・Master OUT PCM到達・publish試行/成功・活性化試行/証明/失敗・送信状態と鮮度・gate拒否と内訳・localEgress（SFU確認ではない明記）・エンジン稼働/ready/再起動回数・共有状態を1Hzでその場確認できる（ユーザー/チャンネル/デバイス名・生エラー文は表示せず理由ラベルは許可形状外をotherへ畳む）。通常ユーザーメニュー・ギルドメンバー・グループDM・ボイス参加者メニュー（データ駆動カスタム表示項目新設、ボトムシート同描画）で同一欄。証明: AudioDebugFormat 3 tests合格・変更6ファイル構文確認。実表示・実機未確認、実機NG台帳4件未閉・実機全門未了。

- 2026-12-17 マイクテスト返し到達・ボイス/共有不達フェーズゼロ（HEAD `5bcf6d2a`に対する未コミット・未ビルド）: マイクテスト返し到達・ボイス/共有不達の経路差フェーズゼロ修正（2026-12-17 20:45 JST実機報告、HEAD `5bcf6d2a`に対する未コミット・未ビルド）: マイクテスト単独はsend_liveでないためミュート/PTT/masterSendBlocked/gate-ackの送信ゲートを迂回してMaster OUTが聞こえ、通話無音と両立する差分を特定。既知の閉ゲート（ミュート中/PTT未押下/送信ブロック中/ゲート未確認）はマイクテスト欄に理由名付きで「返しが聞こえても通話には送信されません」と表示し、未知初期値は誤警告しない。publishedでも未readyなMaster（PCM鮮度あり・ゲート開・bridge内要因）が持続/活性化失敗を重ねた場合は同一bridge再試行で固着せず、15秒間隔下限でfresh bridgeへ強制再起動する（意図的ミュート/PTT/ブロック・外部要因では再起動しない、計数露出）。共有bus2 AudioContextにもMaster同等の健全性回復（closed/クロック凍結/猶予超過suspended/レート不一致1回）を追加し、旧共有を先にunpublishしてmuted再publish＋placeholder再提示する（Masterバス不干渉、計数露出）。証明: StudioBridgeLifecycle 51・StudioPcmBridge 46・StudioVoiceGate/MicTestUnavailableReason 31・StudioVoiceGateReload 4 tests合格。実機未検証、実機NG台帳4件未閉・実機全門未了、問題解決までビルド禁止。

- 2026-12-17 音声デバッグ欄拡張（未コミット・未ビルド）: 音声デバッグ欄（2026-12-17 20:50 JSTユーザー提案・20:53 JST拡張指示、未コミット・未ビルド）: 開発者モードのユーザー右クリック「ユーザーをデバッグ」直下に非操作の音声デバッグ欄を表示し、制限なしに原因究明へ必要な全問題情報を省略せず1Hzでその場確認できる。要約（送信トラック有無・Master OUT PCM到達・publish試行/成功・活性化試行/証明/失敗・送信/共有状態と鮮度・gate拒否全内訳・localEgressはSFU確認ではない明記）に加え、送信/共有状態全項目・join/activity/bridge/PCM/gateホップ計数・publish/活性化/reconcile/gate開放証明/gate ack（renderer+owner）/gate希望値全計数・エンジン全状態（levels・無音警告・スロット故障・レイテンシ・分離証明/抑止・activity・PCM parser/credit/routing・stdin背圧・取得ホップ計数）・Discord全状態（ログイン/ボイス/送信証明/Opus/DAVE・受信UDP/reorder/復号/PLC/FEC/sink/再生証明・通知台帳等。取得はclaimを動かさず秘密も復号しない副作用なし読み取り）・画面共有報告/lease・範囲共有・共有相手到達・ネイティブ捕捉・マイクテスト返し・Monitor・標準入力同期・入力レベル理由・メーター証明・設定画面描画・経路レイテンシ・UI状態保存を、欄内スクロールで全件表示する。個人情報・認証情報は表示しない: 名前/ID/パス/URL/プロセス・デバイス名/生エラー・メッセージ文/token・secret等の項目は除外し、IDキー付き内訳は匿名化して計数だけ残す。不明は0/なしと区別する。通常ユーザーメニュー・ギルドメンバー・グループDM・ボイス参加者メニュー（データ駆動カスタム表示項目、ボトムシート同描画）で同一欄。証明: AudioDebugFormat 4 tests合格・変更ファイル構文確認・desktop tsc合格（biomeはplugin欠落で未証明）。実表示・実機未確認、実機NG台帳4件未閉・実機全門未了。

- 2026-12-17 Linux実地試験第26回（HEAD c1677665、未コミット・Linuxビルドなし）: Linux実地試験第26回（HEAD c1677665に対する未コミット・Linuxビルドなし）: Rustはpoison Ring証明カウンタ・pw-record確立証明のフレーム到達前発行・メーター/RMS非有限・VST3 addPoint/属性リスト無制限・ViewRect overflow・refcount非atomic/QI nullを修正しcargo 222合格/3 ignored。desktop TSはAccountEngine/NativeGateway preloadラッチ・子ウィンドウ権限復活・同一パス同時ダウンロード競合・背景メディア旧形式残留を修正。appはDesktopSourceLoader無期限ラッチ・pointercancelドラッグ漏れ・LocalMonitor開始無期限/ジェスチャ漏れを修正。対象tests合格、実機NG台帳4件未閉・実機全門未了。 並行作業（DesktopTrustedCertificates・IPlugFrame/IRunLoop・未追跡テスト2件）は本回対象外で混在。残件: 裁定3件、Windowsミラー判断（addPoint/属性/refcount）、1時間ソーク、実HW/Wayland/実VST3/実Discord未確認。

- 2026-12-17 Linux実地試験第26回追加（HEAD `88cbaaa6` に対する未コミット・Linuxビルドなし）: 第26回追加（HEAD 88cbaaa6に対する未コミット・Linuxビルドなし）: Linux VST3 IPlugFrame/IRunLoopを配線（setFrame→attached、timer/fd登録上限64/64・refcount・pump service、resizeはeditor thread同一callstack onSize・他thread最新意図キュー、teardown順序固定）しeditor ViewRect overflowを両OS saturating/clamp統一、pan/天井定数はビット同一で計測効果はVMノイズ範囲と明記。desktop TSはTrustedCertificates worker 15秒timeout＋失敗非恒久化・forget/cleanup即settle、SystemTrustVerifier空結果非キャッシュ＋64 LRU、FavoritesCopiesIpc waiter除去＋上限64、preloadラッチ回復を修正。appはミキサーmaterial keyから揮発カウンタ/age/gate/clipを除外しJSON構造化（がたつき防止）、LastFrame/Scroll/StreamAudioPrefs等の無制限マップ上限・listener refcount/例外隔離を修正。証明: cargo 228合格/3 ignored・desktop対象13・app対象566 tests・desktop tsc合格。残件: 裁定3件（bus2天井・±1.5・253/252刻印）、Linux MIDI未配線・IRunLoopはframe経由のみ、Set型listener同型sweep、NotificationsIpc/MacTcc残件、1時間ソーク未実施、実HW/Wayland/実VST3/実Discord/実Electron描画未確認、実機NG台帳4件未閉・実機全門未了。

- 2026-12-17 .85ビルド失敗診断（run 50049148891、未コミット・再ビルドなし）: .85ビルド失敗診断（run 50049148891、未コミット・再ビルドなし）: 両archともJS unit tests Step9のみ失敗（desktop 749合格/4失敗、renderer成功）。根本は2件で、(1) 同期範囲が88cbaaa6までで、並行作業の実装（DesktopSystemTrustVerifier.ts・FavoritesCopiesIpc.ts、7db97fd1で着地）が含まれずテストだけ先行したためinstanceAuthorityAnchorsFor/favoritesCopiesStatusWaiterCountForTests不在で3件失敗（現HEADでは8 tests合格）、(2) DesktopTrustedCertificatesテストがLinux前提でgateway=trusted+worker platformAnchorsを断言したが、workerのplatformAnchorsはLinux専用でwin32ではWindows中間ストア読取が置換する仕様のためpem-bが落ちた→テストをプラットフォーム仕様へ合わせwin32では置換・platformAnchors空を明示断言。証明: 対象3ファイル8 tests・desktop tsc合格（Linux実走、Windows CI再実行は再監査全通過後）。実機NG台帳4件未閉・実機全門未了。

- 2026-12-17 22:09 JST指示対応（未コミット・未ビルド）: 音声デバッグポップアップ化（2026-12-17 22:09 JSTユーザー指示、HEAD ef366113に対する未コミット・未ビルド）: 開発者モード「ユーザーをデバッグ」直下の入口から共有モーダル基盤のポップアップを開き、全問題情報を1秒更新（一時停止可）・取得時刻付きで表示し、「全てコピー」はクリック時に表示中の文字列そのものを共有クリップボード経路（Electron/navigator/textarea）でコピーして成功・失敗を明示する（本文は手動選択可、個人・認証情報は従来サニタイザで除外）。内部デバッグはレイテンシ以外ここへ集約し、設定の音声ブリッジ診断セクション（登録・検索・順序・コンポーネント）とDiscord DM/履歴/先読みカウンタ行を削除した。型付きPCMルーティング／stdin背圧判定・音声共有未評価期限・Discord画面側先読み失敗計数はポップアップへ移し、取得カウンタは閉じても保持する。レイテンシ表示・補正は設定に残し、黒画面・分離証明等のその場の警告バッジは操作表示として残す。証明: 対象93 tests合格・変更ファイル構文確認。実表示・実コピー・実機未確認、音声共有／音声アウトプット／Discordインプット未解決・実機NG台帳4件未閉・実機全門未了。

- 2026-12-17 深部洗い出し（22:10 JST指示、HEAD ef366113に対する未コミット・未ビルド）: 音声共有・音声アウトプット・Discordインプットの表層チェックを名指しし入口から出口まで実配線・到達カウンタ・欠落箇所で再検証。音声アウトプット根本原因は通常参加でMasterブリッジ未起動（LiveKit Connectedがconnect内部でpromise解決前に発火、room保持はroomReady側、markConnectedのstudio通知がroom=nullで永久欠落。joinAttempts=0・inCall未報告・claimなし・送信トラックなし、マイクテストのみ独立動作と一致）→冪等ensureStudioRoomConnectedをroomReady着地/markConnected/ensureMicrophone・enable・reconcile studio分岐へ配線、本番順序テストで証明（Lifecycle58 tests）。音声共有はsource/name/placeholder正当で、(1)分離証明報告1Hz×期限1000msの毎秒proof-staleでbus2破棄・unpublishチャーン→wanted時250ms報告（期限不変）、(2)gateway self_stream force-sync欠落でstock相手にLIVE/カード不出→publish時force-sync＋再送＋カウンタ、(3)RME TotalMix通常名2ch入力ペアが分類otherで候補外→既知IFブランドをloopback候補化（ブランド不明は裁定残件）を修正（共有68+85・cargo proof7 tests）。DiscordインプットはselfDeaf/intents/EndBehavior/既定音量を否定し、@discordjs/voice 0.19.2実物のDAVE復号失敗回復がtransition 0 falsy判定で例外→stream destroy→再購読即destroyの恒久無音、未ready暗号化パケットのdecoder投入、平文Opusの失敗計数、debug未購読、decoder失敗恒久固定を修正（shape一致時のみdecrypt置換・DAVEカウンタ・debug分類のみraw非記録・decoder再生成、DiscordReceiveTimeline26 tests・desktop tsc合格）。未検証: 実機相手到達・stock LIVE/黒カード・RME候補/非無音・実DAVE epoch・packaged davey/opusscript実解決・renderer monitor明示ensure/self-deaf gain・mesh solo proof。実機NG台帳4件未閉・実機全門未了、問題解決までビルド禁止。次は対応表付き06再監査（デバッグポップアップ並行作業と分離）。
- 2026-12-17 06深部監査H-1〜H-7/D-2修正（未コミット・未ビルド）: 06深部監査H-1〜H-7/D-2修正（HEAD ef366113に対する未コミット・未ビルド）: claim応答にowner/拒否理由/standbyを返し、preload ackを真実化（購読者0/全例外/全拒否/legacy void分離、renderer購読3系統は生存消費者処理時のみtrue）して消費停止claimを5秒/20フレームspanリースで失効・standby昇格・disqualifyし、reload猶予・renderer-gone即失効、claim/activity束縛を同一処理＋1Hz watchdogで修復する。forwardedはIPC送信成功のみとしoffered/IPC/ack/acceptedをbus1/2/252別、bus253はmain tapとして生成/deferred/gate/adapter/sent/opusを分離、creditは(window,bus)別、dropped-by-reasonとfirstZeroHopで切断点を一意化する。bridge orphanは無音証明付き10秒期限/rejoinで解放しcleanup2回失敗は強制停止、stampはunstamped/stale-epoch/重複逆行/feed-closed/gate-closed/muted分離＋持続stale/逆行200フレームでring flush再基準化（gate-closedは常時無音、unstampedはfail-closed明示）、bus2 proof5条件を個別計数しverdict/age/episode/capture/activityを同一debug本体へ、Discord受信はUDP→reorder→decode→offered→accepted→worklet drawn/rendered→出力、送信は生成→受理→push→実送信まで計数する。証明: desktop studio 19ファイル314 tests・desktop tsc、renderer studio 22ファイル430 tests、ack対象66 tests合格。未検証: 実機・実Discord・peer card/placeholder相手到達・実reload/crash・リース値実測、app全体tsc/biome既知不可。実機NG台帳4件未閉・実機全門未了、問題解決までビルド禁止。次は対応表本文付き06累積再監査。

## 2026-12-17 06再監査A/B/C・中高修正（未コミット・未ビルド）
06再監査A/B/C・中高修正（HEAD 7cd37da9に対する未コミット・未ビルド）: 音声共有intentとeffectiveを分離しカード/placeholder/self_streamはintent追従でfail-open黒、bus2音声は証明ゲートでfail-closed、bus2もpre-muted publish+feed gateでpublish窓PCM不注入。音声デバッグ入口は開発者モード不要でFluxer各メニュー+Discordヘッダに置き、コピー本文に版/HEAD SHA・window同一性bool・全列最初の0要約（subscriber=0含む）を入れ、サニタイザはpath/snowflake/token/GUID/JWT/hexを遮断。中高/中: 同kind限定bus lease再選挙、Discord poll誤claim/失格迂回遮断、DAVE修正未導入時受信fail-closed、ack束縛/over-ack計数、bus ack停止、accepted≠consumed命名、firstZeroエピソード分離、世代後退200フレーム有限re-baseline、orphan解放証拠、A-3再生成3回有限。対象テスト合格（Lifecycle/Master71・PcmBridge50・lease25・debug93等）、実機・実LiveKit/Discord未検証、実機NG台帳4件未閉・実機全門未了、問題解決までビルド禁止。次は対応表本文付き06再監査。

- 2026-12-17 深部再監査 高5中高6中 修正（未コミット・未ビルド）: 2026-12-17深部再監査対応: placeholder失敗でも証明済み音声feedを止めず計数・単独再試行しカードはfail-open黒0fps、share-onlyはliveSharing単独でbus1/2 claim（生通話非奪取・Monitor単独claimなし）、ブランド不明IFは警告付き候補化し証明不可のみfail-closed、bus2にも-1dBFS tanh天井と超過計数（Master天井不変）、orphan解放はpublication終了・feed閉・context閉の全証拠必須、A-3再生成上限は健全10秒証明後のみリセット、A-4 gate flush迂回3経路閉鎖、デバッグ要約はホップ名other化せず捕捉/エンジン列とepisode/累積スコープ分離で最初の0を名指ししサニタイザ埋め込み漏れ封鎖・レイテンシ値は設定側のみ、consumer leaseは主バス死亡で副バス証明があっても再選出・再資格化は同一窓同一kindのみ・creditレーンは失効/reloadで破棄し未知ackで作らない、ピン3件の出典はfluxer_desktop/docs/PINNED-FILES.md。実機未検証・台帳4件未閉。

- 2026-12-17 06再監査HEAD9c98158a対応（未コミット・未ビルド）: Monitor単独はclaimなし非奪取フォールバック宛先（bus1のみ、voice＞mic-test＞monitor、localMonitorフレームのみ転送・到達計数、第二窓非奪取・close/reload/destroyで昇格）で聞こえる形にし、音声共有enabledはintent&&証明済みのみtrue（未評価・blocked・staleはfalse、カードintent分離維持）、creditはkind所有全バスlaneを失効時に忘却し宛先遷移・stale ack・250ms超滞留を陳腐送出せず計数破棄、Discord適応窓/jitter p95レイテンシ値はデバッグコピーから除外し非レイテンシ証拠は保持、A-3 context再生成は例外も有限上限へ計数し名前付きno-send、再資格化は送信時kind・同一窓の証明済み受理でのみ行い配線だけでは消さない。証明: desktop対象168・lease30・app debug21/bridge52/routing10/localMonitor18 tests、desktop tsc合格（app全体tsc・biome既知不可）。実機未検証・台帳4件未閉・ビルド禁止維持。次は対応表本文付き06再監査。

- 2026-12-17 C-2明示束縛・レイテンシGap/Buffered除外・A-3統合（意図保持修正）・SPEC陳腐化4行修正。未コミット・未ビルド・実機未検証・台帳4件未閉。

- 2026-12-17 06再監査HEAD149fbabe対応（未コミット・未ビルド）: Prebuffer系レイテンシ除外（形状テスト23）、explicit自動再接続発火遮断（one-shot arm・共有/mic-test明示のみ）、同一窓subscriber身元束縛（role/supersede、wrong-role等は証明にしない）、credit flush証明再検査（最大4フレーム陳腐送出を計数破棄）、A-3 Share側統合試験、SPEC現在地ラベルをHEAD149fbabeへ更新。desktop tsc合格、app全体tsc・biome既知不可。実機未検証・台帳4件未閉・ビルド禁止維持。次は対応表本文付き06再監査。

- 2026-12-17 06再監査HEADc517e00a対応（未コミット・未ビルド）: AFK自動移動（startAfkTracking tick→moveToAfkChannel）が既定explicitJoin!==falseで明示voice-joinを発火し消費者失格解除契機になり得たため、moveToAfkChannelはexplicitJoin:falseを明示し、配線テスト（tick到達・moveToAfkChannel内false）とexplicitJoin:false通知の無発火挙動テストで固定。Prebuffer除外は本番診断形状prebufferTargetMsに主張を限定し他形状は防御的テスト形状で網羅主張なしと明記。SPEC現在地（OSマトリクス）は特定HEADへの自己参照をやめGit履歴・STATE-LOGを正とする表記へ。証明: StudioBridgeLifecycle 59・AudioDebugFormat 23 tests合格。実機未検証・台帳4件未閉・ビルド禁止維持。次は対応表本文付き06再監査。

- 2026-12-17 06再監査対応（SPEC陳腐化）: SPEC.md「現在の状態」現行要約（262-264行）中の過去修正に付く「未コミット」表記43件を当時の状態として「当時未コミット」へ訂正し、REQUIREMENTS.md現行要約の同表記41件も並行訂正、要件書見出し日付を2026-12-17へ更新。現在のコミット／ビルド状態は要約へ自己参照せずGit履歴・STATE-LOGを正とする文を両書へ同一追記。実機未検証・台帳4件未閉・ビルド禁止維持。次は対応表本文付き06再監査。

- 2026-12-17 06再監査対応（P2P retry explicit、04裁定、未コミット・未ビルド）: P2P拒否retry（handleP2pRefusal）とskip-confirm即時retryは自動originを保持しexplicitJoin:falseで明示joinとして発火せず消費者失格解除の契機にしない。失格解除はユーザー明示join/開始＋新エピソード＋再選挙＋証明のみ。配線テストで固定。証明: StudioBridgeLifecycle 59 tests合格。実機未検証・台帳4件未閉・ビルド禁止維持。

- 2026-12-17 .87失敗診断（run 50077930638、未コミット・再ビルドなし）: renderer成功、x64 job 154397157406・arm64 job 154397157128ともStep 8 JS unit tests (fluxer_app)のみ失敗、946合格/9失敗（5ファイル）。統合4ファイル（Master/Share context再生成・placeholder失敗・bus2 muted publish）は5ms setIntervalで5msフレームを供給する前提だがWindowsタイマ解像度約15.6msで実供給約1/3レート→publishゲートrate-invalid拒否（bypass 5秒とwaitFor 5秒も競合）。実エンジンPCMはIPC経由でこの前提に依存しないため製品バグではなくテスト供給の問題。壁時計dueで追いつかせるcatch-up feederへ変更（手動feed最低1フレーム、超過はdue自己補正、同型setInterval 5msはこの4ファイルのみをgrep確認）。AudioDebugEntryはCRLF checkoutでLF形配線assertが崩れたため読み込み時にCRLF正規化。証明: 対象5ファイル66 tests合格（Linux実走）、git diff --check合格。監査見落とし: Linux合格をWindowsタイマ挙動の証明と混同していた。有限クリア条件: 両arch Step 8通過＋パッケージング/起動証明到達（再監査全通過後にのみ再ビルド）。実機未検証・台帳4件未閉。

- 2026-12-17 06再監査残件対応（waitFor内部状態・CRLF同型掃討、未コミット・未ビルド）: 統合4ファイルのwaitFor 28件をwaitForPublishへ置換しtimeout失敗メッセージへpublishCounters全スナップショット併記（延長なし、抽出プローブ1件で併記確認）。CRLF掃討は*.test.ts 135ファイル中readFileSync 74件/25ファイルを分類、ソース読み55件/18ファイル中54件へCRLF→LF正規化追加（既正規化1件）、残19件は生成物JSON/ログ/package.json parseでCRLF無感。改行リテラル断言2件のみ、OutputSinkRouting:211否定断言のCRLF空転を解消。証明: app17ファイル309 tests・desktop4ファイル103 tests合格（Linux実走）。SHA三点記録はdispatch時に提示。実機未検証・台帳4件未閉・再ビルド禁止維持。

- 2026-12-18 緑点灯=送信後段証拠（04裁定、HEAD `1a6b8aa2`に対する未コミット・未ビルド）: 緑の発話インジケータは送信証拠であること（2026-12-18 04裁定、HEAD `1a6b8aa2`に対する未コミット・未ビルド）: 実機でミキサーミュート／入力音量0でも緑が消えなかった根本は検出器2箇所の固定`open: true`がレベル計測を短絡していたこと。固定openを全廃し、Studio Masterは送信後段そのもの（publish workletがdestination trackへ書いたrendered計数、ミキサーミュート／フェーダー／入力音量とpost-master通話ミュート・PTTゲートの後段、100ms報告）の可聴フレーム差分＋区間ピーク（累積ピーク不可）で点灯する。しきい値は保存VAD値を無断配線せず既存基準に明示: アタック区間ピーク-60dBFS（ミキサーメーター床）＋可聴差分>0（worklet可聴定義-80dBFS）、維持-66dBFS（6dBヒステリシス）、リリース保持180ms、報告350ms超陳腐化は凍結として即消灯。無音・音量0・ミュートは報告100ms＋保持180ms＋tick50msの有限時間で消え、カウンタリセットは消灯再基準化して差分で再証明、track終了／無効・publication不在・destination muted・context非running・抑制（self-deaf／実効ミュート=通話ミュート・PTT含む／publication不在・muted）は即消灯しミュート前の保持で再点灯しない。検出器は1本で毎50ms現在のStudio publication／標準trackを再解決し（開始時closure・終了track固定なし、遅れてpublishしたMasterも追随）、Studio在席時は標準trackを参照しない。標準マイクのみの場合は実際にpublishされたtrackそのもののアナライザRMS（既存可聴RMS 0.0003・リリース220ms、live／enabled／running必須、track入替で再接続・消灯開始）で、背後に数えるミキサー／workletホップが無い経路の送信track計測である。ローカル表示はSFU isSpeakingとのORを切り送信後段判定のみが支配し（陳腐化SFUで点き続けない）、リモートは従来のSFU／レベル和集合を維持する。音声デバッグにlocalSpeaking節（SFU／ローカル分離・抑制理由・source・計数と差分・区間ピークdB・しきい値・保持・報告／有音age・track live／current／enabled・context状態・再基準化、個人情報なし）を追加した。限界: 区間ピークが-60dBFS未満の実際に送られた極小音は点灯しない（メーター床契約、差分／ピークはデバッグで区別可能）。Discordモードの点灯は受信者表示（lastSpeakerId）で本件対象外。証明: VoiceLocalSpeakingEvidence 13・AudioDebugFormat 23・AudioDebugEntry 7 tests合格。実機未検証、実機NG台帳4件未閉・実機全門未了、本件は共有／Discord／音切れを直さない。

## 2026-12-18 .88実機デバッグ計数に基づく修正（未コミット・未ビルド）

- 音声共有: プロセスループバック指定でexe名null化×エンジン検証必須の矛盾によりspawn 100%失敗（52回中47失敗と整合）。PID＋exe名保持、両PID時はPIDのみ判定。spawn失敗理由別計数、audioShareLastError保持、画面共有direct時wanted定義一致、自分のpublicationを相手到達から分離。RuntimeProfile21・VoiceCallTrackPartition16・cargo230・StudioEngine102 tests合格。
- 声: 消費者失格の自己封鎖（不一致378＝自動拒否378、no-target約375秒）を単独消費者限定・無音プローブ暫定復帰で解消。不良証拠の空白跨ぎ合算停止。Masterプリバッファ60ms＋連続underrun10ms再プライム、underrun回数/最長/reprime/ASRC計数露出。64kbpsはチャンネル上限で劣化順序は設計通り。lease45・reprime3 tests合格。
- Discord受信: 60msパケット（declaredLost414=138×3）を20ms前提で再生していた。話者別パケット長学習、話者保持500ms、PLC連続減衰、peak最大値分離、退出時firstZero修正、パケット長別等計数追加。188 tests合格。DTX69秒と実欠落7.6%はバッファで解消不可。
- 実機未検証。実機NG台帳4件未閉。次は対応表付き06再監査。
- 訂正（04裁定）: 消費者失格の単独消費者自動復帰は不可。通常UIに「！停止中（無送信）」バッジと理由・自動拒否／破棄計数を表示し、ワンクリック明示回復のみが新エピソード＋再選挙＋無音プローブ証明を開始する。証明前実音転送ゼロ、自動解除なし。
- 証明表記のデバッグ集約（2026-12-18 01:10 JSTユーザー指示）: 分離証明チップ・メーター証明行をアクティブ画面（通話ミキサー／設定埋込）から外し音声デバッグポップアップへ集約。抑止チップは状態・停止ソース名のみ、判定・計数はデバッグ。警告バッジの失敗理由は維持。未コミット・未ビルド、実機未検証、台帳4件未閉。
- 無音表示の固定枠移設（2026-12-18 01:12 JSTユーザー指示）: 入力レベル理由チップを通話バーから外し、ミキサー右側の固定占有枠（11rem×2rem常設、visibility切替のみ）へ移設。出現で他UI位置が変動しない。無送信チップ表示中は抑制する従来条件は維持。未コミット・未ビルド、実機未検証、台帳4件未閉。
- 06再監査残件対応（HEAD `c569afb1` に対する未コミット・未ビルド）: 共有spawn分類和・WASAPI open段別計数・lastError stage/codeコピー・wanted3定義相互明示、claim名前付き自動拒否＋renderer latch＋provisional15秒期限（失格保持・自動解除なし）、緑peak/RMS分離、Discord60ms未証明明示＋exact長/RTP学習計数、Master reprime burst前提未検証明示＋判別計数。証明表記デバッグ集約維持。実機未検証、台帳4件未閉。
- デバッグ計測拡張（2026-12-18 01:26 JSTユーザー指示）: 音声デバッグへ実効ミュート・デフと、ポップアップを開いている間だけの軽量計測（250ms間隔イベントループ遅延・longtask・デバイス種別件数／devicechange・JSヒープ・表示／フォーカス／オンライン・能力フラグ・対応制約・デバッグ本文生成コスト／文字数／行数）を追加し全てコピー可能にした。最後のポップアップを閉じるとタイマー・observer・listenerを停止し計数は凍結、閉じている間のサンプリングはしない（デバイス名・IDは含めない）。証明: AudioDebugSession 2・AudioDebugEntry 7 tests合格。実機未検証、実機NG台帳4件未閉・実機全門未了。 未コミット・未ビルド。
- 2026-12-18 01:28 JST 監査残件修正（HEAD b6138220に対する当時未コミット・未ビルド）: バッジ回復はclaimed応答時のみrenderer latchを解除し、claimed:falseはok:false＋理由名で返す。証明集約先は整形文でなく判定コード・hop・計数の構造化表示としother化とsource ID漏れを封止、無音固定枠はストリップ下フッターで重なりなし。Discord学習計数は丸め最大とexact60ms観測を分離し到着gap超過計数・単調時計化、provisional判定数と優先順位、鮮度単調時計、緑ピーク境界包含を明示。実機未検証、実機NG台帳4件未閉・実機全門未了。
- デバッグ計測完全性優先（2026-12-18 01:28 JSTユーザー指示、軽量制約を置換）: 音声デバッグ計測は重さより情報の完全さを優先し、コピー単体で停止段を名指しできる計測を省略せず貼り付け可能にする。ポップアップ表示中は50msイベントループ遅延分布（平均・p50/p95/p99・最大・閾値超過・直近値）、rAFフレーム間隔分布、buffered性能エントリ（longtask・long-animation-frame・layout-shift・paint・first-input・event）、直近事象リング（表示・フォーカス・オンライン・リサイズ・デバイス変更・エラー分類）、ヒープ最小/最大、無音AudioContext／OfflineAudioContextプローブ（状態・サンプルレート・チャンネル・時計前進・オフライン描画ピーク）、デバイス種別件数、対応制約全件、RTC送受信コーデック能力、画面・表示・能力フラグ、性能ナビゲーション／リソース集計（名前・URLなし）、デバッグ本文生成コスト分布を全てコピーへ含める。個人・認証情報、デバイス名・ID、URL、リソース名、生エラー文は含めず、レイテンシ値は設定表示のまま含めない。証明: AudioDebugSession 3・AudioDebugEntry 7 tests合格。実機未検証、実機NG台帳4件未閉・実機全門未了。 未コミット・未ビルド。
- バッジ回復拒否巻戻し（HEAD `230bff4e` に対する未コミット・未ビルド）: バッジ明示回復のclaimが拒否された場合は、claim結果前に開始済みの仮エピソード（provisional）をそのエピソードに限り条件付きで巻き戻して失格を保持し、通常UIのバッジに拒否理由名（巻戻し時はその旨）を表示して即時再試行可能に戻す（証明待ち表示のまま期限まで固定せず、claimed時は巻き戻さない）。巻戻しは `explicitClaimRecoveryRollbacks` で計数し返信 `rolledBack` とバッジtitleへ露出、not-recoverable／IPC失敗も理由名表示。証明: desktop PcmConsumerLease/Recovery/PcmTargetClaim 77 tests・app PcmClaimRecovery 5＋chip実クリック統合2 tests・desktop tsc合格。実機未検証、実機NG台帳4件未閉・実機全門未了。
- 06再監査残件修正（HEAD `230bff4e`に対する未コミット・未ビルド）: 証明集約の漏れを封止し、抑止チップは状態・停止ソース名のみ、警告バッジは失敗理由のみで判定・計数・鮮度詳細は音声デバッグ集約先だけに置き、死んだ証明チップ文・表示判定は削除した。鮮度・開時間・イベントループ遅延・無音表示の継続判定は壁時計でなく単調時計で測る。無音（入力なし）等の入力レベル理由フッターは通話ミキサーと設定埋込ミキサーの両方へ接続し、ヘッダーはフッター行を予約して最小高でも潰さない。旧文の「黒画面・分離証明等のその場の警告バッジは操作表示として残す」「ミキサー右側の固定占有枠」「軽量計測」は本件と完全性優先・ストリップ下フッターの現行文に置換され、規範文として併存しない。実機未検証、実機NG台帳4件未閉・実機全門未了。

- 06再監査残件修正（2026-12-18、HEAD `e00a081d`に対する未コミット・未ビルド）: 06再監査（HEAD e00a081d 中高1・中10・中低7）残件修正（当時未コミット・未ビルド）: 04裁定A（回復バッジは理由名のみ通常UI・計数は音声デバッグのみ）／B（抑止未証明は警告バッジ理由）を確定し、title/aria/Tooltip計数・DiscordMode常時行の証明/計数/生id・抑止チップ虚偽表示を集約/是正、集約漏れ母集団をgit ls-files voice+設定タブ+action_menu tsx（除外AudioDebugMenuSectionとdiagnostics/のみ）で固定し候補65件を状態のみ57・非表示8・漏れ0・未分類0に分類して門テスト化した（証拠 fluxer_desktop/docs/ACTIVE-SURFACE-AUDIT-2026-12-18.md、申告grep0は不可）。無音フッターは固定14.75rem・ellipsis廃止で全17ラベル可読、実描画ハーネス6面（通常/最小80px/最小loading/最小狭幅/設定埋込720・480）で重なり0・下端切れ0・不動性0pxをVM疑似実測しスクリーンショット3枚を保存した（実機確認ではない）。claim例外時も条件付き巻戻しで名前付き失敗・即時再試行可とし非バッジ明示入口も同規律、占有/standbyは明示計数、複数kind失敗はkind別Map。鮮度入口（抑止/分離証明受入・レンダラ証明・main lease群・デバッグ表示年齢）は単調時計化し壁時計は表示のみ（StudioBridgeLifecycle期限系等は残件明記）。Discord 60msは間接推論で証明ではないと規範一本化。デバッグ計測はEntryGate破棄理由別計数、分布は生涯最大/超過と保持窓を分離、分位数type7定義明記、event allowlist名前別、リング種別上限、コーデック構造化（生idなし）、無音プローブは既存共有ボイスcontext観測＋Offlineのみで新規context生成・resume・closeなし（不在時はnull、fresh起動証明は未計測と明示）。実機未検証、実機NG台帳4件未閉・実機全門未了。
- 接続詳細集約・レイテンシ表示先（2026-12-18 01:57 JST 04裁定、HEAD `5cc8380f`に対する未コミット・未ビルド）: 裁定1 上流接続詳細ポップアウトのping/bitrate/パケットロス/jitterは音声デバッグ欄「接続詳細（ping/bitrate/ロス/jitter）」節へ集約し、別ポップアウト残置禁止（VoiceDetailsPopout削除、VoiceCallView stats入口・VoiceConnectionStatusInner Popout/ping数値Tooltip・VoiceLobbyShared詳細行除去、通常UIは短い状態・理由名のみ。旧「状態のみ／明示詳細」分類とscan免除規則は置換・削除、母集団312・候補47で状態のみ39・非表示8・漏れ0・未分類0）。裁定2 Discord適応窓/jitter p95・tickLateTotalMsはレイテンシ表示群（設定レイテンシ行、engine.latency不在時も表示）へ配線し表示先なし禁止、レイテンシ値はデバッグ欄へ入れない（例外は裁定1の接続ping/jitterのみ正確なキー名の明示例外、適応窓/jitter p95/tickLateTotalMsはsanitizer除去をテスト固定）。将来方針（2026-12-18 02:00 JSTユーザー指示）: デバッグ情報は安定後、開いていない間は動かさず影響を与えないよう限定する予定であり、適用時期は安定後で、現行の完全性優先（同01:28 JST指示）は今は変えず今回挙動変更しない。証明: 対象53 tests＋scan門1 test合格、desktop tsc合格。実機未検証、実機NG台帳4件未閉・実機全門未了。
- 06再監査残件修正（HEAD `c37ce189`に対する未コミット・未ビルド）: scan門パターンへping/endpoint/connectionIdを追加し負例フィクスチャ（接続詳細行の再導入は未分類で門が落ちる、typingは非候補、connectionId表示は利用者が有効化した上流設定の2面だけファイル限定で状態のみ）を固定、母集団312・候補68で状態のみ45・非表示23・漏れ0・未分類0。鮮度・期限・年齢・再試行判定は単調時計（performance.now）へ移行し（StudioBridgeLifecycle/StudioPcmBridge/StudioPcmContent）、壁時計は表示用時刻（publishedAtMs/lastProofAtMs/shareLastAdvancedAtMs/sender-proof atMs/publish試行時刻）とworklet年齢の旧形式fallbackに限って分類明記、壁時計±ステップ注入でもMaster鮮度判定不変をテスト固定。claim明示回復は拒否・例外の全出口で条件付き巻戻し一所有（claim成立後は巻戻さず、巻戻し再試行1回、通知/記録例外で巻戻しを妨げない）をテスト固定。抑止チップは証明済み＋発効中のみ表示し、legacy absentは抑止未証明として警告バッジ理由へ回す（04裁定B維持）。実機未検証、実機NG台帳4件未閉・実機全門未了。
- 06再監査残件修正（HEAD `77858654`に対する未コミット・未ビルド）: scan門迂回3経路を封止した。迂回1同行免除は、免除規則が自らの一致スパン内のパターントークンだけを被覆し別種トークンを含むスパンは何も被覆しない形へ改め、免除をファイル/行形限定にした（memberCount/showVoiceConnectionId/descriptor文字列/keyテンプレートに相乗りしたデバッグ値は未分類で門が落ちる。showVoiceConnectionIdの一般免除は廃止し、設定タブvalue形と利用者有効化2面の条件/表示行形だけを状態のみとする）。迂回2シンク欠落は、JSXテキスト補間・children/content/subtitle等の表示prop・ラベルコロン補間を表示シンクへ追加した。迂回3大文字・変種形は、PING_MS/CONNECTION_ID/connectionID/ENDPOINT/PACKET_LOSS/JITTER/BITRATE等をパターンへ追加した（typing/TYPINGは非候補）。3迂回それぞれ負例テストで全て未分類化を固定し、新規候補は全件分類して母集団312・候補86で状態のみ54・非表示32・漏れ0・未分類0、証拠文書fluxer_desktop/docs/ACTIVE-SURFACE-AUDIT-2026-12-18.mdの分類・コマンド生出力と一致する。証明: scan門テスト5件合格、scan実走exit0。実機未検証、実機NG台帳4件未閉・実機全門未了。
- 06再監査残件修正（HEAD `7e517ff7`に対する未コミット・未ビルド）: scan門新規迂回a-dを封止した。a実語彙PATTERN外は、デバッグ節・計数型・hop名から洗い出した実語彙語幹receiveWorkletOverflow/declaredLost/plcCount/proofVerdict/captureLive/firstZeroHop/speakingStarts/tileRendered/videoPublished/audioPublished/masterPublished/subscribed/consumerMismatch/claimUnverified/noTarget/seqGap/silenceSubstituted/adaptiveWindow/tickLate/arrivalGap/lossConcealment/keepalive/daveTransitions/notEvaluated/shareable/localEgress/workletTrimmedと大文字形PACKETS/FRAMES/COUNTERS/ATTEMPTS/DROPPED/UNDERRUN/OVERFLOW/FAILURES/REFUSALS/RESYNC/BYTES/PROOF/VERDICT/HOP/WORKLET/PUBLISHED/SUBSCRIBED/KEEPALIVE/TRANSITIONS/FIRST_ZERO/DECLARED_LOST/CAPTURE_LIVE/PLC_COUNT/TICK_LATE/SEQ_GAP/NO_TARGETをパターンへ追加した。b hopCounters描画の非表示分類は、logger/読取行形だけを非表示とし描画は未分類で落ちる形へ改めた（sendProof/receivePlaybackProofの裸描画・到達計数読取描画も同様）。c免除トークン部分文字列一致は、免除スパンが識別子の一部（memberCountDebug等）の場合は何も被覆しない識別子境界一致へ改めた。d SINK/コメント免除残穴は、コメント/import接頭辞は全体がコメント/importの場合のみ免除し接頭辞後の描画は候補とし、text/label/title/value/tooltip/ariaLabel/body/headingのオブジェクトpropを表示シンクへ追加した。a-d各負例テストで全て未分類化を固定し、新規候補は全件分類して母集団312・候補97で状態のみ57・非表示40・漏れ0・未分類0、証拠文書fluxer_desktop/docs/ACTIVE-SURFACE-AUDIT-2026-12-18.mdの分類・コマンド生出力と一致する。証明: scan門テスト9件合格、scan実走exit0。実機未検証、実機NG台帳4件未閉・実機全門未了。
06再監査（HEAD 4ec8a649、中高1・scan門新規迂回a-d）修正（未コミット・未ビルド）: aホップ接尾辞等PATTERN外（masterPublishes/consumerAccepted/bus1Forwarded/汎用Count/rttMs/snake_case）は、語彙の手作業追加を止めて機械収穫を実装した。収穫スクリプトactive-surface-vocabulary-harvest.mjsが収穫元11ファイル（音声デバッグ集約先・デバッグ節builder3・診断format5・計数スナップショット生成側2）から識別子を抽出し診断形738語をactive-surface-vocabulary.generated.mjsへ収穫元ハッシュ付きで固定し、門テストが収穫再実行と固定ファイルの完全一致を要求する（収穫元に新しいデバッグ計数が増えて再生成を忘れると門が落ちる）。加えて汎用計数接尾辞規則（Count/Frames/Packets/Publishes/Accepted/Forwarded/Dropped/Attempts/Overflow/Underrun等と小文字・数字に続くMs・rtt/RTT）とsnake_case計数形規則をパターンへ取り込んだ。b免除前方境界なし（xmemberCount）は免除スパンの前後両識別子境界一致へ改めた。c免除呼出引数相乗り置換形は、免除スパンが被覆できるのは規則内に文字として名指しされたパターントークンだけとし、Discord状態行免除を実引数形だけへ絞った（discordVoiceSendStatusText({currentPingMs})・Array.from({length: currentPingMs})は未分類）。d SINK残穴はdangerouslySetInnerHTML/innerHTML/innerText/textContent/outerText/insertAdjacentHTML/document.write/new Notification/showNotification/汎用JSX属性を表示シンクへ追加した。a-d各負例テストと機械収穫ピンテストで全て未分類化・一致を固定し、新規候補は全件分類して母集団312・候補228で状態のみ146・非表示82・漏れ0・未分類0、証拠文書fluxer_desktop/docs/ACTIVE-SURFACE-AUDIT-2026-12-18.mdの分類・コマンド生出力と機械一致する。証明: scan門テスト14件合格、scan実走exit0。限界: 収穫元に無く汎用接尾辞にも当たらない新規語幹は候補にならず収穫元へ入った時点で捕捉する。実機未検証、実機NG台帳4件未閉・実機全門未了。
- 06再監査（HEAD a6557b76、中高1・scan門新規迂回a-d）修正（未コミット・未ビルド）＋04裁定2026-12-18 02:29 JSTによるscan門合格条件の有限化: 合格条件は実語彙＋代表迂回負例の固定＋既知限界の明記とし、語彙追加の反復と完全性の主張は禁止する（件数は母集団内候補の分類結果であり漏れ不存在の絶対証明ではない。AST技能は07成長促進側で未了）。a収穫元手選び11ファイルの生産者欠落は、収穫元を機械決定へ改めた（生産者ホームvoice/studio・desktop studio・desktop main Studio/Discord生産者で内容にデバッグスナップショットマーカーを含むもの、音声デバッグ集約先、voice diagnostics/Debug・Diagnosticモジュール。現行31ファイルでStudioIpc/StudioEngine/DiscordBotAdapter/PcmTargetClaimを含みaudioShareMainWanted/targetClaimsを収穫）。抽出形は短縮キー・分割代入・宣言・名前付き宣言・定数メンバー・ブラケットアクセス・JSX prop名・テンプレート補間頭へ拡充し、EXCLUDE裸語は廃止して診断裸語proof/wanted/shareable/total/latency/hop/claimsを収穫する（除外は一般プログラミング語のみ）。b汎用接尾辞不足はTotal/Percent/Depth/Stall/Queue/Latency/Claimsと裸latency/LATENCYを代表追加し、レイテンシ表示群の値は状態のみとして描画漏れと混同しない。c SINK残穴はreturn文字列・テンプレート、createElement、fillText/strokeText、append/appendChild/prepend/replaceChildren、文字列連結を表示シンクへ代表追加した。d免除が描画を非表示分類する形は、inviteEndpoint/Endpoints/shareable/audioShareEnabled・audioShareSuppressedの免除を構築・条件・設定形だけへ限定し、描画は未分類で落ちる。a-d代表負例テストで固定し、新規候補は全件分類して母集団312・候補356で状態のみ225・非表示131（母集団内分類結果）、証拠文書fluxer_desktop/docs/ACTIVE-SURFACE-AUDIT-2026-12-18.mdの分類・コマンド生出力と機械一致する。証明: scan門テスト18件合格、scan実走exit0。既知限界: 行単位ヒューリスティックで複数行描画は母集団外、.tsヘルパの文字列組み立ては母集団外、収穫元外でマーカーもDebug/Diagnosticファイル名も無い新規スナップショット名の生産者は収穫元へ入るまで捕捉しない、AST解析は未導入。実機未検証、実機NG台帳4件未閉・実機全門未了。
- 06再監査（HEAD 4d5f8597、中低1・低1）残件修正（未コミット・未ビルド）: 中低d残件として、suppressionSnapshotAgeMs等の裸トークン免除がトークン自体の描画を非表示に分類していた形（06プローブ実測）を是正した。該当規則と同系統の裸トークン非表示規則（insertSlotDisplayCount、requestAnimationFrame/focusScrollerOverflow、microphoneEnableTimeouts、submenuDepth、styles命名）を条件・代入・読取形限定へ改め、裸トークン描画11形は未分類で門が落ち、実条件・prop・provider形は非表示を維持することを負例テストで固定した。低1は内訳未着のため、同系統の裸トークン非表示規則を全数精査して上記6規則を同じ形で是正した分を本修正に含め、それ以外の低指摘は未着として残す。scan再実行は母集団312・候補356で状態のみ225・非表示131（母集団内分類結果、完全性は主張しない）、証拠文書fluxer_desktop/docs/ACTIVE-SURFACE-AUDIT-2026-12-18.mdの分類・コマンド生出力と機械一致する。証明: scan門テスト19件合格、scan実走exit0。04有限化裁定（実語彙＋代表迂回負例固定＋既知限界明記、語彙追加反復・完全性主張禁止）は維持。実機未検証、実機NG台帳4件未閉・実機全門未了。06再監査（HEAD d84ef161、低1）残件修正（未コミット・未ビルド）: 素の数値return（識別子なしの数値リテラル／計算結果だけのreturn）が候補外であることは既知限界として証拠文書fluxer_desktop/docs/ACTIVE-SURFACE-AUDIT-2026-12-18.mdとscanスクリプト冒頭に明記した。SINK化は母集団の全数値returnを候補化し04有限化裁定（実語彙＋代表迂回負例固定＋既知限界明記、語彙追加反復・完全性主張禁止）に反するため選ばず、識別子を伴う数値描画は従来どおり候補とする。前回の末尾900字一致申告は三文書共通末尾の実測642字へ是正し、今後の同一文・末尾一致の字数申告は実測値で行う。scan再実行は母集団312・候補356で状態のみ225・非表示131（母集団内分類結果、完全性は主張しない）、証拠文書の分類・コマンド生出力と機械一致する。実機未検証、実機NG台帳4件未閉・実機全門未了。06再監査（HEAD 5d383413、低1）残件修正（未コミット・未ビルド）: 前回の限界明記は名指し形とずれ、return currentPingMs形は候補外のまま「識別子を伴う数値描画は候補」と誤って示していたため、条件(b)を採り、戻り式全体が計数/証明識別子・メンバーアクセスの形を表示シンク化した（return currentPingMs/proofVerdict/x.currentPingMs/x?.hopCounters/(currentPingMs)/条件付きreturnの負例6形は未分類で門が落ちる。素の数値リテラルreturnは従来どおり既知限界として候補外、条件式中のパターン語・比較・呼出形はこのシンクではない）。新規候補1件（return queued.promise、エンジンアダプタが呼出元へ約束を返す形）は非表示に分類し、scan再実行は母集団312・候補357で状態のみ225・非表示132（母集団内分類結果、完全性は主張しない）、証拠文書fluxer_desktop/docs/ACTIVE-SURFACE-AUDIT-2026-12-18.mdの分類・コマンド生出力と機械一致する。証明: scan門テスト20件合格、scan実走exit0。04有限化裁定（実語彙＋代表迂回負例固定＋既知限界明記、語彙追加反復・完全性主張禁止）は維持。実機未検証、実機NG台帳4件未閉・実機全門未了。
- Windows 2026.1216.89（run 50118141046）ビルド失敗の診断・修正（未コミット・再ビルド禁止）: 両archともStep 9「JS unit tests (fluxer_desktop)」のみ失敗し、desktop 867件中3件失敗（app側1023件合格、パッケージング・起動証明未到達）。原因は2系統で、(1)CRLF同型（.87と同型）として、scan門がWindows CRLFチェックアウトで分類・収穫ピンの両方を崩していた。scanは行末\rで末尾アンカー規則（counters: {）が反転して未分類1件となり、収穫ピンは源泉ハッシュと生成ファイル等値比較が改行コードで不一致となった。分類・収穫・ピン比較を改行コード不変へ改め、CRLF負例（分類反転形・識別子return形・CRLF源泉収穫の同一ピン）を門テストへ固定した。同型掃討としてdesktopのscripts/srcで改行正規化なしに読む箇所を全数確認し、残りは生成JSON/ログのparse等で改行無感のものだけであることを確認した。(2)配線assert陳腐化として、PcmConsumerLease配線テストがpcmConsumerDebugSnapshot()の旧呼出形を期待していたが、実装はDiscord状態を1回読みで共用する形（pcmConsumerDebugSnapshot(discord)）へ変わっており、テストが追随していなかったため期待値を現行形へ是正した（製品挙動の変更なし）。監査見落としは、Linux実走合格をWindows改行環境の証明と混同したこと（.83/.85/.87と同型）と、引数追加時に配線assertの追随確認を対象テスト実走で閉じなかったこと。証明: scan門21件・PcmConsumerLease41件・desktop全54ファイル868件合格、scan実走は母集団312・候補357で状態のみ225・非表示132（母集団内分類結果、完全性は主張しない）。有限クリア条件は、再監査通過後の診断候補1回でWindows両arch Step 9通過とパッケージング・起動証明到達。実機未検証、実機NG台帳4件未閉・実機全門未了。
06再監査（HEAD d4d28bb4、中高1）で、新CRLF負例自体がWindowsで二重CRになり落ちる形（テスト構築が非冪等、模擬実測）が指摘された。素の replace(/\n/g, '\r\n') は既にCRLFの源泉へ適用すると \r\r\n を作るため、Linuxでは合格しWindowsでのみ落ちていた。修正は改行模擬の冪等化のみで、常にLFへ正規化してからCRLF化する形（toLf/toCrlf）へ統一し、製品コードと分類・収穫の挙動は変更していない。収穫ピンはLF源泉・CRLF源泉・既にCRLFの源泉へ模擬を再適用した形の三模擬でハッシュ含め同一ピンになることを固定し、分類はLF行・未分割CRLF行・scan本体の分割によるLF/CRLF/再適用CRLF内容の全形で同一結果（非表示/状態のみ/未分類）になることと \r\r を作らないことを門テストで固定した。同型掃討ではdesktopのCRLF合成は他に startup-proof-workflow の1件のみで、そちらはLF正規化済み源泉への適用のため非冪等ではない。検証: scan門21件合格、desktop全スイートは node --test 43件（42合格・1skip）＋vitest 54ファイル868件合格、scan実走exit 0で母集団312・候補357（状態のみ225・非表示132、母集団内分類結果であり完全性は主張しない）、生出力は証拠文書と機械一致、git diff --check合格。有限クリア条件は再監査通過後の診断候補1回でWindows両arch Step 9通過とパッケージング・起動証明到達、合格後もSHA三点提示後にのみ診断候補とする。実機未検証、実機NG台帳4件未閉・実機全門未了。

2026-12-18 .90実機相互干渉の名指し済み15件通し修正（未コミット・未ビルド）: identity拒否・terminal捕捉は駐留せず終了してreapされ、established=startedかつOpened/Runningのみとし、分離証明（separationProven）と捕捉成立（captureEstablished）を別状態に分け、抑止・直接送信・表示は両方のANDを要求し、捕捉が死ねば同一出力抑止と重なり除外を解いて追加入力を復帰させる。指定identity不完全はdesignated-identity-incompleteで名前付き停止し、identity拒否は種別（未選択/終了/PID再利用/自ツリー/未検証/名前不一致/名前欠落/他）と直近HRESULTで計数する。証明はaudibleFrames（-80dBFS以上）へ統一し、残渣のみはcontent-residue-silent/master-content-residue-silentと名前付けし、gate-open再証明はack済みopenから計測し、bridge再起動は局所故障限定で上限付きbackoffとし、レートinvalidはseq基準の連続2窓で判定して閾値は緩めない。Discord送信は意図と実送信を分離して自動再試行し、gate閉は意図を保持して一時停止し、claim失格中は再試行せず失格解除と混同しない。reconcileとbridge-state配信はmaterial変化のみとし、Discord受信tickの束ね上限を4フレームへ絞って債務を保持し、エンジンのPCM/event writerを分離して破棄を計数する。PLCはtick末尾と宣言ロスを分離計数し、到着超過は20/50/100/300ms閾値別・最大・連続で計数し、活性化は試行=証明+試行内失敗+中断+進行中、試行外失敗と理由別内訳を分離し、gate拒否はバス別直前理由で数える。無送信UIは「！＋短い理由」へ置換し（回復操作はclaim時のみ、claim回復バッジ維持）、ミキサーフッターは同一原因の二重表示だけを抑止する。未名指し3点は計数のみで、ホップ別peak（固定捕捉/追加捕捉/Bus1/Masterバス/エンジンbus1送出/renderer meter入口/feed fed専用/worklet drawn/rendered、累積・直近・有音フレーム・peakバケット）とidentity拒否内訳とDiscord到着超過を次回デバッグコピーで読める形にした。証明: cargo 232件合格（3件ignore）、desktop対象260件合格、desktop tsc合格、app対象（PcmContent/PcmBridge/VoiceGate/BridgeLifecycle/BridgeDiagnostics）合格、scan実走exit0で母集団312・候補357（状態のみ225・非表示132、母集団内分類結果）、git diff --check合格。限界: Windows専用コードはLinuxでコンパイル未証明、app全体tsc/biomeは未証明、試行windowホップpeakは累積+直近で代替し試行区間そのもののpeakは未実装。実機未検証、実機NG台帳4件未閉・実機全門未了、解決とは言わない。
2026-12-18 .90相互干渉15件の補完精査（未コミット・未ビルド）: 前任差分を領域別に再精査し、Windowsでコンパイル不能だったidentity NotFound分岐のHRESULT欠落、suppression-state発火キーのestablished/activity/proof/identity遷移欠落、Linux永久拒否の未計数を補完し、証明のnon-silent fallbackを全廃してaudible単一閾値とし、gate ackedはdesiredでなくlastEngineAck実値からのみ立て、bridge再起動backoffのcount配線と切断時リセット、レートstall時の連続窓リセット、活性化counterの試行内外abort分離と等式の生値化、無送信チップの理由分岐と明示再試行接続（claim失格latchは迂回しない）、Discord送信guard遮断の計数とresume guard、reconcile materialキーの精密化、受信束ねのコピー削減、PLC deferredの差分計数、到着超過streakの話者別分離を補完した。証明: cargo 232件合格（3件ignore）、windows-gnu check（tests含む）通過、desktop対象263件合格、desktop tsc合格、app対象197件合格、git diff --check合格。限界: Windows実リンク・実機・実WASAPI・実Discordは未検証、app全体tsc/biomeは未証明、未名指し3点（Masterレベル消失ホップ/identity拒否内訳/Discord到着超過）は計数追加のみで根本は次回デバッグコピーまで未名指し。実機NG台帳4件未閉・実機全門未了、解決とは言わない。
2026-12-18 06再監査（HEAD 45f25654、高3・中高4）残件修正（未コミット・未ビルド）: 高1として、音声共有の送信・抑止・direct-live表示は分離証明（separationProven）AND捕捉成立（captureEstablished）AND必要（needed）の単一ゲート判定（ShareSendGate）から派生させ、矛盾tuple（proven-without-established／established-without-proven／neither-proven-nor-established／established-without-need／proven-without-need／share-not-needed）は名前付き拒否として報告（audioShareSendGate／audioShareSendGateLive）し、liveは全て真の場合のみとする。高2として、Linux捕捉のセッション中identity死（対象終了・PID再利用・自ツリー化・watch検出・pw-record死起因）はWindowsと同規律でterminalとし、スレッド終了・reap・spawn backoff・抑止解除・追加IN復帰へつなげ、ストリーム消失等の同一identity再解決はRetryableとして維持する。高3として、Discord送信のcapped backoffは単一のnot-before期限で保持し、resume・再接続通知・意図再表明・off/on churn・gate pause/resumeのいずれも期限前は開始せず期限と試行回数を変えず、終端経路は通知前に期限を記録して再入resumeを遮断し、明示stop/leave/destroyedでは意図を終了して期限後も再試行せず、自動再試行はclaim失格を解除しない。中高として、scan語彙ピンを再生成して2080語で一致させ（母集団312・候補357、状態のみ225・非表示132は母集団内分類結果）、gate ackedのfallbackを全廃してlastEngineAck実値のみから立て欠落時はnullとし、unpublished bridge再起動は局所故障限定（publish意図・gate open・PCM fresh・外部blockなし・非局所failureなし）で上限backoffを維持し、送信guardはvoice gateの実acked-openを必須としてacked-closed／未ack／ack失敗を理由別計数で遮断する。証明: cargo 235件合格（3件ignore）、windows-gnu check通過、desktop全スイート873件合格、desktop tsc合格、app対象215件合格、scan実走exit0、git diff --check合格。限界: Windows実リンク・実機・実WASAPI・実Discordは未検証、app全体tsc/biomeは未証明。実機NG台帳4件未閉・実機全門未了、解決とは言わない。

2026-12-18 06再監査（HEAD 1d16a2a2、高1・中高2・中1）への修正: main側もengine報告のaudioShareSendGate/audioShareSendGateLiveを単一判定として受理し、分離証明AND捕捉成立の全脚整合時のみliveとし、欠落・型不正・矛盾tupleは名前付き理由（send-gate-*）で全体拒否・累積計数してlive/送信/抑止をfalse側へ倒す（整合した拒否gateは名前付き停止状態として受理）。Linux捕捉のゾンビ化（外側/reader/validator/child終了済み未reap・無応答駐留・teardown無期限wait）はestablished後のみcapture-zombieとしてterminal化しreap・抑止解除・追加IN復帰へ接続し、正常無音（monitor無フレーム・endpoint無音フレーム・process無音アプリ）は殺さない。Discord送信意図はgate ack失敗で消去せず実送信のみfail-closed停止してcapped backoff再試行し、意図終了は明示stop/leave/destroyedのみ、claim失格解除とは分離する。unpublished自己回復tickは局所故障適格期間のみ蓄積し非適格tickでリセットする。証明: cargo 244件合格（3件ignore）、windows-gnu check通過、desktop全スイート878件合格、desktop tsc合格、app対象65件合格、scan実走exit0（母集団312・候補357、収穫2092語へ再生成しピン一致）。限界: monitor readerのread wedgeはidleと区別不能で意図的に殺さずstop時detach、validator heartbeat期限12秒間は抑止が残り得る、Windows実リンク・実機・実WASAPI・実Discordは未検証、app全体tsc/biomeは未証明。実機NG台帳4件未閉・実機全門未了、解決とは言わない。
06再監査（HEAD df7ee7cc、中高1・中3）残件修正（未コミット・未ビルド）: Linux対象ゾンビは/proc statのstate欄を捨てていたためゾンビ（Z）がidentity判定を通過しRetryable駐留していたのを、state欄をProcessIdentityへ伝播しZ/X/xをtarget-exitedのterminalとしてreap・抑止解除・追加IN復帰へ接続し、対象候補からも除外した（生存中のT/I/S等はterminal化しない）。mic/追加INのterminal zombieは原因（Zombie/Refusal）を伝播し、Zombieはretiring→reap→同一選択で再spawnへ接続してno-input/no-send駐留を解消し、identity refusalは誤捕捉防止のため再選択まで駐留、再確立前の再発は250ms倍々・上限5sのbackoffとする。unpublished自己回復tickはhandle identityに紐付け、bridge handle交代時は蓄積を継承せず新handleは0から適格期間のみ蓄積する（backoff 15s倍増・120s cap不変）。main送信ゲートテストのflakyは固定proofAgeと実時計発行時刻の組合せが証明年齢アンカー検査の10ms許容を超えたもので、本体規律は正しくテスト側の壁時計のみ固定して決定的にした（真理値8通り・矛盾16ケース・計数/即falseは不変）。証明: cargo 247件合格（3件ignore）、windows-gnu check通過、desktop全スイート878件合格、desktop tsc合格、app対象66件合格、ゲートdescribe6回連続実走全合格、scan実走exit0（母集団312・候補357、収穫2095語へ再生成しピン一致）。限界: Windows側ゾンビ検出はpanic経由のみ、実機・実WASAPI・実Discord・実PipeWire対象ゾンビは未検証、app全体tsc/biomeは未証明。実機NG台帳4件未閉・実機全門未了、解決とは言わない。
06再監査（HEAD 44a63a47、低4）残件修正（未コミット・未ビルド）: 低1として、追加INのterminal zombie再解決が未解決のたびerrorイベント発行とidentity refusal計上を無限に繰り返していたのを、純粋解決と発行ラッパへ分離し、ゾンビ再解決は対象sourceのみ解決して同一source・同一理由（identity refusalはstageコード、無コードはmessage）は初回のみ発行・計上、以後は間引いて集約計数（zombieReresolveEmittedEvents／zombieReresolveSuppressedEvents、理由変更時の発行へsuppressedRepeats）し、解決成功とcapture rebuildでエピソードを終了する（通常rebuild経路の毎回発行は不変）。低2として、established即時のzombie再spawn backoffクリアを廃止し、established継続がbackoff上限5s（RESPAWN_BACKOFF_CAP_MSへ統一）に達して初めてクリアする持続条件とし、持続未満のフラップではbackoffが250ms倍々で積み上がる。低3として、main送信ゲートテストの時計凍結を壁時計のみからDate＋performance（mono）両凍結へ広げ、受付スタンプ・鮮度アンカー・実効年齢のmono経路も決定的にした（タイマーは実物、describeのafterEachで復元）。低4として、負荷下（CPU負荷6並行）でdesktop全スイート3回・app全スイート2回を実走し不安定を全件分類した: 資源競合＋既定timeoutの有界作業（active-surface scan門2件60s、StreamAudioPrefs・StudioLocalMonitor各30s）と実タイマーwaitFor対既定timeout不整合（crash restart budget 30s）はper-test timeout明示、gate churnの壁時計elapsed assertはlatch観測までのchurn継続＋回数boundへ置換（延長実装ではlatchが現れず失敗する証明意図を維持）、suppression族2件は固定proofAgeと実時計stampの10ms skew跨ぎによる正当破棄でDate＋performance凍結をdescribe共通適用して決定的化した。記録のみは、DiscordCache2件（実タイマー／mono deadlineの狭い相対順序、決定的化にはnow注入＋fake timerの再設計が要る）、app PCM統合族5件（5ms feederの壁時計catch-upバーストをgateのjitter／proof鮮度判定が負荷時に正当に拒否する構造、決定的化には時計注入が要る）、app 2スイートのlingui macro import失敗（負荷flakeでなく作業ツリーのskip-worktree欠落）で、未分類は残さない。証明: cargo 250件合格（3件ignore）、windows-gnu check（all-targets）通過、desktop全スイート878件合格、desktop tsc合格、app対象20件合格、対象テスト複数回・負荷下実走合格、scan実走exit0（母集団312・候補357、状態のみ225・非表示132は母集団内分類結果、ピン再生成不要）、git diff --check合格。限界: 負荷実走はdesktop3回・app2回で低頻度flakeは拾えていない可能性があり、記録のみのE／F／I族は未修正のため負荷下の全スイート合格は主張せず、実機・実WASAPI・実Discord・実PipeWire対象ゾンビは未検証、app全体tsc/biomeは未証明。実機NG台帳4件未閉・実機全門未了、解決とは言わない。
06再監査（HEAD 8f3d0c40、低複数・同型残件）修正（未コミット・未ビルド）: 低1として、音声共有経路でも同一理由のerror発行とidentity refusal計上の無限反復を止める。share kind解決はデータ化し、追加IN再解決と共通のepisode gateで同一理由は初回のみ発行・計上、以後は間引いて集約計数（audioShareKindEmittedEvents／audioShareKindSuppressedEvents、理由変更時の発行へsuppressedRepeats）し、episodeは解決成功・key変更・capture rebuild・share不要化で終了、proof復帰はbackoffのみ再武装してproofフラップで再発行しない。share captureがidentity refusalで終了した場合はattempt keyでparkし（audioShareRefusalParked、established=false・live=false）、key変更・proof喪失から復帰・rebuild・不要化でのみparkを終了して、mic／追加INのpark規律と矛盾させない。低2として、share spawn backoffのestablished即クリアを廃止し、established継続がbackoff上限5s（RESPAWN_BACKOFF_CAP_MS）に達して初めてクリアする持続条件とし、持続未満のフラップでは250ms倍々で積み上がる。同型横断で、Linux capture再openのhealthy即クリアもhealthy runが上限5s継続した場合のみ床へ戻す形へ揃え（error dedupeクリアはmain再ラッチのため維持）、VST3 process()失敗の成功1ブロック即クリアも失敗run・cooldown成長・報告episodeは成功1000ブロック（5s）継続で初めてクリアし、報告はepisode初回とrebuild閾値到達時のみで同一理由はsuppressedRepeatsへ集約する。低3として、テスト内側の単一待機予算がper-test timeout以上になる箇所（StudioBridgeLifecycle内側5000／6000ms、FavoritesCopierMain内側5000ms、StudioEngine.stamp自前waitFor既定8000ms、子プロセス無期限のpackage-verify python3・startup-proof pwsh・taskkill・StudioEngineStdin子）を横断検索で洗い出し、outer timeout明示または内側期限設定で内側予算<timeoutへ揃え、期限超過時は子killとETIMEDOUT名指しとする。低4として、壁時計elapsed assert残存14件（StudioVoiceGate gate churn、StudioPlaceholderFailure、StudioEngine supersede、DiscordCache11件）を全て回数bound・timer順序証明・同期発行証明・microtask settle証明へ置換し、置換不能は0件とする。負荷下で既存gate churn boundが17で失敗したため、bound維持のままchurn間隔を50msから100msへ広げ、boundは負荷headroom・証明本体はcap到達時のunlatched失敗と明記する。低5として、scan門の子プロセス（active-surface-counter-scanとactive-surface-vocabulary-harvestのgit ls-files、gate testのscan子node）に期限（30000ms／50000ms、outer 60000ms未満）を付け、期限超過はlabel付きtimeoutでthrowして無期限待機をなくす。同型母集団はエンジン内全検索と、テスト153ファイル＋scan系スクリプト2本への検索式（vi.waitFor・waitForPublish・timeout数値・Date.now／performance.now・子プロセス・deadline型・sleep・timeoutMs）で固定し、既に規律済み・同型でないと判定したものは理由付きで未変更とする。証明: cargo 255件合格（3件ignore）、windows-gnu check（all-targets）通過、desktop全スイート879件合格（54ファイル、node:test 43件中42合格・1 skip）、desktop tsc合格、app対象96件複数回合格、app全スイート1026件合格（残2ファイルはlingui macro import失敗で本変更起因でない）、scan実走exit0（母集団312・候補357、状態のみ225・非表示132は母集団内分類結果）、git diff --check合格。限界: 直列待機の合計がouterを超える箇所は単一ms基準の母集団定義外で残り得て、poll／churn boundは負荷headroomであり、Windows経路（taskkill／pwsh）は本機未実行、thread spawn失敗・panic・zombie世代errorはepisode gate対象外として周期はbackoff capとsustain規律で有界、rustfmt未導入で未実行、実機・実WASAPI・実Discordは未検証、app全体tsc／biomeは未証明。実機NG台帳4件未閉・実機全門未了、解決とは言わない。
06再監査（HEAD 51be0666、低2）残件修正（未コミット・未ビルド）: 低1として、VST3再利用instance経路（rebuild_chainで同一slot id・同一signatureのlive instanceを再利用する経路）が旧スロットのprocess_failureを捨てて既定値のbaseから新スロットを構築していたため、並べ替えや無関係なrebuildで同一instanceのfailure run・cooldown・rebuild要求・成功継続数・報告episodeが即クリアされ、成功1000ブロック（5秒）継続で初めてクリアする規律を迂回していた。再利用時はfailed/faultとprocess_failure全体を引き継ぎ、新規preload instanceのみ既定値から開始するよう修正し、再利用でfailures=3・cooldown=800・episode・suppressedRepeats=2が保持され、銀行済み成功10＋989ブロックでは保持・1000ブロック目でクリア、新規instanceはクリーンであることをテスト固定した（dummy instanceが無いWindowsでは当該テストをcfg除外、windows-gnu checkは通過）。低2として、scan/harvest期限テストにouter timeoutが無く内側50ms kill予算に対する外側予算が未明示だったため、outer 15000msを明示した（内側50ms＜outer、kill退行時でも子2件×5秒睡眠より大きく、失敗は名前付きassertで出る）。同型横断検索の母集団はエンジン内のfailure/backoff即クリア全検索（failures/cooldown/reported/success_blocksの0化、reset_fresh_instance、ProcessFailureState::default、swap_remove再利用）とscriptsテストの内側timeout全件で、残りは規律済み（Windows再openは10秒継続、Linux再open・share spawn・zombie respawnはcap継続、share reset/reset_backoff/dueはepisode境界・key変更、validator tool_failuresは閾値のみ、package-verify内側4000ms＜既定outer5000ms明記済み、startup-proof outer45000ms明示済み）と判定し未変更。検証はcargo 256件合格（3件ignore）、windows-gnu check（all-targets）通過、desktop全スイート879件合格・desktop tsc合格、app全1026件合格（lingui macro import失敗2ファイルは既存・本変更起因でない。初回app実走で1件flakeし再走2回で1026件合格）、scan実走exit0で母集団312・候補357（状態のみ225・非表示132、母集団内分類結果）。未証明はWindows実リンク・実機・実WASAPI・実Discord・実VST3再利用、app全体tsc/biome、rustfmt未実行。実機NG台帳4件未閉・実機全門未了で解決とは言わない。
2026-12-18低2件（scan期限outer算術import未計上、package-verify累積予算）修正: scan期限テストはimport時のtop-level git ls-files 30000ms（scan）＋源泉発見30000ms（harvest）＋probe 50ms×2＝最悪60100msを明記しouterを75000msへ、scan/harvestをimportする他テストも単一import 30000ms超えのためouter 45000ms（harvest pinは60000ms維持）とした。package-verifyはpython3子プロセス4秒上限の直列累積（最大7回＝28秒＞既定5秒）を数え、spawnする全23テストへouter＝max（15秒、回数×4秒＋10秒余裕）を明示した。同型横断検索（全153テストファイル、子プロセス/import/waitFor/vi.waitFor/waitForPublish/sleepの直列合計とouterの突き合わせ）で、StudioEngine lifecycleのwaitFor累積（最大16350ms＞既定5000ms、17件）へ累積＋10秒余裕のouter、afterEachのtaskkill累積（dir毎3秒＋pid毎6秒、crash予算時39秒級）へhook outer 60000ms、StudioEngine stampのwaitFor 8秒×3＋taskkill 10秒＝34秒＞outer 30秒へouter 45000msを適用した。startup-proof（10＋30＜45秒）・StudioEngineStdin（子12秒＜15秒）・app側waitForPublish/vi.waitFor族は累積でもouter内と判定し未変更。検証はcargo 256件合格（3件ignore）、windows-gnu check（all-targets）通過、desktop全879件合格（初回並行負荷で1件flake、単独再走全合格）・node:test 42件合格1件skip・desktop tsc合格、app全1026件合格（lingui macro import失敗2ファイルは既存、初回並行負荷で2件flakeし再走全合格）、scan実走exit0で母集団312・候補357（状態のみ225・非表示132、母集団内分類結果）。未証明はWindows実リンク・実機・実WASAPI・実Discord、app全体tsc/biome、rustfmt未実行。実機NG台帳4件未閉・実機全門未了で解決とは言わない。
2026-12-18 .91実機所見対応（アプリ音根本2件修正＋Discord計数のみ＋センド計数、未コミット・未ビルド）: .91実機ではアプリ音が不捕捉、Discord受信がブツブツ、センドがプリフェーダーに見える所見があった。アプリ音の根本①はprobe_processのOpenProcessにSYNCHRONIZEが無くWaitForSingleObjectが原理的に必失敗していたことで、SYNCHRONIZE追加、SYNCHRONIZE拒否時のGetExitCodeProcess fallback、WAIT_FAILEDのHRESULT化を行った。根本②はActivateAudioInterfaceAsyncの完了ハンドラがIAgileObjectに応答せず活性化が拒否され得たことで、IAgileObject応答＋operation保持＋borrowed参照へ修正した。identity probeの段別計数を追加し、Windows CI実テスト2件（probe_process_proves_a_real_live_process、activation_handler_is_agile_and_activation_is_not_rejected）をworkflowへ追加した。センドはコード上ポストフェーダー確定で、中間フェーダー位置のテストとセンド計数を追加したが、.91のプリ所見との不一致は未解決であり実機再確認まで閉じない。Discordは調整なし・計数のみで、Opus TOC解析、UDP段計数、段別総数、PLC事後分類を追加し、AudioDebugFormatの超過件数除去欠陥を修正した。.91で43%不在はソケット以前（上流）で確定し、clipped777は振幅クリップであって欠落ではない。深層総チェックは母集団を固定して報告済みであり、以後の同型横断はその母集団定義に従う義務とする。検証はcargo 257件合格（3件ignore）、windows-gnu check（--tests）通過、desktop全881件合格（54ファイル、node:test 43件中42合格・1skip）、desktop tsc合格、app全1026件合格（93ファイル合格、lingui macro import失敗2ファイルは既存・本変更起因でない分離）、app node:test 19件合格、scan収穫を統合後に再生成し2133語（31源泉、旧2095語の証拠文書記述は当時の記録として更新せず本項で現在値を明記）、scan実走exit0（母集団312・候補357、状態のみ225・非表示132）、workflow YAML構文確認合格（portable-release／portable-linux両件、Windows実テスト段の存在確認）、git diff --check合格。限界: 実機未検証・実WASAPI未検証・実Discord未検証、相手到達未証明、Windows CI実テスト2件は未実行（YAML確認のみ）、センド不一致未解決、実機NG台帳未閉・実機全門未了で解決とは言わない。

2026-12-18 07:46 JSTユーザー指示「Discordのチャット欄のスクロールが二重になっているので一つにしてください」により、Discordモードのチャット欄はメッセージリスト単一スクロールとする。原因は外側`.body`（overflow-y:auto）と内側`.messageList`（overflow-y:auto・max-height:40vh）の二重スクロール領域であり、`.body`はoverflow:hidden・min-height:0、`.centerContent`と`.messageWrap`はflex:1・min-height:0で高さを伝え、`.messageList`はflex:1・min-height:0・overflow-y:autoで残り高さ全体を使う。コンポーザはstickyをやめて固定flex行とし、チャンネルヘッダ・証明行・コンポーザはスクロールせず、自動スクロール・最下部判定・ジャンプピルは従来どおりmessageListRefに対して働く。高い通話タイル・絵文字ピッカーは列内で縮小しコンポーザを押し出さない。同型として左サイドバーも外側`.sidebar`のoverflowをhiddenとし`.sidebarScroll`単一スクロールに統一した。検証はDiscord対象appテスト79件合格（単一スクロール固定テスト追加）、scan実走exit0（母集団312・候補357、状態のみ225・非表示132、ピン再生成不要）、git diff --check合格。限界: 実描画ハーネス・実機表示は未確認であり、実機NG台帳未閉・実機全門未了で解決とは言わない。

2026-12-18 06再監査（HEAD 6da44737＋Discord単一スクロール e64302cc、低複数）残件修正（未コミット・未ビルド、深層総チェック適用）: 低1 CI証明穴は、Windows契約テスト段をpwsh化して--exactで5テスト名を固定し、cargo終了コードと各テストのok行数＝指定数を機械判定することで、フィルタ0件・ignore・改名を失敗とした。活性化テストの許容エラーは明示allowlist（AUDCLNT_E_SERVICE_NOT_RUNNING／ENDPOINT_CREATE_FAILED／ERROR_NOT_FOUND）のみに狭め、E_ILLEGAL_METHOD_CALL・E_NOINTERFACE・E_POINTER・E_FAIL・アクセス拒否・自前タイムアウト・RPC_E_CHANGED_MODEは失敗とする。Linux workflowのcargo testにもpassed総数>0の機械判定を追加した。低2 CoInitialize規律は、RAII ComApartmentと純粋分類（S_OK/S_FALSEは所有しUninitialize、RPC_E_CHANGED_MODEは借用でUninitializeしない、他は硬失敗でCOM不使用）を導入し、捕捉スレッド・default_render_endpoint_id・list_audio_json・win-shell・win-process-loopback・webauthnの全経路で対化した。低3 handler堅牢性は、活性化タイムアウト時にhandler/operationをdropせずreaperスレッドがコールバック完了まで所有する形（60秒無応答時はforgetの有界リーク）とし、タイムアウトをERROR_TIMEOUT固有コード化、コールバック側の陳腐last-error由来コードをE_POINTER/E_FAIL固有化、Mutex poison回復と初回結果優先、QIのnullガードを行い、同型のwin-process-loopbackも統一した。低4 TOCTOUは、活性化直後にidentity再照合を行い、さらにvalidate→捕捉スレッド起動→snapshot間の入替窓を、CaptureKind::ProcessLoopbackへ期待名と期待creation/start材料を伝播してsnapshot時に照合することで塞いだ（別名入替はtarget-name-mismatch、同名入替はtarget-pid-reused、期待名欠落はtarget-name-missing、いずれも計数付きterminalでpark規律そのまま。Linuxも共通照合で同一判定）。低5 終了分類は、OpenProcess失敗を終了（87）／アクセス拒否（5）／その他へ純粋関数で分離し、probe順序をidentity読取→終了判定最後へ変更、Wait結果の未知値を生存扱いから未確認へ修正し、SYNCHRONIZE無しfallbackではexit_timeで終了コード259の曖昧さを解消した。低6 Discord計数完全性は、調整値・挙動不変のまま計数のみで、UDP総数・seqバケット・解放ホップ・data→TOC→decoded→queued・PLC事後分類の各等式を閉じ（非Opus・滞留・配送失敗・初回パケット・not-receiving・デコーダ無し・decode失敗・deafen破棄・pending消失経路のunresolved一本化・到着超過の分母を追加）、TOC malformedのframes=0をunparsed化し、デバッグコピーからSSRC機密パターンで消えていた計数を例外追加して全73計数がコピー全文に現れることをテスト固定した。二重スクロール同型は、fluxer_app全CSSのoverflow auto/scroll 75件とScroller使用箇所を母集団として横断検索し、実害ある2件（Discord絵文字ピッカー、ミキサー挿入ピッカー）を単一スクロール化し、意図的な入れ子（通常チャット各単一Scrollerの兄弟配置、設定nav/body、モーダル内リスト、コード/添付プレビュー、コンポーザtextarea等）は理由付きで記録し未変更とした。検証はcargo 260件合格（3件ignore）、windows-gnu check（--tests）通過、desktop全882件合格・desktop tsc合格、app全1030件合格（lingui macro import失敗2ファイルは既存・本変更起因でない）、scan実走exit0（母集団312・候補357、状態のみ225・非表示132、語彙ピン2147語へ再生成）、git diff --check合格。限界: Windows CI pwsh段・実機・実WASAPI・実Discord・実描画は未検証、validation材料取得より前の同名PID再利用は原理的に区別不能、Electron側NAPI直指定経路の期待名伝播は未着手、webauthn硬失敗時のAPI呼出継続は未証明のため挙動変更せず報告のみ、実機NG台帳4件未閉・実機全門未了で解決とは言わない。
2026-12-18 06再監査（HEAD 661df6c0、中高2・低複数）残件修正（未コミット・未ビルド、深層総チェック適用）: 中高1 CI --exact裸名は、cargo testの--exactが完全テストパス一致であるため裸名5件では常時0件となり件数判定に必ず落ちていたもので、Windows契約テスト段の5件を完全修飾名capture_windows::tests::<name>へ固定し、ok行判定もregexエスケープした完全修飾名そのものへの一致へ狭め、0件・ignore・改名を失敗とする機械門は維持した。--exact実使用は当該1箇所のみで同型は他にない。ローカル証明は、対象5テストがcfg(windows)モジュール内でLinux実行不能な制約を明記したうえで、windows-gnu check（--tests）通過、windows-gnu向けCOFFオブジェクト内に完全修飾名5件すべてが各2箇所存在すること、Linux実在テストで完全修飾名--exactが1件選択・okとなり裸名が0件になる意味論実証による。Windows CI pwsh段の実走は次回ビルドCIが初証明である。中高2 Discord等式リセット境界破れは、resetReceiveHopCountersが計数を零化しても滞留状態（reorder滞留・unknown-SSRC hold・hold内宣言損失・FECトークン・話者キューPCM・話者アンカー・証拠表示値・tick schedule debt等）が残り、旧エピソードで数えたパケットが新エピソードで解放・期限切れ・conceal計上されて段別等式が破れていたもので、滞留を捨てる挙動変更や調整値変更はせず、繰越項の明示で一貫して閉じた（Opus＋繰越パケット＝解放＋late＋reorder破棄＋unknown期限切れ＋配送失敗＋滞留、hold投入＋繰越hold＝回復＋期限切れ＋現在hold、宣言損失＋繰越損失＝挿入＋skip＋credit適用＋FEC回復＋FEC skip＋pending FEC＋hold内損失、繰越キューサンプル明示）。話者アンカーは零化して幻の到着ギャップを防ぎ、サイジング値（maxPacketFrames・learned frameSamples）は保持したまま証拠表示のみ今エピソード分へ分離し、pending tick PLC零化・UDPアンカー零化は維持した。ついでにSSRC上限refusalがhold投入未計数で等式がエピソード内でも破れていたのを修正した。新規カウンタはデバッグコピーのsanitizer・latency除去に消えない名前とし、volatile material keyの対象外であることを確認した。横断確認では、resetReceivePlaybackProofのrenderer累積カウンタはbaseline方式で繰越安全だがreceivedPcmBytesとreceiveSinkFramesのlockstep零化が呼出側依存だったためproof reset内へ原子化し、送信側proof・backlog・renderer baseline・累積系計数族は厳密等式の破れがないことを理由付きで確認した。検証はcargo 260件合格（3件ignore）、windows-gnu check（--tests）通過、desktop全891件合格・node:test 42件合格1件skip・desktop tsc合格、app全1030件合格（lingui macro import失敗2ファイルは既存・本変更起因でない）、scan実走exit0（母集団312・候補357、状態のみ225・非表示132、語彙ピン2160語へ再生成）、workflow YAML両件構文確認、git diff --check合格。限界: Windows CI pwsh段実走・Windows実リンク・実機・実WASAPI・実Discordは未検証、unknown-SSRC hold滞留のリセット統合は実接続なしに生成する単体seamが無く未実証、繰越PCMのdata/sink計数は繰越量明示で読み手が割引する形、DTXと宣言損失が同一解放に同居した場合はDTX優先の一括分類で内訳分離不能、実機NG台帳4件未閉・実機全門未了で解決とは言わない。

2026-12-18低4修正（f372108e再監査残件、未コミット・未ビルド、台帳4件未閉・実機全門未了、解決とは言わない、パン/ピーク保留未着手）: Discord例外迂回を閉鎖し、deliver/concealLoss/FEC token resolve・clear・timer/unknown-SSRC hold flush・poll/UDP wrapper fallback・push・flushExpired/deliverPackets/decode・queue分離（新規receiveQueueFailedPackets、等式decoded=queued−fecRecovered+queueDeafenedDropped+queueFailed）/marker先行設定（reorder・speaking・DAVE・retry・tick mix・timer生成）の全例外経路を名前付き計数へ寄せ、調整値・音声挙動は不変とした。証拠集計はFEC回復PCMがdecoded証拠・分母・到着アンカーを動かさない形へ分離し、jitter p95のエピソード分離、excess streakの読取時導出、decoded speaker数のdecodedPackets>0限定、sanitizedのエピソード合計化、deafen/teardown破棄PCMの計数を入れた。テストはDiscordReceiveTimeline新規13件を含む58件・DiscordBotAdapter162件・scan22件・AudioDebugFormat28件を固定し、hold flush throw・data進行後throw・queueFailed注入は実接続/joinクロージャ依存で単体未注入の限界を明記した。CIはWindows契約テスト段のOut-String幅依存を除去して生行配列の行単位判定（-cmatch/-cnotcontains）へ変え、ok行76〜102文字で幅80折り返しにより数えられなかった欠陥を閉鎖し、0件・ignore・改名・余分ok行の失敗門を維持した。同型母集団は受信経路のcatch・早期return・finally全件と全workflowの整形幅依存判定（該当1件のみ）で、scan語彙ピンは2173語へ再生成した。検証はcargo260件合格（3件ignore）、windows-gnu check（--tests）通過、desktop全904件合格・desktop tsc合格、app全1030件合格（lingui macro import失敗2ファイルは既存分離、初回並行負荷で3件flakeし再走で全合格）、scan母集団312・候補357（状態のみ225・非表示132、母集団内分類結果）、workflow YAML両件構文確認、git diff --check合格。限界: 実pwsh実行・Windows実リンク・実機・実WASAPI・実Discordは未検証、app全体tsc/biome未証明。

2026-12-18 06再監査（HEAD 45bafde4、高1・低複数）残件修正（未コミット・未ビルド、深層総チェック適用、パン/ピーク保留未着手）: 高1として、例外正確化で新設したtrySubscribeReceiveUserが接続用閉包subscribeReceiveUserでなく自分自身を同一引数で呼ぶ自己再帰になっており、RangeErrorが自らのcatchに捕まってreceiveDeliverErrorsが増えるだけで全subscribe経路（reorder deliver・unknown-SSRC hold flush・speaking-start・voice-state・再接続・occupants・受信有効化の7経路）が死んでいたのを、閉包呼出へ戻し、注入可能な形で回帰テスト（閉包を正確に1回呼ぶ・例外は1回だけ名前付き計数・閉包なしは無音no-op、自己再帰へ戻すと赤くなる変異確認済み）を固定した。これは挙動不変ではなく挙動修正であり、前回の「調整値・音声挙動は不変」申告はこの経路では成立していなかった。同型横断検索はTypeScript ASTでfluxer_desktop/src・fluxer_app/src・fluxer_desktop/scriptsの3898ファイル・名前付き関数29005件を母集団とし、直接自己呼出153件・同一引数22件を全件目視判定した結果、無条件・同一引数の自己再帰はもう1件、hasRealScreenShareVideo（画面共有の実映像判定が自分自身を返し、実共有のactive/actual判定11箇所がスタックオーバーフローで死んでいた）が見つかり、判定をVoiceTrackPublicationUtilsへ一本化（音声共有の黒プレースホルダはstudio bridge trackとして除外、ExecutionAdapter側の重複実装も同判定へ委譲）して回帰テスト2件を固定した。残り同一引数20件はタイマ再武装・イベント駆動再試行・索引進行・基底条件付きで意図的再帰と判定した。marker後置の同型として、DAVE decrypt fix・reorder wrap・speaking handlerの設置マーカーが外国オブジェクトへのプロパティ書込みだったため、非拡張（sealed）オブジェクトでは設置が成功した後にマーカー書込みがthrowし、再試行で二重wrap・二重登録・設置済みなのに未設置報告になっていたのを、WeakSetマーカーへ替えて設置と判定を不可分にし、sealedオブジェクトでの冪等性をテスト固定した。DAVEのsession probe例外は計数だけして回復経路に入らない永久無音破棄だったため、通常のdecrypt失敗と同一の連続失敗・回復経路へ合流させた。scan語彙ピンは機械再生成した（語彙2176語、新helper分）。検証はcargo 260件合格（3件ignore）、windows-gnu check（--tests）通過、desktop対象（DiscordBotAdapter 164件・DiscordReceiveTimeline 59件）合格、desktop tsc合格、desktop全スイートはnode:test 43件（42合格・1skip）＋vitest 54ファイル906件中905件合格で、失敗1件はDiscordCacheの負荷時flake（単独実走42件合格、記録済み族）、app全スイートはnode:test 19件合格＋vitest 1032件合格（lingui macro import失敗2ファイルは既存分離）、scan実走exit0で母集団312・候補357（状態のみ225・非表示132、母集団内分類結果）、git diff --check合格。限界: 実機・実WASAPI・実Discord・実画面共有は未検証、注入テストはデフォルト引数が接続用閉包を指すこととjoin時の閉包設置自体は証明せず、app全体tsc/biomeは未証明。実機NG台帳4件未閉・実機全門未了で解決とは言わない。
同監査の例外正確化副作用の横断精査で追加修正した挙動変更（挙動不変とは主張しない）: FEC解決が変換・queue例外時にPLCを入れずにplcと返して20ms欠落していたのを、実際にPLCフレームを入れるか名前付きskippedにする形へ統一し、creditで賄われた分もPLC項に数えて等式を閉じた。タイマのunref/clearがthrowする形状で武装済みタイマが未登録孤児化・per-token隔離崩壊・二重subscribeになっていた経路は、登録先行＋安全なunref/clearへ替えた。変換・queue例外でdecoder再構築streakが永遠に発火しなかったのを、queue成功までstreakを戻さず失敗を同じstreakへ合流させた。non-OpusのRTCP判定throwでlibrary未配送になっていたのを判定だけ隔離して配送を続けた。FEC回復PCMがdecoded証明メタデータを進めない点は、decoded packet等式を壊さないため意図的な証明分離として明記し、stall判定はqueued/FEC計数と併読する。割当失敗（OOM級）時のeviction/credit先行・mix部分消費・タイマ生成失敗時の滞留は、名前付き計数と次到着・teardownでの回収までで、完全な原子性は未証明の限界として残す。

2026-12-18（98ad6c9b監査残件、未コミット・未ビルド、実機未検証・台帳4件未閉、パン/ピーク保留未着手）: Discord subscribe回帰テストは注入のみをやめ、ログイン完了後のモジュール状態だけを設置する最小seamから実joinDiscordVoiceを通し、デフォルト引数がモジュール変数を指すこと、join時の閉包設置、speaking-start、gateway新規参加、再接続resubscribe、stream error/closeのbackoff再subscribe、clean end、leave後の無反応、reorder wrapとDAVE修正設置、実decoderのdecode/queueまでを固定する。自己再帰化、デフォルトnull化、設置除去の変異は全て赤くなることを確認した。login呼び出し箇所自体と実ライブラリ・ネットワーク・DAVE挙動は未証明である。Discord受信decoderは、queue成功パケットを挟まないdecode throw 50回でinstanceを破棄し次パケットで再生成する（再生成・再生成失敗はreceiveDecoderRebuilds/receiveDecoderRebuildFailuresに計数し測定0を含め音声デバッグコピー全文に現れる、構築失敗が続く間は話者ごと1秒に1回まで、throwしない異常decodeは検出対象外、実機回復は未検証）。前回の「queue成功までstreakを戻さない」は当時偽で、streakリセットをqueue成功時のみへ移したことがこの件の唯一の挙動変更である。Discordボイス接続のdestroyedはleaveと同じ終端掃除を行い（受信停止・話者stream破棄と除去・deafen自動再開旗とBot mute/deaf旗とDAVE transitionの消去、計数証拠は保持）、送信意図は終了するがbackoff期限とclaim失格はリセットされない。実画面共有の判定はAudioShareOutputの単一分類器のみが行い、音声共有の黒プレースホルダ（localはbridge所有が権威で名・寸法は拒否権を持たず、peerはマーカー名／320x182／旧320x180＋マーカー音声ペア）は決して実共有でなく、mutedは「存在・占有（any）」と「提示中（live-only）」を呼出箇所で名前付きに選ぶ唯一の変種であり、購読・カード・統計配管がプレースホルダをストリームとして運ぶことは実共有判定ではない。旧9系統の分裂を統一した挙動変更として、音声共有黒画面でPiPを出さずプレビューをアップロードせず、codec再交渉・keepalive・contentHint・sender・置換・bitrate・deviceIdがプレースホルダを掴まず、実320x182やマーカー様タイトルのlocal共有は一貫して実共有となり、名前が書き換わったlocalプレースホルダはボタンでも非実共有となり、旧320x180＋マーカー音声remoteはsnapshotでも非実共有となり、Facade restoreはプレースホルダ在りでもpresentingでなければ復旧を試みる。実機・実Discord・実画面共有は未検証であり台帳は閉じない。

2026-12-18（8ef1a576監査残件、04有限合格条件・母集団固定、未コミット・未ビルド、実機未検証・台帳4件未閉、パン/ピーク保留未着手）: 中高1として、実joinDiscordVoiceテストが通す全subscribe経路（join自動受信、speaking-start、gateway新規参加、再接続、stream error/close/clean-end回復、leave後デフォルト引数）にreceiveDeliverErrors===0の不変assertを各subscribedIds assertの前へ配置し、旧自己再帰への変異で当該テストが新assertで失敗することを証明して復元した（UDP側subscribeはこの実joinテストでは踏まない限界あり）。中低1として、PiPの実共有判定を単一分類器のmuted live-onlyへ揃えた。snapshotにisScreenSharePresentingを追加しpresentingのみを読み、roomがあればroomが権威でsnapshotへ落ちず、ローカルはgetSelfStreamやmuted anyでなく分類器live-onlyのみ、開いているPiPは毎回再判定し、描画選択は実共有live-onlyのsid集合と交差させてからのみ行う。挙動変更として、ミュート中の実共有でPiPは開かず開いていれば閉じ、共有終了・退出・黒プレースホルダ化でも閉じ、room不在時のローカルPiP新規オープンはせず、旧snapshotのフィールド無しはpresentingと扱わない。低はFEC計数二重計上の解消のみとし、planが自らreceiveLossConcealmentSkippedFramesへ計上したskippedをresolveFecFrameToPlcがreceiveFecSkippedFramesへ重ねていた行を削除した（計数のみ、調整値・音声挙動無変更。例外skipped経路で回帰テストと変異失敗を証明し、deafenedは同じ行を通るが単体では直接踏んでいない）。scan語彙ピンは2177語のまま源泉ハッシュのみ再生成した。新規低は次周期とし母集団拡大・完全性主張はしない。

診断候補2026.1216.92（run 50191831559、監査合格HEAD 2758e850、同期370e68500a07）は失敗した。rendererとx64は全ステップ成功（x64 artifact 338,085,664 bytes）し、Windows契約テストはx64・arm64ともexecuted 5/5（running 5 tests、5 passed、0 ignored）で実証された。失敗はarm64のJS unit tests (fluxer_desktop) 1件のみ（911/912合格）で、package-verifyの先頭python3子プロセスが内側4秒上限でETIMEDOUTとなった。数百バイトのフィクスチャZIPであり、同一テストはx64で合計1,436ms、同ファイルの他36件はarm64でも合格したため、製品欠陥ではなくテスト予算がwindows-11-armの並行負荷下の冷間python3起動に対して不足していたと分類する。内側上限を20秒とし、python3をspawnする23テストの外側を累積基準（calls×20秒＋10秒余裕）へ揃えた。製品コードは無変更。実機NG台帳4件未閉・実機全門未了で、解決・門合格とは言わない。

2026-12-18 13:15 JSTユーザー訂正: 「LinuxについてはGithubへのビルドは禁止していますがローカルビルドは禁止していません」。LinuxはGitHubビルド／アップロード禁止、ローカルビルドは可とする。Linux全般のビルドを禁止するように読める旧記述はこの訂正で置換し、過去の実地試験記録における「Linuxビルドなし」は当時実施しなかった事実の記録として残すが、ローカルビルド禁止の根拠にはしない。

2026-12-18 .93後Linux再試験（GitHubビルドなし・ローカルビルド可、VM疑似証明、実機未検証）: cargo260・desktop912・app1053（lingui2ファイルはsparseにfluxer_app/test欠落が実体で是正後合格、統合2件は負荷flakeで単独合格）、scan312/357、エンジンrelease実ビルド成功・ready/ping応答、PipeWire捕捉・Master OUT到達・process分離・identity/zombie terminal実プロセス確認はいずれも成立し、.91以降の共通変更でLinuxは壊れていない。修正1件: studio-engineの--help/--version/未知引数がJSON-linesサーバへ落ち無言待機していたため早期CLI終了を追加（Windows流用可能、261件合格）。renderer/ネイティブ/パッケージングのローカル実ビルドは、フルツリーclone内スクリプト実行の承認待ちとシステムライブラリ前提不足で未到達。実HW・Wayland・実VST3は未了。

2026-12-18 14:39 JSTユーザー指示「限りなく実機検証に近い検証ができるような方法のサーチと実装を」に基づき、疑似証明ハーネスを hidden/near-real-harness/ に実装した（Electron実起動Xvfb・opusscript実ライブラリ・07 replay-harness適用）。全て synthetic:true, realDevice:false で、実機証明ではなく実機NG台帳4件は未閉、門合格とは呼ばない。サーチ結果の優先手法（Windows CI仮想ケーブル＋プロセスロープバック2トーン分離、Playwright通常起動、ローカルLiveKit合成参加者、Discord実ボット2体DAVE）はライセンス確認と監査を経てから採用し、実HW・Waves実物・実GPU/PiP・本番ネットワークは実機門に残る。

2026-12-18 Linuxデバッグ継続（GitHubビルド禁止・ローカル可、疑似証明、実機未検証、台帳4件未閉）: 手順必須条件として、sparse checkoutにはfluxer_app/testを含む現行9経路（.github/workflows、fluxer_app/pkgs・scripts・src・test、fluxer_common、fluxer_desktop、patches、tsconfigs）を初期化時に含め、VMの/tmpは512MiB tmpfsで枯渇するためTMPDIRとCARGO_TARGET_DIRはworkspace配下へ向ける。60ms Opus復号ピークのフルスケール到達は受信経路の欠陥ではなく、opusscript 0.1.1が60msステレオをエンコードすると飽和パケットを生成し共有WASMヒープを壊すハーネス側の人工物と確定した（独立エンコーダの60msパケット復号は正常、20msエンコード＋60ms復号の混在200回も正常。アプリは60msをエンコードせず、実機clippedSamples=777は音量100%超の後段クリップで無関係）。app統合flakeは実時間feeder飢餓でgateが正しく拒否していたもので、製品閾値不変のままテスト4ファイルを決定時計へ移行し負荷下3回全合格、残る実時間waitFor群は観測項目として分離した。近似検証にTURN/TCPリレー経由の実Electron WebRTCステレオループバックを追加し、ICE/DTLS成立とL/R分離を保ったトーン到達・lost=0を確認した（VMは未接続UDPを遮断するためhost候補は原理的に不成立。SFU・実サーバー・WASAPI・実機は未証明）。

2026-12-18 Linux継続（疑似証明のみ、実機証明ではない、実機NG台帳4件未閉）: near-realハーネス版をversions.jsonへ固定し実行時照合（不一致は名指し警告、素Nodeで観測不能なChrome/V8は合格にしない）してREADME陳腐化3点を整合した。製品条件複製の黒プレースホルダはTURN/TCP経由で受信画素真っ黒・drop/lost 0だったが、約0fpsでは鮮度が数秒遅れ輸送準備前のフレームは黙って落ちること、遅延購読者のPLIは未検証であることを切り分け材料として記録した。合成設定DOMではCLSと作業量のみ分離できrAFジッタはVMで判別不能、120秒ソークは輸送安定のみで音声時計は約53%リアルタイムだった。観測テストは決定時計化可能なものを移行し（製品・閾値不変、全app1053件合格）、import時常設実interval依存1件と実I/O依存1件は実時間のまま観測条件を明記した。Master計数inProgress負値の疑い1件は断定せず計数不変条件の検証対象として名指しする。

2026-12-18名指し3件調査（疑似証明のみ、実機未証明、台帳4件未閉）: (1) Master activationCounters.inProgress=-1は製品バグと確定し、試行前・終端後キャンセルのabort二重計上（負化）とbridge restart supersede時の未解決滞留（正残留）の両符号を、エントリ単位exactly-once解決（outsideAborts分離、activation-superseded/activation-unresolved）で修正し回帰3件と変異証明で確認した。share側同型疑いは未修正で次周期割当とする。(2) 黒プレースホルダのカード判定はpublication存在のみでフレーム鮮度を見ず、鮮度遅れは実機カード不表示の原因から除外した。遅延購読者PLI単独ではcaptureStream(0)は再エンコードせず、製品2秒タイマが唯一の担保で初フレーム上限が閉じることを近似実測した。確定欠陥として音声共有カードへのwatch-failed表面抑制漏れを修正した。(3) import時常設interval3本（mic再検証5秒、gate-ack再試行5秒、share証明250ms）は遅延開始・参照カウント化がtick位相と診断鮮度を変えるため実施せず、条件（04裁定、遷移行列、open-only同時設計）を名指しし、製品挙動不変のテスト注入シームのみ追加した。

2026-12-18 share側計数・scanピン・PLI恒久化（疑似証明のみ、実機未証明、台帳4件未閉、GitHubビルドなし）: share側activationCountersは証明前active試行の終了（decision failed、designation flip、orphan bridge-stop、not-wanted・suppression、bridge-update-failed）が試行外計上され、handle変更・room接続/切断リセットは無計上だったためinProgress正残留が到達可能と確定し、Masterと同型のエントリ単位exactly-once解決へ修正した（証明前終了=in-attempt、証明後中断/失敗=outside証拠保持、新理由bridge-handle-changed、room理由はMaster既存名を共用、fail-closed・retry・状態遷移不変）。負経路（旧senderAdvancedAgeによるattemptなし証明）は到達不能と確定し、証明は未解決entryに対してのみ計上する構造でも封鎖した。回帰10件（両符号delta判定）と変異証明4件、全app1071件合格。06再監査条件としてactive-surface語彙ピンを再生成し（2177→2180語彙）、母集団312・候補357（状態のみ225・非表示132）不変、desktop912/912全緑を確認した（初回はDiscordCache実時間テスト1件が負荷flakeで単独合格・再走全緑）。遅延購読者PLI近似実験はnear-real-harnessへ恒久化し、PLI単独ではcaptureStream(0)は再エンコードせず2秒タイマが唯一の担保であること、遅延joinの初フレームは次tick後37〜56msに届くことを再現可能に実測した（SFU・実peer・実機は未証明）。

2026-12-18 Linux継続（HEAD 531aea2d、未コミット、GitHubビルドなし・ローカル可、台帳4件未閉・実機全門未了、全て疑似証明）: 計数不変条件を横展開し製品バグ確定5系統を修正した（screen/gate ackのengineStopped終端、activity/bridge start解決、audio/placeholder publish二重終端ガード、credit forgetのexpiredInFlightFrames、provisional episode全削除経路のends集約）。名指しのみはgateOpenProofCounters等の方程式未主張・到達性弱いもの。近似検証2件追加（通話中共有再ネゴで音声継続・lost0、DTX無音ケイデンス対照と再開遅延なし）。scanピン再生成（語彙2180→2182）で母集団312・候補357不変、desktop914/914・app1073合格、変異証明5系統。パン/ピーク保留未着手、clone内スクリプト未実行。

2026-12-18 Linux継続2（HEAD 2b0d0c1e、未コミット、GitHubビルドなし・ローカル可、台帳4件未閉・実機全門未了、全て疑似証明）: 名指し残件を到達性と方程式主張で判定し製品バグ3系統を修正した（renderer gate報告のreports/supersededReports追加とexactly-once終端化、AudioDebugSession offlinePending同期throw正残留、FinalOutputMonitor starts終端欠落）。gateOpenProofCounters・screen counters・StudioUiState load/write・GatewayClient overflow pending・enumeratePendingは方程式未主張・成立・到達性弱のため名指しのみとし、GatewayClientのハンドラthrow時wedgeは判断事項として残す。近似検証2件追加（Discord受信tick/PLC合成でPLC生出力60msをtickへ切詰める判別点、センドpost/pre対照でfader単独変更が判別に必須）。scanピン再生成で語彙2182・母集団312・候補357不変、対象215件・voice範囲962件合格、変異証明3系統。パン/ピーク保留未着手、clone内スクリプト未実行、閾値推測調整なし。

2026-12-18 Linux継続3（HEAD 19c76a13、未コミット、GitHubビルドなし・ローカル可、台帳4件未閉・実機全門未了、全て疑似証明）: PLC生出力60msは製品受信層がwanted枠（20ms単位）へ切詰めて余剰を破棄し繰越しもしないことをコードで確定し、欠陥なしのため製品無変更で内容証明テスト1件を追加した（61件合格、append化変異で失敗確認、scanピン再生成不要・母集団312/候補357構成上不変だが実走未確認、デコーダ状態が60ms進む既知限界は残る）。GatewayClientハンドラthrowは経路で3通りに分かれることを確定した（同期dispatchはexit70、非同期dispatchは受信chain wedgeでzombie/overflowまで無言停止、onExitは再接続予約欠落で無期限停止しうる）。方針は推測で決めず、継続/切断再接続、READY特例、再接続ループ上限、seq更新位置、onExit予約保証、診断露出の形を04裁定事項として名指しした。近似検証1件追加（60msパケットpresent×20ms tick消費でqueueSplitのみ破棄・zero-fill・無音tickゼロ、timeline長だけではtruncateと区別不能）。パン/ピーク保留未着手、clone内スクリプト未実行、閾値推測調整なし。

2026-12-18 Linux継続＋04裁定Gateway wedge実装（疑似証明のみ、実機証明ではない、実機NG台帳4件未閉）: 04裁定B切断再接続＋D onExit予約保証を実装し、握り潰し継続と計数のみを禁止した。Gateway dispatchハンドラ失敗はREADY含め例外なくhandler_errorで切断し上限付き指数バックオフ（既存scheduler、cap60秒）で再接続、seq/resumeは処理成功後にのみ更新し失敗dispatchは再接続で再生、onExit処理自体のthrowでも再接続予約を保証（auth_failedは終端で再予約なし）、自動再接続はclaim失格解除にしない。失敗計数と理由はsummary経由で音声デバッグ欄へ露出。低残件3件（PLC陳腐化コメント、harness README冒頭表、versions再計測HEAD809a3a63・match）を閉じ、近似検証(j)送信ゲート機構対照を追加した（enabled=falseはパケット継続・小バイト、replaceTrack(null)/encoding inactive/track.stopは約0パケット、2回実走）。計数横展開でDiscordCache timeout後rejectのfailure二重計上（変異証明付き）とLocalMonitor hop単位不一致・pending破棄欠落を修正。desktop918件合格・tsc合格・scan母集団312候補357不変・語彙2183。実機・実Discord・実SFUは未証明で、パン/ピーク保留とclone内スクリプト確認待ちは不変。

2026-12-18 Linux継続4（HEAD bd0a375c、未コミット、GitHubビルドなし・ローカル可、台帳4件未閉・実機全門未了、全て疑似証明）: 06再監査の中低1（証明）条件を閉じた。scanピン再生成（語彙2183→2184、droppedChunks追加。並行変更でsource hashが再度ずれたため最終ツリーで再生成しhash f481f946815b）、母集団312・候補357（状態のみ225・非表示132）不変、desktop vitest 919/919全緑。Gateway非同期キュー経路は既存テストが同期fast pathを通りinboundChain未実走だった証明不足を発見し、zstd-stream binaryフレームで必ずキュー入りする真の経路テストへ置換した（失敗dispatch 1回のみ・handler_error exit 1回・後続seq未dispatch・二重exit/closeなし、両層封じ込め除去の変異でwedge再現を確認。seq未更新と再接続予約はAccountSession側のコード順序根拠で本テスト単体の直接assert外）。C-1 activationAttempts正残留は製品バグではなく方程式未主張の設計差と判定した（等式系統はLifecycle activationCountersでexactly-once到達不能を確認、C-1はPcmBridge publishCountersで成功・superseded/coalescedがattemptsのみに残る。負化不能を構造確認し、意味をコメントとassertで固定、挙動不変）。近似検証(k) Discord受信の順序入替・重複・遅延対照を追加し2回実走byte-identical（入替appendはdisplaced100でデコーダ攪乱、重複appendはtimeline delta+200ms、tickHold1は隣接入替を完全回復、判別子は到着数vs decoded数・duplicate/late drop・zeroFill・displaced・delta符号）。製品受信層・実Discord・実機は未証明。パン/ピーク保留未着手、clone内スクリプト未実行、閾値推測調整なし。

2026-12-18 Linux継続（HEAD 05a40ff5、未コミット）: 計数横展開で確定バグ3件を修正した（screen定期リース更新のowner queue迂回による明示intent上書き競合を直列化、GatewayClient overflow/exit-drop時のpending残留減算、音声デバッグread deadlineの閉鎖後timeout無計上）。gateOpenProofCounters・StudioUiState・enumeratePending等は到達性・方程式の観点で名指しのみ。近似検証(l) Master＋共有音声の同時送信を追加し、片ソース無音化はケイデンス維持・バイト崩落・他トラック無影響という判別形状を実測した。全て疑似証明で実機証明ではなく、実機NG台帳4件は未閉、パン/ピーク保留未着手、clone内ビルドスクリプト未実行。

2026-12-18 Linux継続（HEAD dfccc4d9、未コミット）: 計数横展開で画面共有購読回復リースの確定バグ1系統を修正した（キー再検索releaseによる世代跨ぎ減算・二重終端、同キー2タイルのoptions競合上書き、run例外時のタイマー無し正残留。リース同一性化・リース別options・例外時再スケジュール、回帰3件・変異証明）。他候補15系統は到達性・方程式で名指しのみ。近似検証(m)複数話者同時受信ミックスを追加し、在席数正規化の×1.5ポンプ・sumClip圧縮・ゲイン0と欠落の判別子を実測した。全て疑似証明で実機証明ではなく、実機NG台帳4件は未閉、パン/ピーク保留未着手、clone内ビルドスクリプト未実行。

2026-12-18 Linux継続（HEAD f8bec49d、未コミット）: 計数・リース横展開で確定バグ3件を修正した（legacy global key hookの並行開始によるmain参照残留・二重購読とdestroy跨ぎ復活をexactly-onceリース化、固定入力音量pending保存のunmount喪失をdispose終端試行＋失敗保持・有限backoff再試行・直列化で解消し計数方程式を露出、screen report lease失効の過少計上を最初に観測した報告のexactly-once計数で是正しseq=accepted+expiries+destroyedClearsを回復。回帰9件・変異証明）。他候補は到達性・方程式で名指しのみ。近似検証(n)デバイス切替相当のトラック差し替え対照を追加し2回実走（replaceTrackは同一mid/SSRC・再ネゴなし・ケイデンス継続で旧音尾引きはジッタバッファ、remove+addは新mid/SSRC・再ネゴ、null区間は送信0pkt・concealment増加で同一mid復帰に再ネゴ不要という判別形状を実測）。scan母集団312・候補357不変。全て疑似証明で実機証明ではなく、実機NG台帳4件は未閉、パン/ピーク保留未着手、clone内ビルドスクリプト未実行、閾値推測調整なし。

2026-12-18 Linux継続（HEAD fbee68b5、未コミット）: 計数・リース横展開で確定バグ1件を修正した（ChunkedAttachmentUploaderがpart_numberの順序・重複・被覆を検証せず配列indexでchunk offsetを算出していたため、順序外partsで無言破損・被覆不足で切断・重複で欠落し得た。partNumber集合＝{1..N}と被覆方程式を送信前に検証しoffsetをpartNumber基準へ変更、空ファイル単一パート経路は維持。回帰5件・変異証明）。他候補10系統は到達性・方程式で名指しのみ。近似検証(o)ミュート/ディーフン切替形状を追加し2回実走（mute単独は送信bytes崩壊・受信無影響、受信track無効化はカウンタ満のまま両タップ無音、再生gain 0はpre生存・post無音、要素pauseはWebAudioタップを無音化しないという判別形状を実測）。scan母集団312・候補357不変。全て疑似証明で実機証明ではなく、実機NG台帳4件は未閉、パン/ピーク保留未着手、clone内ビルドスクリプト未実行、閾値推測調整なし。

2026-12-18 Linux継続（HEAD 140b6cea、未コミット）: 計数・方程式横展開で確定バグ2件を修正した（CountedSetStateMachineが削除済みメンバーを古いfetch一覧でknownMembersへ復活させcountを再上昇させていたためremovedMembersをskipし、FavoritesCopierMainがunsafe-path終端failedでbatchDoneを加算せずdone<totalが恒久化していたため終端で加算。回帰テスト追加・変異証明・親再走対象4件合格）。他候補は到達性・方程式で名指しのみ。近似検証(p)画面共有の映像+音声同時送信で片方だけ止まる形状を追加し2回実走（映像enabled=falseは全カウンタ・presented・currentTime進行のまま画素だけ完全な黒、映像replaceTrack(null)/track.stop()は最終フレーム凍結でframes・presented・currentTime停止だがパケット数はbytes差0で増え続け受信トラックはmuted/liveのまま、音声側はcadence維持bytes崩壊とpkt約0+concealment増加で判別できる形状を実測）。scan母集団312・候補357不変。全て疑似証明で実機証明ではなく、実機NG台帳4件は未閉、パン/ピーク保留未着手、clone内ビルドスクリプト未実行、閾値推測調整なし。

2026-12-18 Linux継続（HEAD 25f0bab8、未コミット、GitHubビルドなし・ローカル可、台帳4件未閉・実機全門未了、全て疑似証明）: 計数・終端横展開で確定バグ2件を修正した（ReadStateAckQueue.flushが飛行中enqueueされた未期限ackを送らず解決していたため後続要求を1回分キューして完了で解決し、MemberPendingEdits.drainがonFailure例外でrunning残留し以後の編集を全て止めていたため例外を隔離して継続。回帰3件・変異証明・親再走3件合格）。他候補は到達性・方程式で名指しのみ。近似検証(q)共有映像劣化形状を追加し2回実走（解像度劣化はframeW/H半減・fps維持でbytes単独判別不可、fps劣化はcurrentTime進行で凍結と区別、ビットレート飢餓はkbps・fps崩壊とQP最大でqualityLimitationReason不在でも除外不可、復帰後もtargetBitrate/QP低位の回復遅延を実測）。scan母集団312・候補357不変でピン再生成不要（scan門22件合格）。パン/ピーク保留未着手、clone内ビルドスクリプト未実行、閾値推測調整なし。

2026-12-18 Linux継続（HEAD 0a43f6ac、未コミット、GitHubビルドなし・ローカル可、台帳4件未閉・実機全門未了、全て疑似証明）: 所有権・attempts方程式横展開で確定バグ5件を修正した（CrosspostSourceCardsとInvites.fetchInviteのreset競合で旧load/fetch完了が状態を再汚染し新loadのマーカー・pendingを削除していたためtoken/所有確認で所有者のみpublish・削除し、Soundループ試行の遅延成功が新試行を消音しtoken再利用もあったためtoken Map化と全token無効化を行い、GuildCountとForumReadStateが未送信要求をinFlight/sent計上して再要求を抑止していたため送信成功時のみ計上。回帰11件・変異証明・親再走11件合格・app全スイート1109件合格）。他候補は到達性・方程式で名指しのみ。近似検証(r)同一信号のMaster+音声共有直接音声二重化形状を追加し2回実走byte-identical（lag0は合算+6.02dB・クリップ・hash一致、lag1〜50msは両トラック満カデンスで合算+3dB前後となり別内容とカウンタ判別不能、相互相関ピークlag/係数と櫛ノッチ間隔が判別子、抑制成功形は共有bytes崩壊で分離）。scan母集団312・候補357不変でピン再生成不要。パン/ピーク保留未着手、clone内ビルドスクリプト未実行、閾値推測調整なし。

2026-12-18 Linux継続（HEAD 460b8520、未コミット、GitHubビルドなし・ローカル可、台帳4件未閉・実機全門未了、全て疑似証明）: 所有権・終端・wedge横展開で確定バグ16件を修正した（ChannelMemberCount未送信pending消去、GuildBadgeDefinitions・ThreadRoster・ModalUtils二重dispose、MediaCapabilities probe拒否inflight残留、MemberSearch callback throw wedgeと未送信in-flight化、ListQueue.clear並行drain、DispatchPump・SessionScheduler例外時再予約/継続漏れ、SummaryPublisher persist/emit失敗batch脱落、AccountEngine.hostRequest未送信pending毒化、DeferredProfileSave再入edit喪失、ApiAttachmentMedia listener throw反転、PersistentStorageWriteQueue settle例外滞留、StudioUiState flush飛行中到着分未送信、AudioDebugSession enumeratePending漏れ。回帰追加・変異証明16件・desktop対象14件とapp対象54件合格・desktop tsc合格）。他候補は到達性・方程式で名指しのみ。近似検証(s)Discord受信バースト到着とジッタバッファpriming形状を追加し2回実走byte-identical（全パケット到着・損失0でもpriming不足で消費者側zeroFill/lateDropが周期発生し、修復境界はpriming深さが最大到着遅れ以上で代償は同量遅延、prime-on-firstは途中stallに適応せず、stall後形状はzeroFilled・lateDropped・skipped・終端遅延の4点で判別）。scan母集団312・候補357不変で語彙2185不変。パン/ピーク保留未着手、clone内ビルドスクリプト未実行、閾値推測調整なし。

2026-12-18 Linux継続サイクル完了: gateOpenProofCountersの切断跨ぎ残留、MemberSearch initialize wedge、ThreadRoster reset購読残留の確定バグ3件を修正し回帰・変異証明を通した。ListQueue clearとForumReadState残件は到達性・裁定要のため名指しのみ。近似検証(t) Discord受信SSRC再割当の判別形状を追加した。全て疑似証明で実機証明ではなく台帳4件は未閉。ユーザー指示（2026-12-18 16:34 JST）により、共通ソースの適用可能部分をWin版として監査へ出し、合格後にWindows診断候補2026.1216.94をビルドして実機テストへ回す。パン振りとピーク∞は保留のまま未着手。

2026-12-18 Windows診断候補2026.1216.94成功（run 50251101271、x64 338,092,008 bytes、arm64 335,920,209 bytes、監査合格HEAD 3c330b41、同期portable-phase1@76f620c6baa0、identity OK allowed_diff=3 allowed_missing=26、Native Windows API契約テストx64・arm64ともexecuted 5/5）。.93以降のLinux監査修正の適用部分を含むが実機未検証であり、実機NG台帳4件（Master不達・Discord受信・共有画面・設定画面がたつき）は未閉のまま、ビルド成功を解消扱いしない。パン・ピーク保留は未着手。

2026-12-18 .94実機NG修正（HEAD 163e2fe8基点、未コミット・06監査前・実機未検証、台帳4件未閉、パン/ピーク保留未着手）: suppression受理永久棄却ロックアウトに対し棄却理由コード計数・連続3回棄却時のanchor再同期（証明fail-closed維持、再同期報告自体は証明に使わない）・latencyDiagnostics捕捉/センド診断の受理分離（stop-pending年齢のみ受理ゲート維持）・engine generation前進時のdiscarded常時資金付けでengine↔main不変条件を整合した。Discord送信はmain受理済み証明episode一致時のみbus252混合を送り、未受理時はbus253 Master-only fallbackでMaster送信を継続して共有成分のみ止める。workletはpath所有権トークン・差し替え時disconnect/port解除・全経路generation前進で旧node statsの上書きを遮断した。センドtapはpost確定のため変更せず、sendGain/peak・Bus fader/mute・additionalToBus・追加センドpeakを診断表示し、hop名はbusStrip/masterOutへ表記統一（旧名fallback読取）。最初の0判定は有音・持続（上流5以上）・proof/desired証拠がある場合のみ名指しする厳格化を行った。Discord受信はtick未確定ギャップを無音fadeとしPLCはseq確定欠落のみ、受信停止はRTP/tick/sink年齢・購読/発話数からupstream-silence/subscription-or-udp-dead/tick-wedge等へ分類計数する（.94dはtick生存・RTP凍結で上流/購読側停止、相手無音と購読死亡の完全分離は新規計数での次回実機判定）。回帰テスト追加・変異証明5件kill・干渉グラフno cycles。ビルドは06監査後。
2026-12-18 18:11「デバッグ欄には必要な分だけ実装してください」は18:12原文「いえ、必要最大限という意味です」により取り消され、音声デバッグ欄は必要最大限に実装し（棄却理由内訳・lastReason・連続棄却・anchor resync・fallback frames・Bus診断・stall分類/年齢・staleWorkletStatsDropped・receiveSpeakersActive等を維持し、棄却/resync時刻・Bus recent窓長と鮮度窓・fallback年齢/stale・stall null分類・sink年齢、18:13送信ブツブツ判定のper-track RTC送信/受信計数（packetsSent・再送・NACK・欠落・concealed/inserted/removed・jitterBufferEmittedCount等）を計数/表示のみで補い、製品挙動は変えない）、06再監査HEAD 0401ecf0残件（Bus診断recent・stall分類2件・fallback鮮度窓）を閉じる対象とし、未コミット・実機未検証・台帳未閉のまま06再監査を待つ。

2026-12-18 18:17 JSTユーザー指示「v1になるまでログは長期保存にしていいですそれならば意味ありますよね」・18:18 JST補足「持続記録形式であれば一晩放置で得られる情報増えると思ったのですが」により、音声デバッグ計数をポータブルデータ内logs/debug-longtermへ持続記録する。デバッグ欄を開いている間60秒毎に全計数スナップショットを時系列追記し（コピー時も追記）、後から変化点を追える形とする。保持365日・総量64MiB・1ファイル4MiB・1件256KiBでローテーションし無制限肥大を避ける。入力はsanitizer済みデバッグ本文のみで、認証情報形状の行は保存側でも落とす。削除はデバッグ欄の「保存ログ削除」から行える。未コミット・実機未検証。

06再監査HEAD 0405a3cb残件対応（未コミット・実機未検証・台帳4件未閉）: additional→Busセンドピークを累積のみからfixedと同窓・同リセットのrecent化し（additionalSendRecentPeakDb・additionalSendRecentWindowMs、鮮度窓超過でrecentのみ失効し累積は証拠保持）、lastReceiveRtpAtMsの更新位置を全UDP入口から分類済みOpus RTPへ移し、復号後データの再スタンプはUDPフック未設置時のフォールバックのみに限定してRTCP・保持パケット遅延解放が上流無音を流入中に偽装しないようにした。長期保存ログは条件付き可のまま。対象304件・cargo261件・desktop tsc合格、scan母集団312・候補357不変（語彙2249）、変異2件kill。06再監査合格後にWin GitHubビルド.95。

2026-12-18 Windows診断候補2026.1216.95 GitHubビルド成功（run 50266378698、x64 338,095,325 bytes、arm64 335,927,665 bytes、shared-renderer 209,200,383 bytes）。SHA三点は監査合格HEAD 9650b4dd52fb73785d943f767312aad1e4647028、identity proof OK portable-phase1@326f9888a5af allowed_diff=3 allowed_missing=26、dispatch 204でartifact名に326f9888a5afを含む。CIのNative Windows API contract testsステップはx64・arm64とも成功し、ステップ定義がexecuted 5/5でなければ失敗するため5/5を証明する。.94実機NGへのsuppressionロックアウト対策、bus253 fallback、DTX無音fade、デバッグ必要最大限、長期保存ログを含む。実機未検証、実機NG台帳4件未閉、パン・ピーク保留未着手。

2026-12-18 Linux継続（.95後、GitHubビルドなし、実機未検証、台帳4件未閉）: MemberPendingEditsのechoを値証拠化し無関係更新で楽観値が消える問題とgrace無期限再始動を修正、MemberSearchのworker errorで検索が詰まる問題を再構築・再生で修正、長期保存ログの60秒追記が凍結表示を読んでいた問題をライブ計数へ修正した。設定画面削除導線と欄閉じ中記録は方針確認要で未実施。近似検証(u)送信ブツブツ判別では短い欠落でバイト数が崩れず、loss 0のブツブツには送信内部underrun/ring計数が要ることを示した。

Linux継続（HEAD bd1ba9c0、GitHubビルドなし・ローカル可、台帳4件未閉、疑似証明のみで実機証明ではない、パン／ピーク保留未着手、clone内スクリプト未実行）: 所有権競合・exactly-once横展開でChannelPins・SavedMessages・MentionFeedの3ストアを確定バグとして修正し（回帰10件、変異証明4/4殺害後復元、scan母集団312・候補357不変）、Webhooks・Invites等は所有権規則・方式の裁定要として名指しのみとした。近似検証(v)長期ログ時系列・変化点判別を追加し、最終累計のみでは起動時一過性と未回復末尾を区別できず、位置情報とセッション／再起動ID等の安価な欄で切れることを2回実走・バイト同一で示した。未コミット。

Linux継続（2026-12-18、HEAD 66222dce基準、GitHubビルドなし・ローカル可、台帳4件未閉・疑似証明のみ・パン/ピーク保留未着手）: ChannelPins単体/バルク削除追跡、SavedMessages ensureAllLoaded待機、Webhooks/Invites一覧所有権、MessageDeleteBulk配線の確定バグ5系統を修正し回帰30件合格・変異4件kill。近似検証(w)サンプルレート誤差形状を追加し2回実走バイト同一。実機・実Discord未検証。

2026-12-18 19:23-19:27 JST .95実機: 共有proven PCM62308f・Master到達・Discord送信provenで改善分離。Discord受信は上流DTX疎（60ms音声+約87ms無音）に加え、自側overflow22588の確定根本はtick債務返済上限50フレーム（1秒）が受信リング容量320msを超え再生済み無音を二重返済して最古音声を破棄したことであり、上限をprebuffer120ms相当6フレームへ導出修正し超過はforgive計数した。無音表示回帰は45f25654の可変幅チップと抑止狭小化が原因で、固定占有・ミキサー右側・無送信中一律抑止の確定設計へ復帰。Invites他方キャッシュ無効化ほか所有権競合4件と近似検証(x)再接続連続性を合わせて対応。実機未検証・台帳4件未閉・パン/ピーク保留。

2026-12-18 06再監査HEAD 77821bd3中低1証明の条件閉鎖: scanピン再生成（語彙2249不変・hashのみ f5c1298767d7）、母集団312・候補357（状態のみ225・非表示132）不変、desktop vitest 940/940全緑。並行実行時のFavoritesCopier後片付けENOTEMPTY競合はrmリトライで是正。未コミット・実機未検証・台帳4件未閉。

2026-12-18 Windows診断候補2026.1216.96ビルド成功（run 50277966787、x64 338,098,922 bytes、arm64 335,928,983 bytes、監査合格HEAD 182e5f3a、同期portable-phase1@644841ec3471、identity OK allowed_diff=3 allowed_missing=26、CI契約ステップ成功によりexecuted 5/5証明）。実機未検証、実機NG台帳4件未閉、パン・ピーク保留未着手。次回実機判定はDiscord受信forgiven増加とoverflow/trimmed不増、無音表示固定占有、共有/Master到達である。

2026-12-18 21:21 JST .95長時間実機（19:23→21:20）: Master PCM117725f→1536085f・共有62308f→1480400fでproven継続、エンジン取得失敗0、pcmWriter破棄不増。Discord受信は631パケット後にRTP停止し7026秒upstream-silence、tickは9ms前で生存、無音keepalive増分が停止時間と整合、話者0のため自側wedgeではない。overflow22588→26612・trim15744→19848は.96修正前の既知根本で、.96判定はforgiven増加とoverflow/trimmed不増。共有jitter/rate失敗とPCM gap増加はあるが原因未名指しで推測調整せず、新たな確定根本なし・製品変更なし。台帳4件未閉、実機合格扱い禁止。

2026-12-18 21:30 JSTユーザー連絡「送ったログを元に修正した97にて回そうと思います」への整備: 現HEAD ee525782は、.95実機ログ（19:23 Discord受信重大問題・19:26無音表示回帰）を元にした修正（Discord受信tick債務上限のリング容量内導出とforgive計数、無音表示の固定占有復帰、Invites残件閉鎖）を含む監査合格HEAD 182e5f3a（.96、run 50277966787）に対し、repo内差分はfluxer_desktop/docs/SPEC.md 4行追加のみで製品コード変更は無い。.95長時間全部ONログ（21:21・21:28、約2時間、共有proven・Master安定・Discord受信upstream-silence）からは新たな確定根本が無く推測修正をしていない。したがって診断候補.97は製品内容が.96と同一で版番号のみが異なり、実機判定点も.96と同一（Discord受信forgiven増加とoverflow/trimmed不増、無音表示固定占有、共有/Master到達）である。実機NG台帳4件未閉、パン/ピーク保留未着手。

2026-12-18 21:33 JSTユーザー確認「足りないログ項目等はありませんか？」への対応として、デバッグ欄と長期保存ログの不足を精査し実装した。デバッグ欄では、内部にありながらどのコピーにも到達していなかったPCM content計数（rate窓・符号付き低/高・seq欠落・jitter窓）とworkletのasrcIntegralPpm・flush/epoch、mainのイベントループ停滞・suspend/resume・machineLoad/RSS、メーター可視遷移、経路別underrun/ring破棄の初回・最終時刻、トラック別送信行、起動時刻によるセッション識別を露出させ、共有jitter/rate失敗・PCM gap・main停滞・メーター非表示か固着か・送信ブツブツ内部・ドリフト符号・変化点位置を判定可能にした。長期保存ログは形式v2とし、session・seq（試行連番、書込失敗は欠番）・trigger・壁/単調両時計の間隔・書込失敗/切詰め/prune/clear計数・session-endマーカー・log-end末尾を付け、pruneは書込前予約方式にした。欄を閉じている間の記録は、開いている間だけという既存方針との衝突と計数意味の変化・容量のため未実施とし、欄を開いたまま最小化すれば60秒間隔はスロットルされない。60秒間隔と64MiB上限はbodyBytes実測後に再評価する。製品挙動と閾値は不変で計数・表示のみ、個人・認証情報は含めない。実機未検証、台帳4件未閉、パン・ピーク保留未着手。
2026-12-18 21:42〜21:47 JSTユーザー指示: デバッグ欄を閉じている間も長期保存ログへ記録する（起動直後から60秒毎に欄と同一の全文スナップショット、欄開放中は欄側60秒記録と重複回避、無変化時は30分heartbeatへ間引き、総量上限512MiB・保持365日・古い順prune、削除後は自動記録を止め欄を開く/コピーで再開し削除が復活しない）。音声以外に絡む問題も既存ログ内へ詰め込む（rendererエラーは名前別計数のみで本文なし、可視状態、JSヒープ、ストレージ圧、イベントループ停滞計測は起動時から常時）。追加UIは作らずUI/UXは変えない。個人・認証情報は入れない。06再監査残件も併せて閉じた: 長期ログIPC境界（信頼送信元のみ・256KiB入口拒否・trigger完全一致・頻度制限・枠組み行偽装除去）、削除復活（上記）、メーター可視（ストリップ単位登録簿で混合可視・unmount・再observeを表面単位遷移へ）、pcmFed誤帰属（意図的非feed区間を損失へ課金せず、fed計数はpostMessage成功後）。実機未検証・台帳4件未閉。
2026-12-18 06再監査（HEAD ed352a60）残件3件を閉鎖した: scanピンを再生成し（語彙2311・sources33・hash cb4277e6fa24、母集団312・候補357不変）、手動削除後はsession-endでも長期ログを復活させず、背景記録のheartbeat間引きは取得時刻以外の揮発フィールド（年齢・経過・ヒープ・ping/jitter・診断read試行等）だけを正規化して実カウンタ変化では60秒分解能を維持する。実機未検証・台帳4件未閉。
