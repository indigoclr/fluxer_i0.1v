# Fluxer 完全機能ポータブル版 開発要件書 v0.2（統合版）

最終更新: 2026-12-15
対象: 公式 `fluxerapp/fluxer` Electron Desktop（`fluxer_desktop/` + `fluxer_app/`）。
Flutter／Oxygenクライアントは対象外。

本書は、ユーザー要件書 v0.1（`~/workspace/user/files/FLUXER_FULL_FEATURE_PORTABLE_DEVELOPMENT_REQUIREMENTS_v0.1.md`）
と、その後の全追加要件・決定事項を統合した正本である。
実装仕様は `fluxer_desktop/docs/SPEC.md`（リポジトリ内）が正であり、本書と相互に整合させる。

## 0. 運用ルール（2026-12-14 決定）

- **追加要件があった場合、それら全てを反映した上で、全体の整合性のとれる要件ファイル
  （本書）と仕様書（`fluxer_desktop/docs/SPEC.md`）を精査し、並行して作成・編集する。**
  目的は保守性、パッチ作成、他エージェントへの引継ぎである。
- **このルールは完成後も同様に適用する**（2026-12-14決定）。完成後の変更・修正・
  追加要件でも、要件書と仕様書の精査・並行編集を必ず行う。
- **常に作成した文書（本書と仕様書）を参照して進める**（2026-12-14決定）。
  作業前に両文書を読み、記憶や要約と矛盾する場合は文書を正とする。
- 挙動を変えるコミットは、同じコミットで仕様書を更新する。本書の変更履歴にも日付と内容を残す。
- 上流Fluxerの根本仕様が変わった時にすぐパッチ適用できるよう、新規ファイル中心・
  上流ファイルへの最小フック・1関心1コミットを守る。
- 実装状態は正規ラベル「実装済み（implemented）／配線済み（wired）／
  ビルド済み（built）／発見可能（discoverable）／実機確認済み
  （real-device verified）」を分けて正直に示す。ビルド成功を実機確認の
  代わりにしない。未検証の組み合わせを検証済みのように書かない。
  実測のない数値主張をしない。
- スキルは必要な時に許可なく検索・取り込み・自作して使用してよい（2026-12-13 決定）。
  適用バージョンを確認し、使用／不適用のスキルを報告する。

## 0.5 音声再設計（2026-12-15 確定・最優先）

本節は音声構成・表示範囲・受入条件の正本である。本書・仕様書の後段に残る
多数トラック／多数Bus、Masterインサート5枠、操作可能なMasterフェーダー、
標準音声経路廃止、標準入力音量の二重管理、明示バイパスによる生マイク送信、
任意ルーティング／ルーティングマトリクス／Bus→Bus、内蔵プラグインの旧名称・
μs表記は、履歴として残る場合も本節により**廃止・置換済み**であり、現行設計として
読まない。矛盾した場合は本節を優先し、後段は各門の実装時に削除・移行する。

### 確定構成

- UI・ボタン・画面共有・その他機能の見た目は、表示される範囲では現在のものを
  維持する。レイアウト、色、ボタン配置、ミキサー／Discord／設定／共有の見た目を
  門0で変更しない。状態表示の追加は既存部品・既存バッジ・既存文言の範囲で最小限とし、
  新しい画面や大きな表示変更をしない。
- **絶対条件: 使えない機能はUIに表示しない。表示される操作は実際に使えること。**
  見た目維持よりこちらが優先する。実際に配線されていないボタン、メニュー、
  設定項目、ミキサー操作、ルーティング、プラグイン呼び出し、ショートカット入口は
  グレーアウトで残さず表示自体を消す。後段の門で配線できた時点で、同じ見た目で戻す。
  保存済み設定・割当は表示しない間も黙って削除しない。
- トラック構成は**標準IN固定トラック1本、追加入力トラック1本、ステレオBus1本、
  Master1本**の最小構成とする。旧プロファイルの余分なトラック／ルーティングは
  黙って破壊せず保持または書き出せる形を検討するが、通常動作では最小構成だけを読む。
- 標準IN固定トラック: 入力は標準入力デバイス設定に固定し、デバイス選択の正は
  標準設定に置く。入力音量は固定トラックへ一本化し、標準入力音量を別ゲインとして
  残さない。設定画面に音量操作を残す場合も固定トラックと同じ状態を操作する入口に
  限る。旧入力音量がユニティでない場合は移行時に固定トラック側へ一度だけ反映し
  二重掛けしない。入口でLR同レベルに揃えてセンターモノラル化する。レベル基準は、片側だけ
  入力・プリアンプ100%・フェーダー0dB・パン中央でMaster到達ピークが入力
  ピークと同レベル（0dB基準）、左右同レベルとする。入口でL+Rを合算し固定
  中央パンはユニティとし、-3dBを二重に掛けない。両ch同信号ではレベルが
  上がり得る（クリップ表示とプリアンプで下げられる）。逆相で消えるのは
  モノラル化の性質である。メイン出力は
  Master直行とし、加えてステレオBusへのセンドを1系統持つ。センドはポストフェーダー
  固定、レベル／パン／ミュートを持ち、初期状態は無音。Pre/Post切替は持たない。
  現在のプラグイン機構を持つ。
- 追加入力トラック: ステレオ（L/Rメーター、デュアルパン）。入力は入力デバイス、
  出力デバイスのループバック、アプリ出力等から選べる。出力先は
  **Master／Bus1／OFFの3択**で、同時分岐しない。現在のプラグイン機構を持つ。
  自プロセス再生音はキャプチャから除外する。出力から入力へ戻る実フィードバック
  だけ経路表示・警告・実効ゲイン上限・ワンクリックミュートを用意し、割当自体は
  勝手に消さない。
- ステレオBus: 1つだけ。現在のプラグイン機構を持ち、出力はMaster固定。
  Bus入力は固定トラックのポストフェーダーセンドと、出力先Busを選んだ追加入力
  トラックだけとする。Bus→Bus、Bus→入力、任意宛先への分岐は持たない。
  Busプリアンプは現行実装として表示・操作でき、グラフで1回だけ適用する
  （二重適用しない）。Masterにプリアンプは無い。
- Master: Fluxer標準マイク送信機構をステレオ化した標準出力をMaster OUTとする。
  **Masterプラグイン機構は廃止**し、インサート、パン、出力プリアンプを持たない。
  **Masterフェーダーは操作不能で、Masterはメーターのみ**とする。操作できる
  フェーダーのように見せる表示はせず、メーターと目盛りだけを表示するか操作部品
  自体を表示しない。Masterプラグイン枠も表示しない。最終レベルは固定／追加入力／
  Busのフェーダーとプラグインで決め、隠れたマスターゲインや自動レベル調整を入れない。
  全体ミュートとPTTはMaster OUT直前で1回だけ効かせる。FluxerへはMaster OUT
  ステレオ1トラックだけを送り、声／Mix別トラックや標準マイク並行送信はしない。
  マイクテスト／モニターはMaster OUTそのものを標準再生デバイスで聞く。
- Discordボイス送信も同じMaster OUTを使う（門4）。Fluxer VC未参加でも
  Discord送信中はMasterが動き、宛先ごとの複製チェーンは作らない。Discord送信は
  ゲート済みMaster OUT＋指定出力の直接音声共有とし、画面共有の直接音声は
  FluxerのみでDiscordへ加えない。同じ出力の追加入力は直接共有中は抑制して
  二重化を止め、割当を保持する。表示されるDiscord送信ゲインは、Master OUT
  （＋直接音声共有）へDiscord送信時だけ掛かる後段ゲインで、Fluxer送信と
  マイクテストには掛からない。Discord受信は標準再生デバイスへ出し、再生中の
  出力デバイス切替にも追随する。受信をミキサーへ入れる場合は追加入力で
  ループバック等を明示選択し、隠れた受信バスは作らない。
  PTT／ミュート状態はFluxerとDiscordで共有しMaster OUT直前で1回だけ効かせる。
  PTTのSEは選択出力デバイスだけに鳴らし送信へ乗せない。エンジン／Master
  故障時はDiscordへも無送信＋明示表示とし、生マイクへバイパスしない。
  Discordの接続・切断・再接続は音声グラフの成否に依存させない。
- 画面共有／範囲指定共有／カメラ／音声共有の機構と操作はできる限り維持する
  （門5）。カメラは画面共有の中から選び、元のカメラボタンは表示しない。
  範囲指定共有はドラッグで枠を描く方式とし、確定操作でのみ開始し、
  キャンセルでは何も共有しない。共有音声は、自再生音を除外できる
  プロセスループバック（アプリ出力）、自再生音が乗っていない
  IF／TotalMixループバック入力ペア、および出力デバイス
  （出力ループバック）から選べる（2026-12-16 05:41 JSTユーザー指示で
  出力も選択可能に固定）。ただし出力デバイスは、再生先（標準出力）が
  既定経路であり、かつ現在の列挙で選んだ出力が既定出力でないことが
  証明できる場合だけ共有できる。選んだ出力が既定出力そのもの、
  再生先に個別デバイスが選ばれている、列挙で確認できない等、
  自再生音との分離を証明できない経路は共有を止めて理由を明示し、
  -12dBへ減衰して再送することもしない。一律-12dB上限は廃止する
  （ミキサー側のフィードバック実効ゲイン上限-12dBは維持する）。
  音声共有は指定アウトプット（上記3経路。通常マイク／ラインは
  候補にしない）を画面なしの画面共有として
  直接出力し、Master、
  ミキサー操作、PTTを通さない。音声共有のみでも相手に画面共有タイルを
  出す。直接トラックは1つだけとし、画面共有の直接音声が有効な間は
  音声共有の直接出力を止める。同じ出力が追加入力トラックでも送られて
  いる場合は直接共有中だけ追加入力側を抑制して二重化を止め、割当と
  設定値は保持し、共有停止で戻す。自プロセス再生音は必ず除外し、仮想
  オーディオデバイス／ドライバ／管理者権限は使わない。ASIO出力DAWは
  WASAPIループバックで取得できない盲点を明示し、音声共有経路でも無音
  検知時にUI警告を出す。想定経路はTotalMix（RME）で、DAWトータルバス
  からセンドで別ステレオアウトへ送り、その出力をTotalMixループバック
  入力ペア経由で音声共有する。ループバック入力は共有専用とし、ミキサー
  側にも入れると二重・フィードバックになる旨を警告できる形にする。
- VADしきい値は配線設計が未確定のため門5でも表示しない（未配線）。
  保存済み値は削除しない。勝手に設計を決めない。
- 故障時: エンジン／プラグイン機構が故障しても**生マイクへバイパスせず、
  無送信＋明示表示だけ**とする。故障中でもVC切断と再参加は必ずできる。
  プラグイン単体故障（読込失敗・クラッシュ隔離・process失敗）もドライ通過
  させない（生マイク送信に相当するため）。故障スロットがあるトラックだけ
  無音にし、スロット面に！バッジと理由を表示する。他トラックと通話自体は
  継続する。手動バイパスは故障ではないため従来通りドライ通過できる。
  後段の「スロットをバイパスして通話を落とさない」「ドライ通過」旧記述は
  本節により置換済みで、故障時の現行設計として読まない。
- 実機報告対応（2026-12-15 21:26 JST、2026.1215.37に含む・実機未検証）:
  追加入力（In1）は初期未割当・無音とする。デバイス・対象アプリが
  無い状態へ入力種別／グループや既定出力ループバック、Masterへの
  主ルートを初期化・移行で勝手に入れない。保存済みの明示割当は保持し、
  IN選択で未割当へ戻せる。設定画面ミキサーは通話ミキサーと同一部品・
  同一状態で、インサート選択／スロットメニュー／センド／警告／内蔵
  エディタ等のポップオーバーも設定モーダルより前面（popout層）で
  操作できること。レイテンシー表示はMaster上部に見出しとI/O検出だけを
  置き、内訳（PLG／補正／CAP実測／ティック遅れ／推定内訳）はMasterの
  空きインサート欄へ1項目1行で分散して読みやすくする（Masterに
  インサート機構は無いため常時空きで、プラグイン枠と競合しない）。
  ミキサーのワイドモードは廃止しナローに統一する（削除決定。
  切替UIは表示せず、保存済み`mixerNarrow`値は保持するが表示・配線
  しない。後段のWide/Narrow・自動Narrow記述は本項により置換済み）。
  ミキサーのメーターボタン（Meters）とメーターサイズ変更
  （Wide Meters、Ctrl+メーター）は廃止する（削除決定、
  2026-12-15 21:34 JST）。メーター自体は固定サイズで表示を維持し、
  サイズ変更の操作・設定は表示しない。保存済み`mixerWideMeters`
  値は保持するが表示・配線しない。後段のWide Meters記述は本項に
  より置換済み。
  ミキサープリセットは廃止する（削除決定、2026-12-15 21:35 JST。
  維持指定だったがユーザーが削除を決定した）。プリセットUI・保存・
  読込・一覧・検索項目は表示せず配線しない。保存済み
  `mixerPresets`データは切り捨て・整形・書き換えをせずそのまま
  保持するが表示・配線しない。
  低スペックプリセットは別機能として維持する。後段の
  ミキサープリセット維持・保存／読込記述は本項により置換済み。
  ステレオBusの表示名は「Bus1」に統一する（2026-12-15 21:36 JST）。
  BusストリップのIN欄はBus1と表示し（送り元要約はツールチップ）、
  センド宛先・追加入力の出力先選択・警告・設定説明もBus1で一致
  させる。表記はフロントエンドとバックエンドで必ず揃え、表示名の
  正は共有定数`STEREO_BUS_DISPLAY_NAME`
  （`fluxer_common/js/fluxer-desktop-ipc/src/DesktopLabels.ts`）の
  1か所に定義して両側が参照する。バックエンドの表示名・ログ・
  診断・エラー文も同じ定数を使い、ネイティブエンジンは
  `config.rs`の同名定数へ鏡写しする（TSをimportできないため。
  変更時は両方を同時に変える）。内部IDは変えず、保存済みBusの
  ID・名前はプロファイルに保持したまま表示・実行時コピーだけを
  Bus1にする（保存互換を壊さない）。表示名が固定のためBusの
  改名操作は表示しない。PCMフレームのバス番号（1=Master OUT、
  2=直接共有）は別名前空間で、この表示名とは混同しない。
  種別表示「Bus」はカテゴリ名であり表示名ではない。
  ミキサーのポップオーバー（警告詳細／インサート選択／I/O選択／
  センド／スロットメニュー等）は同時に1つだけ開く（2026-12-15
  21:44 JST実機報告、2026.1215.37に含む・実機未検証）。選択プルタブを開くと
  警告詳細は閉じ、警告詳細を開くと選択側は閉じる（他ストリップ
  含む）。警告が一時的に消えたら警告詳細の開状態もリセットし、
  警告再発で警告詳細とその全面バックドロップが開いている選択
  プルタブの上に復活して数秒で閉じさせない。Esc・外側クリック・
  選択完了で閉じる通常挙動は維持する。内蔵エディタの独立
  ウィンドウは対象外で複数開ける。パネル上部の警告詳細も同じ
  協調対象とし、選択プルタブを開くと閉じ、警告一覧が空になれば
  開状態をリセットする（.38再確認残件修正、2026.1215.39に含む・実機未検証）。
  固定センドの二重化警告は実状態でのみ点灯する: センド／固定／
  Bus1のミュート・-60dB・無効、固定／Bus1プリアンプ0%、固定
  入力無効、他ストリップ／Bus1のソロで固定がゲートされる状態
  では点灯しない（同上）。ソロ実効条件はエンジンと一致させ、
  ソロ中のストリップが-60dB・ソース無効・プリアンプ0%でも
  ゲートする。固定／Bus1チェーン故障（そのトラック無音）でも
  点灯しない（.39最終チェック残件修正、未ビルド・実機未検証）。
  プラグイン読込中（loading、そのトラック無音）も故障と同様に
  扱い、固定／Bus1読込中は二重化警告を点灯せず、読込中の
  フィーダーはBus1入力サマリーから外す（監査再判定残件修正、
  HEAD `de9bc3be` に含む・未ビルド・実機未検証）。
  手動の通話テスト（機能有効化）パネルは表示しないだけでなく、
  設定節・検索項目・検索語・死に経路（`testExtras`）ごと削除する。
  削除済み機能（ミキサープリセット、Wide/Narrow、メーターサイズ
  変更、通話テスト）は設定検索の項目・キーワードにも残さない。
  設定のミキサー案内は「編集はミキサー側」ではなく、音声
  チェック上の実ミキサーで直接編集でき通話ミキサーと同一状態
  である旨で一致させる（同上）。
- 設定画面ミキサーと通話中ミキサーは同一部品、同一状態、同一プロファイルを使う。
  設定画面でルーティング／プラグイン呼び出しができない状態を別実装でごまかさない。
- 内蔵プラグイン最終形: 名称は **iEQ／iGATE／iCOMP／iLIMIT** に統一し、
  インサート選択・スロット表示・エディタ・設定・検索・警告・診断／
  ログ／エラー文の全てで「内蔵」等の接頭辞・バッジ・カテゴリ表記を
  付けない（2026-12-16 05:41 JST）。フロントエンドとバックエンドの
  表記を必ず揃え、表示名の正は共有定数
  `BUILTIN_PLUGIN_DISPLAY_NAMES`
  （`fluxer_common/js/fluxer-desktop-ipc/src/DesktopLabels.ts`）の
  1か所に定義して両側が参照し、ネイティブエンジンは `config.rs` の
  同名定数へ鏡写しする（変更時は両方を同時に変える）。内部ID・
  保存済み `builtinKind` は変えず、保存済みスロット名はプロファイルに
  保持したまま表示・実行時コピーだけを統一名称にする（保存互換を
  壊さない。旧名の文字列は移行時の認識用にのみ残し、表示しない）。数値表示の4桁
  切り捨てを直し、`0.01ms`、`-∞`、`+48.0dB`等を欠けなく表示する。iCOMPの
  アタック／リリース最短は1ms。iLIMITはゲイン＋リミッター統合のまま改名し、
  アタック最短0.01ms、リリース最短1ms、時間表記はms統一でμs表記は廃止する。
  TPモードは再提案しない。名称・表示・レンジの仕上げは門3に含める（2026-12-15変更）。
- プラグイン機構（門3）: 固定／追加入力／Busだけが容量16（表示10枠A-J、
  11-16はスクロール）のチェーンを持ち、内蔵と外部VST3を混在・並び替えできる。
  見えているインサート1つ＝動くプラグイン1つで、宛先ごとの複製・パラメータ
  同期はしない。固定センドでBusへ送る音は固定チェーンとBusチェーンを通る。
  旧Masterインサートは保存したまま表示も配線もしない。レイテンシはチェーン
  ごとに申告・表示し、見出しは最長経路（固定、固定+Bus1、追加入力、
  追加入力+Bus1）とする。補正は追加入力を遅らせて固定チェーンと揃える
  （設定の追加量を含む）。固定直行と固定→Bus1経由の時間差は追加入力の遅延では
  揃えられないため、Bus1レイテンシは表示するがその経路の補正とは主張しない。

- ハードクリップ: チェーン境界では非有限値を0とし、サンプルを±1.5で
  ハードクランプする。最終出力（Master OUTと直接音声共有）では±1.0
  （0dBFS）でハードクランプし、エンコーダへ0dBFS超を送らない。
  クリップ表示はクランプ前信号で判定する。これは安全上限であり、
  レベル調整やリミッターの代替ではない。音量はフェーダー／プリアンプ／
  iLIMITで決める。
- Discord履歴は直近20件を取得する。履歴取得ボタンの説明にも20件と明示し、
  それ以上の履歴があるように表示しない。件数は勝手に増やさない。
- フリーズの案内は設定（ミキサー節）に短く置く。アクティブ画面には
  説明文を増やさない。
- 設定説明文の簡潔化方針: 原則1行に要約し、意味・制限・安全条件は
  落とさない。説明は設定内に集約し、アクティブ画面（通話・ミキサー・
  Discordモード等）には説明文を増やさない。

### 門と表示範囲（順番に通す。通るまで次の構造変更を入れない）

門の番号を上げるだけでは表示を戻さない。各門で実際に配線し、実機の門を通してから
その範囲だけ表示する。

| 門 | 配線・受入条件 | 表示してよい範囲 |
|---|---|---|
| 門0 | 標準状態の音声土台でVC参加・必ず切断・再接続・デバイス切替・相手音声再生ができる。参加失敗は明示表示し接続中表示に固まらず再参加できる。スタジオエンジン／ミキサー／プラグイン／Discord／共有の状態が参加・切断・受信を妨げない。切断は冪等で、teardown失敗・遅延・ハングでもタイムアウトと最終状態クリアでUIが接続中に固まらない。 | 標準通話の参加／切断／送信／受信、標準入力・出力デバイス選択、出力音量、ミュート／スピーカーミュート／PTT、画面共有、既存の直接音声共有、実際に使えるDiscordチャット／設定／受信。ミキサー、ルーティング、プラグイン、Master操作、Discord送信、効かない入力音量／VADしきい値、手動テストは表示しない。 |
| 門1 | 標準IN固定トラックだけを通し、Master OUTステレオ1トラックが通話に載る。マイクテスト返しと通話音が同じ。固定トラック入口のセンターモノラル化と入力音量一本化が効く。 | 実際に配線された固定トラック面だけ。設定入力音量は固定トラック状態を操作する場合だけ戻す。Masterはメーター／目盛りのみでインサートなし。追加入力／Bus／プラグイン／Discord送信は未配線なら表示しない。 |
| 門2 | ステレオ追加入力トラックとステレオBusを追加し、出力先Master／Bus1／OFFと固定トラックBusセンドどおりにだけ音が流れる。 | 配線された追加入力／Bus／出力先選択／センドだけ。プラグイン呼び出しは門3まで表示しない。 |
| 門3 | 固定／追加入力／Busのプラグイン機構、Masterメーターのみ・操作不能、設定画面ミキサーのルーティング／プラグイン呼び出しが同一状態で効く。故障時は無送信＋明示表示で生マイクを送らない。 | 配線されたプラグイン呼び出し／編集、設定ミキサー、ミキサー全体設定。Masterプラグイン枠と操作可能Masterフェーダーは表示しない。 |
| 門4 | Discordボイスへ同じMaster OUTが載り、受信が標準再生デバイスで聞こえる。PTT／ミュート共有が効く。 | Discord送信操作／状態／送信ゲインを戻す。 |
| 門5 | 画面共有、範囲指定共有、音声共有が現在の操作のまま動き、共有音声が二重化しない。 | 共有面全体。直接音声共有は門0から配線済みのため門0でも表示し、門5は統合受入とする。 |
| 門5後 | 長時間安定性・仕上げ。 | 配線・表示が一致する面だけ。 |

### 実機受入の順序（門を飛ばして合格にしない）

実装は門0〜門5まで進んだが、実機の門は1つも通っていない。実機受入は
最新ビルド（門5以降）で門0（参加・必ず切断・再接続・デバイス切替・相手音声）
→門1（固定→Master OUT、センターモノラル、入力音量）→門2（追加入力3択、
センド初期無音）→門3（設定／通話ミキサー同一、プラグイン、故障時無送信）
→門4（Discord同一Master OUT、受信、PTT／SE）→門5（共有二重化なし、
ASIO警告）→長時間ソークの順に行う。旧プロファイル（多数トラック・複数main・
Busインサート入り）での表示／無音／二重化確認も必須。門合格は実機確認後に
のみ付ける。受入件数の正は実機受け入れ手順書の73件
（門64件＋ポータブル6件＋ソーク3件）である。要件書の49件は§12本文41件＋
§8.5低スペック8件の合計であり、仕様書§6の32件とともに手順書73件の
部分集合ではない（重なりはあるが帰属・観点が異なる一般項目／実装観点の
一覧である）。件数が違うこと自体を合格範囲の違いとして読まない。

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

## 1. 目的と優先順位

公式Fluxer Desktopを基に、画面・音声共有・§0.5の最小構成ミキサー
（固定1本・追加入力1本・ステレオBus（Bus1）1本・Master1本）・内蔵インサート4種・
VST3ホスト・追加入力（DAW等のアウトプット取り込み）・Discord公式Bot送信を
備えた完全機能ポータブル版を作る。シーン機能・DAW共有専用構造・タスクトレイ常駐は
同梱しない。

優先順位（衝突時は上位が勝つ、2026-12-16 01:15 JST変更:
機能 ＞ 安定性 ＞ ポータブル性 ＞ 軽量・低CPU/メモリ。旧順序は置換済み）:

1. **機能** — 決めた機能を実際に使える形で届ける。使えない機能は表示しない。
2. **安定性** — 通話が落ちないこと。失敗は経路ごとに隔離し、波及させない。
3. **ポータブル性** — ホストOSに痕跡を残さない。データはアプリと共に移動する。
4. **軽量・低CPU/メモリ** — 使っていない部分は非アクティブ。数値主張は実測のみ。

確定条件は優先順位変更でも不変: 故障時無送信＋明示表示（生マイク
バイパスなし）、見えているチェーン＝実際の信号の流れ、削除決定の
再提案禁止、実機未確認を解消扱いしない。


### プラットフォーム方針

- **Windows優先**（x64 / arm64、2026-12-13 決定）。Windows側を完成まで進める。
- **macOS／Linux版も作成予定**（2026-12-14 決定）。Windows優先は継続し、他OSは予定として
  全対応できる設計にする。LinuxはWindowsコンプリート後に再開し、最小構成で配線し直した（§0.5）。macOSは署名・公証・実機検証が揃うまで配布対象にしない。

OS別サポートマトリクス（2026-12-14、macOS／Linux作成予定。Windowsの合格を他OS対応済みと書かない）:

| OS | 実装 | ビルド | 発見可能性 | 実機確認 |
|---|---|---|---|---|
| Windows x64/arm64 | 進行中（門0〜5実装） | 2026.1216.40成功（HEAD `7bc707de`）・対象HEAD `4708304a` に対する未コミット修正は未ビルド | 実機再確認待ち | 未了（門合格ではない） |
| macOS | 作成予定（共通コア＋薄いプラットフォーム層、ScreenCaptureKit/CoreAudio、TCC権限） | 未着手 | 未着手 | 未了（署名・公証も未手配） |
| Linux x64 | 実装済み・配線済み（最小構成のままPipeWire/Pulseキャプチャ、monitorループバック、pw-recordアプリ出力・自ツリー除外、VST3 .so＋X11エディタ、Waylandポータル/X11共有。Waylandでは範囲指定を表示しない） | エンジンテスト132件（Xvfb下・VM合成）合格、Linux最新ビルド2026.1216.40成功（332,986,507 bytes、HEAD `09e6eea1`、CIスモーク証明通過、実機未確認。旧427,106,599 bytesは履歴） | 未着手 | 未了（実デスクトップ音声・実プラグイン・Wayland共有未検証） |

共通方針: キャプチャ・デバイス列挙・権限・パス・パッケージングだけOS別に隔離し、能力クエリでUIが正直に適応する。設定・プラグインパスはポータブルフォルダ相対、ホスト登録なし。受け入れテストはOS毎に実施する。

- **署名証明書は無い（テスト用も含め、2026-12-13 決定）。** Windows配布物は未署名であり、
  SmartScreen警告への案内（詳細情報→実行）をドキュメントに明記する。

## 2. 含める機能

- 既存Desktop機能（削除対象を除く）。
- 画面・ウィンドウ・アプリ・システム・DAW・カメラの共有。範囲は
  スクリーンショット式ドラッグ枠指定。シーン機能は同梱しない（2026-12-15削除）。
- 音声経路は§0.5の最小構成とし、画面／アプリ／システム音声共有は直接出力とする。
- ストリップ常設は入力プリアンプのみ（出力プリアンプは2026-12-15削除）（§6）。内蔵インサート4種
  （最終名称iEQ／iGATE／iCOMP／iLIMIT、§0.5・§6）と独立したVST3ホスト（§7）は
  固定／追加入力／Busのチェーンで混在する。Masterにプラグイン機構は無い。
- DAW等のアウトプットは追加入力トラックとして取り込む。
  専用のDAW共有構造・設定UIは持たない（2026-12-15削除）。
  DAWを通話マイク経路の必須リレーにしない。
- ミキサーは固定／追加入力／Bus1／Masterの最小構成（§0.5）。
  任意ルーティング／ルーティングマトリクス／Bus→Busは持たず、実フィードバック
  だけを検出して警告する。
- 真のステレオ（左右が保持されることをテストで検証する）。
- Discord公式Bot連携（§9）。FluxerとDiscordの同時送信、互いに独立した障害分離。
- ポータブルデータがアプリと一緒に移動する（§3）。
- スタジオ設定（§10）。本体設定画面のスタジオタブに統合。

## 3. ポータブル要件

- インストーラ不要、管理者権限不要。`.portable` マーカーでポータブルモードになる。
- データはアプリ隣の `data/` に置く。**黙ってAppData等へフォールバックしない。**
- **ポータブル時は `fluxer://` プロトコルハンドラをホストOSへ登録しない**
  （持ち運び先を汚さない）。明示オプトイン（`--fluxer-register-protocol` /
  `FLUXER_PORTABLE_REGISTER_PROTOCOL=1`）時のみ登録し、既存の通常版登録は奪わない・消さない。
  Linuxの `.desktop` 生成も同様に抑止する。
- **一時ファイル（temp）はポータブルフォルダ内（`data/fluxer/tmp/`）に完結させる。**
  Electronのtempと子プロセス向け `TMPDIR`/`TEMP`/`TMP` を向け、古い残骸は起動時に掃除する。
- **USB等の書き込み不可・容量不足時は案内とフォールバックを用意する。**
  起動時に実書き込みプローブ＋空き容量チェックを行い、理由を表示して
  続行（容量不足時のみ）／別フォルダ選択／明示同意時のみ通常フォルダ／終了を選ばせる。
  黙って通常モードへ切り替えない。
- 設定とプラグインのパスはポータブルフォルダ相対で保持し、レジストリに書かない。
  プラグイン自体がAppDataやライセンス認証を使う点は対象外として明記する。
- **公式アップデート機能は全面除去する（2026-12-14決定）。** 起動時・常駐中・手動の
  いずれでもアップデート確認／ダウンロード／自己更新のネットワーク通信を行わない
  （Velopack・Electron autoUpdater・シェル自己更新・モジュール更新・レンダラの
  バージョン確認を含む）。ポータブル版の更新は**新しいZIPへの手動置換**で行い、
  アプリ隣の `data/`（設定・プロファイル・プラグインパス等）はそのまま引き継ぐ。
  アップデートでデータを壊さない。USB・ドライブレター変更・日本語／空白／長いパス・
  読み取り専用メディアを検証対象とする。

## 4. 音声必須条件（2026-12-13 指定、変更不可の前提）

1. **仮想オーディオデバイス／ドライバ／管理者権限は使わない。** ミキサーはアプリ内で完結させる。
   既にインストール済みの仮想デバイスは検出して「非対応」と表示するだけであり、
   推奨・要求・既定にしない。
2. **アプリ音声の取得はWASAPIプロセスループバック**（対象アプリ指定・子プロセス含む）。
   自プロセス（Fluxerのプロセスツリー全体: main / renderer / helper）の再生音は必ず除外し、
   相手の声を拾って送り返すエコーを防ぐ。
3. **ASIO出力のDAWはWASAPIループバックでは取得できない**（Windowsミキサー迂回の盲点）。
   入力としてオーディオインターフェースのループバック入力ペアをWASAPIキャプチャとして
   選べるようにし、無音検知時はその旨をUIで警告する。取得できているふりをしない。
   ループバックが無いIFではハードウェア・ループバック（出力ペア→空き入力ペアのケーブル）を案内する。
4. **VST3ホストはElectron本体に入れず、C++/Rustネイティブ音声エンジンを別プロセスで動かす。**
   プラグインのスキャンは使い捨てプロセスで行い、クラッシュしたプラグインは
   ブラックリスト化する。故障スロットはドライ通過（バイパス）させず、
   そのトラックだけ無音＋！バッジ・理由表示とし、他トラックと通話は継続する（§0.5）。
   エディタは埋め込みでなくフローティングウィンドウでよい。
5. **プラグインのレイテンシを申告・表示し**、Master OUTや画面共有とのズレを補正できるようにする。
6. **送信は48kHzステレオ。** LiveKitのpublishでforceStereoと音楽用高音質プリセットを指定し、
   DTXは無効。MasterトラックではechoCancellation / noiseSuppression / autoGainControlを
   すべて無効にする。Master OUTを1本のステレオMicrophoneトラック「Master」としてpublishする（声／Mix別トラックは廃止、2026-12-15）。
7. 設定とプラグインのパスはポータブル相対（§3参照）。
8. **受け入れテスト**（§12）: 左右トーンのステレオ到達／ASIO出力DAWでの無音警告／
   エコーバックなし／プラグインクラッシュでも通話継続／44.1・48・96kHz切替で落ちない。

### サンプルレート方針

- 入力はデバイスのレート（44.1 / 48 / 96kHz等）のまま受け取る。
- 入力直後に48kHzへリサンプルし、以降のVST3チェーン・ミキサー・送信はすべて48kHzステレオ。
- 96kHzのまま内部保持はしない（Opus上限48kHzのため）。
- デバイスのレートが途中で変わっても落ちずに追従する。
- 受け入れテスト追加: 96kHzデバイス入力で無音・ノイズ・ピッチずれが起きないこと。

## 5. 経路の分離

- DAW等のアウトプットは追加入力トラック1本として取り込む。選択は
  追加入力トラックのI/O（In）で行い、音声共有は指定アウトプットを
  画面共有（画面なし）で直接共有する。専用プリセットは持たない。
- **入力選択は3グループで提示する（2026-12-14修正）**: ①入力デバイス
  （IFループバック入力ペア等、ASIO出力DAWでも聞こえる経路）、
  ②出力デバイスのループバック（レンダーエンドポイントをWASAPIループバックで入力化）、
  ③アプリ出力（DAWアプリをWASAPIプロセスループバック、子プロセス含む・
  自プロセスツリー除外）。出力・アプリが入力一覧に無くDAW出力を選べない状態は不可。
  追加入力トラックで3グループから1入力を選び、エンジンが取り込む。
  ②③は共有モードのみでASIO排他出力は聞こえない盲点をUIに明示し、
  無音検知時は警告して①への切替を案内する（取得できているふりをしない）。
- **DAW起動時の互換性を重要視する（2026-12-14指定）**: Fluxerは全ストリーム
  共有モードのみで、排他取得でDAWからデバイスを奪わず、DAWのサンプルレートも
  変更しない。エンドポイントはデバイスのミックス形式（44.1/48/96kHz）をそのまま
  受けて48kHzへリサンプルし、プロセスループバックはAUTOCONVERTPCMで他レートの
  デバイスでも変換して取得する。キャプチャはイベント駆動でDAWへCPUを残す。
  DAWがASIO/WASAPI排他でデバイスを保持する場合は失敗を分類（排他競合・
  無効化・形式・サービス等）してIFループバックへの切替を案内し、再試行は
  バックオフ上限付き・エラー通知は重複抑制する。同一プラグインをDAWと同時
  使用する場合はライセンス席数を消費し得る旨を設定の案内に明記し、スキャンは
  明示操作時のみ（DAW作業中に勝手に走らせない）。仮想デバイスは使わない。
  状態: 実装済み（Windows型検査・単体テスト）、実DAW・実IF確認未了。
- **DAWを通話マイク経路の必須リレーにしない。**
- Bus1は1つだけとし、入力は固定トラックのポストフェーダーセンド
  （初期無音）と出力先Bus1を選んだ追加入力トラックだけとする（§0.5）。
  追加入力の出力先はMaster／Bus1／OFFの3択で、同時分岐しない。
  追加入力音声に内蔵ノイズ抑制／AEC／AGCをかけない（プラグイン機構は門3）。
- Fluxer送信とDiscord送信は同時可能で、片方の失敗が他方を落とさない。

## 6. 内蔵音声処理: 常設プリアンプのみ、内蔵インサート4種（2026-12-15 更新）

最終名称・表示・レンジは§0.5（iEQ／iGATE／iCOMP／iLIMIT、ms統一、
iCOMP最短1ms、iLIMITアタック最短0.01ms・リリース最短1ms、4桁切り捨て修正）であり、
門3で実装済み、当時のWindows最新2026.1215.39（履歴）に含まれビルド成功・実機未検証。本節の旧名称・μs範囲は§0.5により廃止・置換済みで、最終形として読まない。

- ストリップ常設（削除不可）は入力プリアンプのみ（出力プリアンプは2026-12-15削除）。EQ/コンプ/ゲート/ゲイン（リミッター内蔵）の
  4つ全部が同じ内蔵インサートシステムとしてプラグインチェーンで使える（2026-12-15最終。
  旧単体リミッターとアップワードコンプは削除し、リミッターはゲインへ統合）。
  旧「内蔵はゲートのみ」「ゲートは出力手前固定」は本項で置換する。内蔵4種はVST3モジュール
  ではなく、スキャン/ヘルパー/classId/ブラックリストのホスティング経路を持たない。
  ネイティブエンジン内の直接DSPノードであり、VST3と共有するのはスロットモデル
  （同じチェーン/ピッカー/並び替え/複製/バイパス/保存）のみ。即時ロード、レイテンシ0。
- **デフォルトプラグイン（任意の内蔵インサート、2026-12-14追加）**: 軽量・低レイテンシの
  ①3セクションEQ（各セクションのタイプをHP/ピーキング/LPから選択可能、既定
  HP→ピーキング→LP、任意の組合せ可、シェルフなし。各セクション タイプ/周波数/Q/有効、
  ゲインはピーキングのみ、スロープ12/24dB/octはHP/LPのみで無関係な操作は隠す/無効化、
  出力トリム、実係数からの応答曲線＋数値入力、タイプ切替はクリックなし、
  セクションタイプもプロファイル保存）（ミキサープリセットは§0.5削除決定により置換済み。保存データは破壊せず保持）
  ②ソフトニーコンプレッサー（フィードフォワード、ピーク/RMS、アタック/リリース、
  しきい値、レシオ、ニー、メイクアップ、GRメーターのみ。パラレルミックスと
  サイドチェーンHPFは無し、既定は無色）③ゲート（しきい値/アタック/ホールド/リリース/レンジ、
  レンジ下限は-∞（-90dBセンチネル＝閉時完全無音、GR表示も-∞で-90.0dBと出さない）、
  しきい値下限も-90dB、開閉・GR表示、ステレオリンク、チャタリング防止）④ゲイン（-∞〜+48dB、既定0dB、-90dBセンチネル＝完全無音。
  後段にリミッター部を内蔵: 既定オフ（既存ゲインは透明のまま）、ONでシーリング
  （-12〜0dB、既定-1）／しきい値（-24〜0dB、既定-3）／アタック（0.01〜100ms、既定0.01ms）／
  リリース（1〜1000ms、既定100ms）、出力上限はmin(シーリング,しきい値)、GR・クリップ表示。
  TP（トゥルーピーク）モードは持たない（2026-12-15削除、旧`limiterTruePeak`は移行で破棄）。
  アタック>0では収束まで上限を超え得る。旧単体リミッター
  スロットはiLIMIT（ゲイン＋リミッターON）へ移行しシーリング／しきい値／リリース・位置・
  バイパスを保持、アップワード関連値は破棄して再保存しない）。パラメータ範囲・既定値は
  TS（`BUILTIN_PARAM_RANGES`）＝レンダラ `builtin-ranges.json`／
  `builtin-defaults.json`＝エディタノブ＝Rust既定値の単一源とし、契約テストで
  差分を検出する（ゲート-90＝-∞完全無音・GR-∞表示、iLIMIT既定オフ・シーリング-1dB・しきい値-3dB・アタック0.01ms・リリース100ms、
  EQスロープは24以上で24・未満は12へスナップ）。インサートピッカーに「内蔵」としてVST3と並べて表示し、
  任意スロット・複数インスタンス・複製・バイパス・削除可。内蔵と外部VST3は混在しドラッグと
  キーボードで並び替えでき、状態保持・クリックなし・合計レイテンシ再計算
  （例: iEQ→外部コンプ→iGATE→外部リバーブ→iLIMIT（リミッターON））。パラメータはプロファイルに保存し（ミキサープリセット保存は§0.5削除決定により無く、保存済みデータは保持のみ）、設定タブとミキサーは同一プロファイル。追加レイテンシ0サンプル（最小位相IIR、
  ルックアヘッドなし）、コールバック内アロケーション/ロック/IO/ログ
  なし、デノーマルガード、パラメータスムージング、ステレオリンク。チェーン合計レイテンシへ
  0として算入。状態: 実装済み（単体テスト）、実機聴感・CPU実測は未了。
- **例外: 内蔵入力プリアンプ（単純入力ゲイン、2026-12-14追加・2026-12-15改訂）**。
  固定／追加入力／Bus1ストリップの最上部Insertsより上にFluxer標準搭載コントロールとして常設する。
  **出力プリアンプは全面削除**（固定／追加入力／Bus1／MasterともUI・エンジン・信号経路に無し。
  旧出力プリアンプ値（`legacy*`退避含む）は移行時に削除し不適用、
  ミキサープリセット旧値（§0.5削除決定。保存済み`mixerPresets`は保持のみで表示・配線しない）も同様）。マスターにプリアンプは無い。
  入力プリアンプは0%〜398%リニア（**最大+12.0dB**）、既定100%（ユニティ）、
  50%=-6.0dB、150%=+3.5dB、200%=+6.0dB、398%=+12.0dB、%と換算dB併記、
  Altクリック／Homeで100%、0dBFS超過で専用クリップ表示。既存の%値はそのまま保持し
  ゲイン不変（上限拡張のみ）。ツマミは平方根テーパーでユニティが中央。
  VST3不要・削除不可・VST3無効時も動作する低CPUな単純ゲインであり音質処理ではない。
  それ以上の処理は内蔵インサートまたはVST3で行う。信号順序（直接入力）:
  入力→入力プリアンプ→インサートチェーン（内蔵/VST3混在）→Mute→フェーダー→Sends（ポストフェーダー固定）→出力。
- **ゲートもインサート（2026-12-14最終）**: チェーン内任意位置に置ける。既存プロファイルは
  ストリップのゲート設定をチェーン末尾のゲートインサートへ移行し、従来の出力側挙動と
  音を保持する（ユーザーが動かすまで不変）。新規プロファイルはゲート無しで開始する。
  **Pre/Post切替は全面削除（2026-12-15指定）**: 全てミキサーを通る前提のため、センドも
  メーターもポストフェーダー固定（ミュート／フェーダー／パン／ソロ後）。センド窓・右クリック・
  ルーティング行列・View表示のPre/Post操作とPre表示（青スロット・Preバッジ）は無し。旧
  `preFader`／`mixerMeterMode`／ウィンドウ設定（`mixerWindowConfigs`含む）は移行時に削除し不適用。Follow Main Panは維持
  （タップはポストフェーダー／パン前。FMP時はメインパンを1回適用し、FMPオフ時はセンド独自パンが代わりに効く）。
  入力モニター（I）もポストフェーダー経由となり、ストリップミュート／フェーダーに従う。
- 設定UIはFluxerデザイン準拠・テーマ変数のみ（ハードコード色なし）・ライト/ダーク両対応・
  セクション/インサート種別（内蔵/VST3、EQ/コンプ/ゲート/ゲイン（リミッター内蔵））色分け＋ラベル併記
  （色だけに頼らない）・フォーカス可視・WCAG AA。ミキサー画面（Pro Tools準拠）は保つ。
  ミキサー画面でもストリップI/Oで入力変更可（入力デバイス/出力ループバック/アプリ出力、
  設定と同一プロファイル・即時反映）。
- ミキサー操作（Pro Tools式、2026-12-14追加）: 空きインサート枠クリック／右クリックで
  プラグイン一覧（内蔵4種＋スキャン済みVST3、検索・カテゴリ別、WaveShellは個別
  プラグイン名+classIdで列挙し選択時にclassIdをスロットへ保持。WaveShellファイル
  自体は挿入不可で、選ぶとシェル内プラグイン一覧へ遷移。同一シェルの異なる
  プラグインを複数段可、ブラックリストはプラグイン単位）。使用中枠クリック／
  名前クリックでエディタ（Shift+クリックで追加エディタ）、Ctrl/Cmd+クリックでバイパス、▾/右クリックでメニュー（最上段No Insert／エディタ／バイパス／無効化（アンロード・CPU解放、バイパスと区別）／置き換え／複製／移動／削除
  （デインサート、確認なし・即時））、ダブルクリックでエディタ、×でも削除、
  Delete/Backspaceで削除、Bでバイパス、ドラッグ／Alt+上下で並び替え。
  センドは固定トラック→Bus1の1系統のみで、送り先一覧・No Send・送り先変更は無い
  （旧センド枠操作は廃止）。レベル／パン／ミュートのみ操作する。Alt+ドラッグでインサートコピー、Altクリックで既定値リセット。
  パン／プリアンプ／フェーダーはAltクリックリセット・通常ドラッグ（修飾キーによるドラッグ微調整は廃止）・
  クリック数値入力（フェーダーは常時数値欄）。ミキサー下部の説明・Routes重複は廃止しストリップのみ表示。トラック操作: ストリップは固定／追加入力／Bus1／Masterの固定順で並び替え操作は表示しない。OFF（無効化: 音声停止・キャプチャ/処理解放・設定保持、ミュートと別。Masterは対象外）、色バーからパレットでトラック色変更。Bus1・Masterの改名操作は表示しない（Bus1表示名固定、§0.5）。旧`trackName`は移行時に削除する。可逆性要件: 全操作（OFF／色、インサート削除・置換・バイパス・無効化、固定センドのレベル／パン／ミュート、追加入力の出力先3択、ミキサー高さ／下部折りたたみ、設定）はプロファイル履歴で割当可能なミキサーUndo／Redoアクションまたはボタン（上限50、スライダー連続操作は集約）によりUndo/Redo可能。破壊的操作（初期化）は確認付き。固定センド自体は削除できない。OFF／無効化でも設定・状態は保持され再有効化で復帰し、不可逆な喪失を作らない。 監査是正（2026-12-14）: トラック操作は固定／追加入力／Bus1へ実際に配線し（Masterは色バー・名前とも非操作表示、インサート／センド／パン／プリアンプ／操作可能フェーダー／Solo・Muteなしでメーターのみ）、インサートは占有数+1の空き枠を容量16まで常時用意して11段目以降を領域内スクロール、センドは固定→Bus1の1系統のみ（旧A-J 10枠・No Sendは廃止）、No Insertはピッカー・メニューとも最上段、置換はバイパス/無効化状態を保持、WaveShellはモジュールファイル単位で個別classIdを安定IDで保持しシェル自体は選択不可、スキャンエラー・ブラックリストは理由表示のうえ選択可（再試行）、フィードバック上限は実効値のみで保存ゲインを書き換えない、履歴は上限50・同一項目800ms集約・離散操作は常時記録・無変更操作は記録せず・再読込で履歴破棄・Undo／Redoアクションは表示中サーフェス内のみ、パネル高さ上限min(1600,85vh,100vh-96)は下部オフセット込みで確保し表示縮小クランプは履歴に残さない。
  状態: 実装済み、実機確認未了。
- 音声処理（内蔵インサート＋VST3チェーン）は**固定トラック、追加入力トラック、
  Bus1**に適用する（§0.5、門3）。Masterプラグイン機構は廃止し、
  Masterはインサート／パン／プリアンプを持たず、フェーダー操作不能・メーターのみ。
  画面に見えているチェーンがそのまま実信号経路であり、宛先毎の複製＋同期で
  辻褄を合わせない。現在のコードに残る直接入力／Master5枠は門1〜門3で置換する
  旧構造であり、門0では表示・送信に使わない。
- **例外: 出力を入力に割り当てることは明示的に許可する**（2026-12-14）。ミキサーの
  追加入力トラックの入力セレクタで、出力デバイスのループバック・
  アプリ出力を正規の入力候補として選択できる。Bus出力や任意宛先への
  ルーティングは持たない（§0.5）。出力であることを理由に拒否・無効化しない。割当が実際に
  自分へ戻るフィードバック循環になる場合のみ、ループ経路を表示して警告し、
  実効ルートゲインを-12dBに制限し、ワンクリックミュートを用意する。割当自体は
  ユーザーの意図として保持し、自動無効化・削除しない（保存ゲインは保持され、
  循環解消/ミュートで復帰）。自アプリ再生音のキャプチャ除外は維持する。
  設定とミキサーは同一プロファイル。受け入れ: 出力を入力に選んで音が通り警告が
  出ないこと、循環を作ると経路付き警告＋実効ゲイン-12dB上限＋ワンクリック
  ミュートが出て割当が保持されること。音声テストはマイクテスト最終出力（Master OUT）モニターのみ（通話テスト有効化は§0.5により削除済み）。セルフテスト／ステレオテストは
  2026-12-15に全面削除（UI・IPC型・検索・固定設定・`StereoCheck`）。
  状態: 実装済み（単体テスト済み）、実機確認未了。
- 内蔵ノイズ抑制は同梱しない（§11）。ユーザーのVST3による処理は禁止対象ではない。

## 7. VST3ホスト

- **チェーンは10段以上必須**（2026-12-13 要望）。実装は最大16段。
- スロットの追加・削除・並び替え・複製ができる。
- 1プラグインの読み込み失敗・クラッシュ時はドライ通過させず、そのトラックだけ
  無音＋！バッジ・理由表示とし、他トラックと通話は継続する（§0.5）。
  クラッシュしたプラグインはブラックリスト化する（解除手段を用意する）。
- ホストはElectron本体に入れず、ネイティブ音声エンジンを別プロセスで動かす（§4-4）。
  スキャンは使い捨てプロセス。エディタはフローティングウィンドウでよい。
- レイテンシを申告・表示し、合計を表示する。補正できるようにする（§4-5）。
- プラグインパスはポータブル相対で保持し、フォルダ移動後もclass IDで再解決する。
- **Waves WaveShell対応**（2026-12-14 追加）: `WaveShell1-VST3*.vst3` /
  `WaveShell-VST3*.vst3` は1モジュールに多数のWavesプラグインを含むため、
  スキャンはシェル1件ではなく中のプラグインを個別（名前＋class ID）に列挙し、
  検索・絞り込みしてチェーンへ追加できる。同一シェルの異なるプラグインを
  複数スロットに置ける。スロットはパス＋class IDで保持し、ロード時はその
  classを生成する（class ID無しの旧プロファイルは先頭class）。指定classが
  見つからない場合は別プラグインを黙って読み込まず、そのトラックだけ無音＋！バッジとする。
  ブラックリストはclass ID＋モジュール単位で、1つのWavesプラグインの
  クラッシュでシェル全体を無効化しない。モノ／ステレオ変種は別classとして
  そのまま列挙し、レイテンシはプラグイン毎に申告・合算する。Wavesの
  ライセンス認証・AppData利用はプラグイン側仕様でポータブル範囲外。
  状態: 実装済み、実Wavesライセンス／実機確認は未了。
- オーソライズ情報・プラグインポップアップ（2026-12-14）: スキャンはfactory（vendor/url）とIPluginFactory2（vendor/version/subCategories/sdkVersion）およびmoduleinfoを読み、設定＞プラグイン読み込みで選択プラグインのメーカー・バージョン・分類・認証状態・案内を表示する。VST3標準にライセンス照会APIは無いため認証済みと偽らず、Wavesはunknown＋Waves Central案内、ライセンス系エラーはunauthorizedとして理由と対処を表示。DRM回避はしない。プラグインエディタ窓はスロット毎に複数同時表示（ミキサーのポップオーバー同時1つとは別）、開く／前面へ（既開はフォーカス）／閉じる、常に手前トグル（開いている窓へ即時反映）、閉じた位置をスロット毎に保存し次回同じ位置に開く。
- Waves表示・深層ホスティング（2026-12-14、スキル `vst3_plugin_hosting` 絶対ルール）: WaveShellが表示されない不具合を再監査し、標準フォルダは環境変数（CommonProgramFiles等）から解決してC:固定をやめ、シンボリックリンク／ジャンクションも辿り、ベンダーのstdoutバナー混入でもスキャンJSONを読み、エンジン不在・クラス0件・展開失敗でもシェルを理由付きで表示する（ピッカーは理由をインライン表示しクリックで再スキャン、設定はWaves個別件数とエラー件数を表示）。WaveShellはゲートウェイ（Common Files\\VST3）で、0クラスを未認証と推定せず、ホスト側列挙問題として診断（countClasses／Audio Module数／setHostContext結果／失敗段階）を出す。`IPluginFactory3::setHostContext` をクラス列挙・解決より前に実行し（WaveShellはその後にコントローラクラスが追加されインデックスがずれる）、classIdで解決して名前・IDを検証する。実ホストコンテキスト（`IHostApplication` 名前＋`createInstance` で `IMessage`/`IAttributeList` を供給＋`IPlugInterfaceSupport`）をfactory・component・controllerへ一貫して渡す。分離型は `IConnectionPoint` で双方向接続し終了前に切断、`setState` 後は `setComponentState` で同期。エディタは `IPlugFrame::resizeView`＋同一コールスタック `onSize`、ホストリサイズは `checkSizeConstraint`→`onSize`、キー／フォーカスをviewへ渡す。`performEdit` は `IParameterChanges` でプロセッサへ届ける。バスはメイン＋defaultActiveなaux／イベントバスを有効化し、未ルーティングaux／サイドチェーン／マルチアウトは有効な無音バッファを渡す（ルーティング割当UIは未配線）。ベンダーポップアップは隠さず・自動で閉じず・ユーザー待ちに上限を設けない（シェルスキャンは無期限で背景継続し、カタログには認証待ちとして表示）。ブラックリストは反復した確認済みクラッシュ（2回以上、class単位・可視・可逆）のみで、未認証・ポップアップ待ち・タイムアウトは登録しない。認証状態は unknown／authorized／unauthorized／popup-pending／crashed の状態機械で日時・方法付き。状態: 実装済み（Windowsターゲット型検査・単体テスト）、実Waves／実機確認は未了。コントローラ状態の分離保存とサイドチェーン／マルチアウトのルーティング割当は未配線。

## 8. CPU・メモリ効率

- **音声通話していない時は全プラグインを常時バイパス＋アンロード**し、
  ヘルパープロセスを終了してメモリを返却する。DAWキャプチャ・
  メーターも非アクティブにする（例外: ミキサー／スタジオ表示中の
  モニターモードは計測のみキャプチャし送信しない）。
- 通話中も必要な経路だけ起動する（DAWキャプチャは共有中のみ、
  Discordボイス送信は送信中のみ。ただし通知常時受信のため、トークン保存＋
  通知有効時はGatewayログインを常駐させる（プレゼンスはinvisible固定）。
  メーターはUI表示中のみ）。
- 起動は即時、停止は猶予付き（既定10秒）で、短い切断で読み込み直しを繰り返さない。
- プラグイン読み込み中も故障・未準備をドライ通過でごまかさない（§0.5:
  無音＋明示表示）。重いプラグインで通話全体を落とさない。
- ただし安定性が最優先であり、効率化のために通話経路へリスクを持ち込まない。
- 軽量化梱包: ソースマップと英・日以外のElectronロケールを除去する
  （対応UI言語は英語・日本語に限定される）。


## 8.5 低スペック動作（2026-12-14 追加）

低スペック機で動くことは製品要件であり、最適化の後付けではない。優先順位は
機能 ＞ 安定性 ＞ ポータブル性 ＞ 軽量・低CPU/メモリ（2026-12-16変更）で、資源が足りない時は
映像品質より音声の継続を守る。以下の数値は**目標値であり、実測は未了**
（実機検証が済むまで「対応済み」と書かない。Windowsの合格を他OSへ流用しない）。

### 最低／推奨動作環境（OS別、数値定義）

| 項目 | Windows 最低 | Windows 推奨 | macOS 最低（作成予定・未検証） | macOS 推奨（同） | Linux 最低（作成予定・未検証） | Linux 推奨（同） |
|---|---|---|---|---|---|---|
| CPU | 2コア 2.0GHz級（Celeron／Pentium／Athlon、Core i3 第8世代相当） | 6〜8コア（近年のCore i5／Ryzen 5級） | Apple M1、またはIntel Core i5 4コア | Apple M2級以上 | x86_64 2コア 2.0GHz級 | 6〜8コア（Core i5／Ryzen 5級） |
| RAM | 4GB | 16GB | 8GB | 16GB | 4GB | 16GB |
| GPU | DirectX 11対応iGPU（UHD Graphics 600級） | Iris Xe／Radeon 780M級以上、または単体GPU | Metal対応iGPU | M2級内蔵GPU以上 | VAAPI対応iGPU（無ければソフトウェアエンコードで最低ティア） | VAAPI対応iGPU／単体GPU |
| ハードウェアエンコーダ | 不要（無い場合は自動で一段低く制限） | QuickSync／NVENC／AMF | VideoToolbox | VideoToolbox | 不要（VAAPI推奨） | VAAPI |
| 空き容量 | 展開先に2GB（本体＋`data/`＋temp） | 4GB | 2GB | 4GB | 2GB | 4GB |
| OS | Windows 10 22H2 64bit／Windows 11 | Windows 11 | macOS 13 Ventura以降 | macOS 14以降 | Ubuntu 24.04 LTS相当（Wayland＋PipeWire。ubuntu-24.04生成のためglibc下限で引き上げ。下位は未検証） | Ubuntu 24.04 LTS相当 |
| ネットワーク（上り） | 音声のみ1Mbps、画面共有3Mbps | 25Mbps（高ティア12Mbps＋音声＋余裕） | 同左 | 同左 | 同左 | 同左 |

USBメモリからのポータブル起動・共有メモリiGPU・低速ストレージを前提とし、
大きな常駐キャッシュや頻繁なディスク書き込みに依存しない。

### 最低ティアでの予算（目標値・未実測）と計測方法

| 項目 | 予算（最低環境・最低ティア） | 計測方法 |
|---|---|---|
| アイドル時メモリ／CPU | プロセスツリー合計RSS 700MB以下、CPU平均2%以下（全コア比） | 起動後5分放置し、Windowsはタスクマネージャー／パフォーマンスモニター、macOSはアクティビティモニタ（メモリフットプリント）、Linuxは`smaps_rollup`でツリー合計を5分平均 |
| 通話中（音声のみ）メモリ／CPU | RSS 900MB以下、CPU平均25%以下（全コア比） | 2人通話＋内蔵インサート有効で10分計測し平均。プラグインは警告目安（最低ティア4段）以内 |
| 起動時間 | コールド10秒以下、ウォーム5秒以下（操作可能になるまで） | 内蔵SSDとUSB 3.0メモリの両方で各5回、中央値 |
| 画面共有エンコード | 最低ティア854×480@15fpsでCPU追加30%以下（ソフトウェアエンコード含む） | 共有開始後5分のCPU平均から通話のみ平均を引く。ハードウェアエンコード時は実効を確認する |
| ディスク書き込み | アイドル時平均1MB/分以下（ログ含む。設定保存時を除く） | OSのプロセスI/Oカウンタで10分計測 |
| 入力応答 | ミキサーフェーダー操作の反映遅延100ms以下 | 最低環境実機で操作し目視＋メーター応答で確認（自動計測は未整備） |

予算は実測で裏付けるまで主張に使わない。30分の持続負荷でサーマルスロットリング
により崩壊しないことも確認対象とする（冷えた状態のベンチだけで判断しない）。

### 品質ティア（一貫した設定セット）

解像度・fps・ビットレート・メーター・プレビュー・アニメーション・装飾効果・
simulcast層数・サムネイルキャッシュ上限・PCMキュー上限（20msフレーム、drop-oldest）・
プラグイン警告目安を、ティア毎にまとめて切り替える（個別トグルの寄せ集めにしない）。

| ティア | 映像上限 | 映像ビットレート | メーター／プレビューfps | アニメ／装飾 | simulcast | サムネイル上限 | PCMキュー上限 | プラグイン警告目安 |
|---|---|---|---|---|---|---|---|---|
| 高 | 1920×1080@60 | 12000kbps | 60／30 | 有効 | 3層 | 128MB | 50 | 16段超 |
| バランス | 1920×1080@30 | 6000kbps | 30／15 | 有効 | 2層 | 64MB | 40 | 12段超 |
| 低 | 1280×720@30 | 2500kbps | 20／10 | 無効 | 1層 | 32MB | 25 | 8段超 |
| 最低 | 854×480@15 | 1200kbps | 10／5 | 無効 | 1層 | 16MB | 15 | 4段超 |

- 初回起動時にマシンを検出（コア数／RAM／GPU名／ハードウェアエンコーダ有無）して
  開始ティアを選ぶ。検出値は設定に表示し、ユーザーが上書きできる。
  検出失敗時は速いマシンと仮定せず「低」から始める。
- ティアは上限であり強制プリセットではない。ユーザーの小さい設定値はそのまま尊重する。
- ハードウェアエンコーダが無い場合は、コアを飽和させる前に解像度／fpsを
  一段低く制限する（最低ティアでは最低の上限をそのまま適用）。
- プラグイン警告目安は警告のみで、10段以上のチェーン自体は禁止・自動無効化しない。
- メーターfpsはティア所有（手動編集なし）: 高60／バランス30／低20／
  最低10。保存済みの旧い小さい値で頭打ちにせず、ソフトウェア
  エンコード時の一段下げもメーターには適用しない（描画は
  transformのみでエンコード負荷と無関係）。CPUガードはティア自体と
  負荷時の自動劣化が担う。表示中のみ動作し、非表示・最小化・
  パネルを閉じた状態では送信・描画とも停止する。

### 劣化ラダーと自動劣化

負荷を落とす順序（ユーザー影響の小さい順）:

1. 装飾アニメーション／効果
2. プレビュー／メーター更新レート
3. 共有のfps／解像度
4. 任意処理（使っていないサブシステムの停止を含む）

**声の音声・ミキサー操作・通話安定性は最後まで守り、黙って落とさない。**
守れない場合は理由を表示する。

- 自動劣化: CPU 85%以上／メモリ圧迫0.85以上／エンコード過負荷が3サンプル続くと
  一段下げる（一気に最低へは落とさない）。CPU 60%未満かつメモリ圧迫0.7未満が
  10サンプル続くと一段戻すが、開始時／手動設定のティアを超えては上げない。
- 現在のティアと変更理由を常時表示できるようにする（理由はmain実行時状態で、プロファイルへ保存しない）。マシン検出情報も保存せず、起動時に現在のPCを検出する（旧プロファイルの検出値は移行時に削除し、初回検出までの種としてのみ使う）。
- 手動ロック（`qualityTierLocked`）中は自動で変更しない。
- ワンクリック低スペックプリセット: 低ティア＋重い効果オフ
  （`heavyEffectsOff`）を適用し、プラグイン警告目安と未使用サブシステム停止
  （§8の電源管理）と組み合わせる。

### 設定項目（プロファイル保存）

- 品質ティア（自動／高／バランス／低／最低）、手動ロック、重い効果オフ
- 検出値: コア数、RAM（GB）、GPU名、ハードウェアエンコーダ有無、検出済みフラグ
- 現在のティア理由（表示用）

### 受け入れテスト（低スペック）

§12にも項目を追加する。CIのCPU／メモリ制限・帯域制限での確認に加え、
OS毎に実低スペック機1台以上で確認するまで最低環境を主張しない。

- [ ] 最低環境（または制限プロファイル）で通常起動し、設定＞スタジオが開ける
- [ ] 最低ティアで通話参加・ステレオ音声・ミキサー操作が遅延なくできる
- [ ] 最低ティアの画面共有（854×480@15）が音声を落とさず継続する
- [ ] 負荷スパイクで自動劣化し、理由が表示され、負荷解消後に回復する
- [ ] 手動ロック中は負荷でもティアが変わらない
- [ ] 低スペックプリセット一操作で低ティア＋重い効果オフになる
- [ ] プラグインが警告目安を超えると警告が出るが自動無効化されない
- [ ] 予算表の各項目を計測方法どおりに測り、結果をティア／OS別に記録する

状態ラベル: 中核ロジック（ティア定義・検出・自動劣化・上限適用・警告）は
実装済み（`src/studio/QualityTier.ts`＋単体テスト、初回マシン検出IPC・圧力サンプリング・
設定UI・映像／メーター上限への適用まで配線済み）。実キャプチャ／エンコード経路への
メーターfps・PCMキュー・自動劣化反映は配線済み。レンダラ側encode/preview等のフック消費と予算・最低環境の実測は未検証。

## 9. Discord連携

- **公式Botのみ。self-bot禁止。**
- Botアカウント作成を前提に、API／トークン入力で設計する。
  トークンは平文でソース・ログ・設定に書かず、safeStorageで暗号化して
  ポータブルデータ内に保存する（ホスト鍵に紐付くため、別PCでは再入力が必要）。
- 招待URL生成・接続テスト・切断をアプリ内で完結させる。接続テストは
  トークン検証＋Bot情報＋参加サーバー読み取りで、招待URLは検証済み
  Client IDから基本の最小権限固定で生成できる（手入力も可。招待プリセット選択は無い）。
- **トークンのみで操作（2026-12-14）**: Discordモード設定画面でトークン入力
  （safeStorage暗号化）→接続テスト／切断→Bot情報・参加サーバー取得→
  Gatewayイベント受信＋RESTアクション。外部ホスティングは無く、
  オンラインは**このアプリ起動中のみ**であることをUIに明示する。
  トークンは平文・ログ・外部送信しない。エラーは平易な理由で表示する。
- **プレゼンスは不可視固定（2026-12-14）**: Botは常時オフライン表示
  （invisible、アクティビティなし）。設定項目にはせず、接続時・
  再接続（ready/resume）時に再適用する。不可視でもイベント／REST／
  ボイスは動作する。UIに常時オフライン表示である旨を明示する。
- **Discordモード画面（2026-12-14）**: Bot操作はユーザーエリアの
  「Discordモード」ボタンをクリックして専用画面へ遷移して行うのが主経路。
- **Discordモード設定画面（2026-12-14）**: APIトークン貼り付け（書き込み専用・
  safeStorage暗号化・削除・接続テスト）、Application/サーバー/ボイスID、
  基本最小権限固定の招待URL、通知ON/OFF、Discord送信ゲイン、手順・特権インテント案内を
  Discordモード内の設定画面（歯車、2ペイン＋検索、Escで戻る）に集約する。
  Fluxerデザインシステム基準・Discord骨格。設定＞スタジオには入口リンクのみ置き、
  トークン入力・操作パネル等の重複は置かない。
  画面にはログイン／状態、サーバー／チャンネル／メンバー、ボイス
  参加・退出・送信、メッセージ送信・削除・ピン・スレッド、
  モデレーション、チャンネル管理、招待・絵文字・イベント・
  ウェブフック、Bot DMを置き、「Fluxerに戻る」で復帰する。
  ミキサー・設定UIは保持する。
- **通知は常時受信（2026-12-14）**: トークン保存済み＋通知ON
  （既定ON）ならアプリ起動中にGatewayへ接続し、Discordモード外でも
  メンション／Bot DM／ボイス参加・退出をアプリ内通知（バッジ＋
  トースト）で受け取る。クリックでDiscordモードの該当
  サーバー／チャンネルを開く。明示切断時は通知も止まる。
- **特権インテント案内**: GuildMembers／GuildPresences／
  MessageContentは要求しない（未許可だとログイン自体が失敗する）。
  Discordモード設定画面の案内に置き、必要な機能は理由付きで
  無効化／注記する。Developer Portalで有効化した場合の扱いも明記する。
- 送信（ボイス参加・音声送信・投稿）は**明示的なユーザー操作でのみ**
  開始する。自動参加・自動投稿はしない（自動なのは通知用ログインのみ）。
- **DAVE E2EE必須**（Discord公式: 2026-03-01以降DAVE非対応接続は拒否）。
  非対応アダプタは拒否する。
- **公式Change Log追随（2026-12-14照合）**: ピン留めは2026-02-23以降
  専用権限 `PIN_MESSAGES`（`1<<51`）が必要で、メッセージ管理権限のみでは
  不可。能力表示・事前チェックはこれに追随する。招待URLは基本最小権限固定のため、ピン留め等の追加権限はDiscord側のロールで付与する。2026-11-16以降、Botに見えないチャンネルは列挙から
  除外されるため、見えないものは無いものとして扱わず権限案内を出す。
- Fluxer送信と同時可能で、片方の失敗が他方を落とさない。
- **Discordチャンネル表示・順序・速度（2026-12-14、順序は2026-12-15訂正）**: チャンネル一覧はFluxerのカテゴリ分類（ルート→カテゴリ、折りたたみ可）に準拠する。カテゴリはDiscordのposition順とし、ルート・カテゴリ内ともFluxerと同じくテキスト→ボイスの順に表示し、各種類内ではDiscordのposition順を正確に反映する（旧「カテゴリ内はposition通り混在」は置換）。未読・選択中・参加中が分かり、表示名のみでIDを出さない。読み込みはキャッシュ即表示＋背景更新、メンバー/概要は遅延、重複取得防止、プリフェッチで高速化し、REST回数を計測できること。状態: 実装済み（単体テスト確認）、実機表示確認未了。
- **Discordボイス送受信の実音声（2026-12-15）**: 参加（Ready）後に明示操作で
  Master OUT送信と受信を開始でき、送信はミキサーを閉じた
  Discord単独でもマイク入力を含み、受信は選択出力デバイスで実際に
  再生される（バイト計数のみは不可）。送信途切れでプレイヤーが止まった
  場合は理由を表示し再開始で復帰する。送信PCM量・プレイヤー状態・
  受信再生量を診断表示できる。
- **見えないチャンネルは非表示（2026-12-15）**: Botに「チャンネルを見る」
  権限（権限上書き含む）が無いチャンネルはDiscordモードに一切表示しない
  （名前・プレースホルダ含む）。カテゴリは自身が見えるか可視の子が
  1つ以上ある場合のみ表示。メンバー一覧・概要（イベント/ウェブフック/
  招待）でも隠れたチャンネルの名前・IDを漏らさない。
- **Discordボイス接続の確実性（2026-12-14）**: ボイスチャンネルへ実際に接続できること。接続完了（Ready）前に参加成功と表示せず、権限・満員・ライブラリ不足・DAVE等の失敗理由を平易に表示する。
- **Discord連携ライブラリ同梱（2026-12-14）**: discord.js/@discordjs/voice/DAVE/Opus/暗号等の連携ライブラリをポータブルビルドに正しく同梱し、欠けたらビルドで検出すること。
- **Discordメンバー同期（2026-12-14）**: メンバー一覧が実サーバーと同期すること（インテント有効時はイベント、無効時はRESTページング。プレゼンスは取得できた場合のみで偽らない）。
- **Botアクション操作（2026-12-14、範囲確定）**: Discordモード画面からBotにログインし、
  招待済みサーバーのチャンネル／メンバー／ロール／ボイス状態を一覧し、以下を操作できる。
  メッセージ送信・削除（自分のものは権限不要、他人のものはメッセージ管理権限）・
  ピン留め／解除・スレッド作成、キック／BAN／タイムアウト／ロール付与・剥奪、
  チャンネル作成・編集（名前／トピック／低速モード）・削除、招待リンク作成、
  絵文字一覧、イベント一覧、ウェブフック一覧／作成／削除、
  ボイス参加＋Master OUT送信（DAVE）＋ボイス受信（発言者・受信量表示、選択出力デバイスへ再生）、
  メンバー移動／ボイス切断、サーバーミュート／解除。
  権限はサーバー毎に計算して表示し、権限が無い操作は無効化して理由と対処
  （Discord側でロールに権限を足す／Botのロールを上げる）を出す。
  死んだボタンは置かない。破壊的操作（キック／BAN／削除／ロール変更等）は
  対象名を確認ダイアログで示してから実行し、監査ログ理由を付ける。
  ロール階層より上・サーバー所有者・Bot自身には操作できない。
- **1:1 DMはBot DMのみ（2026-12-14確定）**: 同じサーバーのユーザーへBotから直接DMする。
  専用サーバー・一時プライベートチャンネル・一時チャットは**作らない**。
  相手にはBotからのDMとして届き、相手がDMを閉じていると届かない。
  ユーザーID手入力でも共通サーバー所属を確認してから送る。
- **能力マトリクス（正直な分類）**:
  | 操作 | 分類 | 条件 |
  |---|---|---|
  | 一覧・メッセージ・モデレーション・チャンネル管理・招待・絵文字／イベント一覧・ウェブフック・ボイス送受信・移動／サーバーミュート・Bot DM | Bot可能 | Bot参加サーバー＋対応権限＋ロール階層内。メンバー全件／プレゼンス／本文は特権インテント（GuildMembers／GuildPresences／MessageContent）が必要なため要求せずベストエフォート表示 |
  | 自分のサーバー一覧（未参加含む） | OAuth2補助 | ユーザーOAuth2 `guilds` スコープで可能だが**必須ではなく将来の任意機能**（クライアントシークレット＋リダイレクト登録が必要）。当面はBot参加済み一覧＋招待URL |
  | フレンド一覧 | 承認必要 | `relationships.read` はSocial SDKでDiscord承認＋規約同意が必要。代替は同じサーバーのメンバー＋ユーザーID手入力。あるふりはしない |
  | グループDM／自分のDM読み書き／Bot未参加サーバー操作／階層より上への操作 | 公式APIで不可能 | self-bot禁止。代替は用意しない（1:1はBot DMのみ） |
- **招待は基本最小権限固定（2026-12-15、招待プリセット選択は削除）**: 表示・送信・履歴・接続・発言のみ。Administratorは決して要求しない。モデレーション／管理等の追加権限が必要な操作は、Discord側でBotのロールへ権限を足して有効化する。
- 状態: 実装済み（単体／構文確認）、実Discordサーバーでの確認は未了。

## 10. 一ウィンドウ設計（2026-12-14 統一）

全要件は**一ウィンドウ設計**で統一する。別ウィンドウは作らない。

- **本体設定＞スタジオタブ**: 機能ごとに集約し、導線は元の設定UI規則どおり左サイドバーのセクション一覧（セクションレジストリ）で示す。コンテンツ内の独自アンカーナビは置かない。
  順序（2026-12-14指定）: オーディオ設定内に入力（標準入力・DAW／アプリ入力・
  共有インプット）→処理（カスタム・プラグイン読み込み）→ミキサー→
  出力（標準出力・音声出力・Discord入口）→マイクテスト。
  （旧ルーティング節・総合テストは廃止。ルーティングマトリクスは持たない）
  次にビデオ設定内にカメラ入力→画面共有（範囲）→低スペック（品質ティア）→
  画質・送信（カメラ／共有画質・fps・ビットレート）→詳細。最後に通話動作。
  追加機能は標準設定の該当段階へ組み込み、別枠に並べない。
  各機能の設定はその機能のセクション内に集約し、二重管理しない。
- **通話画面下部ミキサー**: ミキサーフェーダーは通話画面**下部**に表示する
  （横並びチャンネルストリップ＋縦フェーダー＋メーター＋ミュート/ソロ）。
  表示/非表示ボタン（ショートカットは初期未割当、設定＞ショートカットで任意割当可）で開閉し、設定タブと同一プロファイルを共有する。
  パネル高さは上端ドラッグ／上下キー（Shiftで大きく、Home/Endで最小/最大、
  80〜1600px（下限は旧320pxの1/4）、ただし画面高の85%かつ上部96px確保が上限で、ドラッグハンドルと通話バーが常時届く。下限80pxでもヘッダーは到達可能でストリップは省略せず内部縦スクロール。ウィンドウ縮小時・保存値復元時に上限へクランプし、ハンドルのダブルクリックで既定高さに戻る）で可変でき、`settings.mixerPanelHeightPx` に
  保存・復元する。高さ不足時もセクションは省略せず、ストリップバンクが縦スクロールする。
- **ミキサーUIはPro Tools Mixウィンドウに機能的準拠する**（2026-12-14指定、
  スキル `protools_mixer_ui`。Avid素材はコピーせずFluxerテーマで独自描画。
  DAW共有のPro Tools特化削除とは別事項）。ストリップ順序: 色/種別→入力プリアンプ（Masterには無し）→Inserts A-J（10スロット表示、空き表示。チェーン容量は最大16段で11段目以降はインサート領域内スクロールで到達、フェーダー常時可視）→固定センド1系統（固定トラックからBus1宛てのみ。追加入力／Bus1／Masterにセンド欄なし。旧Sends A-Jは廃止）→I/O→Pan（C/L100/R100、Altクリック
  リセット）→フェーダー+メーター一体（+12dB最大、0dBユニティ明示、-inf、
  ユニティ付近で細かいテーパー、dB数値、Altクリック0dB、通常ドラッグ/
  キーボード）→Solo S/Mute M/入力モニター→トラック名。Masterはこのうちメーターと名前のみで、インサート／センド／I/O／Pan／操作可能フェーダー／Solo・Muteを表示しない。メーターはフェーダー
  トラベルと整列しスケールを間に置く（0〜-60dB、緑、-6dBから黄、クリップのみ赤、
  クリップラッチ、ピークホールド、クリックでクリア/Altクリックで全クリア、
  ステレオL/R別、ポストフェーダーメーター固定。ミキサーストライプにGRメーターは
  置かない（2026-12-14指定で削除。内蔵プラグインエディタ内のGR表示は維持））。Sendsは新規
  -INF開始、ポストフェーダー固定（固定トラック→Busの1系統のみ。
  旧Sends A-J・任意宛先センドは廃止）。
  Solo Safe（固定／追加入力／Bus1。MasterにはSolo・Muteなし）、マスター右端固定・
  やや幅広、ナロー統一（Wide/Narrow切替は§0.5削除決定により無く、保存済み`mixerNarrow`値は保持のみ）。下部パネルは高さ不足時も省略せず全セクションを表示し、バンク全体が縦スクロールする。設定タブと下部ミキサーは
  共通コンポーネント・同一プロファイル（soloSafe、
  入力プリアンプ%をプロファイルに保存する。セクション（ミキサープリセットは§0.5削除決定により置換済み。保存データは破壊せず保持）
  表示切替は無く全セクション常時表示でバンクがスクロールする）。
- §0.5最小構成の表示・警告・同期（両文書共通）: ストリップは固定／追加入力／
  Bus1／Masterの固定順で並び替え操作を表示せず、Bus1・Masterの改名操作も
  表示しない。Masterはインサート／パン／プリアンプ／操作可能フェーダー／
  Solo・Muteを持たずメーターのみとし、全体ミュート・PTTはMaster OUT直前で
  1回だけ効かせる。ミキサーはナロー統一・メーター固定サイズとし、
  Wide/Narrow切替・メーターボタン（Meters）・Wide Meters／Ctrl+メーターによる
  メーターサイズ変更は無い（保存済み`mixerNarrow`／`mixerWideMeters`値は
  保持のみで表示・配線しない）。ミキサープリセットも表示・配線せず、保存済み
  `mixerPresets`は切り捨て・整形・書き換えをせず保持のみとする
  （低スペックプリセットは別機能として維持）。
  ステレオBusの表示名は「Bus1」に統一し、フロントエンドとバックエンドは
  共有定数`STEREO_BUS_DISPLAY_NAME`を正として一致させる（ネイティブエンジンは
  `config.rs`の同名定数へ鏡写しし、変更時は両方を同時に変える。バックエンドの
  表示名・ログ・診断・エラー文も同じ表記を使う）。種別名「Bus」はカテゴリ名で
  あり表示名ではない。固定センドの二重化警告は実状態でのみ点灯し、センド／
  固定／Bus1のミュート・-60dB・無効、固定／Bus1プリアンプ0%、固定入力無効、
  他ストリップ／Bus1のソロで固定がゲートされる状態では点灯しない（ソロ実効
  条件はエンジンと一致させる）。固定／Bus1チェーン故障／プラグイン読込中でも点灯しない
  （.39最終チェック残件修正＋監査再判定残件修正、HEAD `de9bc3be` に含む・未ビルド・実機未検証）。Bus1入力サマリーも
  読込中のフィーダーを故障と同様に無音として外す。
  ミキサーのポップオーバー（警告詳細／インサート選択／I/O選択／センド／
  スロットメニュー等、パネル上部の警告詳細含む）は同時に1つだけ開き、選択を
  開くと警告詳細は閉じ、警告詳細を開くと選択側は閉じる。警告が消えたら警告
  詳細の開状態をリセットする。内蔵／外部プラグインエディタの独立ウィンドウは
  対象外で複数開ける。入力同期は世代管理し、古い非同期結果が新しい選択を
  巻き戻さず、標準側の明示変更で古いミキサーガードは解除される。仮ガードは
  例外時も残留せず、非仮ガード＋明示表示へ落ちて標準側で同じ機器を選べば
  回復できる（世代管理・例外時仮ガード残留の残件修正は.39最終チェック残件で
  未ビルド・実機未検証）。デバイス列挙エラーは所有者1か所だけで単一表示し、
  同じエラーを複数箇所へ重複表示しない（重複解消は同残件で未ビルド・
  実機未検証）。当時の状態（履歴。現行は§0.5冒頭1行）はWindows 2026.1215.39ビルド成功・GitHub
  アップロード済み・実機未検証で、.39最終チェック残件修正は未ビルドであり
  門合格ではない。
- **画面共有統合**: 取り込みを既存Fluxer画面共有と統合する。
  範囲取り込み（スクリーンショット式ドラッグ枠指定）、アプリケーション音声取り込み
  （WASAPIプロセスループバック・自プロセス除外、共有毎ON/OFF）、
  競合する第二の共有経路は作らない。
- **音声共有**: 自再生音を除外できるプロセスループバック（アプリ出力）、
  自再生音が乗っていないIF／TotalMixループバック入力ペア、および出力デバイスを
  画面共有（画面なし）で共有する。出力デバイスは再生先が既定経路かつ選択出力が
  非既定と分離証明できる場合のみ共有し、証明不能なら止めて理由を明示する。
  -12dB減衰再送はしない（§0.5確定構成が正、旧「のみ」記述は置換済み）。
  指定アウトプットを直接キャプチャし、ミキサールーティング・
  ストリップ操作・マスター・PTTを経由しない。開始/停止と
  アウトプット指定は画面共有ピッカーのスタジオタブから実行でき、
  ミキサーのAudioも同一状態の入口。共有先・トラック名の
  選択は無い。障害は画面共有・通話へ波及させない。
- **全設定項目のUI（2026-12-14指定）**: スタジオだけでなく全設定タブをFluxer準拠で
  統一する。カテゴリ（アカウント／アプリ設定／開発者）ごとにテーマ変数の
  アクセント色で色分けし、カテゴリ名・アイコン・選択時の太字＋アクセントバーでも
  判別できる（色だけに頼らない）。色はテーマ変数のみ（ハードコード禁止）、
  ライト／ダーク両方で読めること、フォーカス表示、セクション見出しの統一。
  ミキサー画面UIはこの対象外で変更しない。
- 矛盾解消: 旧別ウィンドウ設定、Pro Tools固有要件、エコー除去、常設内蔵処理
  （常設プリアンプ＋内蔵インサート4種を除く）、探索機能は廃止済みとして含めない（§11）。

### スタジオ設定と設定項目

- スタジオ設定は**本体アプリの設定画面内に「スタジオ」タブとして統合・単一化**する。Discord設定はDiscordモード設定画面に集約し、スタジオタブには入口リンクのみ置く（2026-12-14決定）。
  起動時の誘導表示で設定画面への導線を示す。
- 含むセクション:
  - DAW等のアウトプットは追加入力トラックのI/Oで選ぶ（DAW専用プリセット・
    検出／推奨表示は廃止）
  - ミキサー（固定／追加入力／Bus1のゲイン／パン／ミュート／ソロ、Masterはメーターのみ、保存）
  - VST3チェーン（最大16段。スキャン・追加・バイパス切替・並び替え・削除、
    ブラックリスト表示／解除、保存、レイテンシ表示）
  - 音声・配信設定、画質設定（下記）
  - 通話テスト（機能有効化）パネルは§0.5により削除済み
    （設定節・検索項目・検索語・死に経路なし。2026-12-14要望は置換済み）。
  - Discord（Discordモード設定画面への入口リンクのみ）
  - ポータブル状態表示
- 設定項目（プロファイルに保存され、ポータブルフォルダと一緒に移動する）:
  - デバイス サンプルレート（自動＝デバイス追従／44.1／48／96kHz。内部処理は常時48kHzステレオ）
  - Master単一トラック送信（設定項目なし）
  - 音楽用高音質プリセット（forceStereo・DTX無効）ON/OFF
  - レイテンシ補正（ms）
  - 無音警告（ASIO盲点）は固定ON・-70dB・3秒、電源猶予10秒、
    メーターfpsは品質ティア所有（いずれも設定項目ではない）
  - DAW入力チャンネルペア開始番号（Discord送信ゲインはDiscordモード設定画面）
  - 内蔵インサート4種（EQ/コンプ/ゲート/ゲイン（リミッター内蔵））のパラメータはスロット毎に保存
  - 映像・画質: 幅・高さ・fps・映像ビットレートは品質ティア所有の
    固定上限、音声は固定320kbps（設定項目ではない）
  - ミキサー: 固定／追加入力／Bus1の入力プリアンプ%/ゲイン/パン/ミュート/ソロ/モニター、
    追加入力の出力先（Master／Bus1／OFF）、固定センド（ポストフェーダー固定・Follow Main Pan）、Solo Safe（Master除く）、ピークホールド
    （ミキサープリセット・Wide/Narrowは§0.5削除決定により無く、保存値は保持のみ）
  - 共有インプット: 追加入力1本のみ（複数同時取り込みは廃止）、全体レイテンシ補正、
    デバイス再スキャン・実測レート（無音しきい値は固定-70dB。
    入力毎モノ／ステレオ切替 `source.mono` は削除済み）
  - 出力（Master OUT説明のみ。Master単一トラック・音楽プリセットONは固定。
    旧上限8・トラック割当は§0.5により置換済みで表示・配線しない）
  - 通話テスト有効化は§0.5により削除済みで設定項目・検索項目なし（セルフテスト／ステレオ確認も削除済み）
  - 画面共有: ドラッグ枠指定の範囲（前回範囲の表示のみ、数値・プリセット編集なし）、アプリ音声取り込み
  - 音声共有: 有効/無効＋指定アウトプット（画面共有・画面なし、直接出力）
  - エコー除去は削除済みで常時無効（設定項目なし）
  - 低スペック（§8.5）: 品質ティア（自動／高／バランス／低／最低）、手動ロック、
    重い効果オフ、検出値（コア数／RAM／GPU／ハードウェアエンコーダ）、現在のティア理由

### 10.5 アクティブUI簡素化・Pro Tools準拠詳細（2026-12-14 追加）

- 説明文は設定（スタジオタブ／Discordモード設定画面）内だけに集約する。ボイスチャンネル・Discordモード・ミキサー等のアクティブUIはラベル・値・状態のみで、説明段落を持たない。ミキサー下部の説明・Routes重複エリアは廃止。
- 設定の説明文は要約し端的に短くする（2026-12-14指定）: 原則1行。結果・制限・安全条件（ASIO無音、循環-12dB上限、ライセンス範囲外、パスワード入力禁止、トークン暗号化等）は落とさない。スタジオ／Discord設定の長文段落・手順・セクション説明を短縮済み。状態: 実装済み（構文確認）、実機表示確認未了。
- オーディオ／ビデオ設定への組み込み（2026-12-14指定）: 音声機能は標準オーディオ設定内へ入力→出力順（入力デバイス・音量／DAW・アプリ入力／共有インプット→カスタム処理／プラグイン読み込み→ミキサー→出力デバイス・音量／入室音／音声出力（オーディオ共有の開始・指定アウトプット含む）／Discord入口→マイクテスト（旧ルーティング節・出力・トラック割当・通話テストは§0.5により置換済みで表示しない））に表示し、映像機能は標準ビデオ設定内へ順序を意識して（カメラ入力・ミラー・テスト／エフェクト→画面共有の範囲→低スペック品質ティア→カメラ／共有画質・fps・ビットレート→詳細）表示する。標準設定UI／規則（SettingsSection・SettingsTabSection・レジストリ・サイドバー・スクロールスパイ・検索・ディープリンク・1行説明）に自然に統一し、同一プロファイル／同一状態の単一の正を維持する。セクションIDは不変で旧ディープリンクも解決する。スタジオ読込失敗／読込中でも標準オーディオ／ビデオ設定は表示する。非デスクトップも同じ入力→出力／入力→画質順。状態: 実装済み（構文・順序確認）、実機表示確認未了。
- 警告は「!」バッジ（件数付き、無警告時も場所を確保しレイアウトシフトなし）に格納し、開いたときだけ本文が読める。警告でフェーダー・ストリップが圧迫・再配置されない。
- ミキサー内ラベルは短縮形（Inserts/Sends/FMP/BYP/OFF等）、全文はホバー・フォーカスで表示。セクション表示切替は無く全セクション常時表示、高さ不足は内部縦スクロール。
- インサートはクリックしたスロット位置（A〜J表示、容量16）にそのまま入る。最上部への自動移動は禁止。No Insertで外すと空きウェルが残り位置・順序が保持される（空きはエンジンでスキップ）。
- 内蔵プラグイン（EQ/コンプ/ゲート/ゲイン（リミッター内蔵））の全パラメータは、外部VST3エディタと挙動を統一した独立ポップアップ窓で編集でき、保存・Undo対象（2026-12-15）。スロット毎に複数同時表示可、背景幕なしでミキサー操作を続けられ、開いているスロットの再クリック／Enterは閉じず前面化、ヘッダードラッグで移動し、右・下はヘッダーを掴める96×48pxを残して画面外へ寄せられ（通話・設定内ミキサー・Discordモード共通）、位置は外部エディタと同じ `pluginEditorPositions` へスロット単位で保存し、×／Esc／スロットメニュー「ポップアップを閉じる」で閉じ、並び替えでは窓がスロットに追随し、削除・外部への置換で閉じる。窓ヘッダーはトラック名・位置選択・置き換え・閉じる、フッタはBYP・OFF・Compare。VST3も同じ入口（クリック／Enter／メニュー「エディタ」）で起動・前面化し、バイパス・無効化も共通。
- 操作中の画面ガタつき防止（2026-12-15）: メニュー／ピッカー／数値入力／警告のフォーカスは `preventScroll` で祖先スクローラーを動かさない。バンク・インサート領域・ピッカー・メニュー・ポップアップ・パネルヘッダーは `scrollbar-gutter: stable` でスクロールバー出現時の横ずれを防ぐ。パネルヘッダーは折り返さず横スクロールとし、保存状態／Audio表示の変化でバンクを押し下げない。トラック色パレットはストリップ内展開ではなく浮動表示とし、下のセクションを押し下げない。状態: 実装済み（単体テスト・構文確認）、実機確認未了。
- マスタートラックのレイテンシー表示（2026-12-15、§0.5で分散配置へ更新）: Master上部は見出しとI/O検出だけとし、内訳はMasterの空きインサート欄へ1項目1行で分散表示する。推定は送信経路（ネットワーク／Opus／受信側除く）、実測はキャプチャ滞留で、ホバー／ariaでキャプチャ・ブロック・プラグイン・補正・再生の内訳、ティック遅れ実測、非ゼロ／失敗プラグイン別申告値を示す。数値は等幅・固定桁、欄は固定高とし値変化でレイアウトを動かさない。ヘッダーと各ストリップ状態行の重複レイテンシー表示は置かず、マスター欄を正とする。状態: 実装済み（単体テスト・構文確認）、実機確認未了。
- I/O検出ボタンの集約（2026-12-15）: Master上部の見出し欄に「I/O検出」ボタンを置き、①入力デバイス②出力デバイスのループバック③アプリ出力（DAW）を一括再列挙して固定／追加入力のI/O選択へ反映する（Bus1はIN欄にBus1と表示し、MasterにI/Oは無い。列挙エラーは所有者1か所だけで単一表示する）。各ストリップI/O欄の再検出ボタンは置かない。状態は同欄に件数（`INn OUTn APPn`）・検出中・未検出・エラー（!付き、前回件数と現在の入力は保持）を表示し、詳細はホバー／aria。状態変化でレイアウトを動かさない。設定＞スタジオの旧DAW複数選択リスト取得用検出は廃止し、追加入力1本のI/O選択へ一本化する。状態: 実装済み（単体テスト・構文確認）、実機確認未了。
- Pan Depthは廃止し-3dB固定（2026-12-15指定）。設定項目・プロファイル項目は無く、旧値は移行時に無視・削除する（旧ストリップ毎depthはバランストリム＋ゲインへ畳み込み、音を保つ）。
- デュアルパン＋ステレオメーター＋ステレオ受信（2026-12-14、全OS共通）: 追加入力／Bus1はL/R各ノブ（既定L100/R100、Altクリックで各既定へ、像の狭小可）、固定トラックは単一パン。マスターはPro Tools同様パンノブ無し（マスターパンは機能自体を削除。旧値は移行時に削除し不適用）。旧単一パンはバランスとして保持し移行で音不変・可逆（Pan Depthは-3dB固定、新規はL100/R100でユニティ）。FMPはメインデュアルパンに追従（ポストフェーダータップは適用済みで二重掛けなし）、固定-3dBのパン法則は各ノブに適用。メーターはステレオL/R別（ピーク・クリップ各ch、ポストフェーダー固定、null安全）、声は1本、Bus1／Masterはポストフェーダー実測を二重加算しない。受信はモノラル化禁止: WebAudio destination／マスターソフトクリップ／出力ルーティングを明示2ch、mesh Opusはstereo=1＋sprop-stereo=1で交渉、LiveKitはforceStereo送信＋ブラウザ交渉（SDP改変なし）、リモート毎L/Rレベルをスプリッタで計測（マイク以外もメーターのみ、発話判定はマイクのみ）。実機受信分離は未検証。
- Mix Window監査（2026-12-14）: 1機能1コントロール。セクション見出し・状態文・I/O注記・下部Routes・再読込・Safeボタン・×削除・Compare重複を除去し、位置・名前・色で示す。警告は!バッジのみ。表示はナロー統一・メーター固定サイズとし、Wide/Narrow切替・メーターボタン（Meters）・Wide Meters／Ctrl+メーターによるメーターサイズ変更は無い（いずれも2026-12-15削除決定、§0.5により置換済み。保存済み`mixerNarrow`／`mixerWideMeters`値は保持のみで表示・配線しない）・Peak（Window 1-4構成保存は2026-12-15削除、表示状態は単一保存）。修飾文法: Alt=既定値/全ストリップ割当、Alt+Shift=選択ストリップ（名前クリック選択）、Ctrl=バイパス/Solo Safe（ドラッグ微調整なし）、Ctrl+Alt=インサート無効化、Altドラッグ=コピー、メータークリック=クリア、Alt+メーター=全クリア。VCA／グループ連動は2026-12-15指定で全面削除（旧オフセットは移行時に各メンバー `gainDb` へ焼き込み、退避フィールドも削除）。固定トラック名右クリックでFreeze/Unfreeze（有効状態保存・可逆）。説明は設定のみ、アクティブ面は状態のみ。実機ジェスチャ未検証。
- VCA／グループフェーダー連動・Ctrlクラッチは全面削除（2026-12-15）。各フェーダーは自ストリップのみ変更し、旧VCAオフセットは移行時に実効値をメンバー `gainDb` へ焼き込んで音を保つ。FMP表示、Solo Safe・バイパス≠無効化・遅延申告・メーター一体型は従来どおり。
- 全操作可逆（Undo/Redo、バイパス/無効化は状態保持）、キーボード同等操作（Enterでパラメータ/エディタ、Escで閉じる等）。
- 全画面整理（ui_declutter、2026-12-14）: 各要素を残す/短縮/移動/統合/開閉/削除で判定。アクティブ面はラベル・値・状態・操作のみ、警告は!バッジ、説明は設定の1箇所、1セクション1主操作、段階的開示、最短ラベル、入れ子フレーム禁止、色は意味のみ。Discordモードはカード枠廃止（区切りのみ）、メンバー/チャンネル/DMとメンバー一覧・概要は開閉式、ラベル短縮、主操作（ログイン）は強調色。ミキサー表示コントロールはヘッダー1行へ統合。設定スタジオは初期展開を画面共有/ミキサーの2節のみとし他は開閉式（ナビ選択で開いて移動）、節名短縮。機能・状態・警告は削除しない。実機未検証。
- Discord準拠UI（discord_style_ui、2026-12-14）: チャット面はDiscord慣習（サーバーレール、チャンネルサイドバー、グループ化メッセージ、ホバー操作、リアクション、返信、日付区切り、入力中、ボイス参加者の字下げ＋発話リング、タイルグリッド＋下部操作・赤い切断、設定2ペイン＋検索＋Esc、右クリック、ツールチップ）、ミキサーはPro Tools、説明は設定のみ。Discordモードも同じ骨格（レール＝Discordサーバー、サイドバー＝#/🔊チャンネル＋ボイス参加者字下げ、中央＝操作、ミキサー分割）。隠れた配置・死に操作・名称不統一・レイアウトシフトを修正対象とする。
- DiscordモードUI（2026-12-14指定）: Fluxerデザインシステム（テーマ変数・書体・角丸・影・部品）を基準とし、骨格・配置・慣習のみDiscordに寄せる（サーバーレール／チャンネルサイドバー／中央操作／右メンバー一覧／左下ユーザーパネル、ボイス参加者字下げ）。色・面・選択・入力はFluxer変数（tertiary/secondary/channel-header/modifier-selected/textarea）を使いハードコードしない。ウィンドウバー予約とミキサー分割（Pro Tools）は維持。狭幅ではメンバー一覧・サイドバーを畳む。左上戻るボタンの矢印はアイコン1つのみ（文字の「←」を重ねない）。画面真ん中の操作・メッセージ表示は基本格納し、Discordモードへ入るたび既定で閉じる。格納時はFluxerのチャンネル分けをベースにした左サイドバー（カテゴリ／DM／テキスト／ボイス、表示名）へ幅を渡し、中央は選択先・参加中ボイス・状態と「操作を開く」だけを残す。テキスト／ボイスチャンネル・DM・通知先を選ぶと中央が開き、ヘッダーの「格納／操作を開く」（aria-expanded）で手動開閉できる。手動で格納した状態は次の選択まで維持する。設定画面は対象外。状態: 実装済み（構文確認）、実機表示確認未了。
- Discordモード表示名（2026-12-14指定）: 基本的にID表示ではなく分かりやすい名前で表示する。サーバー（アイコン＋名前）／テキスト・ボイスチャンネル（#／🔊＋名前、参加中チャンネルも名前）／メンバー・Bot・メッセージ著者はDiscord/Fluxer式ユーザー行（アバター＋表示名＋@ユーザー名／ステータス。ステータスは取得できた場合のみ、無ければボイス参加チャンネル名・Bot・所有者を表示）／ロール（名前＋人数）／イベント・ウェブフック・招待（名前＋対象チャンネル名、招待コードは前面に出さない）。名前が解決できない場合も生IDを出さず「メンバー」「チャンネル」等の一般名にする。IDは折りたたんだ「詳細（IDを直接指定）」入力とDM直接入力、ツールチップ内のみで、現在の指定は名前で併記する。状態: 実装済み（構文確認）、実機表示確認未了。
- Discordモード使用感（2026-12-14指定）: 使用感はなるべくFluxerを保つ（DM欄含む）。左サイドバーにDM一覧（アバター＋表示名＋@ユーザー名/ステータス、選択ハイライト、クリックで相手選択＋入力欄へフォーカス、メンバー一覧ダブルクリックでもDM開始）、下部固定の単一コンポーザー（DM時は「@名前へメッセージを送信」、チャンネル時は「#名前へメッセージを送信」、Enter送信・Shift+Enter改行・IME変換中Enterは送信しない、送信確認なし、失敗時は下書き復元、送信後は履歴再取得、1800字超で文字数表示）。メッセージ行はホバー/フォーカスでピン・削除のクイック操作、右クリックメニュー（ピン留め/解除・削除は赤、Esc/外側クリックで閉じる）、クリック/Enter/Space選択＋選択ハイライト、上下矢印でメッセージ・レール・サイドバー・メンバー一覧を移動（Home/End含む）、履歴は最新へスクロール。DMのID直接入力は「詳細」折りたたみへ後退。色・面・角丸・影はFluxerデザインシステム変数のみ、内容はDiscordの名前表示。状態: 実装済み（構文確認）、実機操作確認未了。
- DiscordモードUXのFluxer化（2026-12-15指定）: ナビゲーションはレール／サイドバー／メンバー一覧のみとし、中央カードのサーバー・ボイス・テキスト・メンバー・メッセージ選択セレクト（重複入口）は廃止して選択状態の表示のみにする。リストはFluxer本体のロービングフォーカス（1リスト1タブストップ、矢印／Home／End、選択が入口、`aria-current="page"`）、ツールチップは標準Tooltip部品（ネイティブtitle全廃、無効理由も表示＋aria-label）、右クリックメニューはサーバー／チャンネル／DM／メンバー／メッセージ全てに用意し矢印キー移動・フォーカス復帰付き。割当済みショートカット（チャンネル／サーバー／未読／メンション移動、テキストエリアフォーカス、コンテキストメニュー）はDiscordモード表示中はDiscord側に作用し、背後のFluxerを動かさない（標準割当は空のまま）。DM／チャンネルの下書きは宛先別に保持し、送信失敗時はその宛先へ復元。メッセージはFluxer本体のSafeMarkdownで描画し、Discordメンション（ユーザー／チャンネル／ロール／カスタム絵文字／タイムスタンプ）は表示名へ解決して生IDを出さない。トピックもMarkdown表示。日付区切り、ローカル時刻、5分以内の同一著者グループ化、最下部にいる時だけ追従＋「新しいメッセージ」ピル、空／読み込み状態を持つ。ボイスはFluxer本体と同じくシングルクリック／Enter／Spaceで選択と同時に参加し（参加中チャンネルは開くだけ、別チャンネルは移動、接続中の再参加はしない）、参加前確認はFluxerのアクセシビリティ設定「ボイスチャンネル参加前に確認」が有効な場合のみ、ダブルクリック必須設定が有効な場合のみシングルクリックは選択・ダブルクリックで参加する。右クリック「ボイスに参加」と中央の参加ボタンも同じ参加経路。チャンネル選択はテキスト／ボイス／DMで一系統とし、サーバー切替で前サーバーの選択を持ち越さない（参加中サーバーへ戻ると参加中チャンネルを選択）。通話タイル（発話リング・プレゼンス・ミュート表示）＋丸型コントロール（Master OUT送信／受信トグル、退出は赤）、サイドバー下部に接続パネル（参加中チャンネル・送信・退出）を常設し中央格納中も操作できる。参加だけでは送受信を開始しない（明示操作）。ボイス状態行に送信PCM量・プレイヤー状態・受信／再生量の診断を表示。狭幅でもサイドバーは消さず縮小し、メンバー一覧が先に畳まれる。初期フォーカスは選択サーバー、閉じたらDiscordモードボタンへフォーカス復帰、Escはメニュー＞設定＞ミキサー＞モードの順。状態: 実装済み（構文・型確認、変更ファイルのtscエラーなし）、実機操作確認未了。
- ウィンドウバー予約（2026-12-14）: 上部Fluxerウィンドウバーは予約領域。内容・操作・パネル・オーバーレイ・分割・ミキサーは重ならず圧縮せず、レイアウトはバー下から開始。高さは下側から取る。ドラッグ・タイトル・ウィンドウ操作は常にクリック可能。`--window-bar-reserved`（ネイティブ時32px）でDiscordモード、ミキサー高さ上限、オーバーレイ、PiP、着信、通話全画面、設定モーダルをバー下へ配置。
- ミキサー模倣（protools_mixer_mimicry＋protools_mixer_ux_mimicry、2026-12-14、全OS共通）: 一続きの暗いコンソール面、髪線区切り、カード・隙間・影・装飾グラデーションなし。ストリップはナロー統一幅（Masterのみ広く右固定。Wide/Narrow切替は無い）、セクション固定高で全ストリップ横整列（欠落セクションは同高空白）、空きスロットは凹みウェル、バイパスは減光、無効化は灰色斜体、（Preセンド表示は廃止）フェーダー溝＋中心線キャップ＋スケール、メーター緑／黄（-6dB〜）／赤はクリップのみ＋ラッチ、小型四角ボタン（S黄・M橙・I緑）、名前プレートはトラック色。Avid素材は使わない。操作は直接操作・修飾文法統一（Alt既定/全割当、Alt+Shift選択、Ctrlバイパス/センドミュート/Solo Safe（ドラッグ微調整なし）、Ctrl+Alt無効化、Altドラッグ複製、メータークリック消去）、適用ボタンなし即時反映、Undo/Redo＋Compare A/B、警告!バッジで静かな面、配置・幅・高さ・分割割合を保存復元、通話/Discordとも分割表示。各タスク1ジェスチャ/1メニューで到達。実機ピクセル/ジェスチャ未検証。
- ミキサー操作感改善（2026-12-14）: フェーダーは掴んだ位置からの相対ドラッグでクリック位置へ音量が飛ばず、ドラッグ中のみ0dB近傍（±0.25dB）へ軽く吸着、Altクリック／ダブルクリックで0dB。パン中央・プリアンプ100%もドラッグ中のみ軽く吸着。修飾キーによるドラッグ微調整はユーザー決定で廃止を維持（Pro Tools一般論より優先）。パン／プリアンプ数値は1クリックで入力。空きスロットはホバー／フォーカスで＋表示。Escは内側（メニュー／ポップオーバー／文字編集）から閉じ、素のEscでのみミキサーを閉じる。ホバー／ドラッグ中／押下の状態表示はレイアウトを動かさない。実機ジェスチャ未検証。
- UI/UX統合監査（ui_ux傘、2026-12-14）: 優先順位は正文書＞表面最新決定＞表面所有スキル＞共通不変条件。修正: ミキサーポップオーバー/メニュー/背景をウィンドウバー下へクランプ、メニュー矢印/Home/End/Escキーボード、Discordモード説明文を設定へ移動、Discord開閉状態を保存復元、エンジン/保存状態に完全なaria-label。警告!バッジ・説明は設定・可逆・状態可読・配置保存・キーボード同等を維持。実機スクリーンショット/キーボード未検証。


## 10.5 重複機能の選択統合（2026-12-14）

標準機能と追加機能が重複する場合、安定した側を単一の正とし、もう一方は削除または同一状態への入口に限定する。入口の多さ自体は重複ではない（同一状態・同一操作の文脈別入口は発見可能性として残す）。別状態で同じ言葉を使うものは統合または対象明示する。

| 領域 | 単一の正 | 整理 |
|---|---|---|
| 画面/アプリ/カメラ/範囲共有の開始・切替・停止 | 画面共有ピッカー＋標準開始フロー | 設定内の第二ピッカー（ソース列挙・開始・停止）削除。範囲指定はピッカーのドラッグ枠のみ、設定は前回範囲表示のみ |
| アプリ音声 | 標準 `VoiceSettings.shareAppAudio` | スタジオ旧 `screenShareAppAudio` は移行時に削除。旧OFFはmain実行時ヒントとしてピッカー表示時に一度だけ標準OFFへ移行し、消費後は再び拒否しない（音声が復活しない） |
| 通常画面共有画質 | 標準ビデオ設定 | 映像上限は品質ティア。音声ビットレートは固定320kbps |
| 映像幅/高さ/fps/映像ビットレート/メーターfps | 品質ティア | 手動エディタ削除。現在値は低スペック節に表示。音声ビットレートも固定320kbps |
| レイテンシ補正・DAWチャンネルペア | 全体値（ネイティブエンジンが実際に読む） | 未配線の入力毎エディタと共有先セレクタ削除。無音しきい値は固定-70dB／3秒でエディタ無し、旧入力毎値は移行時に削除 |
| Bus1音量/ミュート | ミキサーのBus1ストリップ | ルーティング節・ルーティングマトリクスは廃止（俯瞰としても残さない） |
| 内蔵プラグイン編集 | 独立ポップアップ窓（外部エディタと挙動統一） | 到達不能だった設定側編集器（EQカーブ含む）削除 |
| テスト | （節なし） | 通話テスト有効化は§0.5により節・検索ごと削除。セルフテスト／ステレオ確認も2026-12-15削除、マイクテストは最終出力モニターを維持 |
| 保存 | 自動保存（即時反映） | 冗長な保存ボタン削除。初期化は確認＋Undo付きで残す |
| 設定ナビ | レジストリ＝本文順 | 共有インプットを登録（ルーティング節は廃止）。音声・配信は音声出力へ（旧トラック割当は置換済み）、インサート全体はミキサーへ、通話テスト節は§0.5により登録・検索ごと削除 |

残す意図的入口（同一状態）: 通話バー/左下のミュート・スピーカーミュート・PTT、キャレット/右クリックの音声メニュー、設定と通話メニューのデバイス・音量、設定/ピッカー/共有中メニューの画質、ミキサー開閉3箇所、音声共有開始・停止とアウトプット指定は画面共有ピッカーのスタジオタブとミキサーAudio（同一プロファイル状態）、PTTキー記録はキーバインド設定のみ（音声設定は現在値表示＋移動）、設定内ミキサー（通話外の発見可能性、同一プロファイル）。
別物として残し対象を明示する: 固定トラックM≠自分ミュート（MasterにMuteは無く、全体ミュート・PTTはMaster OUT直前で1回）、トラックOFF≠ミュート、相手音量（標準）≠ミキサー、Discord通知≠Fluxer通知、標準入出力音量とミキサーのプリアンプ/フェーダー（別段）。
上記未解決項目は2026-12-14深夜の最終統合で全て統合・修正済み（下記「最終統合」節が正）。実機確認は未了。

## 11. 削除対象（同梱しない）

- Plutoniumショップへの案内・購入誘導・nagbar、Payments／Subscriptions／OperatorPass設定タブ。
- **起動時のフォントお知らせの全面削除（2026-12-14要望）**: Windowsのシステム
  フォント化を知らせるnagbarを表示しない。表示条件・nagbar種別・コンポーネント・
  既読保存値（`nagbarDismissed`）を削除し、既存保存値は読まない。フォント切替
  設定（Fluxer Sansを使うかどうか）自体は設定内に残す。状態: 実装済み、実機未確認。
- **VC接続時の左プロフィール欄上のカメラON／画面共有部分の削除
  （2026-12-14要望）**: ボイスチャンネル接続時に左下プロフィール欄の上に
  表示される接続パネル下部のカメラON／画面共有ボタン列
  （`LocalParticipantControls`）を表示しない。接続状態・チャンネル名・
  切断等の接続パネル自体は残す。
- **カメラは画面共有へ集約（2026-12-14指定）**: 通話バー・チャンネル
  ヘッダーのビデオ通話ボタン・モバイルロビー・右クリックのカメラ
  プレビュー等、元のカメラボタンは全て削除し、カメラ開始／停止は
  画面共有ピッカーのカメラタブ内でのみ行う。通話バーはミキサー
  アイコンの右隣に画面共有1つだけを置き（カメラON時も同ボタンが
  アクティブ表示）、ピッカーはアプリ（ウィンドウ）／画面（システム）／
  カメラ／スタジオ（範囲・オーディオ共有・アプリ音声）を
  選択して開始できる。
  状態: 実装済み、実機未確認。
- **Discord-Fluxerブリッジの全面削除（2026-12-14）**: チャンネル
  対応付け・双方向中継・テンプレート取り込み・自動提案を同梱しない
  （§9の置換済み項）。Discordモード／Bot／Master OUTのDiscordボイス送信（門4）は残す。
- ギフト機能、ネコ機能。例外: 過去メッセージに残る旧ギフトリンクの
  表示のみ残り得るが、ギフト機能・購入導線は同梱しない。
- アプリ内ヘルプセンター（開発ドキュメント・README・リリースノートは対象外。インライン説明は残す）。
- 内蔵ノイズ抑制（モデル・ワーカー・依存含む）。ユーザーのVST3による処理は禁止対象ではない。
- **内蔵エコー除去（AEC）の全面削除**（2026-12-14要望）: マイクキャプチャの
  echoCancellationは常時false、設定UIのトグル・保存値は削除。自プロセス再生音の
  除外（エコーバック防止、§4-2）はキャプチャ除外であり削除対象ではなく維持する。
- 旧内蔵Voice FX一式の常設化（§6の常設プリアンプと内蔵インサート4種以外は同梱しない）。
- **コミュニティを探す（探索／Discovery）機能の全面撤廃**（2026-12-14 要望）:
  探索ページ・ルート・ナビボタン・ギルド探索掲載タブ・参加導線を削除する。
  ログイン先インスタンス解決（インスタンス探索）と、掲載中ギルドに対する
  DISCOVERABLEモデレーション制約は対象外として残す。
- プレミアム権限ゲート自体は残す。
- **公式アップデート機能の全面除去（2026-12-14要望）**: Velopack（依存・起動フック・
  梱包同梱）、Electron autoUpdater、シェル自己更新（AppImage含む）、デスクトップ
  アップデートのゲート／ポーリング／プロンプト／IPC／preload API、メニュー／トレイの
  「アップデートを確認」、レンダラのアップデート確認・モーダル・クラッシュ画面の
  更新確認、自動アップデート設定を削除する。モジュールシステムはローカル同梱／
  インストール済みモジュールでの起動のみとし、更新サーバへ接続しない
  （オンデマンドのモジュール取得も無効）。バージョン表示自体は残す。
  更新は手動ZIP置換とし、`data/` は保持する（§3）。
- **canary／developmentチャンネルの全面除去・stable単一化（2026-12-14要望）**:
  本ポータブル版はstable単一チャンネルとし、canary／developmentの分岐・URL
  （`web.canary.fluxer.app`等）・識別子テーブル（app ID／データフォルダ／
  プロトコル／トレイGUID／ログdebugレベル）・アイコン資産
  （`icons-canary`／`icons-development`）・macOS entitlements／プロビジョニング
  プロファイル・Linux canaryパッケージ定義（Flatpak／Arch／RPM掃除）を削除する。
  `BUILD_CHANNEL` はstable以外をビルドエラーとし、レンダラ既定値もstableにする
  （従来既定はcanaryだった）。**stableのデータフォルダ名（`data/fluxer/`）・
  app ID・プロトコルは不変**で既存データを引き継ぐ。他チャンネル公式版の
  `.desktop` エントリ名と自プロセス除外用の製品名認識のみ、共存保護として残す。
  モジュール更新（アプリ内UI更新）はネットワーク経路自体を削除し
  （マニフェスト取得・パッケージDL／インストール・ステージング・ロールアウト・
  オンデマンド取得）、同梱／インストール済みローカルモジュールのみで起動する。
- **タスクトレイ常駐の廃止・閉じるボタンで終了を標準化（2026-12-14要望）**:
  閉じるボタン（全プラットフォーム、macOSの閉じて隠す挙動含む）でアプリを終了する。
  トレイアイコン表示／最小化でトレイ／閉じてトレイ／起動時にトレイへ最小化の
  設定UIは削除し、保存済みの有効値も無効として移行する。トレイアイコンは生成しない。
  終了時はスタジオエンジンとDiscord Botも停止する。二重起動時は既存ウィンドウを表示する。
- **セルフテスト／ステレオテストの全面削除（2026-12-15指定）**: 設定UIの
  実行ボタン・結果表示、preloadブリッジ、設定検索キーワード、ステレオ固定設定
  （`stereoTestLeftHz`等4件）、`StereoCheck`モジュールを削除する。固定設定は
  10件＋ティア所有5件＝計15件。マイクテスト最終出力モニターは維持（通話テスト有効化は§0.5により削除済み）。
  main側IPCハンドラ（`fluxer-studio:self-test`）も撤去済み。
- **シーン機能・DAW共有専用構造・出力プリアンプ・Pre/Post・VCA・Dry/Wet・
  マスターパン・Pan Depth設定・`source.mono`** は削除済みとして同梱しない
  （旧プロファイル値は移行時に削除し再保存しない）。

- **クイックスイッチャーの全面削除（2026-12-14要望）**: Ctrl+K／
  Ctrl+Shift+K（他アカウント検索）を含むクイックスイッチャー機能を
  同梱しない。モーダル／モバイルボトムシート、DM一覧の入口
  （デスクトップヘッダー／モバイル検索ボタン）とスケルトン、キー割当
  アクション（`nav_quick_switcher`／`nav_quick_switcher_accounts`）と
  既定割当・ハンドラ・設定表示順・設定検索キーワード、状態ストアと
  候補生成・結果変換・選択、起動時プリロード、ポータル、ゲートウェイ
  イベントからの再計算、開閉ガード、専用翻訳文字列を削除する。
  保存済みカスタム割当に残る旧アクションは初期化・同期適用時に除去する。
  他のアクション（ミュート、スタジオ系、メッセージ検索、
  アカウント切替等）は初期未割当のまま割当可能として残し、メッセージ検索・転送先検索・他アカウント
  受信トレイは維持する。

## 12. 受け入れテスト

実機項目はWindows実機で検証する。単体で確認できるものはその旨を明記する。
音声再設計の受入は§0.5の門0〜門5を順に通すこととし、以下の旧項目は
該当する門で配線・表示された範囲にだけ適用する。表示されていない機能の
受入を先取りして合格扱いにしない。門0では標準参加／切断／再接続／
デバイス切替／相手音声／標準マイク送信／マイクテスト（標準入力）と、
使えないミキサー／ルーティング／プラグイン／Master／Discord送信／
入力音量／VADしきい値／手動テストが表示されないことを確認する。

- [ ] 左右に振ったトーンが相手側でステレオのまま届く
- [ ] アプリ内ステレオ確認テストは無く（2026-12-15削除）、ステレオ到達は
  相手側実測（上項）で確認する。マイクテストは門0では標準入力を、門1以降は
  最終出力（Master OUT）を選択出力デバイスでモニターできる
- [ ] ASIO出力のDAWをWASAPIループバックで選ぶと無音警告が出る
- [ ] 入力選択に①入力デバイス②出力デバイスのループバック③アプリ出力（DAWアプリ）が
  並び、追加入力トラック1本で②③のDAW出力を取り込める（門2、実DAW確認は未了）
- [ ] 相手の声がエコーバックしない
- [ ] プラグインをクラッシュさせても通話が継続する
- [ ] 44.1kHz、48kHz、96kHzの切り替えで落ちない
- [ ] 96kHzデバイス入力で無音・ノイズ・ピッチずれが起きない
- [ ] 通話外でプラグインが全バイパス＋アンロードされCPU/メモリを占有しない
- [ ] ポータブルフォルダを移動・ドライブレター変更しても設定とプラグインパスが追従する
- [ ] 書き込み不可メディアで案内が出て、黙って通常モードにならない
- [ ] USB・日本語／空白／長いパス・読み取り専用メディアで起動と案内が正しい
- [ ] `fluxer://` ハンドラがホストへ登録されず、tempがポータブル内に閉じている
- [ ] 追加入力の出力先（Master／Bus1／OFF）と固定センドが保存・復元され、
  出力→入力割当（出力ループバック/アプリ出力）が警告なく通り、循環時のみ
  経路表示・実効ゲイン-12dB上限・ワンクリックミュートが出て割当が保持される
  （Bus出力・任意ルーティングは無い。単体テスト済み、実機未了）
- [ ] シーン機能が無く、旧プロファイルのシーン値は無視され再保存されない
- [ ] Discord Botへ接続・送信でき、失敗してもFluxer通話が継続する
- Discordモードでもミキサー表示可（全OS共通）: ヘッダーのミキサーボタン／割当済みの場合のミキサーショートカットで同一プロファイルのミキサーを下部に分割表示し、Discord画面が上部へ縮小する（被らない）。割合は通話画面と共通で保存。Escはミキサー優先で閉じる。
- [ ] Discordモードボタンで専用画面へ遷移し、「Fluxerに戻る」で復帰できる
- [ ] Discordモードの中央表示は既定で格納され、チャンネル／DM／通知先の選択または「操作を開く」で開き、「格納」で閉じられる
- [ ] Discordモードはレール／サイドバー／メンバー一覧だけで移動でき、割当済み移動ショートカットがDiscord側に作用し、右クリックメニューと標準ツールチップが全行で使える
- [ ] Discordモードのボイスチャンネルはシングルクリック／Enterで参加でき、Fluxerのダブルクリック必須・参加前確認設定が有効な場合のみその挙動になり、参加中クリックで再参加・退出しない
- [ ] Botに見えないチャンネル（ViewChannelなし・上書き含む）は一覧・カテゴリ・概要のどこにも出ない
- [ ] DiscordメッセージのMarkdown（太字・コード・引用・リンク等）とメンション表示名がFluxer表示で読め、生IDが出ない
- [ ] Discordボイス参加後、Master OUT送信でMaster OUTの音が相手に届き、受信音が選択出力デバイスから聞こえる（診断量が増える）
- [ ] Discordモード外でもメンション／Bot DM／ボイス通知を受け取り、クリックで該当チャンネルを開ける
- [ ] Botは常時オフライン表示（不可視）で、不可視のままイベント／REST／ボイスが動作し、再接続後も不可視が維持される
- [ ] トークンのみで接続テスト→Bot情報・参加サーバー取得→招待URL生成ができ、アプリ終了でオフラインになる
- [ ] Botアクション: 一覧（チャンネル／メンバー／ロール／ボイス状態）、メッセージ削除／ピン／
  スレッド、キック／BAN／タイムアウト／ロール、チャンネル管理、招待、絵文字／イベント一覧、
  ウェブフック、ボイス送受信、移動／サーバーミュート、Bot DMが権限・階層どおりに動き、
  権限不足は理由＋対処表示で無効化される。グループDM・フレンド一覧・一時チャンネルは無い
- [ ] Botログインで招待済みサーバー／チャンネル／メンバー（ボイス状態）が一覧でき、
  選択したボイスチャンネルへ確認後に参加／退出、Master OUT送信開始／停止、
  テキストチャンネルへ確認後にメッセージ送信、直近メッセージ表示ができる。
  フレンド一覧・DMが見えない旨と特権インテント未使用の限界がUIに表示される
- [ ] 削除対象（Plutonium誘導・ギフト・ネコ・ヘルプ・内蔵ノイズ抑制・探索）が同梱されていない
- [ ] Discord-Fluxerブリッジ（対応付け・中継・テンプレート）が無く、旧プロファイルの対応付けは無視・除去され、Discordモード／Bot／Master OUT送信は動作する
- [ ] クイックスイッチャーが無く、Ctrl+K／Ctrl+Shift+Kで何も開かず、DM一覧に入口が無く、設定＞ショートカットにも項目が無い（メッセージ検索自体は残り、そのアクションも初期未割当から割当できる）
- [ ] 新規／全割当解除後は全アクション未割当で、既存カスタムは保持され、任意アクションを割当・解除でき、競合相手が表示され、ミキサー／追加機能の現在割当と固定操作が設定・一覧・ツールチップに表示される
- [ ] VC接続時、左プロフィール欄上の接続パネルにカメラON／画面共有ボタン列が無く、通話バーはミキサー右隣の画面共有1つのみで、カメラ開始／停止はピッカーのカメラタブ内でのみでき、範囲・オーディオ共有もピッカーから選べる
- [ ] stable単一チャンネルで起動し、既存の `data/fluxer/` がそのまま引き継がれる。
  canary／developmentのURL・アイコン・識別子が同梱されていない
- [ ] 閉じるボタンでアプリが終了し、タスクトレイに残らない（エンジン／Discord Botも停止）
- [ ] 起動時・常駐中にアップデート確認の通信がなく、「アップデートを確認」導線が無い。
  手動ZIP置換で `data/` が引き継がれる
- [ ] クリーンなWindows環境でポータブルZIPが展開・起動でき、設定＞スタジオが開ける
- [ ] 範囲共有は画面上ドラッグ枠（移動・リサイズ・Escキャンセル・Enter/共有開始）で指定でき、枠内だけが共有され、マルチモニター／混在DPIでも枠と一致し、アプリ音声がステレオで届く
- [ ] 音声共有で指定アウトプットが画面共有（画面なし）として単独動作し、ルーティング・マスター・PTTに止められず、同じ出力が二重にならない
- [ ] ミキサーフェーダーが通話画面下部に表示され、設定タブと即時同期する
- [ ] 低スペック（§8.5）: 最低環境／制限プロファイルで起動・通話・ステレオ・
  最低ティア共有ができ、自動劣化＋理由表示＋回復、手動ロック、
  低スペックプリセット、プラグイン警告（自動無効化なし）が動作する。
  予算は計測方法どおりに測ってから主張する（現時点は未実測）

## 13. 現在の到達点（2026-12-14 時点の履歴。現行状態は§0.5が正）

本節は2026-12-14時点の履歴であり、§0.5の再設計・現行ビルド状態
（§0.5「現在の状態」冒頭の1行が正。当時のWindows 2026.1215.39成功・
HEAD `091c429f`等は履歴）とは異なる。現行設計・状態として読まない。

- Windows x64／arm64 ポータブルZIPのCIビルドは成功している（未署名）。
- スタジオ中核ロジック、本体設定＞スタジオタブ＋下部ミキサー、ミキサー／
  インサートチェーン（内蔵4種＋VST3混在）UI、各種設定項目、通話テスト（§0.5により削除済み）、
  探索撤廃、Discord Botアクションまで実装済み
  （セルフテスト／ステレオ確認は2026-12-15削除。実機・実Discord確認は未了）。
- **ネイティブ音声エンジンは実装済み**（2026-12-14、Rust別プロセス
  `fluxer_desktop/native/studio-engine/`）。WASAPIキャプチャ（マイク／IFループバック
  ペア／プロセスループバック自ツリー除外）、内蔵インサート4種、VST3チェーン最大16段、
  ミキサー、無音警告、レイテンシ補正、電源管理、DiscordへのMaster OUT PCM投入、
  Mix publish計画まで配線済み。Windowsターゲットでコンパイル確認・DSP単体テスト済み。
- 低スペック動作（§8.5）は中核モジュール＋マシン検出IPC・圧力サンプリング・
  設定UI・映像／メーター上限適用に加え、main側実適用（エンジンメーター
  上限・PCMキュー上限・圧力サンプリング自動劣化・bridgeフック公開）まで
  配線済み。レンダラ共有側のフック消費・実エンコード適用と予算実測は未了。
- 橋渡し実装済み（main転送・preload・AudioWorklet Master単一トラックpublish、ルーム
  ライフサイクル接続、activity連動開始/停止）。エンジン
  使い捨てスキャン配線も実装済み。残り: Windows実機受け入れテスト
  （§12、実デバイス・実プラグイン・DAW＋IF）は未了。

## 14. 変更履歴（履歴。見出し含め廃止・置換済みの旧設計を含む）

以下は履歴であり現行設計ではない。§0.5と矛盾する記述（多数トラック、
Sends A-J、ルーティングマトリクス、DAW専用プリセット、複数同時取り込み、
総合テスト、Preセンド、故障時バイパス等）は廃止・置換済みである。

- 2026-12-14: 整合性監査（docs/Discord/全体）。Linux行に
  `portable-linux`ブランチ実装・`portable-phase1`未統合を明記、§13
  低スペック状態を§8.5／仕様書へ統一、ミキサー契約の旧センド未配線
  記述をグラフ実経路へ置換、セクション表示切替なし（全表示＋スクロール）
  を明記。未配線設定（サンプルレート選択・Dry/Wet・画面共有アプリ音声／
  旧`mixerShow*`互換保持）はUI・仕様書に明記し、
  全体バイパスはエンジン配線。Discordはトークン単独（ID手入力任意）、
  通知OFFで配信停止。実機・実Discord確認は未了。

- 2026-12-14: 整合性監査・バグ検閲第二巡（Area C）。Discord公式Change Log
  照合でピン留め専用権限 `PIN_MESSAGES`（2026-02-23以降必須）への未追随を
  修正し、DAVE必須化（2026-03-01）とチャンネル難読化（2026-11-16）を§9へ
  明記。ボイス受信のselfDeaf無音化、ログイン失敗時のセッション漏れ等の
  バグ修正、陳腐化文書（STUDIO_PORTABLE／MAINTENANCE）と状態ラベル・
  §13低スペック記述の矛盾を現行化。実機・実Discord確認は未了。

- 2026-12-14: バグ検閲（stability_verification: 仕様/参照/実装三点照合、重大度順）。
  PCMブリッジのworklet二重登録でMasterトラックが起動不能だった問題、部分起動リーク、
  ライフサイクル競合、エンジンspawn失敗ゾンビ・再起動予算回避・同一configureによる
  キャプチャ/VST3再構築、アクティビティ所有権漏れ、プロファイル破損時の.bak破壊と
  トークン保存、DAW入力縮小時の残留、仮想デバイス順位、ミュート時警告、リサンプラ
  フレーム重複、Rust側の無制限ゲイン/コレクション、無音判定タップ、声メーターの
  モノ実信号化、ミキサーの古いload上書き・保存失敗消失・DAW入力index破壊・
  メーター誤表示を修正し回帰テスト追加。VST3バス/エディタスレッド/状態同期、
  クロックドリフト、ホットスワップE2EE等は未修正・実機未検証として残す。

- 2026-12-14: 全体精査。陳腐化記述（ゲート単体・別ウィンドウ・ゲート設定セクション・
  tempパス・電源管理とモニターモード／Discord通知常駐の矛盾）を現行仕様へ修正。
  数値（16段・入力プリアンプ398%（+12.0dB）・循環上限-12dB・ミキサー高さ80〜1600px（下限は旧320pxの1/4）・画面高85%かつ上部96px確保が上限）の
  TS/Rust/UI一致を確認。未配線（範囲クロップ実適用・オーディオ共有実publish・
  maxTracks/trackFallback・センド実経路一部・低スペック実適用／予算）は未配線と明記維持。

- 2026-12-14: 例外として出力→入力割当を明示許可（§6）。循環時のみ経路警告＋実効ゲイン-12dB上限＋ワンクリックミュート、割当保持・自動無効化なし。

- 2026-12-14: 全設定項目のUIをFluxer準拠・カテゴリ色分け・ダークモード考慮で統一（§10、ミキサー画面は対象外）。

- 2026-12-13: 要件書v0.1受領。追加要件: ポータブル時の `fluxer://` プロトコル登録抑止、
  tempのポータブル内完結、書き込み不可・容量不足時の案内／フォールバック。
- 2026-12-13: スキル運用ルール（必要な時に許可なく検索・取り込み・自作・使用）。
  仕様書を実装進行に合わせて作り、保守性を持たせる指示。
- 2026-12-13: 優先順位（履歴。現行は2026-12-16変更の機能＞安定性＞
  ポータブル性＞軽量・低CPU/メモリで、本行の旧順序は置換済み）、
  軽量かつ安定、通話外は全プラグイン バイパス等の電源管理。
- 2026-12-13: Windows優先。Pro Tools出力を仮想ミキサー入力へ指定して共有。
  Discord Botアカウント作成可・トークン入力設計。署名なし（テスト用も無し）。
- 2026-12-13: VST3チェーン10段以上必須（実装は最大16段）。
- 2026-12-13: 音声必須条件8項目＋サンプルレート方針を指定。
- 2026-12-13: 仕様書を精査・整合させて全面改訂し、他エージェントも参照する正とする。
- 2026-12-14: Linux実装を一度停止し、Windows側を完成まで進める。
- 2026-12-14: スタジオ設定は `--fluxer-studio` 不要で通常起動で開く。
- 2026-12-14: 通話等のテストでは各種機能を有効化できるようにする（通話テストパネル）。
- 2026-12-14: 各種機能の追加による設定項目の追加（§10）。
- 2026-12-14: 内蔵音声処理はゲートのみ残し、その他（ゲイン／HPF／EQ／コンプ／
  リミッター）を削除して軽量化・単純化（§6）。v0.1の内蔵Voice FX一式を置換。
- 2026-12-14: コミュニティを探す（探索）機能の全面撤廃（§11）。
- 2026-12-14: Windows版コンプリート指示によりネイティブ音声エンジンを実装
  （§13）。実機受け入れと橋渡しのライフサイクル接続が残課題。
- 2026-12-14: Discord Botセクションを目立つ位置（上部・初期展開）に配置、手順案内明記。
- 2026-12-14: 通話UIにミキサー表示/非表示ボタン＋ミキサーパネル（同一プロファイル共有、
  開閉状態保存、ショートカット付き、通話外でも開ける）。UI最適化も併せて実施。
- 2026-12-14: スタジオ設定を本体設定画面へ移行・単一化（別ウィンドウ廃止）。
- 2026-12-14: 単一ユーザーの複数接続／複数トラックを活用し入力数分トラック割当、
  出力を入力に割り当てられるルーティングマトリクス（バス→バス サブミックス、循環警告）。
- 2026-12-14: ミキサー／共有インプット等オーディオ設定の充実（ソース毎ゲイン数値・パン・
  ミュート・ソロ・モニター・バス割当・マスター・プリセット、入力毎チャンネルペア・
  モノ/ステレオ・無音しきい値・レイテンシ補正・共有先、デバイス再スキャン・実測レート表示）。
- 2026-12-14: 内蔵エコー除去（AEC）削除。音声テストでステレオ確認（L/R実測）可能に。
- 2026-12-14: 一ウィンドウ設計で全要件を統一（§10）。取り込みを画面共有へ統合
  （範囲取り込み＋アプリ音声）、オーディオ共有を別枠追加、ミキサーフェーダーは
  通話画面下部、設定は機能ごとに集約しアンカーナビで導線明示。UIスキル
  `studio_one_window_ui` を自作し適用。
- 2026-12-14: 運用ルール追加。追加要件は全て反映し、要件ファイルと仕様書を精査して
  並行作成・編集する（§0）。本書をv0.2統合版として作成。
- 2026-12-14: ミキサーUIをPro Tools Mixウィンドウに機能的準拠（§10、スキル
  `protools_mixer_ui` 自作・適用）。併せて入出力両方に内蔵プリアンプを追加した（当時0%〜200%。2026-12-15に出力側を削除し入力側を0%〜398%・最大+12.0dBへ改訂、§6）。
- 2026-12-14: 閉じるボタンで落とす設定を標準化（タスクトレイに入れない）し、
  公式アップデート機能周りをすべて除去（§3・§11）。更新は手動ZIP置換で `data/` 保持。
- 2026-12-14: canary／developmentチャンネルを検索して軽量化（§11）。stable単一化し、
  チャンネル分岐・URL・識別子テーブル・アイコン資産・パッケージ定義を削除。
  モジュール更新のネットワーク経路自体も削除しローカル起動のみとした。

- 2026-12-14: DAW出力を入力として選べない問題を修正（§5）。入力選択を
  ①入力デバイス②出力デバイスのループバック③アプリ出力の3グループ化し、
  エンジン列挙（`list-audio`）・複数選択同時取り込み・ASIO盲点の無音警告を配線。
  実DAWでの確認は未了。
- 2026-12-14: 低スペック動作を要件化（§8.5）。最低／推奨環境の数値定義（OS別）、
  最低ティア予算＋計測方法、品質ティア4段、劣化ラダー（音声・ミキサー・通話は
  保護）、自動劣化＋手動ロック、低スペックプリセット、設定項目と受け入れテストを追加。
  中核モジュール＋検出／圧力サンプリング／設定UI配線済み、予算は未実測。
- 2026-12-14: デフォルトプラグイン追加（§6）。HP＋ピーキング1バンド＋LPのEQ・ソフトニー
  コンプ・リミッターを任意の内蔵インサートとして実装し、「内蔵はゲートのみ」方針を置換。
  レイテンシ0、実機確認は未了。
- 2026-12-14: Waves WaveShell対応（§7）。スキャン結果を中のプラグイン個別
  （名前＋class ID）へ展開し検索UI追加、ブラックリストをclass＋モジュール
  単位化、指定class不在時は黙って別プラグインを読まない。実Waves確認は未了。

- 2026-12-14: ミキサーモニターモード＋ソース別メーター＋ルート反映。スタジオUI／
  ミキサー表示中は通話外でもキャプチャとレベル計測を行い（送信はしない）、入力・
  ルーティング変更を即時エンジン再構成。エンジンはソース別レベルと状態
  （信号あり／無音／未ルーティング／未選択）を報告し、ルート有効・ゲインを
  音声経路へ反映。実機確認は未了。
- 2026-12-14: ミキサーパネル高さ可変（上端ドラッグ／キーボード、プロファイル保存）。
  ボイスチャンネル接続でエンジンが停止したままだった不具合を修正: 接続時に
  inCallを報告する経路が無かった。アクティビティは報告元毎に所有を分離
  （voice=通話、mixer/settings=UI表示、test=手動、discord=送信）し、他画面の
  操作で通話フラグを消さない。エンジン状態に停止理由と起動要因を表示し、
  遷移をログへ残す。実機確認は未了。


ミキサー信号契約（audio_mixer_engineering、2026-12-14）:
- 信号順序（直接入力）: 入力→入力プリアンプ→インサートチェーン→Mute→
  フェーダー→Pan→Sends（ポストフェーダー固定、Pre/Post切替は2026-12-15削除）→出力割当。
  他経路は入力プリアンプ/フェーダー/パン/ルーティングのみで処理を持たない。
- パン法則: モノラル／センド／旧バランスはバランス法則、ステレオは
  デュアルパン行列（各chに同一法則、Pan Depth適用、旧バランスは後段保持）。
  モニター/センド/出力で同一。TS/Rust同一実装（端点1/0、NaNなし）。
- Soloは宛先毎のSolo-in-Place（Masterは単一宛先）、
  Muteはその宛先のメイン出力を止める。ソースメーターは生入力タップ
  （プリアンプ前）で、ミュート/未ルーティングでも振れて状態を表示する。
  バスメーターはルートゲイン適用後の最終出力タップ。クリップは0dBFS到達で
  ソース/バス別に表示し、最終出力は±1.0でクランプする。合算で上がる分は
  フェーダー/プリアンプでヘッドルームを取る（自動スケーリングはしない）。
- 出力→入力割当は例外として許可し、出力である理由で拒否しない。実際に循環
  （自己ループ含む）になる場合のみ経路表示で警告し、実効ルートゲインを-12dBに
  制限しワンクリックミュートを用意する。割当は保持し自動無効化しない。
  宛先ルートゲインは
  音声経路へ反映する（FluxerとDiscordは同一Master OUTを共有するため、両方有効時は同じ信号が出る（Discord別トリムは直接共有音声の合算側のみ））。
- センドはルートとして保存され、エンジンは全ルートを実音声グラフとして
  評価する（ポストフェーダー固定センド・センドパン・バス→バス・バス→宛先・マスター・
  Solo Safe）。旧「声／DAW／Live経路のみモデル化」は置換済み。Master OUT PCMは単一信号で、Fluxer／Discord／マイクテストは同一信号を受ける。
- レイテンシーはチェーン合計を申告し、Master入力側成分を同量で
  遅延補正する。内部48kHz固定、入力でリサンプルする。
- **レイテンシー予算と滞留上限（2026-12-14再設計、ユーザー報告「レイテンシーが
  かなり高い」）**: 送信経路の全キューは滞留上限を持ち、超過分は古い側から
  捨てる。停滞（プラグイン読み込み・エディタ・スケジューラ遅延）が恒常的な
  遅延に化ける設計を禁止する。監査で見つけた主因と対策:
  - エンジンの10msティックがWindows既定タイマ解像度（約15.6ms、Win10 2004以降
    プロセス単位）で寝過ぎ、消費が実時間に追いつかずキャプチャリング（上限1秒）
    が満杯まで育ち得た → エンジンプロセスで `timeBeginPeriod(1)`、音声・
    キャプチャスレッドはMMCSS「Pro Audio」。
  - キャプチャリング目標20ms谷（平均滞留約25ms）・上限1秒 → 目標10ms谷
    （平均約15ms）、push後20ms（大周期デバイスは2パケット）へトリム、
    容量は100msの安全弁のみ。ドリフト補正±2000ppmは微調整専用で、
    停滞バックログの排出には使わない。
  - WASAPI共有周期10ms → `IAudioClient3` 低レイテンシ共有ストリームで
    約5ms周期を試行（共有モードのまま、DAWから奪わない・レート変更なし）。
    失敗時は従来Initializeへ自動フォールバックし、キャプチャを落とさない。
  - Electron PCM橋渡し20msバッチ＋最大約500msキュー → 即時転送、キュー無し
    （窓が無ければ捨てる）。Discord送信ストリームは滞留約40ms上限で古い側を破棄。
  - レンダラAudioWorkletリング1秒・トリム無し → 容量120ms、60ms超過で
    30ms目標へトリム（最終出力モニターも同じ）。`latencyHint: interactive`。
  - リサンプラ（sinc半径16）約0.3ms、内蔵プラグイン0ms、エンジンブロック10msは
    安定性・CPUとの均衡で維持。外部プラグイン申告レイテンシとLive補正遅延は
    従来どおり合算・表示する。
  - 診断表示はプラグイン合計のみ（しばしば「0ms」）をやめ、経路予算推定
    （キャプチャ滞留約15ms＋ブロック10ms＋インサート／補正＋橋渡し0ms＋
    再生側目標約30ms、Master単一、ネットワーク・Opus・受信側除く設計値）を
    設定とミキサーに表示する。推定であり実測ではない旨を明記する。
  - 状態: 実装済み（Rustテスト・Windowsターゲット型検査・TS構文確認）。
    実機での周期短縮可否・実レイテンシ実測・音切れ有無は未検証。
  - **2026-12-15追加改善**: エンジンブロック／ティック10ms→5ms
    （240フレーム）、キャプチャリング谷10ms→5ms・トリム20ms→10ms
    （大周期デバイスは2パケット維持）、ワークレット目標30ms→20ms
    （上限60ms→40ms、容量120ms→80ms、ローカルモニター／マイク
    テストも同じ）、Discord送信滞留上限約40ms→約25ms、イベント無し
    キャプチャのポーリング5ms→2ms。経路予算推定の基礎値は
    15＋10＋30=55ms→10＋5＋20=35ms（プラグイン／補正別、ネットワーク・
    Opus・受信側除く）。診断に実測のティック遅れ最大とキャプチャ
    リング滞留を追加し、推定と実測を分けて表示する。安定性優先で
    WASAPI共有モード・20msバッファヘッドルーム・Opus 20msフレームは
    維持。状態: 実装済み、実機の音切れ・CPU・実レイテンシ未検証。

- モニターモード: スタジオUI/ミキサー表示中は通話外でもキャプチャと
  メーターを動かし送信はしない。無音は理由（無音/ASIO盲点、未ルーティング、
  未選択、ミュート、エンジン停止理由）を表示する。

### 置換された旧要件

| 旧 | 新 | 理由 |
|---|---|---|
| 内蔵Voice FX一式（常設）／ゲート出力手前固定 | 常設プリアンプのみ＋内蔵インサート4種EQ/コンプ/ゲート/ゲイン（リミッター内蔵）（§6） | デフォルトプラグイン追加（2026-12-14） |
| 探索（Discovery）機能あり | 全面撤廃（§11） | 不要機能削除（2026-12-14） |
| Win/mac/Linux配布 | Windows優先、Linux停止、macOS未配布（§1） | 完成優先（2026-12-13/14） |
| スタジオ設定は `--fluxer-studio` で起動／別ウィンドウ | 本体設定＞スタジオタブ＋下部ミキサー（一ウィンドウ、§10） | 開かなかった・単一化（2026-12-14） |
| Pro Tools固有要件（Master/Bus・専用プリセット） | DAW出力共有として一般化 | DAWのアウトプット共有で充分（2026-12-14） |
| 仮想ケーブル推奨の記述 | 仮想デバイス非対応表示のみ（§4-1） | 音声必須条件1と衝突 |
| 閉じてトレイ常駐（既定）／公式自動アップデート | 閉じる＝終了・トレイ無し／手動ZIP置換（§11） | 不要機能削除（2026-12-14） |
| stable／canary／development 3チャンネル | stable単一（§11） | 軽量化（2026-12-14） |

- 2026-12-14 コンプリート精査: 範囲クロップ実適用、オーディオ共有実publish、maxTracks/trackFallback、センド実経路（グラフ評価）、低スペック実適用、VST3スキャンキャッシュ／プリロード／バス交渉／エディタスレッド、クロックドリフト、フィードバック全段上限、自己キャプチャ循環検出、hotswap E2EE、Discord PIN_MESSAGES権限追随を実装。実機・実Discord・実VST3・予算実測は未検証。
- 2026-12-14追記: 設定＞スタジオ＞画面共有欄に取り込み式共有（画面/ウィンドウ/アプリ/カメラ/範囲、サムネイル選択・プレビュー・開始/停止・ピッカー）とオーディオ共有（画面共有システム／publish基盤を再利用する別枠・独立開始、通話ミキサーAudioボタンでも操作）を同一欄に表示。アプリ音声トグルは開始経路に配線（OFFで映像のみ）。実画面共有publish状態をactivity（source screen）へ報告。

- 2026-12-14: ミキサー展開時は画面に被せず分割表示（上部が縮小、下部がミキサー）。境界ドラッグ／上下キー（Shift大、Home/End最小最大）で割合変更、保存、ダブルクリックで既定45%へ戻す。上限min(1600,85vh,100vh-96)で通話バー到達可。UXライティング: 説明は設定で1行、警告バッジ本文は問題→対処、エラーは起きたこと→次の操作、ボタンは動詞+対象、日本語簡潔。

- Linux実地試験（2026-12-14再開）: Windows最新マージ後 cargo test 60件パス、release起動ready/pong、list-audioはpactl不在を正直に報告（既定デバイスはlibpulse）。エンジンはlibpulse-simple.so.0へ直接依存（配布先にPulse/PipeWire-Pulse必須、pactlは列挙用任意）。この「能力が無い場合は理由表示し無音を装わない」原則は全OS共通。実デスクトップ音声・実VST3・Wayland画面共有・CI成果物は未検証。

- 内蔵EQ/Comp/Gate/Gainは共通枠・最大可視化（EQ曲線ドラッグ（Qはツマミ/数値）、Comp伝達曲線+GR、Gain天井線+GR、Gateしきい値/ヒステリシス帯/ランプ）、テーパー付きノブ、ミキサー内と同一操作。プラグイン認証はWaves個別/iLok USB・マシン・Cloudを列挙・実体化・ベンダーポップアップ・環境ヒントのみで判定し、未認証も表示・選択可、失敗を永続キャッシュせず再試行、故障時はそのトラックだけ無音+!バッジ（ドライ通過しない、§0.5）、資格情報は収集しない。


### Discord-Fluxerブリッジ（削除・置換済み）

- **削除（2026-12-14）**: DiscordとFluxerのチャンネル対応付けによる
  双方向テキスト／ボイス中継（対応付けUI、テンプレート取り込み、
  名前一致の自動提案、編集・削除・リアクション伝播、中継ロジックと
  そのテスト）は機能ごと削除し、同梱しない。旧要件（明示対応付け・
  既定なし等）は本項で置換する。
- 既存プロファイルの `discord.bridgeMappings` と旧localStorageの
  対応付けは安全に無視し、プロファイル読み込み／保存時に除去する。
- Discordモード、公式Bot操作、ミキサーMixのDiscordボイス送信
  （DAVE）とPCMブリッジは維持する。これらは中継機能ではない。

### ショートカットキー登録（全OS共通、2026-12-14指定で標準割当を全面削除）
- 標準ショートカット割当は持たない。新規プロファイルと「全割当を解除」後は全アクション未割当から一から組む。既存のカスタム割当は移行で消さず保持し、旧「標準を無効化」マーカーだけを除去する。解除・再割当はいずれも可逆。
- 設定＞ショートカット（キー割当）に全アクションを一元表示する。ミュート等の既存アクション、スタジオ系（ミキサー表示/非表示、スタジオ設定、Discordモード表示/非表示、Discord設定、ミキサーUndo／Redo）を含む全ての非情報アクションを任意に割当・追加・個別解除できる。ミキサー／Discord系はグローバル割当も選べる。
- ミキサー内の固定キー／ジェスチャ（インサートB/I/Delete/Enter/Alt+矢印、F2改名、Alt+左右並び替え、Escで閉じる、Altクリックで既定値、Solo Safe、メーター消去等）とドラッグ操作は、割当対象ではなく情報行として設定とショートカット一覧に表示する。対応するミキサー操作のツールチップにも明記する。
- 競合はカスタム割当同士、およびカスタム割当と固定コンテキストキーとの間で検出して相手を表示する。key/code正規化、CtrlOrMetaとCtrl/Meta、マウス／ゲームパッドも含む。
- 変更は即時反映（再起動不要）、ポータブルデータ内に永続化される。ミキサー／追加機能ボタンのツールチップは現在の割当に追従し、未割当時はキー表示を出さない。ショートカット一覧は割当済みアクションと固定操作だけを表示する。
- Electronメニューの明示acceleratorと旧グローバル登録は持たない。設定・ズーム等はアクションとして割当できる。OS標準の編集／ウィンドウroleが持つ暗黙キーはOS側の操作として残る。
- クイックスイッチャーのキー割当（旧Ctrl+K／Ctrl+Shift+K）は登録しない（機能ごと削除、下記）。他のアクションは未割当のまま割当可能として維持する。
- 状態: 実装済み（構文・単体テスト確認）、実機キー確認未了。

- 修正（2026-12-14）: ブラックリストはスロット名指しの確認済みクラッシュ（plugin-crashed）のみ。読み込み／スキャン／ライセンス失敗と、 culprit を名指しできないエンジン異常終了では永続ブラックリスト化しない（理由表示・そのトラックだけ無音・再試行可。ドライ通過しない、§0.5）。既存の誤判定エントリは、エディタを開く／前面へ、またはピッカーで挿入・置換する明示操作でそのプラグイン分だけ解除して再試行し、解除した旨を表示する。設定の全解除も維持。ミキサーのスクロール（ホイール）による数値調整は全廃（フェーダー／パン／プリアンプ／内蔵パラメータ／EQ Q）し、ホイールはミキサー／インサート領域のスクロール専用。調整はドラッグ／キーボード／数値入力のみ。 修正（2026-12-14）: ミキサー上でホイールスクロールが無効化される問題。原因はストリップバンクの `overscroll-behavior: contain` で、設定内埋め込み（バンク高さ=内容高で自らは縦スクロールしない）ではホイールが設定側スクローラーへ連鎖せず飲み込まれていた。バンクは縦連鎖（auto）・横のみcontainとし、実際に縦スクローラーであるパネル内バンク（bankFill）だけcontainで背後の通話画面へ漏らさない。インサート領域・プラグイン一覧・ポップオーバー・警告ポップオーバーも端で連鎖。ホイール数値調整の全廃は維持（ホイールはスクロール専用）。状態: 実装済み（CSS確認）、実機確認未了。

- 音声・ビデオ設定統合（2026-12-14指定、同日訂正）: 逆方向。Fluxer標準の音声・ビデオ設定および連なる機能（デバイス選択・マイクテスト・カメラ・画面共有品質・通話動作）はスタジオ側へ統合し、デスクトップでは「スタジオ」1タブが正。別「音声・ビデオ」タブはデスクトップで廃止（旧入口・ディープリンク・検索はスタジオタブへ着地、非デスクトップは従来タブ維持）。競合は安定性優先: 入力・出力デバイスと音量は標準設定が正、サンプルレートはデバイス追従（内部48kHz）、未配線の重複（サンプルレート選択・Dry/Wet）は削除。マイクテストはMaster OUTそのものをモニターし（§0.5）、エンジン／プラグイン故障時は生マイクへフォールバックせず無送信＋明示表示とする。全体UIはFluxerデザインシステム（テーマ変数・部品・書体・余白・角丸）に従い、ハードコード色は除去。ミキサーコンソール面のみPro Tools準拠。
- ミキサー以外のUI改良（2026-12-14指定）: スタジオ設定・Discordモード・設定レイアウト等はFluxerアプリ内のデザインシステムに沿わせる。色・面・文字・フォーカスはテーマ変数、余白は `--spacing-*`、角丸は `--radius-*`、影は `--shadow-*`、書体は `--font-sans`／`--font-mono` を使い、ボタン・入力・選択は既存部品（Button／FormInput）の寸法・状態（hover／active／disabled／focus）に合わせる。Discordモードの骨格はDiscord寄せのままだが、レール幅・ヘッダー高はFluxerレイアウト変数を使う。明暗テーマ、狭幅、キーボードフォーカス、reduced-motion、forced-colorsで読めること。ミキサー面は対象外でPro Tools準拠を維持。状態: 実装済み（CSS監査・構文確認）、実機表示確認未了。
- 細かなUI統一（2026-12-14指定）: 追加画面（Discordモード・スタジオ設定）の余白は `--spacing-*`、角丸は `--radius-*`（ボタン・入力・メニューlg、行・バッジmd）、書体は標準寸法（チャンネル名1rem/500、カテゴリ0.875rem/600、ラベル0.875rem/500、小見出し0.9375rem/600、説明0.875rem/1.35）に一致させる。ボタンhoverは標準Button secondary式（面94%＋文字6%、境界88%＋tertiary12%）、activeは選択面、disabledは不透明度0.5＋not-allowed（入力・選択・数値・レンジ含む）、placeholderは `--text-tertiary`、フォーカス輪郭は `--focus-primary`、行hover／選択は `--surface-interactive-hover-bg`／`--surface-interactive-selected-bg`、メンションバッジは標準MentionBadge小（角丸md・600・影）、右クリックメニューは標準ContextMenu寸法（余白0.375rem・項目高2rem・500・危険色78%混合・無効 `--interactive-muted`）、設定戻る行は設定サイドバー項目寸法、スクロール面は全てテーマスクロールバー（`--scrollbar-thumb-bg`／track、1rem・角丸lg）を使う。ミキサー面のみPro Tools準拠で対象外。ネイティブtitleツールチップは標準Tooltip部品へ置換済み（2026-12-15、Discordモード全件）。状態: 実装済み（CSS監査・括弧対応・diff確認）、実機表示確認未了。
- 音声処理はカスタムのみ（2026-12-14指定）: 標準の音声処理選択はカスタム（スタジオチェーン）だけで充分とし、それ以外（Focused voice／Direct input等のプリセット・モード）は選択肢だけでなく機能ごと削除する。設定・通話画面・メニュー・モバイルの選択UI、モード状態（全体／デバイス別）、エンジン分岐（focused voice用ノイズゲートbackend、direct input時のPTT無効化、speech/music contentHint等）を残さない。ブラウザ標準のエコーキャンセル／ノイズ抑制／自動ゲインは常時無効で、処理はカスタム設定（PTT・音声検出・ステレオマイク）とスタジオのインサートチェーンのみ。既存プロファイルの旧選択はカスタムへ移行し、旧値は `voiceProcessingLegacyBackupV1` にそのまま保存して可逆にする（エンジン・UIからは読まない）。カスタム設定自体は移行で変更しない。状態: 実装済み（構文確認）、実機確認未了。
- 左下プロフィール欄横のボタン（2026-12-14指定）: ミュートボタンではなくプッシュ・トゥ・トークのオン／オフ切替にする。クリックで送信モード（`voice_push_to_talk`／`voice_activity`）を即時切替しエンジンへ反映、オン状態はアイコン・色・`aria-pressed`・ツールチップ（ホールドキー表示、未割当時は設定案内）で示す。キー未割当でも設定画面は開かず、切替のみ行い割当案内はツールチップのみに留める（2026-12-14指定で設定自動表示を廃止）。チャンネルでPTT必須の場合はオン固定・無効化し理由をツールチップに示す。右クリックの音声設定メニューは維持。ミュート自体は削除せず、通話バー・参加者メニュー・ロビー・ミュートショートカットに残す。状態: 実装済み（構文確認）、実機確認未了。
- Discordモード高速化（2026-12-14）: Fluxerチャット/通話UIとほぼ同じ骨格（レール/サイドバー/チャンネルヘッダー/グループ化メッセージ/通話タイル/右メンバー/左下ユーザーパネル）、Fluxerデザインシステム基準。SWRキャッシュ（サーバー30秒/チャンネル・メンバー15秒/概要60秒/履歴10秒、期限切れは即時表示＋背景更新）、サーバー/チャンネル別キャッシュ、in-flight重複排除、概要はコア即時・イベント/ウェブフック/招待は開いたとき遅延＋並行取得、通知/ログイン時プリフェッチ（2秒レート制限）。計測: 従来サーバー切替ごとに3〜6 REST直列/並行、改善後TTL内0 REST・期限切れ即時表示。実Discord計測未検証。

- Waves表示診断（2026-12-14追加）: ライセンス有効でもWaveShell内プラグインが表示されない場合は未認証と推定せずホスト側列挙問題として扱う。スキャンはfactory列挙のみ（数百クラスをインスタンス化しない）、選択時にclassIdで生成・検証。診断にシェルパス、countClasses、Audio Module数、列挙方法、setHostContext結果、キャッシュ使用、スキャン成功/タイムアウト、ブラックリスト一致数（非表示にしない）、失敗段階を表示・記録。旧シェル単体キャッシュは再スキャンで破棄（キャッシュv2）。
- 全外部VST3不具合の根本修正（2026-12-14、認可済みプラグイン全滅はホスト側バグ前提）:
  主因はWindows `COM_COMPATIBLE` IIDバイト順（Data1/2/3 little-endian）の誤りで、
  factory列挙だけ成功し `setHostContext`／`createInstance(IComponent)`／エディタ生成が
  全プラグインで失敗していた。classId生バイトは不変で既存プロファイルは有効。
  併せて全モジュール共通で是正: COM/OLE STA初期化（スキャン／プリロード／エディタ）、
  `InitDll`/`ExitDll`＋モジュール参照カウント、段階名＋result付きロード／エディタ診断
  （`plugin-loaded` イベント含む）、状態復元をバス交渉前へ、メイン＋defaultActive
  aux／イベントバス有効化とactivateBus結果検査、空 `IEventList`・入出力
  `IParameterChanges`・妥当な `ProcessContext` を常時供給、出力事前ゼロ化と
  silenceFlags尊重、チャンネル数クランプ撤廃とauxチャンネル別バッファ、エディタ生成中
  ロックを保持せずオーディオを止めない、WM_CLOSEで `removed()` を破棄より先に、
  結合型二重terminate回避と終了順序、エディタ用ロード失敗の無限再試行停止、
  `process()` 非OKはクラッシュ扱いせず段階付きでそのトラックだけ無音化（ドライ通過しない、§0.5。ブラックリスト化しない）、
  classId正規化とブラックリスト大文字小文字無視、スキャンは全ベンダーでポップアップ
  無期限・非表示にしない・25秒カタログ待ち＋背景継続、スキャンキャッシュv3
  （ホスト修正で旧classIdを破棄、強制再スキャンは旧キャッシュを実際に捨てる）、
  moduleinfo展開をスキャン失敗時も保持、相対スキャンフォルダ絶対化、保存スロットを
  classIdで新パスへ再ポイント、旧誤判定ブラックリスト（strike2回未満）を移行時に除去し
  解除時はstrikeもリセット、保存競合で解除済みブラックリストを復活させない、
  チェーンバイパス単一正、マイクテストはエンジン活動として最終出力モニターを維持、
  エディタ保持中はアイドル停止しない、再起動予算枯渇後も明示操作で再起動。
  合成WaveShell単体テスト（IIDバイト列・Audio Module列挙・classId解決）追加。
  状態: 実装済み（単体テスト）、実プラグイン／実機確認は未了。
- エディタが開かない不具合の修正（2026-12-14、読み込み修正後の実機報告）:
  主因は2つ。(1) エンジンを `windowsHide: true` で起動していたため
  `STARTF_USESHOWWINDOW`+`SW_HIDE` がエンジンの最初の `ShowWindow` に
  適用され、エディタ窓は生成されても表示されなかった。エンジンを
  GUIサブシステム化（コンソール窓なし、stdioパイプは不変）し、
  起動・scan・list-audioとも `windowsHide: false` に統一。
  (2) コンポーネント初期化が一時preloadスレッド上で行われ、その
  スレッド終了＋`OleUninitialize` 後、別スレッドでコントローラ／
  `createView`／`attached` を行っていた（VST3 GUIは生成スレッドを
  捕捉する）。プラグイン毎の永続UIスレッド（STA＋メッセージポンプ）
  がロード・initialize・コントローラ・ビュー・HWND・終了処理を
  全て所有し、`process()` のみ音声スレッド。併せて: attach後に
  明示 `ShowWindow`＋前面化＋`IsWindowVisible` 検証、保存位置を
  仮想画面内へクランプ、attach後の `getSize` 再取得、resize外形換算、
  Per-Monitor V2 DPI awareness、ゼロcontroller CID分離、失敗時も
  コントローラを保持して再試行で二重生成しない、アイドル再構築で
  開いているエディタを破棄しない、終了ackタイムアウトで音声ループを
  止めない。診断: `editor-opened`（hwnd・visible・段階診断）と
  `editor-failed`（stage=controller/create-view/platform-type/
  create-window/attached/show-window/not-loaded等）をエンジン→
  Electron→ミキサー警告バッジへ表示し、無言失敗を廃止。
  合成テスト追加（controller CID・サイズ・位置クランプ、editor
  イベント解析）。状態: 実装済み（単体テスト・Windows型検査）、
  実プラグイン／実機確認は未了。
- ミキサーエディタ `unknown-slot` 修正（2026-12-14実機報告）: configureと
  open-editorはstdin順序保証だが、音声ループが旧configをスナップショット済み、
  または無関係なpreload待ちでチェーン再構築が遅延すると、ミキサー／設定／
  Electronプロファイルに実在するスロットでもエンジンlive chainに無く
  `unknown-slot` になっていた。エディタ処理時に最新configを再読し、
  config既知スロットは設定位置へ無音placeholder（読込中はそのトラック無音、ドライ通過しない）を確保して通常の
  preload→pending再試行へ回す（重複確保なし、容量16段超は容量理由を明示）。
  真に未知の場合のみ、設定件数／チェーン件数／既知スロットID付きで
  日本語診断を出し、Electron側も要求スロット名・path・classIdと未知時の
  既知IDをログする。合成テスト追加（再構築前placeholder・容量境界）。
  状態: 実装済み（単体テスト2件・Windows型検査）、実機確認未了。
- 内蔵プラグインUIをEQIII／DynIII準拠の動的UI＋ツマミ操作へ変更
  （2026-12-14指定）: 機能的準拠のみで描画はオリジナル（Avid素材・
  アイコン・トレードドレス不使用）。EQは周波数／dBグリッド＋塗り
  曲線＋セクション色分け番号ハンドル（ドラッグで周波数／ゲイン、
  矢印キー対応、選択セクション連動タブ）、コンプ／ゲート／
  リミッターは伝達曲線（ユニティ対角・ニー帯／ヒステリシス帯
  3dB／Upward帯・天井線）＋しきい値／シーリングハンドルの
  ドラッグ＋エディタ内GRバー（ストリップGRは削除済みのまま）。
  全パラメータは横スライダーを廃し回転ツマミ（値アーク＋指針、
  上下ドラッグ／矢印・PageUp/Down・Home/End、Altクリック／
  ダブルクリックで既定値、数値入力併設、周波数・時間は対数
  テーパー、ゲイン系は中央微細テーパー）で操作する。スクロール
  数値調整と修飾キー微調整ドラッグの廃止は維持。DSPパラメータ・
  範囲・既定値・保存形式は不変、ミキサーポップオーバー内で完結。
  状態: 実装済み（構文確認）、実機表示・操作確認未了。
- 内蔵エフェクト動的表示の連続化（2026-12-14指定）: EQ曲線・
  ダイナミクス伝達曲線と動作点（軌跡付き）・GR／Up／CLIP／
  ゲート開閉・IN／OUTメーターを、エンジン報告レート
  （ティア別60／30／20／10fps）の間をrAF補間して表示レート
  （60Hz画面で60fps）で連続描画する。パラメータ変更時も曲線・
  ハンドル・帯・天井線が滑らかに追従する（タイプ／スロープ／
  ON・OFFは即時切替）。描画はReact再描画なしの直接DOM更新
  （path／cx・cy／transform）のみで音声経路に影響しない。
  エンジンは報告間のGR／Up／CLIP／入出力ピークを保持して
  過渡を取りこぼさず、ゲート開閉と入出力dBも報告する。
  非表示・画面外・入力停止で静止したら描画ループを止め、
  prefers-reduced-motionでは補間せず即時表示する。
  状態: 実装済み（Rustテスト・Windows型検査・構文確認）、
  実機での滑らかさ・CPU確認未了。

- クイックスイッチャー削除（2026-12-14指定）: 上記§11のとおり機能ごと
  削除し、他アカウント受信トレイが流用していたアバター部品と
  アカウント切替・表示名・チャンネル名ヘルパーは受信トレイ側へ移設して
  維持した。状態: 実装済み（構文確認・残存参照grep）、実機確認未了。
- 追加設定UIの元ルール整合・導線整理（2026-12-14指定）: 追加分の設定UIは元からあるFluxer設定UI規則に合わせる。スタジオ内トップセクション（Discord入口／DAW出力・オーディオ共有／画面共有／ミキサー／プラグイン読み込み／低スペック／画質／トラック割当／テスト）は全てセクションレジストリへ登録し、サイドバー小項目・スクロールスパイ・設定検索・見出しディープリンクが標準音声／ビデオ節（音声／ビデオ／通話動作）と同一経路で解決する。セクション表示は元のSettingsSection（開閉Accordion）＋1行説明、入れ子はcompact Accordionとし、独自details・セクション色分け・コンテンツ内アンカーナビ・外側ラッパー節は廃止。サイドバー／検索／ディープリンクから飛んだ開閉セクションは自動で開く。順序は下記オーディオ入力→出力／ビデオ入力→画質の流れで、サイドバー・本文・検索で一致させる（旧順序は置換）。Discord設定はDiscordモード設定画面集約のまま、検索は本体設定同様に一致カテゴリへ追随し不一致は空表示。旧「音声・ビデオ」入口・パス表示はデスクトップでスタジオへ解決し、非デスクトップでは標準節が従来タブのサイドバー・検索でも解決する。音声処理カスタムのみ・デザインシステム基準（ミキサー面のみPro Tools）は維持。状態: 実装済み（構文確認）、実機表示・導線確認未了。
- ミキサーGRメーター削除（2026-12-14指定）: チャンネルストリップの
  ゲートGRバーとGRラベルを削除する。エンジンのbuiltinGr計測と内蔵
  プラグインエディタ内のGR表示は維持する。状態: 実装済み（構文確認）、
  実機表示確認未了。
- 外部プラグインが効かない不具合の修正（2026-12-14）: 原因は複合。①チェーン全体バイパス／DryWetは `vst3Slots` 外にありエンジンのチェーン再構築キーに含まれず、バイパスを外してもスロットの古い bypassed フラグが残り続けた。②DryWetは保存のみでエンジン未モデルだった。③エディタ用placeholderが bypassed 固定で、エディタ経由でロードされたプラグインがドライのままになり得た。④マイクテスト最終出力モニターは bus1（Live）を読むが、voice-mic は既定で fluxer-voice のみにルートされ、エンジンも micTestMonitor 時に bus1 を出していなかったため、ドライの標準マイクへフォールバックしていた。修正（DryWet部分は2026-12-15削除で置換）: 再構築キーへ全体バイパス／DryWetを含め、DryWetをチェーン前後で実適用し、placeholder／エディタattachの bypass を設定値へ同期した。当時のbus1折り込み方式は§0.5により置換済みで、現行マイクテストはMaster OUTそのものを聞く（別経路・折り込み・標準マイク並行送信は無い）。診断: levels に外部スロット毎の loaded／bypassed／failed／processed／入力dB／出力dB（chainSlots）を追加し、設定＞スタジオに「処理中／バイパス中／未ロード／処理失敗」と入出力レベルを表示する。状態: 実装済み（Rustテスト59件・Windowsターゲット型検査・TS構文確認）、実機・実プラグイン確認未了。なお当時の標準マイク並行送信は§0.5により廃止済みで、現行はMaster OUTステレオ1トラックのみを送る。
- マイクテスト返し無音の修正（2026-12-14）: 原因は複合。①最終出力モニターが選択中の出力デバイスを無視し常時システム既定へ再生していたため、非既定出力（IF等）では返しが聞こえなかった。②声宛先の折り込みが通話・共有（オーディオ共有スロット含む）・Discord送信でない時に限られ、それら有効時は bus1 がDAWのみで無音だった。当時の修正はモニター専用予約バス255方式だったが§0.5により置換済みで、現行マイクテスト／モニターは別経路・専用バスを持たずMaster OUTそのものを選択出力で聞く。配線不可・故障時は成功を装わず、生マイクへフォールバックせず無送信＋明示表示とする。状態: 実装済み（Rustテスト61件・Windowsターゲット型検査・TS構文確認）、実機確認未了。なお声ストリップOFF／ミュート／マスターミュート時は最終出力自体が無音のため返しも無音（真の最終出力表示）。
- 設定画面の外部リンク削除（2026-12-14指定）: 設定サイドバー／
  モバイル設定一覧の「アップデート情報（What's new）」
  「フィードバックを送信」「寄付する」の表示とリンクを削除する。
  対応するURL生成（Routes.patchNotes／feedback／donate）と
  ラベル定義も削除し、設定検索・導線に残さない。規約・
  プライバシーリンクとサインアウトは維持する。
  状態: 実装済み（構文確認・残存参照grep）、実機確認未了。
- 全体高速・効率化（2026-12-14）: 起動・設定・ミキサー・Discord・
  プラグインスキャン・プロファイル保存・IPC・描画を通して、重複取得・
  同期I/O・無駄な再描画を削減する。プロファイル読み込みは
  mtime+size指紋キャッシュ（外部編集は再読込）、同一内容の保存は
  書込み省略、既知正常な旧ファイルの.bak化はコピー+fsyncでなく
  renameローテーション、スキャンキャッシュ書込みは集約（並行分は
  統合）、カタログのブラックリスト判定は1回読み、入力列挙は同時
  実行集約+2秒キャッシュ、機種情報はセッション内キャッシュ、
  ブリッジ状態は同一内容を再送しない、起動時にスタジオ設定を
  自動で開かない（二重起動は既存ウィンドウ表示のみ）。
  計測（ローカル合成）: プロファイル読込200回 約20ms→約1ms、
  保存50回 約26ms→約18ms。Windows実機・tsc・CI未検証。
- ミキサーメーターFPS引き上げ（2026-12-14指定）: 主因はレンダラの
  250msステータスポーリングで実質約4fpsだったこと。エンジンは
  ティア別レート（高60／バランス30／低20／最低10、10msティックでも
  小数期限で平均レートを維持）で送信間ピークを保持して送り、
  mainは表示中ウィンドウへプッシュ、レンダラはReact再描画なしで
  rAF集約＋transform描画（即時アタック／24dB/sフォール、ピーク
  ホールド・クリップラッチは生値基準、無信号・停止時は床へ減衰）。
  内蔵プラグインGRも同経路。非表示・最小化時はプッシュ停止、
  アンマウントで購読解除、静止したメーターはrAF停止。
  状態: 実装済み（Rustテスト61件・Windowsターゲット型検査・TS構文確認）、実機の滑らかさ・
  CPU使用率は未検証。
- 不可視時の動的表示停止（2026-12-14指定）: メーター類など動的な
  表示は、バックグラウンド・最小化・格納（中央パネル／カテゴリ／
  設定モーダル背面）・画面外など目に見えない間は作動しない。
  対象はエンジンlevelsのピーク計算・保持・送信、IPCプッシュ、
  ストリップメーター／内蔵GR・動作点のrAF、ミキサー／設定の
  状態ポーリング、Discordの発話・状態・メンバー表示ポーリング、
  マイクテストレベル表示。**音声処理自体は継続する**: キャプチャ、
  内蔵／外部プラグイン処理、ミキシング、通話・共有・Discord送信、
  モニター音声は不可視を理由に止めない（表示可視性
  `metersVisible` を音声アクティビティ `studioUiVisible` から分離）。
  既存ピーク／クリップ状態は保持し、3秒ピーク保持の時計は不可視中
  停止、不可視中の新規ピーク／GR／クリップは保持せず復帰時に
  陳腐な値を出さない。復帰時は即時再開・再取得する。状態:
  実装済み（単体テスト・構文確認）、Windows実機未検証。

### 最終統合（2026-12-14深夜、重複削除・統合＋カメラ一系統＋マスターパン削除＋マスターインサート5＋全体監査。履歴。マスターインサートは§0.5により廃止）

状態ラベル: 実装済み（単体テスト・型検査で検証、内訳は仕様書§8末尾）。
Windows実機・実プラグイン・実Discord確認は未了。ビルド成功をもって
解消扱いしない。本節が旧記述と競合する場合は本節を正とする。

- 死に機能の削除: レンダラ `Updater`／`UpdaterIcon`、preload
  `StudioPreload`、クイックスイッチャー定数、Discordブリッジ
  モジュール（`DiscordBridge.ts`。型名も `DiscordBotConfig` へ改名）、
  OperatorPass showcase画像、到達不能な設定・メニュー・ボトムシート
  重複を機能ごと削除。残存参照は移行コードのみ（旧保存値の読み捨て）。
- プロファイル保存: `revision` はmain所有・単調増加。全体保存は
  古いrevisionを競合として拒否し、通常は部分更新（patch: オブジェクト
  深マージ・配列/スカラー置換・未知キーとrevision/version無視）で
  設定タブ／ミキサー／Discord設定／共有ピッカーが同一プロファイルを
  同時編集しても互いを巻き戻さない。同一内容の保存は書込み省略。
  ブラックリスト／クラッシュストライクはmain所有で、レンダラ保存値は
  無視（明示解除IPCでのみ消える）。破損配列等の移行は例外を投げず
  正規化し、ストライク2回未満のブラックリスト項目は移行で破棄。
- ルーティング: 出力割当の正は `routes[]` のみ。I/O OUTは
  `mainOutput: true` のルート（送信元毎に最大1つ、優先順位は明示
  フラグ＞既定ルート＞旧busAssignment対象の既存ルート）。モニターは
  `local-monitor` 宛て非mainルート。旧 `busAssignment`／ストリップ
  `monitor`／`monitorGainDb` は移行元としてのみ読み、新規の可聴
  ルートを捏造しない。出力プリアンプは無く、旧値は移行時に削除。
- 重複フィールド一本化: 全体バイパスは `voiceFx.bypassed` のみ、
  Discord送信ゲインは `discord.gainDb` のみ（旧 `settings.*` 複写は
  移行時に一度だけ勝ち削除）。声チェーンDry/Wetは2026-12-15に
  全面削除（下記）。フリーズは
  位置配列でなくslotIdキー記録、VCAは全面削除し旧オフセットを
  メンバー `gainDb` へ焼き込み（legacy退避未適用）、trackName（公開名）／name（表示名）／deviceName
  （デバイスラベル）を分離。型・既定値の複写は単一正へ寄せる。
- マイク同期: 標準マイクデバイスとスタジオ入力（WASAPI ID）を
  同期し、曖昧な対応はバッジで示して勝手に決めない。声送信は
  単一系統（Master単一トラックのみ。明示バイパス旧方式は§0.5で廃止
  1つ）で、ミュート／PTT／サーバーミュートは実際に聞こえる送信へ
  適用する。プロセスループバックは自プロセスツリーを常時除外。
- 品質ティア: mainが単一コントローラ（手動選択・機種検出・自動
  劣化・ソフトウェアエンコード上限を解決）で、レンダラは上限
  （caps）として消費するのみ。ユーザー設定が上限を超えても使用時に
  切り下げ、保存値は書き換えない。低スペック上限は画面共有／
  カメラ解像度・fps・ビットレート天井・キャプチャ枠・サムネイル／
  PCMキュー等に適用し、エンジンCPU予算と不可視時の表示停止を守る。
- Discord: ゲインは上記一本化。自動ログイン
  （`discord.autoLoginEnabled`、既定true）と通知
  （`notificationsEnabled`）は独立スイッチ（旧プロファイルは通知
  設定から一度だけ導出）。能力マトリクス（bot／oauth2／approval／
  impossible分類、権限評価＋対処表示）、基本最小権限固定の招待URL
  （Administrator不含、追加権限はDiscord側ロール付与）、設定検索と実
  コントロールの一致、SWRキャッシュ（即表示＋裏更新・in-flight
  集約・無効化）を正とする。Discord宛てPCMは予約バス253、
  ローカルモニター／マイクテスト宛てはMaster OUTそのもの
  （bus1、公開トラックと同一信号。専用バス255は§0.5により削除）。
- カメラ一系統: カメラ開始入口は画面共有ピッカー（Devices）経由
  のみ。旧カメラボタン／プレビュー入口の重複は削除し、プレビュー
  モーダルは開始ボタンを既定で出さない。カメラ上限はティアcaps
  に従う。
- マスター: パンは非表示ではなく機能自体を削除（ノブ・設定・
  エンジン適用なし、常に中立）。旧 `settings.masterPan` は
  移行時に削除し決して
  適用しない。以下マスターインサート5スロット記述は§0.5により廃止・置換済み（Masterプラグイン機構なし、保存値は表示・配線しない）。当時はマスターインサートは正確に5スロット
  （`masterInserts`、内蔵＋VST3混在、空きウェル位置保持）。
  信号順序: マスターフェーダー→マスターインサート（5）→出力
  プリアンプ→宛先。声チェーンは従来どおり最大16。
- 設定入口: 正は `studio` のみ。旧 `voice_video` は入口エイリアス
  として削除し、保存済みナビ／旧ディープリンクの移行解決でのみ
  `studio` へ着地させる。セクション説明はレジストリ単一正。
- エンジン運用: プラグインエディタ表示中はエンジンを保持
  （最低120秒＋表示中は無期限、終了中要求は再起動後に再生）、
  PCMウォッチドッグ（宛先ライブ中に5秒無音で再起動）、スキャン
  世代管理（強制再スキャンが旧世代を失効させ古いカタログを
  書かせない）、グラフ計画キャッシュ（revision＋入力キー、
  revision 0はキャッシュしない）。
- UI状態: ミキサー開閉・Discordレイアウト等のUI状態は
  プロファイル `settings.uiState` が正で、localStorageは起動時
  キャッシュ／移行元のみ。書込みは部分更新で集約する。
- 梱包ゲート: パッケージ検証（実行ファイル／エンジンバイナリの
  platform・arch、Discordランタイム、ポータブルZIP内容）が
  失敗したら梱包を失敗させる。署名なし方針は不変。

### 通話音声のマスター出力＋モノラル音声（2026-12-15指定、Masterインサート／操作可能フェーダー記述は§0.5により置換済み）

- 共有（画面／アプリ／デバイス共有音声）を除き、全ての通話音声は
  **入力→ミキサー→マスター→出力** の形とする。ドライ並行送信は
  作らない（標準マイクの明示バイパスpublishは§0.5で廃止し、確認不可時は無送信＋明示表示
  明示フォールバック）。マスター段は宛先合算の後段で一度だけ:
  マスターミュート／フェーダー→マスターインサートA-E（5）→
  出力。Masterは単一トラックで、全成分を
  合算して単一マスター段を1回だけ通し、Master OUTを
  FluxerとDiscord両方へ同一Master OUTを出す
  （詳細はMasterIN節が正）。
- マイクテストはMaster OUTそのものを聞く（§0.5。別経路・
  専用バス・折り込みは無い）。Masterはメーターのみで
  インサート／操作可能フェーダーを持たない。
- マスターインサートA-E常時可視は当時の記録で、§0.5により
  廃止・置換済み（保存値は表示・配線しない）。
- モノラル音声は左だけにしない: 選択チャンネル
  （`settings.voiceInputChannel`、既定Ch1、Ch2／ステレオ選択可）を
  入力プリアンプ／インサート／パン前にL/Rへ複製する。通話・
  Discord・マイクテストとも左右偏りなし。パン操作は複製後に効く。
- 共有音声はマスター経由を要求しない（例外）が、共有の開始／
  停止／切替／再設定／再接続でマスター出力トラックを解除・
  乗っ取り・ミュートしてはならない（同一ScreenShareAudio
  ソースでも所有権で分離）。
- 状態: 実装済み（Rustテスト67件、Windowsターゲット型検査）、
  実機確認未了（マスターインサート可視・割当・可聴、マスター
  ミュート／フェーダー／インサートの通話・
  Discord・マイクテスト反映、モノラル左右、共有停止後の通話継続）。

### 操作遅延改善＋Fluxer慣習統一（2026-12-15指定）

- 操作は即時に見え・聞こえること。保存デバウンスでエンジン反映を
  止めない: ミキサーは最大待ち80ms、スタジオ設定は150msの
  スロットル（離散操作・Undoは即時）、ドラッグ入力はrAF集約で
  1フレーム1回・最終値確定。定期ポーリングは表示変化時のみ再描画。
- Discordはキャッシュ優先（チャンネル／メンバー解決で不要なRESTを
  しない）、ボイス／プレゼンス変化でメンバー一覧を全無効化しない
  （ロスターとライブ重ね合わせを分離）、概要は古い値を即表示して
  背景更新。エンジンconfigure／activityの重複送信・再stringify・
  シークレット再復号をしない。
- Discordモードの操作はFluxer慣習に合わせる: VCは単一クリック参加
  （別作業）、通話コントロールに確認ダイアログを挟まない、現在の
  宛先は1つ、単行フォームはEnter送信（IME変換中は除く）、設定検索
  Escはまず検索消去、数値入力は確定時コミット（Esc取消）。
- 状態: 実装済み（合成計測・単体テスト）、Windows実機での体感・
  実Discord遅延実測は未了。残り: Discordモード／ミキサーの
  コンポーネント分割による再描画範囲の縮小、破壊的操作の確認
  モーダル統一、ミキサー内ツールチップの標準部品化。

### MasterIN / Out ルーティング（2026-12-15指定・同日統一。履歴。任意ルーティング／Masterインサート記述は§0.5により置換済み）

- 出力先はマスターへ一本化する。出力候補からFluxer／Discord
  個別の出口（FluxerOut／DiscordOut相当）を除去し、各トラック／
  バスの出力候補（I/O OUT・センド宛先）はバスと
  **Master／Monitor（Master OUT再生スイッチ）** のみ（OUTはMaster 1系統）。マスタートラックの
  INは **MasterIN固定・非表示**、OUT欄は「Fluxer+Discord」表示。
  共有（画面／アプリ共有音声）を除く全ての非共有音声は
  MasterINへ集約し、Outへ送っていないトラックはマスターを
  通らない（暗黙のマスター送りなし）。Discord／モニター直行
  （マスターバイパス）は存在しない。
- **Master OUTはFluxerとDiscord両方のボイス出力**。Fluxerへは
  1本のステレオMicrophoneトラック「Master」のみをpublishし
  （声／Mix別トラックは廃止）、どのストリップ／バスがMasterへ
  入るかはミキサールーティングで変更可能とし、宛先
  ハードコードはしない。Discordも同一Master OUTそのものを
  受け、専用ルート／専用ミックス／フォールバックは無い。
  Out·MonitorはPTT前Master OUT分割＋キュー専用成分の
  ローカルモニターで、キュー成分はどちらのボイス出力にも
  出ない。- **内部統一（単一マスター）**: マスター処理は内部で1系統のみ。
  旧Out·Voice／Out·Liveは移行時にMasterへ正規化され、現行の
  宛先としては存在しない。全成分をマスター前で合算し、
  マスターミュート／フェーダー→インサートA-Eを**1回だけ**
  適用したMaster OUT 1系統をFluxer／Discord／マイクテストへ
  出し、Monitorはキューとして分ける。プラグイン複製・宛先コピー・パラメータ
  同期は存在せず、エディタは唯一のインスタンスを操作する。
  MonitorはPTT前Master OUT分割＋、送信マスターへ到達しない
  ソースだけのOut·Monitor（Master OUT再生スイッチ）（送信へ漏らさず、送信中
  ソースをMonitorで二重にしない）。PTTはマスター後で
  Master OUT全体を1回ゲートし、Monitor分割／キューと直接
  共有音声は止めない。計測値（個数指標、CPU実測ではない）:
  外部／内蔵マスターインスタンス最大15（5スロット×3宛先）
  →**5（1スロット=1）**、プリロード3件／スロット→**1件**、
  マスター処理2回／ブロック（Monitor時3回）→**1回**、
  同期コピー→**0**。削減率はインスタンス／プリロード
  66.7%、処理回数50%（Monitor時66.7%）。Fluxerは単一Master
  トラックのみのため、受信側で二重に聞こえないことを
  実機確認項目として残す。
- **マイクテスト返しはMaster OUTそのもの**（Master OUT bus1そのもの、
  マスターメーターも同信号）。Masterへ何も
  送らなければマイクテスト／マスターメーター／Discord送信は
  無音。共有／画面音声は直接出力でマスターを経由せず、
  マイクテスト返し・Master OUTには含めない。共有先
  （Fluxer／Discord／両方）選択は削除（旧値は
  旧宛先・トラック名は移行時に削除）。
- 移行は常時正規化: 旧直接宛先ルートはOutルートへ変換し、
  旧Discord宛てはLiveへ合流（DiscordはMaster OUT全体を
  受けるため）。既存Liveルートと重なる変換Discordルートは
  二重送り防止で落とす。最終宛先が欠けたOutルートは
  「Out·未設定」と表示して送らず、トラック種別で補わない。
  初期ルーティング（Mic→Masterのみ、バスは空）は
  初期値に過ぎず変更可能。
- 状態: 実装済み（MixerDestinations／移行／ブリッジ単体
  テスト、Rustグラフテスト）、Windows実機確認未了
  （Out候補表示・マスターIN非表示・Fluxer／Discord同時到達・
  マイクテスト返し＝Master OUT・移行後の可聴性）。

### プッシュ・トゥ・トークはマスター後（2026-12-15指定）

- PTTはマスター段（ミュート／フェーダー→インサートA-E）の
  **後ろ**に適用する。PTTモードでキーを押していない間、
  Masterへ送った全トラック／バスを含む
  **Master OUT全体**（Fluxer単一Masterトラック、Discordボイス）が
  無音になり、押している間だけ出る。声ストリップだけを
  止める旧方式ではない。マスターのプラグイン処理自体は
  継続し、テールもゲートされる。開閉は5msランプで
  クリックを防ぎ、閉じ切った後は残留のない完全無音、
  開き切った後は正確にユニティへ到達する。
- ミュート（自己／サーバー／スピーカーミュート／権限／
  プッシュ・トゥ・ミュート）は従来通り声入力をマスター前で
  止め、他のOutトラックは鳴る。PTTとはゲート位置を分ける。
- マイクテスト返し・マスターメーターは送信中（Fluxer通話／
  共有／Discord送信）はゲート後のMaster OUTそのもの。
  送信先が無いマイクテスト単独では、PTTを押さなくても
  確認できるよう返しを聞ける。Out·Monitorのローカルキューと
  直接出力の共有／画面音声はマスター外のためPTTで止めない
  （Discord送信はゲート後Master OUT＋直接共有音声）。
- Discord単独送信でもPTTを適用し、送信開始時に現在の
  ゲート状態を再報告する。通話退出でPTT状態を消さない。
- 状態: 実装済み（Activity／Rustゲート単体テスト）、
  Windows実機確認未了（Fluxer／Discord同時ゲート、
  マイクテスト単独・送信中、モニター／共有の継続）。

### 音声共有＝指定アウトプットの画面共有（画面なし）（2026-12-15指定）

- 音声共有は、指定したアウトプットを画面共有（画面なし）で
  共有することである。指定できるのは出力デバイスの
  ループバック、アプリ出力（プロセスループバック、自ツリー
  除外）、DAW出力を受けるIFループバック入力ペアのいずれか1つ。
  実行入口は画面共有である: 画面共有ピッカーのスタジオタブ
  「音声共有（画面なし）」でアウトプットを指定して開始／停止する
  （開始／停止でピッカーを閉じ、共有中は指定名を表示、共有中の
  指定変更はその場で切り替わる）。ミキサー上部のAudioトグル＋
  セレクタも同じ操作ができる同一状態の入口で、どちらも
  プロファイル `settings.audioShareEnabled`＋
  `settings.audioShareOutput` のみを編集する（候補列挙・セレクタは
  共通部品、保存確定イベントで表示中ミキサーへ即時同期）。
  未指定では開始できず、無音トラックを公開しない。旧プロファイルは選択済みDAW／
  アプリ出力の先頭を指定アウトプットとして継承し、明示的に
  未指定へ戻した場合は再継承しない。
- 指定アウトプットは専用キャプチャで直接取り込み、予約バス2の
  ScreenShareAudioトラック「音声共有: アウトプット名」として
  公開する（映像トラックは無い）。ミキサールーティング・バス・
  ストリップのプリアンプ／フェーダー／パン／ミュート／OFF・
  MasterIN・マスターミュート／フェーダー／インサート・PTTの
  いずれも経由しない。声・バス等の他の音声は従来通り
  MasterIN→マスター→Master OUTから出す。Discord送信時は
  ゲート後Master OUT（他の音声）へ指定アウトプットを加えた
  信号を送り、マイクテスト返し・マスターメーターは
  Master OUTのみ。
- 二重防止: 音声共有が鳴っている間、同じアウトプットを
  取り込んでいるミキサー入力（`daw-share*` のうち指定と一致
  するもの）発のセンドだけをバス・マスターへ
  入れない（割当は保持し、停止で復帰）。別の入力はマスター
  経由で鳴り続ける。画面共有音声が直接公開中は音声共有を
  止め、直接ScreenShareAudioトラックは1つだけ鳴らす。画面
  映像のみ（音声なし）では何も外さない。共有開始／停止で
  Masterトラックを解除・乗っ取り・ミュートしない。
- 状態: 実装済み（ピッカー入口／共通指定セレクタ／移行／
  ブリッジ計画／Rustキャプチャ要否・グラフ二重防止・
  ピッカー→ミキサー同期の単体テスト）、Windows実機確認未了
  （ピッカーからの開始／停止・指定アウトプット到達・
  画面共有同時の二重なし・マスター／PTT非連動・Discord到達）。

### バス入力のミキサー内変更（2026-12-15指定。履歴。Bus入力セレクタは§0.5により削除済みで、Bus1入力は固定センドと出力先Bus1の追加入力のみ）

- バスストリップのIN欄はバス名の固定表示ではなく、送り元を
  選択できるセレクタとする。バス入力はそのバス宛てルート
  （`routes[]` の `toId`=バス）の集合であり、候補は全入力
  ストリップと全バス（自身含む。出力→入力割当は正規）で、
  複数同時入力可。マスターは候補にしない（MasterIN固定・
  Master OUTはFluxer+Discord）。
- 変更は送り元ストリップのI/O OUT／センドと同一プロファイル・
  同一 `routes[]` を編集し、即時保存・エンジン反映・Undo可能。
  チェックで既存ルートを再有効化（ゲイン／パン保持、-∞に
  置かれたルートは0dBへ）または0dB・メインパン追従の
  ルートを新規作成し、送り元のメイン出力は奪わない。
  チェック解除はルートを無効化して保持し、メイン出力
  ルートは降格して送り元I/O OUT表示と一致させる（可逆）。
- 自身・循環になる入力も拒否せず割当を保持し、IN一覧と
  バスの「！」警告に循環経路を表示、実効ゲイン上限-12dBを
  適用する。IN欄の要約は有効な送り元名（無ければ「—」）で、
  固定高のままレイアウトをずらさない。
- 状態: 実装済み（BusInput単体テスト5件・構文確認）、
  Windows実機での表示・可聴確認未了。

### ミキサーと重なる設定項目の削除（2026-12-15指定）

- ミキサー側で完結する操作は設定に複製しない。設定のルーティング
  マトリクス節（登録・順序・検索索引含む）、設定内ミキサー
  ストリップ一式・表示切替・Undo/Redoボタン、設定上部のMaster
  メーターと外部プラグイン処理診断、プラグインポップアップ
  開閉一覧、オーディオ共有開始トグルを削除する。
- 設定「ミキサー」節は、音声チェック上の実ミキサーで直接編集
  できること（通話ミキサーと同一状態）の案内、「ミキサーを開く」
  入口、全体設定（初期化、声チェーン全体バイパス）のみ。
  ミキサープリセットは§0.5削除決定により置かない。プラグイン読み込み節はスキャン・
  認可・ブラックリスト・常時手前のみで、エディタ開閉は
  ミキサーのスロットが正。
- 出力はMasterへ一本化（下記MasterIN節）: 公開トラック名・
  個別publish・オーディオ共有先は設定から削除し、開始・停止と
  アウトプット指定は画面共有ピッカーのスタジオタブと
  ミキサーのAudio（同一状態）。ルーティング自体（routes[]、Master／Monitor（Master OUT再生スイッチ）、並行ルート畳み込み、
  フィードバック警告・上限）はミキサーのI/O・センド・警告
  バッジで従来通り操作できる。旧「マトリクスは俯瞰として残す」
  「設定内ミキサーは意図的入口」は本項で置換。
- 状態: 実装済み（構文・順序テスト確認）、実機表示確認未了。

### レイテンシー・操作遅延・CPU・容量の原因特定（2026-12-15）

- 音声レイテンシー基礎予算は約35ms（キャプチャ約10＋5msブロック＋
  再生側約20、プラグイン申告・補正・Opus・ネットワーク別）。
  5ms化でティック頻度は10ms時の2倍となりCPU wakeupが増える。
  メーター60fps時のlevels JSON生成・IPC、内蔵表示rAF、
  マスター宛先毎のチェーン複製もCPU要因だった（内部単一化で解消、MasterIN節）。
- 操作遅延主因はドラッグ中の全体プロファイル複製・再描画と、
  最大待ち80/150ms毎の全量保存（JSON化＋書込み＋fsync＋
  ディレクトリfsyncをmain同期実行）。プラグインstateが大きいほど悪化。
- 容量: Windows x64成果物は337,573,150 bytesで、直近の
  338,329,232 bytesから約0.76MB減。Discord実行時ライブラリ追加は
  ロケール削減で相殺。データ側はプロファイル＋.bak、スキャン
  キャッシュ（最大4096モジュール）、Chromiumキャッシュが主因。
- 修正: 上限なし同期追記の`studio-window.log`を廃止、mainログを
  2MiBでローテーション、スキャンキャッシュへ診断・認可表示状態を
  保存しない。状態: 実装済み、実機CPU・容量確認未了。


### 安定性優先のレイテンシー・操作・CPU・レイアウト改善（2026-12-15）

- 音声信号・ルーティング・ゲイン・パン・マスター形式は不変。
  5msブロック、メーターfps（高60／バランス30／低20／最低10）、
  保存fsyncの耐久性、WASAPI共有モード、Opusフレームも本項では
  変更しない。安定性を損なう短縮・間引きは行わない。
- エンジンCPU: ミキサーグラフは呼び出し側スクラッチ
  （`GraphOutput`／入力マップ／キャプチャブロック／ポスト
  フェーダータップ）を再利用し、ルート信号のクローンと
  毎ブロックのマップ・バッファ割り当てを廃止。プランキャッシュ
  判定も入力キー複製・ソートなし。ソース／バスのメーター行は
  軽量タプルで保持し、JSON生成はlevels送信時のみ。保持ピーク
  更新は既存キーで文字列複製しない。旧ノード出力は残さず、
  無音ブロックで前ブロックの残留が出ないことを単体テストで固定。
- 診断IPC: メーターと内蔵GRは従来通りティアfpsで送る。
  遅い診断（`tickLateMs`／`captureRingMs`／外部スロット
  入出力）は最大1Hzへ間引き、ティック遅れはその間の最大値を
  保持。外部スロットの同一性・loaded／bypassed／failed変化は
  次のlevelsで即時送る。mainは間引かれた診断を前回値で保持し、
  表示が消えない（`mergeLevelsDiagnostics`）。
- 操作: 履歴コアレッシングキー計算はオブジェクト毎のSet割り当てを
  廃止（訪問順序・キー意味は不変）。保存順序・fsync・80/150ms
  最大待ちは不変で、未保存プロファイルを先にエンジンへ適用しない。
- レイアウト: Discord DM／メンバー行の
  `contain-intrinsic-size` 推定を実寸最小値2.75remへ修正。
  可変高で最大50件のメッセージ行は推定付き
  `content-visibility` を外し、初回描画時のスクロール跳びを防ぐ。
  Discordスクロール面は `scrollbar-gutter: stable` で
  スクロールバー出現による幅・折り返し変化を防ぐ。
- 状態: 実装済み（Rust 69件、StudioEngine 13件、
  MixerHistory 10件パス）、Windows実機の音切れ・CPU・
  操作感・表示確認未了。ビルド成功をもって解消扱いしない。

### 声チェーンDry/Wetの全面削除（2026-12-15指定）

- 声チェーンのDry/Wet機能を削除する。設定UI（スライダー・数値・
  検索キーワード）、ミキサー初期化・プリセット保存での生成、（ミキサープリセットは§0.5削除決定により置換済み。保存データは破壊せず保持）
  エンジンのチェーン前後ブレンド（`chain_dry_wet`）と再構築キー、
  レガシーゲートDSPのブレンドは無し。声チェーン出力は常に
  完全ウェットで、全体の切替は全体バイパスのみ。
- 旧プロファイルの実効値（`settings.voiceFxDryWet`、無ければ
  `voiceFx.dryWet`）と旧プリセットの `voiceFx.dryWet` は
  旧Dry/Wet値は移行時に削除し不適用。新規プロファイル・
  新規プリセットはDry/Wet値を生成しない。旧値が100%未満だった（ミキサープリセットは§0.5削除決定により置換済み。保存データは破壊せず保持）
  プロファイルは移行後に完全ウェットへ変わる（削除の意図通り）。
- 状態: 実装済み（単体テスト・構文確認）、実機確認未了。

### 不要設定の削除・固定値化、VCA全面削除、Discord単一トグル（2026-12-15指定）

- 次は設定項目ではなく固定値とし、設定UI・検索・プロファイルの
  現行フィールドから削除する。旧値は移行時に削除し未適用。固定13件（`FIXED_STUDIO_SETTINGS` が単一正）:
  Master単一トラック、音楽プリセットON、無音警告ON・しきい値-70dB・
  3秒、電源猶予10秒、音声320kbps、個別トラック上限8（超過はMaster集約）、
  固定設定10件＋ティア所有5件＝計15件（ステレオ固定設定は削除）。品質ティア所有の
  固定上限5件（映像幅・高さ・fps、映像ビットレート、メーターfps）は
  ティア表のみが正でプロファイルへ複写しない。合計18件
  （`FIXED_STUDIO_SETTING_KEYS`）を移行・契約テストで全件検証する。
  ソース毎の旧無音しきい値も移行時に削除し、
  警告は固定-70dB／3秒で判定する。品質ティアの手動ロック
  （`qualityTierLocked`）と重い効果オフ（`heavyEffectsOff`）は
  本削除の対象外で維持。フリーズ、プリセット、範囲取り込み、（ミキサープリセットは§0.5削除決定により置換済み。保存データは破壊せず保持）
  オーディオ共有、Discord単一トグルも維持する。
- VCAは全面削除する（2026-12-15最新指定。従来の「VCA維持」は置換）。
  VCAストリップ／グループバッジ／グループ連動／Ctrlクラッチ／
  エンジン側オフセット適用をすべて無くし、各フェーダーは自ストリップ
  のみ変更する。旧プロファイル移行では実効音量を保つためオフセットを
  メンバー `gainDb` へ焼き込む: 分離保存形（`mixerVcaOffsetMigrated`
  有効）は `gainDb + offset`（-60〜+12dBへクランプ）、二重保存形
  （マーカー無し、`gainDb` にオフセット込み）はそのまま。旧
  `groupId`／`mixerVcaGainDb`／マーカーおよび旧 `legacy*` 退避は移行時に削除する
  のみで未適用とし、再移行で二重に焼き込まない。旧プリセット読込も（ミキサープリセットは§0.5削除決定により置換済み。保存データは破壊せず保持）
  同様にオフセットを焼き込んで削除し、新規プリセットはVCA値を（ミキサープリセットは§0.5削除決定により置換済み。保存データは破壊せず保持）
  保存しない。状態: 実装済み（移行・固定15件の契約テスト）、
  実機確認未了。
- Discord通知と自動ログインは単一トグル
  （`notificationsEnabled` が正、既定ON）。OFFで通知配信と
  起動時自動ログインの両方を止め、手動ログインは可。
  旧 `autoLoginEnabled` は通知未保存時のみ移行入力として使い、
  競合時は通知を優先して削除する。旧独立スイッチ記述は置換。
- 状態: 実装済み（単体テスト・構文確認）、実機確認未了。

### 設定項目の重複削除・単一の正（2026-12-15指定）

- 全設定監査で、同じ項目の二重コントロール・死にコントロールは片方を削除する。
  `stayInteractiveWhenUnfocused` は高度設定のみ、絵文字変換はチャット→入力のみ、
  PTTキー割当はキーバインド設定のみ（音声設定は現在値表示＋「キーバインドで編集」）。
  メディア添付とサイドバーのダウンロードボタンは別ラベルで区別する。
- 画面共有ピッカーの旧オーディオ共有／アプリ音声トグルは削除。
  音声共有は画面共有から実行する機能として、ピッカーの
  スタジオタブに指定アウトプット＋開始／停止を置く（ミキサー
  Audioと同一プロファイル状態の意図的入口）。アプリ音声は標準
  `shareAppAudio`（共有設定メニュー）が正。
  スタジオ設定の重複（無音警告の二重表示、単一選択DAWプリセット、デバイス
  再スキャン、範囲有効トグル、単独左右トーン）は削除し、
  範囲の数値・プリセット編集はドラッグ枠指定へ置換し、ステレオ測定テストは残す。
- デスクトップのモノラル／ステレオは `voiceInputChannel`（Ch1／Ch2／ステレオ）が
  正。標準「ステレオマイク」スイッチはデスクトップで表示せず、変更・初期化時に
  標準キャプチャ設定へ派生同期する（非デスクトップは従来スイッチ）。
- 設定検索はセクションと詳細索引の同名重複を出さない（説明・同義語を持つ
  詳細索引を残す）。消費者のいない `inlineEmbedMedia` スイッチと、読まれない
  旧シーン関連値（`scenes`／`activeSceneId`／`screenShareSceneSource`／`sceneWidth`等）は削除し、
  旧プロファイル値は読み捨てる。サーバー同期フィールド自体は互換のため残す。
- 別段・別対象として残す: 標準入出力音量とミキサーのプリアンプ／フェーダー／
  マスター、設定とピッカー／共有中メニューの画質（同一状態の文脈別入口）、
  VST3読み込み管理（追加フォルダ・強制再スキャン・認可詳細・ブラックリスト解除。
  割当はミキサー）。オーディオ共有先は直接出力化で削除。
- 状態: 実装済み（構文確認）、実機確認未了。

### Discordボイス送受信監査・数値診断（2026-12-15）

- 参加前にBot自身のメンバーをキャッシュへ入れる。discord.jsは
  Gateway `VOICE_STATE_UPDATE` を、Botメンバーが
  `guild.members.cache` にいる場合のみ `@discordjs/voice`
  アダプタへ転送するため、特権GuildMembersインテント無しで
  メンバー一覧取得前に参加するとsignallingで止まり得た。
  参加時にBotメンバーを1回取得し、権限検査も実値で行う。
- Bot自身の自己／サーバーミュート・スピーカーミュートを
  Gatewayで追跡し、Readyでも送受信できない理由として表示する。
  参加は `selfMute:false`／`selfDeaf:false`／DAVE有効固定。
- 数値診断を状態行に表示する: 送信bytes／frame数／ピークdB
  （-120dBはマスター無音）／破棄bytes、受信packet数／復号数／
  エラー数／ピークdB／再生bytes、プレイヤー／接続状態／再接続回数。
  受信ストリームのerrorは未処理例外にせずエラー数へ数える。
- 中央格納中でも操作できるよう、サイドバー接続パネルにも
  受信トグルを置く（送信・退出と同列）。受信再生の
  AudioContextがsuspendedならフレーム到着時に再開を試みる。
- 状態: 実装済み（単体テスト7件・desktop tsc・構文確認）、
  実Discordサーバーでの送受信・DAVE・実機確認未了。

### 範囲共有はスクリーンショット式ドラッグ枠（2026-12-15指定）

- 範囲指定のイメージはOSスクリーンショットの枠指定。ピッカーの
  スタジオタブ「ドラッグで範囲を指定」から、全ディスプレイへ
  透明オーバーレイを出し、枠外を暗くしてドラッグで枠を描く。
  枠内ドラッグで移動、ハンドル／Shift+矢印でリサイズ、矢印で移動、
  Enter／ダブルクリック／「共有開始」でその画面の枠内だけを
  クロップ共有し、Esc／右クリック／「キャンセル」では何も共有せず
  ピッカーへ戻る。枠は1画面内（共有したいモニター上でドラッグ開始）。
- プレビューはオーバーレイ自体（暗転した枠外・明るい枠内・実px
  サイズ表示）に加え、ピッカーに前回範囲を画面サムネイルの
  クロップ表示＋pxサイズで示す。設定の数値・プリセット編集は削除し、
  前回範囲表示のみ（単一の正はドラッグ枠）。
- 座標は表示DIP→実px変換を1回だけ行い、画面ID・倍率・実px・
  正規化割合を保存する。クロップは正規化割合を優先するため、
  混在DPI・画質による縮小キャプチャでも枠の見た目と一致する。
  旧数値のみのプロファイルは従来通りフレームpxで適用する。
  適用不能時は全画面へフォールバックせず失敗させる（fail-closed）。
- Waylandは全体座標オーバーレイとポータルの画面選択が両立しない
  ため、理由を表示して開始しない（画面全体／ウィンドウ共有を使う）。
- 状態: 実装済み（幾何・クロップ単体テスト、構文確認）。
  Windows実機のドラッグ操作感・マルチモニター／混在DPI・
  受信側の枠一致は未検証。

### シーン機能の完全削除（2026-12-15指定）

- シーン機能は完全に削除する。設定のシーン節・編集UI、画面共有
  ピッカーのシーン選択、プロファイルの `scenes`／`activeSceneId`、
  `Scenes.ts` のモデル／配置／切替、電源プランのシーン合成状態は
  同梱しない。画面・ウィンドウ・アプリ・カメラ・範囲・音声共有は残す。
- 品質ティアの映像上限は `videoWidth`／`videoHeight`／`videoFps`
  （旧 `sceneWidth`／`sceneHeight`／`sceneFps` から改名）とし、
  画面共有・カメラの上限として維持する。数値は不変。
- 旧プロファイルの `scenes`／`activeSceneId` は読み捨てて再保存せず、
  旧 `scene*`／`screenShareSceneSource` 設定値は
  移行時に削除し未適用とする。
- 状態: 実装済み（移行・順序・契約テスト、構文確認）、実機確認未了。

### DAW共有専用構造の削除（2026-12-15指定）

- 専用のDAW共有（`dawShare` プロファイル構造、設定のDAW・アプリ入力
  専用節・複数選択・プリセット・ガイド、`DawShare.ts`、適用IPC）は
  完全に削除する。代替は既存の2経路のみ: (1) ミキサー入力
  ストリップのI/O（In）で①入力デバイス②出力デバイスの
  ループバック③アプリ出力を選ぶ汎用ミキサー入力
  （`kind: 'mixer-input'`、`input-1`／`input-2`…）、
  (2) 音声共有の指定アウトプット（画面共有ピッカー／ミキサー
  Audio、画面なし直接共有）。
- キャプチャ経路は維持する: IFループバック入力ペア
  （ASIO排他出力でも聞こえる）、出力ループバック、アプリ出力の
  プロセスループバック（子プロセス含む・自プロセスツリー除外）、
  無音検知警告とASIO盲点案内、レンダーループバック自己
  キャプチャのゲイン上限、音声共有との二重防止。
  チャンネルペアは入力ソース毎（`channelPairStart`）に持つ。
- 旧プロファイルの `dawShare.inputs[]`／スカラー選択と
  `daw-share`／`daw-share-N` ソースは移行時に汎用ミキサー入力へ
  変換し、ストリップ・ルーティング・チャンネルペア・音声共有
  指定アウトプット継承を保持する。`dawShare` と
  `settings.dawChannelPairStart` は再保存しない。
- 状態: 実装済み（移行・エンジン・UI単体テスト、構文確認）、
  実機確認未了。

### ミキサー／設定／UI配線監査是正（2026-12-15）

- マスター例外の明示: マスターはパン・プリアンプ・センド・
  トラックOFF・並び替え・改名・色変更を持たず、右端固定。
  インサート5スロット記述は§0.5により廃止・置換済み（Masterにインサートなし）。上部欄はレイテンシー見出し＋
  I/O検出、INはMasterIN固定で非表示、OUTはFluxer+Discord。
  Solo Safeはマスターにもあり、Sボタンで切替できる
  （マスター自身はソロ対象外。従来はボタン自体が出ず
  切替不可だった配線漏れを是正）。
- インサート置換はバイパスと無効化（Inactive）の両状態を保持する。
  占有スロットへのコピー／挿入で容量長に達していても、
  空きウェルを消費して末尾の占有プラグインを落とさない。
  メニューのMove ↓は空きウェルへの移動も可（ドラッグ／
  Alt+↓と同一の入替 semantics）。
- 音声共有は未指定状態で開始操作しても有効化を武装しない。
  未指定からアウトプットを選んでも自動開始せず、開始は
  明示操作のみ（ミキサーAudioと画面共有ピッカーで同一）。
- 表面間同期: ミキサー・設定・ピッカー・Discord設定の
  確定保存は全表面へ通知し、未保存編集の無い表面は確定
  プロファイルを採用する（古い表示のまま配列パッチで
  他表面の編集を巻き戻さない）。外部変更を採用した表面は
  Undo履歴を破棄する（全体スナップショットが外部変更を
  復活させないため）。ブラックリスト解除は未保存の
  設定編集を破棄せず、main所有フィールドのみ取り込む。
- ミキサープリセットはPan Depthを保存しない（-3dB固定）。旧プリセットの（ミキサープリセットは§0.5削除決定により置換済み。保存データは破壊せず保持）
  Pan Depth値は無視し、読込時は
  ソース一覧順をストリップ順へ同期する。旧プリセット
  （Pan Depth無し）は現行値を保持する。
- VCA／グループ削除に伴い、死んだ「グループ一時解除」
  ショートカット表示を全登録簿から削除する。
- 状態: 実装済み（単体テスト追加）、実機確認未了。

### 音声／マスター／PTT／共有／ルーティング監査是正（2026-12-15）

- PTT: 送信先が無い間ゲートは開いて保持される（マイクテスト単独は
  聞ける）ため、通話参加・共有開始・Discord送信開始の最初の
  ブロックは、PTT閉時はランプで下がらず即時無音へスナップする。
  送信中のキー開閉のみ5msランプ。開始直後のMaster OUT漏れを防ぐ。
- 音声共有: 有効＋指定済みだけではライブ送信ではない。通話・
  画面共有・Discord送信のいずれも無い間は指定アウトプットを
  キャプチャも公開もせず、実送信が始まった時に専用キャプチャを
  開始する。IFループバック指定はチャンネルペア
  （`channelPairStart`）を保持・継承し、別ペアを掴まない。
- ブリッジ: Master／音声共有トラックの再起動は、公開形状を
  変える設定（音声共有の有効／指定名・ビットレート等）だけが
  引き起こす。低スペックティアや劣化理由の変化で通話中に
  トラックを解除・再公開しない。
- ルーティング: センドタップはポストフェーダー／パン前。
  メイン出力とFollow Main Panセンドはメインパン（デュアルパン）を
  1回だけ適用し、FMPオフのセンドは独自パンがメインパンの代わりに
  効く（メインパンに重ねて死なせない）。Soloは最初の送り先でなく
  最終宛先（Master／Monitor）毎に効き、バス経由で同じ宛先へ
  届く他ストリップも止める。ソロ信号を運ぶバスとソロバスへの
  入力は止めない。フェーダー下限-60dBは-∞表示どおり完全無音
  （ストリップ／バス／マスター共通、-60dBの漏れなし）。
- マスター例外は維持: インサートA-E（容量は空きウェル込みで
  正確に5。6枠目以降は見えないまま鳴らさない）、パン・
  プリアンプなし、上部レイテンシー＋I/O検出。電源プラン表示は
  Discord単独／共有単独送信でもVST3・入力キャプチャを有効と
  正しく示す。
- 状態: 実装済み（Rustグラフ／PTT／容量、Activity／電源、
  音声共有ペア、ブリッジ計画の単体テスト）、実機確認未了。

### Discord／プラグイン／プロファイル／移行監査是正（2026-12-15）

- 維持機能は削除しない: インサートのフリーズ、ミキサープリセット（2026-12-15削除決定、§0.5により置換済み）、
  プラグインエディタ位置保存（セルフテスト／ステレオテスト維持は2026-12-15に取消し削除）
  （`pluginEditorPositions`、有限の保存位置は正確に保持）は維持する。
- Discord: メンバーキャッシュ無効化の自己再帰（スタックオーバーフロー）を
  修正。ログイン／ボイス参加は世代管理し、切断・トークン差し替え・
  新しい参加が進行中の旧試行を無効化する（旧セッションの復活や
  後継セッションの誤切断をしない）。同時ログインは1試行に集約する。
  通知＋自動ログイン単一トグルをOFFにしたら配信停止だけでなく
  セッションも切断する（手動ログインは可能）。他サーバーの
  チャンネルを別サーバーの権限で操作したり、非表示チャンネル／
  DMチャンネルへ生IDで投稿・閲覧したりできない。メンバー移動先は
  同一サーバーのボイスチャンネルのみ。一覧取得の途中失敗を
  空／部分リストとして正常キャッシュしない。履歴読み込みと
  Discord設定保存の競合で別チャンネル／旧設定が上書きしない。
- プラグイン／プロファイル: エディタを閉じた際の位置保存は
  遅延保存中のミキサー編集を含む最新プロファイルへ統合し、
  保留編集を破棄しない。移行はDiscord設定を閉じた集合にし
  （トークン／ブリッジ／旧自動ログイン／未知キーを再保存しない、
  IDはsnowflake、秘密名は単純な識別子のみ）、中核設定・ソース・
  スロット状態・プリセット・ブラックリスト／ストライクを
  型・範囲検証する（有効値は保持、移行は冪等）。秘密ストレージも
  同じ名前規則で検証し、原子的に書く。
- 状態: 実装済み（単体テスト・desktop型検査）、実Discord／
  Windows実機確認は未了。

## 2026-12-15 Discord/ミキサー/設定修正・形骸削除（実装済み・実機未確認）
- Discord: チャンネル一覧アイコン寸法・Fluxer幅へ是正。チャットはFluxer markup（改行保持）＋Embed/添付/ステッカー/リアクション/絵文字/スレッド表示、右ペインに選択チャンネル・接続中ユーザー・ロールグループ、通知バッジはサーバー/カテゴリ/チャンネル/DMの該当位置へ集計、操作パネルはDiscord設定「操作」へ統合し中央は純チャット。ボイス内テキストチャット可。内蔵エディタ等ポップオーバーはbodyポータルでDiscord画面より前面。ボイス送受信は送信60msプライム/滞留上限、受信話者FIFO＋20msペーシング＋60msジッタで途切れ対策（遅延増分あり）。
- ミキサー: マスターは内部単一インスタンス（宛先コピー・編集複製／同期なし、後段はMaster OUT 1系統＋Monitor（Master OUT再生スイッチ））。構造変更はプリロード待ちせず即時再構築（読込中はそのトラック無音＋読込中表示、ドライ通過しない）。レイテンシー情報群をコンパクト表示。バス初期ルーティングなし（§0.5最小構成。固定センド初期無音、追加入力初期未割当）。内蔵ゲートRange -∞まで。内蔵4種目ゲイン（-∞〜+48dB、0dB既定）追加。
- 設定: スタジオ上部説明文削除。Pan Depth廃止・-3dB固定（旧値は移行で無視・削除、固定15件）。音声チェック真上に実ミキサー（同一プロファイル・操作可）。範囲共有は共有音声をアプリ/出力/IFから選択し直接共有、二重なし。
- PTT: Windows既定は右Ctrl（左と区別、既存割当・明示クリア保持、復元可）。ON/OFFはFluxer/Discord共有・両面同期。SEは生成トーン・ローカル選択出力のみ・送信/マスター非経由、設定トグル（既定ON）＋音量（既定35%）、重なり防止。
- 形骸削除: トレイ一式（強制falseで操作不能）、死にモジュール/IPC/プロファイル項目/CSS/export、未配線エンジン設定、plugin-crashed死にイベント（クラッシュ犯人特定は再起動＋ストライクへ配線）。維持: フリーズ/エディタ位置/品質手動ロック/演出オフ（ミキサープリセット・セルフ・ステレオテストは後日削除決定で維持から除外。保存済みプリセットデータは保持のみ）。
- 状態: 実装済み（単体テスト・desktop型検査・Rustテスト）、ビルド/Windows実機/実Discord確認は未了。ビルド成功をもって解消扱いしない。

### Windowsビルド失敗修正（2026-12-15、run 49401573284）

- 原因: 形骸削除で `ColorSystemPalette` の `BRAND_PRESSED_RATIO` と
  `brandTintMix` を未使用exportとして削除したが、ビルド時コード生成
  `fluxer_app/scripts/GenerateColorSystem.ts` が両方をimportするため、
  x64/arm64とも「Build unpacked app」でmissing-exportエラーになった。
- 修正: 両exportを元の値・式（90、rest/hoverのcolor-mix）で復元し、
  コード生成専用である旨をコメント明記。回帰テスト
  `ColorSystemPalette.test.ts` を追加。形骸削除では実行時importだけでなく
  `scripts/` 等のコード生成・ビルド時参照も確認すること。
- 状態: 実装済み（単体テスト）、再ビルド・Windows実機確認は未了。

## 14.5 項目別レビュー状態（2026-12-15 全体レビュー対応・履歴）

（旧「§14」重複見出しを14.5へ整理した。内容は履歴であり現行設計ではない）

状態ラベルは §0 の正規ラベル（実装済み／配線済み／ビルド済み／発見可能／
実機確認済み）で示す。以下はいずれも実機確認済みではない。
**本表は2026-12-15全体レビュー時点の履歴であり、現行設計ではない。**
マスター5枠・多数入力／Bus・μs範囲・Monitorセンド・明示バイパス等の行は
§0.5により廃止・置換済みで、現行として読まない。現行状態は§0.5を正とする。

| 項目 | 状態 | 備考 |
|---|---|---|
| セルフ／ステレオテスト削除 | 実装済み・配線済み | UI・preload・検索・固定設定（計15件）・`StereoCheck`削除。main IPCハンドラも撤去。マイクテスト最終出力モニター維持 |
| 内蔵4種の範囲・既定値単一源 | 実装済み | TS＝`builtin-ranges.json`＝エディタノブ、既定値JSON＝Rust既定を契約テストで固定。ゲート-90＝-∞完全無音・GR-∞表示、ゲインリミッター既定オフ・-1/-3dB・アタック0μs・リリース100000μs、EQスロープ24スナップ |
| TS/Rust自己キャプチャ差分 | 実装済み | render-loopbackは種別ORグループ、Monitor終端はマスター不算入、未設定Outは循環なし、coherent数は全render入力×自source送り数 |
| 正規化の閉レコード化 | 実装済み | source/strip/bus/route/slot/settings/voiceFx/presetは許可リストのみ。`source.mono`削除、`source.enabled`は実使用のため維持、`soloSafe`は厳密boolean検証 |
| 上限の整合（警告付きクランプ） | 実装済み | 声インサート16／マスター5／ミキサー入力8／source・strip・bus各64／route256／blacklist・crash strikes1024／preset64／プラグイン状態16MiB文字。超過は警告＋クランプ（状態は丸ごと破棄）、上限到達は検証警告。スキャンキャッシュ4096・エディタ位置512は各所有モジュール |
| Narrow自動 | 実装済み | 実効＝手動ORバンク幅960px以下。保存値は不変。死にCSS幅・死にprops削除 |
| インサートスロットID一意性 | 実装済み | 声＋マスター横断で一意化（重複マスター側を改名、スロットは保持） |
| 設定検索 | 実装済み | 実コントロールへの項目（チャンネルペア、常に手前、ブラックリスト解除、ミキサー、音声入力チャンネル、レイテンシ補正、範囲指定、ティア固定・演出オフ）と正確なキーワード（削除済み機能の検索語なし） |
| 文書伝播 | 実装済み | 本書・SPEC前半へ内蔵4種／Pan Depth-3固定／バス空／DAW共有・シーン・トレイ無し／モジュール表／マスター例外／Discord受信再生／状態ラベル・受け入れ／削除リストを反映 |
| ドラッグ編集のエンジン反映 | 実装済み・配線済み | configure連番でdeferPersist中もグラフ更新、flush後も旧計画なし |
| ミュート同期 | 実装済み・配線済み | studio Master／直接共有を除外、声ミュートはライフサイクル保持 |
| プラグインクラッシュ犯人特定 | 実装済み・配線済み | 容疑者限定・パンくず・exit0/spawn無strike・未知反復はランタイム隔離 |
| 外部VST3状態保存 | 実装済み・配線済み | close/endEdit/unloadでcomponent+controller、16MiB検証、pending編集保持 |
| 保存再試行 | 実装済み | パネル／deferredとも指数バックオフ上限30s、成功で解除 |
| 空ルーティング／バス初期空 | 実装済み | 空ルート合成削除、空＝無音 |
| 単一Masterトラック | 実装済み・配線済み | 単一マスター処理・単一Masterトラック、遅延補償は入力側・ラベル非依存 |
| Monitorセンド | 実装済み | 送信中ソースもgain/pan/mute有効、master mute/faderのみ、PTT中継続 |
| 画面共有抑制 | 実装済み・配線済み | 同一出力identityの入力のみ抑制、不明時は抑制なし |
| Discord MessageContent | 実装済み・配線済み | MessageContent/GuildMembers段階フォールバック、有効状態表示 |
| Discord通知バッジ | 実装済み・配線済み | モジュールストアで開閉保持、サーバー/カテゴリ/チャンネル/DM/ボイス位置、対象を開いた時だけ消去 |
| Discordボイス途切れ | 実装済み | 受信PLC/フェード無音・ドリフトサーボ、送信段階ドリフト、worklet再プライム抑制 |
| Discord偽成功／死にアクション | 実装済み | server mute/deaf/speak理由返却、メソッド欠落・thread失敗は失敗、設定保存失敗ロールバック |
| ブリッジ／音声共有ペア／I/O検出 | 実装済み・配線済み | 再試行・停止失敗保持・出力identityキー、IFペア選択保存、検出エラー時前回保持 |
| Discordキャッシュ上限 | 実装済み | main SWRキャッシュLRU256件（guild/channel/message等のキー合算、ピン留めは上限超過可）、世代掃除、limit正規化。画像／絵文字ディスクキャッシュ上限は未実施（下記） |
| process失敗／spawn失敗 | 実装済み | クールダウン再試行・再構築、spawnはstrikeなし再試行 |
| 維持項目 | 維持 | フリーズ、ミキサープリセット（2026-12-15削除決定、§0.5）、エディタ位置、品質ティア手動ロック、重い演出オフ、WASAPI挙動、マイクテスト |

- 内蔵エフェクトポップアップ可動範囲（2026-12-15）: 全体表示を強制せず、右・下へはヘッダーを掴める96×48pxを残して画面外へ寄せられる。初期表示は全体が画面内、保存した部分画面外位置は再表示でも保持。通話・設定内ミキサー・Discordモード共通。状態: 実装済み（単体テスト）、Windows実機確認未了。

### 実機問題修正（2026-12-15）
- ミキサー初期名は左から Mic（モノラル）→Bus1〜Bus6→Master。全バスは同一の汎用ステレオバスで内部固定なし。「声」等の工場名は移行時にBusNへ改名（ユーザー名・配線保持）。複数入力は「＋入力」（上限8、InN、OUT初期Master）／「＋Bus」で追加し、IN選択で即時有効。
- OUTはMaster 1系統のみ。メインOUT宛先はバス＋Master。Monitorはセンド／キューでOUT系統ではなく送信されない。旧Voice/Live/Discord宛先はMasterへ正規化し並行ルートは1本化（二重加算なし）。Master OUTは1本のステレオMicrophoneトラック「Master」としてFluxer通話へpublish（forceStereo・DTX無効・音楽プリセット）。Discord／マイクテストも同一Master OUT。Masterへ到達しない配線では警告し標準マイクを維持（無音で標準を消さない）。標準IOの権限revoke／refreshはstudio送信中Masterを壊さない。（ミキサープリセットは§0.5削除決定により置換済み。保存データは破壊せず保持）
- 音声共有のみでも相手に画面共有プレースホルダタイル（LIVE／watch／音量）を表示する。実映像共有があればそちら優先。
- Discord受信はキャッチアップ一括送出（最大240ms）＋120msジッタ＋プレイヤー30秒保持で、詰まり後も途切れを継続させない（遅延約+60ms、安定性優先）。
- Discord履歴はforce取得がmainキャッシュまで無効化し、失敗はエラー＋再取得ボタン表示、MessageContent未許可時は理由明示。中央UIは既定格納で、行クリック・右クリック・通知・明示履歴取得・常設「操作を開く」で開き、格納中も履歴の取得証明／失敗を表示する（§0.5）。履歴取得ボタン常設。色はFluxerテーマ変数のみ。
- 状態: 実装済み・配線済み、ビルド／実機確認未了。

### Discord遠隔受信の安定化（2026-12-15）
- 実機報告「Discord通話は同一ホストの送受信しか安定しない／送信は途切れないが受信がブツブツで聞き取れない」への対応。原因は受信経路のみにあった: `@discordjs/voice` の receiver はOpusパケットをUDP到着順のまま渡し、RTPシーケンス非公開・並び替えなし・欠落検出なしで、復号失敗時は話者ストリームを破棄する。同一ホスト/LANでは到着順＝送信順・欠落ほぼ0のため安定し、遠隔（WAN）では順序入れ替わりをそのまま復号して音が崩れ、欠落は20ms単位の時間圧縮＋復号器状態の不連続になり、DAVE復号失敗で受信が次の無音区間まで止まっていた。
- 対策: ライブラリのUDP入口手前にRTP並び替え層を置く。順序通りのパケットは即時通過（同一ホスト時の遅延増なし）、順序外は最大80ms待って並び替え、窓を過ぎた欠落は欠落として数え、次パケット直前にOpus PLCフレーム（最大5、古い欠落は挿入しない）で20msタイムラインと復号器状態を連続させる。遅延到着・重複は復号せず破棄。シーケンスの大幅ジャンプは欠落でなく再同期。復号エラーで破棄された受信ストリームは、発話中なら即時（レート制限付き）再購読する。
- 診断: Discordモード状態行に受信の欠落／PLC／並替／遅延破棄数を表示する。同一ホストではほぼ0、遠隔で途切れる場合はこの数で欠落・並び替え量を切り分けられる。
- 状態: 実装済み・配線済み（単体テスト26件・desktop tsc・PLC実動作確認）、ビルド／実Discord遠隔確認未了。実機では遠隔相手で受信の聞き取りやすさと欠落/PLC数の増え方を確認すること。

### レビュー残件・単一Master確定（2026-12-15）
- 単一Master・単一トラック確定: 声／Mix別トラック送信は廃止し、旧「別トラック常時ON」必須条件を置換。OUTはMaster 1系統、FluxerへはステレオMicrophoneトラック「Master」1本のみ。旧Voice/Live/Discord宛先は移行時にMasterへ正規化・並行畳み込みのみで、現行宛先として再導入しない。
- モニター／マイクテストは別経路・専用バス（旧bus254/255）を持たず、Master OUTそのものを聞く。Monitorルートは信号を運ばないローカル再生スイッチとして保存値を保持（可逆）。cue専用ソースは聞こえず、送信中はミュート／PTT後のMaster OUTを聞く。音声共有directは不変。
- 標準音声経路は送信経路として廃止。権限・デバイス・UI状態のみ一方向にMasterへ渡す。Master不可／未配線／ブリッジ失敗時は無送信＋明示表示とする。明示バイパスで生マイクをpublishする旧方式は§0.5により廃止済みで、現行設計として読まない。
- ミュートとPTTは両方マスター後でMaster OUT全体を1回ゲートする（旧マスター前声ミュートは廃止）。送信なしのマイクテスト／Monitor単独は可聴。音声共有directは対象外。
- ミュート同期はstudio所有トラック（Master／直接共有）を対象外とし、publicationをミュートしない。保存リトライは指数バックオフ上限30秒で、失敗中の再スケジュールがバックオフを短縮しない。
- Discord通知バッジは起動時履歴・モード閉鎖中も場所別（サーバー／カテゴリ／チャンネル／DM／ボイス）に蓄積し、対象を開いた時だけ消える。受信ストリームエラーはキューを破棄せずPLC／フェードへつなぎ、バックオフ再購読する。キャッシュはLRU上限＋ピン留め（選択中／ボイス参加中／未読）を持ち、未読Map自体は捨てない。画像／絵文字はアプリ所有ディスクキャッシュが無くChromium任せ（上限なし、残件）。
- プラグインエディタ位置保存は現状維持（剪定・有限値検証を追加しない）。死にアクション／不要コード（優先VAD・サウンドボード等の無反応割当、未使用依存・旧カメラ分岐・死にIPC等）は配線または削除し、コード生成参照を確認してから削除する。
- 状態: 実装済み・配線済み（単体テスト）、ビルド／実機／実Discord／実プラグイン確認未了。ビルド成功で解消扱いにしない。

### 内蔵リミッターのゲイン統合・アタック/リリースμs化（2026-12-15。履歴。μs表記は§0.5により廃止しms統一、iLIMITが現行）
- 単体「内蔵リミッター」とアップワードコンプを削除し、内蔵はEQ／コンプ／ゲート／
  ゲインの4種。ゲイン（-∞〜+48dB）後段にリミッター部（既定オフ、シーリング-1dB／
  しきい値-3dB／アタック0μs／リリース100000μs既定、上限min(シーリング,しきい値)、GR・クリップ表示）。
- TP（トゥルーピーク）モードは削除し、アタック（0〜100000μs）とリリース
  （0〜1000000μs）をμs単位で設定可能にした。0μsは実質0ms（即時）。1μsも48kHzの
  1サンプル（20.833μs）未満で実質即時。アタック>0では収束まで上限を超え得る。
  ノブは立方根テーパー＋数値入力・矢印キー1μs刻みで0へ到達できる。
- ゲートのレンジ-∞は閉時完全無音（-90dBセンチネルでゲイン0）で、GR表示は-∞
  （-90.0dBで止まらない）。
- 移行: 旧リミッタースロット（声・マスターとも）は同一スロットID・位置・バイパスのまま
  ゲイン＋リミッターONへ変換し、シーリング／しきい値／リリース（ms→μs、アタック0μs）を保持。
  旧ゲインの`limiterReleaseMs`もμsへ変換、`limiterTruePeak`とアップワード値は破棄。
  既存ゲインはリミッターオフで音不変。エンジン直接受信時も同じ変換。
- 状態: 実装済み（Rust/TS単体・契約テスト）、ビルド／実機聴感確認未了。

### 2026-12-15 音声再設計・門0（§0.5の実装記録）

- 本書のこの日以前の多数トラック／多数Bus、Masterインサート5枠、操作可能
  Masterフェーダー、標準音声経路廃止、標準入力音量二重管理、明示バイパスによる
  生マイク送信、任意ルーティング／ルーティングマトリクス、内蔵旧名称・μs記述は
  §0.5により廃止・置換済み。履歴として残る箇所も現行設計として読まない。
- 門0実装済み（記録時点で未ビルド・実機未検証。後に2026.1215.22成功）: 送信モード判定を
  `StudioSendPolicy`（`VOICE_SEND_GATE=0`）の1系統に限定し、標準マイク送信を
  スタジオエンジン／ミキサー／プラグインの成否から独立させた。直接音声共有だけは
  既存の直接出力として維持し、Master publishは門0で止めて二重送信しない。
  これは最終形の故障時バイパスではなく、門1で固定トラック→Masterへ差し替える土台。
- 切断・チャンネル移動・ログアウトは画面共有停止を2.5秒で打ち切り、後片付けの
  失敗が後続を止めず、最終状態クリアを必ず行う。接続アダプタの各teardown経路も
  例外時に状態遷移を保証する。参加はE2EE準備10秒、LiveKit接続15秒で打ち切り、
  失敗は既存の失敗表示＋再試行へ遷移する。接続スロットルで弾かれた明示参加は
  黙って消さず1回だけ待って再試行する。
- 相手音声は標準受信経路（LiveKit購読＋WebAudioミックス＋標準再生デバイス同期）を
  維持し、スタジオ通知の失敗で受信・接続状態を止めない。旧プロファイルの
  Master OUTローカルモニターは門0で再生しない（Discord受信再生は維持）。
- 使えない機能は表示しない: 門0ではミキサー入口／パネル、設定ミキサー、
  ルーティング、VST3／プラグイン設定、トラック／Master設定、手動テスト、
  Discord Mix送信／状態／送信ゲイン、効かない入力音量／VADしきい値、
  ミキサー／プラグイン用ショートカット入口を表示しない。保存済み設定・割当は
  削除せず保持する。表示されるUIの見た目は現在のものを維持する。
- マイクテストは門0では標準入力を選択出力デバイスで聞く。門1以降はMaster OUTを聞く。
- 門1〜門5は未着手（門0記録時点）。旧構造はコード／プロファイルに残るが門0では送信・表示に使わない。

### 2026-12-15 音声再設計・門1（§0.5の実装記録）

- 状態: 門0はWindowsビルド2026.1215.22（x64、337,606,347 bytes）成功・
  実機未検証。門1は実装済み（記録時点で未ビルド。後に2026.1215.23成功）・実機未検証。門2以降は未着手（記録時点）。
- 信号: 標準入力デバイス設定のデバイス→固定トラック入口でセンターモノラル化
  （モノラルは左右同量、ステレオは入口でモノラル化して左右同量）→入力
  プリアンプ（入力音量と同一状態）→フェーダー／パン／ミュート／ソロ→
  Master OUTステレオ1トラックだけをFluxer通話へpublishする。標準マイク
  並行送信・声／Mix別トラックはない。48kHzステレオ、forceStereo、DTX無効、
  音楽用高音質、AEC／NS／AGC無効を維持する。
- 入力音量は固定トラックの入力プリアンプへ一本化し、設定・音声メニュー・
  ボトムシートのスライダーは同じ状態の入口とする。旧入力音量は一度だけ
  乗算で折り込み、移行後に旧値を中立化して二重掛けしない。
- Masterはプラグイン無し・フェーダー操作不能・メーターと目盛りのみ。
  全体ミュート／PTTはMaster OUT直前で1回だけ効く。マイクテスト／モニターは
  Master OUTそのものを選択出力デバイスで聞く。
- 門1の実行時射影は保存プロファイルを変更せず、固定トラック・正規の
  Master経路・固定トラックのモニタースイッチ・直接音声共有だけをエンジンへ
  渡す。追加入力／Bus／センド／ルーティング／プラグイン／Master操作／
  Discord送信は表示せず、表示されていない処理・経路を音へ効かせない。
  保存済み設定・割当は保持する。
- エンジン／Master未準備・固定入力取得失敗・標準デバイス未特定時は
  無送信＋明示表示とし、生マイクへバイパスしない。VC切断・再参加・受信は
  門0の保証を維持する。

### 2026-12-15 音声再設計・門2（§0.5の実装記録）

- 状態: 門1はWindowsビルド2026.1215.23（x64、337,602,857 bytes）成功・
  実機未検証。門2は実装済み（記録時点で未ビルド。後に2026.1215.24成功）・実機未検証。門3以降は未着手（記録時点）。
- 信号: 固定トラック（入口センターモノラル化、入力音量一本化）→Master直行。
  加えて固定→ステレオBusのポストフェーダーセンド1系統（レベル／パン／
  ミュート／On、初期無音。センド有効時はMaster直行とBus経由が重なることを
  警告バッジで示す）。追加入力トラック1本はステレオを保持し（L/Rメーター、
  デュアルパン、入力プリアンプ、フェーダー、ミュート／ソロ）、入力は
  入力デバイス／出力デバイスのループバック／アプリ出力から選べ、出力先は
  Master／Bus／OFFの3択で同時分岐しない。ステレオBus1本の出力はMaster固定で、
  Bus入力は固定センドと出力先Busの追加入力だけ。Bus→Bus／Bus→入力／
  任意ルーティング／循環は表示も配線もしない。
- 選択規則: 追加入力は最初のミキサー入力ストリップ、Busは最初のBus。
  無ければ表示とエンジン射影で既定（In1／Bus1／無音センド）を合成し、
  最初の編集で保存プロファイルへ実体化する。旧プロファイルの余分な
  トラック／Bus／ルートは保存したまま表示も配線もしない。追加入力の保存済み
  メイン経路が隠れたBus等を指す場合はOFFとして表示し、音も出さない。
  メイン経路の保存ゲイン／パンは表示されない操作のため射影で正規化する。
- フィードバック: 出力を入力に選ぶこと自体は拒否しない。出力ループバックの
  追加入力がMasterへ届く自己キャプチャ循環だけ、経路表示＋警告＋実効
  ゲイン上限-12dB＋Mボタンによるワンクリックミュートを用意し、割当と
  保存ゲインは保持する。自プロセス再生音はプロセスループバックで除外し、
  直接音声共有と同じ出力の二重化防止（割当保持・共有停止で復帰）を維持する。
- 表示: 固定／追加入力／Bus／Masterメーター、固定センド、追加入力の
  入力選択と出力先3択、設定画面のミキサー入力（追加入力のチャンネルペア）
  を戻す。プラグイン／インサート、Master操作、Discord Mix送信／ゲイン、
  VADしきい値、トラック追加、並び替え、任意ルーティングは表示しない。
  設定画面ミキサーと通話中／Discordモードは同一部品・同一状態を使う。
- プラグインは門3まで表示せず、隠れたプラグイン／Masterインサートは
  実行時射影で音へ効かせない。故障時は無送信＋明示表示を維持する。

### 2026-12-15 音声再設計・門3（§0.5の実装記録）

- 状態: 門2はWindowsビルド2026.1215.24（x64、337,602,025 bytes）成功・
  実機未検証。門3は実装済み・未ビルド・実機未検証（後に2026.1215.25成功）。
  門4以降は未着手（門3記録時点）。
- 信号: 固定（入口センターモノラル化→プリアンプ→固定チェーン→フェーダー／
  パン）→Master直行＋ポストフェーダーセンドでBusへ。追加入力（ステレオ→
  プリアンプ→追加入力チェーン→補正遅延→Master／Bus／OFFの1つ）。Busは
  固定センドと出力先Busの追加入力だけを合算し、Busチェーンを1回だけ通して
  Masterへ。Masterはプラグイン無し・フェーダー操作不能・メーターのみ。
  見えているインサート1つ＝動くプラグイン1つで、宛先別複製・パラメータ同期は
  しない。旧Masterインサートと余分なトラック／Bus割当は保存したまま表示も
  配線もしない。
- 表示: 固定／追加入力／Busのインサート（容量16、A-J表示、11-16スクロール）、
  割り当て／No Insert／バイパス／非アクティブ／置換／複製／移動／削除／
  エディタ／パラメータ、設定画面のプラグイン読み込み節（フォルダ／スキャン／
  結果／WaveShell個別列挙・クラスID起動／ブラックリスト／キャッシュ／エラー／
  認可案内）。設定ミキサーと通話中／Discordモードは同一部品・同一状態。
  レイテンシはチェーン別申告・表示し、補正は追加入力を固定チェーンへ揃える
  （固定直行と固定→Bus経由の時間差は表示のみで補正と主張しない）。
  フリーズ、プリセット、エディタ位置保存（現状維持）は維持する。（ミキサープリセットは§0.5削除決定により置換済み。保存データは破壊せず保持）
- 内蔵仕上げを門3に含める: iEQ／iGATE／iCOMP／iLIMITへ改名（iLIMITは
  ゲイン＋リミッター統合のまま、TPなし）、数値表示4桁切り捨て修正、
  iCOMP最短1ms、iLIMITアタック最短0.01ms・リリース最短1ms、ms統一・μs廃止。
- 非表示: Masterプラグイン枠、Masterフェーダー操作、Discord Mix送信／ゲイン
  （門4）、VADしきい値。故障時は無送信＋明示表示で生マイクを送らない。

### 2026-12-15 音声再設計・門4（§0.5の実装記録）

- 状態: 門3はWindowsビルド2026.1215.25（x64、337,618,055 bytes）成功・
  実機未検証。門4は実装済み（記録時点で未ビルド。後に2026.1215.26成功）・実機未検証。門5は未着手（記録時点）。
- 信号: `VOICE_SEND_GATE=4`（レンダラとメインを同時移動）。エンジンの
  Discordタップ（バス253）は、全体ミュート／PTTでゲート済みのMaster OUTに
  指定出力の直接音声共有を加えたもので、画面共有の直接音声は加えない。
  Fluxer VC未参加でもDiscord送信がエンジン活動となりMasterが動く。
  宛先ごとの複製チェーンは作らない。直接共有と同じ出力を選んだ追加入力は
  共有中だけMasterから抑制され、割当は保持される。
- Discord送信ゲインは表示される後段ゲインとして、メインでDiscordタップへ
  だけ適用し、表示範囲-60〜+12dBへクランプする。Fluxer送信とマイクテスト
  には掛からない。門3までは実行時射影で0へ中立化していた。
- 実行時射影は門4でも門3の最小構成（固定1・追加入力1・ステレオBus1・
  Masterメーターのみ）を維持し、隠れたトラック／Bus／ルート／Master
  インサートを復活させない。保存済み設定・割当は保持する。
- 表示: Discord Mix送信ボタン／状態／送信PCM診断／送信ゲインを同じ見た目で
  戻す。VADしきい値等、門4で使えないものは表示しない。送信中にエンジン／
  Masterが未準備・故障した場合はDiscordモードに「Mix送信不可（無送信）」を
  明示し、生マイクへバイパスしない。Bot接続・切断・再接続は音声グラフに
  依存しない。
- 受信: 既存の並び替え／PLC／再購読／診断を維持し、復号音声は標準再生
  デバイスで再生する。再生中の出力デバイス切替を検知して新しいデバイスで
  再生し直す。隠れた受信バスは作らない。
- Bot範囲は広げない: 一時チャット／一時サーバーなし、DMは同一サーバーの
  ユーザーへのボット名義直接DMのみ、トークンのみ、invisible固定、
  招待URLは基本最小権限固定、Discordブリッジは再実装しない。Discord設定は
  専用設定画面へ集約し、自動ログインと通知は単一トグルを維持する。

### 2026-12-15 音声再設計・門5（§0.5の実装記録）

- 状態: 門4はWindowsビルド2026.1215.26（x64、337,619,381 bytes）成功・
  実機未検証。門5は実装済み（記録時点で未ビルド。後に2026.1215.27成功）・実機未検証。門5後は長時間
  安定性（ソーク）と実機受け入れが残る。
- 信号: `VOICE_SEND_GATE=5`（レンダラとメインを同時移動）。実行時射影は
  門5でも最小構成（固定1・追加入力1・ステレオBus1・Masterメーターのみ）
  を維持し、門を進めても旧多数トラック／Bus／ルート／Masterインサートは
  復活しない。保存済み設定・割当は保持する。
- 共有: 画面共有／範囲指定共有（ドラッグ枠、確定でのみ開始、キャンセルで
  無共有）／カメラ（画面共有内のみ）／音声共有は今の操作のまま。音声共有は
  指定アウトプット（出力ループバック／アプリ出力／IFループバック入力ペア）
  の直接出力で（出力デバイスは§0.5確定構成の分離証明条件付き、2026-12-16固定）、Master・ミキサー操作・PTTを通らない。音声共有のみ
  でも相手に画面共有タイルが出る。直接トラックは1つだけ（画面共有直接
  音声が音声共有直接出力に勝つ）。同じ出力の追加入力は直接共有中だけ抑制
  され、割当保持・共有停止で復帰する。自プロセス再生音は除外する。
- ASIO盲点: 音声共有経路にも無音検知とUI警告を持たせ、ミキサー入力の
  警告とは別ソースで保持し互いに消し合わない。TotalMix経路（DAWトータル
  バス→センドで別ステレオアウト→ループバック入力ペア→音声共有）を想定
  経路とし、ループバック入力は共有専用でミキサー側にも入れると二重・
  フィードバックになる。
- 表示: 共有面全体と門4までの機能。VADしきい値は未配線のため表示せず、
  保存済み値は保持する。使えない機能はグレーアウトではなく非表示のまま。

### 2026-12-15 レビュー修正第1弾（§0.5の実装記録）

- 状態: 門0〜5レビュー条件付き合格への修正第1弾（高4件・中高4件＋
  質問チャット裁定2点）は実装済み・未ビルド・実機未検証。
- Busインサートを表示・操作可能にし、見えないプラグインを鳴らさない。
  固定センドの未配線メニュー項目（No Send／Replace）は表示しない。
  追加入力OFFは旧複数mainルート全てを無効化し、選択時は1本へ正規化する
  （保存ルートは保持）。追加／Busの旧単一パンは射影で中立化し隠れた
  バランスとして効かせない。
- ブリッジ開始／停止に上限時間を設け、超過時は無送信＋明示表示で
  再参加が無音のまま固まらない。遅れて解決した開始は停止して漏らさない。
- （履歴・裁定により廃止）出力ループバック直接共有は自再生を拾うため実効ゲインを-12dBに制限し
  警告する。同一出力判定は種別表記・既定出力・画面共有同一性不明・
  キャプチャ方式違いを正規化し、二重化を止める。キャプチャ側ループ
  バック入力はgroup優先でキャプチャエンドポイントとして開き、ペア指定を
  尊重する。
- 裁定: プラグイン単体故障はドライ通過せずそのトラックだけ無音＋！バッジ
  と理由表示、手動バイパスは可。センターモノラル化は片側入力ピーク＝
  Master到達ピークを基準とし、両ch同信号の上昇と逆相消滅を仕様とする。

### 2026-12-15 レビュー修正第2弾（§0.5の実装記録）

- 状態: 門0〜5レビュー条件付き合格への修正第2弾（中項目）は実装済み・
  未ビルド・実機未検証。修正第1弾は2026.1215.28成功・実機未検証。
- エンジン側でも最小構成を検証し、旧Masterゲイン／ミュート／パン／出力
  プリアンプ／Masterインサートと隠れたトラック／Bus／ルート／チェーンを
  鳴らさない（TS射影単一依存を解消）。プリセット／初期化は表示中最小構成（ミキサープリセットは§0.5削除決定により置換済み。保存データは破壊せず保持）
  だけに限定し非表示分を保持する。追加入力enabled=falseは表示・射影・
  エンジンで一致させ隠れた無音要因にしない。入力音量移行はプロファイル側
  マーカーとwrite-ahead記録で冪等化し二重掛け／消失を防ぐ。
- 使えないUI（Master I/O検出の常時disabled、設定検索の死に項目、優先PTT表示、
  Audioトグル無反応、ショートカット範囲過大表示）を配線または非表示化した。
  自己キャプチャ警告に実効ゲイン上限-12dBと現在実効値を表示する。品質
  ティア手動ロックは自動降格後も上限へ復帰し、解除で自動降格が再開する。
- Discord参加前段にタイムアウトと失敗表示を付け、Discord単独送信も入力音量
  移行・デバイス同期・未解決無送信を経由する。出力音量／deafenはDiscord受信・
  Monitor・マイクテスト返しにも効く。通知OFF時は履歴再生でバッジ／トーストを
  復活させず、表示中チャンネルの新着は自動反映する。画面共有音声ミュート中は
  直接音声有効と数えず、無音の音声共有トラックを並存させず、範囲共有失敗時は
  フラグを開始前へ戻す。
- 文書: 実機受入順序と受入件数（手順書73件が正、本書§12の49件・仕様書32件は
  部分集合）、明示バイパス旧節の廃止、§14履歴明示、門3実装記録、画像／絵文字
  ディスクキャッシュ上限未実施とLRU256内訳を明記した。

### 2026-12-15 レビュー修正第3弾（§0.5の実装記録）

- 状態: 門0〜5レビュー条件付き合格への修正第3弾（低項目＋仕上げ）は
  実装済み・未ビルド・実機未検証。修正第2弾は2026.1215.29成功・
  実機未検証。Windows版コンプリートは門0〜5実装＋レビュー修正＋
  ビルド成功を指し、実機確認は未了。
- レイテンシ補正の表示・診断・検索文言を実態へ一致させた。補正は
  追加入力を遅らせて固定チェーンと揃える遅延で、送信経路推定には
  加算しない。固定直行と固定→Bus経由の時間差は表示のみで補正対象外。
  旧「声／Mix／マスターチェーン」診断表示は固定／Master OUT／表示中
  チェーンへ直し、故障スロットは「このトラック無音」と表示する。
- Discord右クリックとメッセージのホバー操作では、権限が無い操作を
  グレーアウトせず表示しない。既存リアクションの表示は残し、権限が
  無い場合は操作として扱わない。
- マイクテストは停止時に不可表示・レベル表示を残さず、開始中も停止
  操作できる。
- ハードクリップ仕様（チェーン境界±1.5、最終出力±1.0、クリップ表示は
  クランプ前）を§0.5へ明記した。Discord履歴は直近20件と明示する。
  フリーズ案内は設定ミキサー節に短く置いた。
