# Fluxer Studio Portable — 仕様書

最終更新: 2026-12-15 / 対象: `portable-phase1` ブランチ（上流ベース `3f98a80`）
この仕様書は「生きた仕様書」であり、挙動を変えるコミットは同じコミットでこの文書も更新する。
保守手順は `MAINTENANCE.md`、利用者向け説明は `../PORTABLE.md`、
統合要件書は `~/workspace/fluxer-portable/REQUIREMENTS.md`（v0.2）を参照。
追加要件があった場合は、要件書と本仕様書の両方へ全て反映し、整合性を精査して並行編集する
（保守性・パッチ作成・他エージェント引継ぎのため、2026-12-14 決定）。

---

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

### 現在の状態（2026-12-17）

- 状態ログの単一記録は `~/workspace/fluxer-portable/STATE-LOG.md`（2026-12-16 13:20 JST裁定で移管）。現行要約: 最新成功はWindows 2026.1216.86候補（run 50051052525 x64 338,024,573・arm64 335,855,970 bytes、実機未検証）／Linux 2026.1216.70（run 49900177591 333,190,099 bytes、Linuxは実地試験・修正・バグ検出・最適化専用で、GitHubビルド／アップロードは禁止するがローカルビルドは可）。クリティカル重点（2026-12-17 12:16 JSTユーザー指示: Master OUTがボイスに乗ること・Discord受信安定）監査指摘M1/M2/D1/D2/D5への当時未コミット修正（HEAD 322cf9d8、未ビルド）: M1 PCM不在が続くMasterは5秒後にmuted先行publishで存在を確保し活性化は証明ゲート維持（共有は鮮度必須のまま）、M2/D5 PCM宛先ウィンドウはvoice activity所有者のみがclaimし設定/DM等の後登録でMaster＋Discord受信PCMが無言で奪われない（pcmRoutingカウンタ露出）、D2 reorder deliver例外で現パケットを再pushしない（exactly-once、receiveDeliverErrors）、D1 SSRC上限evict/終了時のbuffered破棄をreceiveReorderDroppedPacketsで名前付き計数。追加: DAVE遷移でreorder破棄（旧epoch配達による購読破壊防止）、deafen解除で受信自動再開＋gateway状態をstale cacheで上書きしない、背景スロットリング無効化、worklet reprime 60→300ms、多人数ミックスソフトニー、SSRC distinct診断。Master追加: ended trackはstaleとして再publish、signal-restart/E2EE再publishは同一MSTの新publicationをadoptし重複・停止を防ぎ、context resumeはsuspended以外も対象。証明: DiscordBotAdapter 112 tests・PcmBridge/Worklet 40 tests・StudioPcmBridge 27 tests・desktop tsc合格。敵対監査A/B追加修正（当時未コミット・未ビルド）: A1 proof-stale×PCM不在でもM1 muted先行publish到達・episode開始固定、A2 bridge開始時publish kick＋worklet失敗時muted-only開始・rejection evict、A3 活性化連続失敗3回でバス再起動＋PCM不在中unmute阻止、A4 activeDesired実態再照合250ms、A8/B5 PCM宛先はvoice所有者のみclaim（初回登録claim・タイトル推測fallback廃止、未claimは計数drop）、B1 購読失敗の名前付き計数＋世代束縛backoff再試行、B2 再接続epoch境界クリア＋resync＋handler冪等化、B3 deliver例外は当該のみ計数し後続継続・released実数、B4 宣言lossへ正確位置PLC挿入（credit相殺）、B6 queue cap30・stall債務catchup返済・flush遅延。ホップ計数露出。証明: StudioPcmBridge 34・DiscordBotAdapter 121 tests、desktop tsc合格。フェーズゼロ精査追加修正（当時未コミット・未ビルド）: MasterはpublishedでもPCM staleなら自己回復継続＋force activity再駆動、PCM宛先claimはvoice&&inCallのみ、jitterはMaster活性化の品質証拠へ降格（rate維持・共有従来）、gestureでcontext resume、bus1無言drop分離計数。DiscordはDAVE遷移でreorder clear廃止（前提虚偽を実コードで確認）、signalling/connecting再接続境界、破棄中stream検出＋close回復、解放ホップ分類計数（未知SSRC/未購読/復号null）、PLC credit失効、sink失敗固着解除、episode計数リセット、LRU evict、worklet overflow/trim/非有限計数。証明: app94・StudioEngine98・Discord129・Worklet15 tests、desktop tsc合格。次は対応表付き06深部再監査→合格後最小ビルド。実機全門未了、実機NG台帳未閉。Discord受信残件修正（HEAD 98b91d05に対する当時未コミット・未ビルド）: worklet overflow/trim/非有限はdelta→renderer累積→IPC→main状態（receiveWorkletOverflowFrames等）＋LatencyDiagnostics/Discordモード診断へ転送、未知SSRCは300ms・20pkt/SSRC・32SSRC上限で保留しmapping到着時に購読して順序通り回復（保留/回復/期限切れ計数、期限切れは未知SSRCとして計数）、Opus FECはdecodeFecを持つデコーダでのみ最終欠落フレームを次パケットから回復しopusscript 0.1.1（decodeにdecode_fec引数なし）では不可計数＋PLC代替（回復/不可/PLC/失敗/破棄計数）。証明: DiscordBotAdapter 135 tests・app対象38 tests・desktop tsc合格。実機全門未了。Master証明残件修正（当時未コミット・未ビルド）: worklet描画フレーム/可聴フレーム（-80dBFS）/ピーク計数で証明を可聴到達まで延長し、destination track ended/muted・context時計停止を名前付きfail-closed、sender bytesはlocalEgressと改名しSFU受信確認ではない限界を明示、stats陳腐化/カウンタリセットはrebaselineで回復（proofRebaselines計数）。証明: voice/studio 334 tests合格。実機全門未了。マイクテスト単独PCM宛先修正（HEAD `0d20b07a` に対する当時未コミット・未ビルド）: PCM宛先claimはvoice（通話）優先・mic-test単独claim可とし、voice競合時はmic-testを名前付き拒否（`pcm-target-voice-priority`）して通話終了時に復帰、設定/DM等の非claim登録は従来通り奪取不可。ready期限は2.5秒から20秒（エンジン冷起動上限15秒＋捕捉・初フレーム）へ延長し、標準入力未解決／期限切れPCM未到達／開始失敗／PCM停止を別理由名・別文言で表示。ホップ計数は`pcmRouting`（claim種別・拒否・preempt・復帰・bus1転送先別・mic-test中no-target drop）とmic-test `hopCounters`（初フレーム待ち・受付/棄却フレーム・描画報告）へ露出。証明: PcmTargetClaim 8 tests・app対象19 tests・desktop tsc合格。実機全門未了。Discord受信ゼロPCM宛先修正（HEAD `8528de2e` に対する当時未コミット・未ビルド）: PCM宛先claim入口行列をvoice＞discord＞mic-testへ拡張し、Discord参加／受信開始の所有ウィンドウがclaim（参加前にclaim、失敗時解放、退出／切断／受信OFF／非同期ボイス終了で解放、所有者消失時は状態ポーリングで未claim時のみ再claim）する。mic-testはdiscord競合時に名前付き拒否（`pcm-target-discord-priority`）され奪取できず、Fluxer voice退出時はmic-testより先にdiscordへ復帰し、discord退出後にmic-testへ復帰する。bus252ホップ計数（転送先別forwarded・no-target drop・target-destroyed drop）を`pcmRouting`へ露出。証明: PcmTargetClaim 15 tests（行列1〜5）・desktop tsc合格。実機全門未了、実機NG台帳未閉。Discord通知既読・未読判定（2026-12-17 14:23 JSTユーザー指示、HEAD `8528de2e` に対する当時未コミット・未ビルド）: メンション／DM／サーバー追加通知は既読・未読を判定し、ログイン外の間も含めて保持する。mainがポータブルdataへ通知台帳（`discord-notifications.json`、上限50件、原子的書込、失敗は名前付き計数）を永続化し、対象を開いた／画面上にあった通知は既読化されて再起動・再ログインの再生で再バッジしない。ログアウト／切断では台帳を消さず、次回ログイン時の追いつき走査（チャンネル別メッセージwatermark＋既知サーバー／DMチャンネル、走査上限200チャンネル・取得20件、初見は基準seedのみ）でログイン中に到着したメンション／既知相手DM／サーバー追加を未読として判定する。通知OFF期間は台帳・watermarkを空にして再判定せず、トークン入替／削除で台帳を消す。VC通知バッジ非保持とは別扱いで、ボイス通知は従来通りライブのみ・台帳に入れない。限界: 初見の相手からのDMはログイン中にBot APIで列挙できず追いつき対象外。証明: DiscordBotAdapter 136 tests・DiscordChatModel 52 tests・desktop tsc合格。実機全門未了、実機NG台帳未閉。 PCM宛先ハブ（2026-12-17 14:34 JSTユーザー指示・06指摘、HEAD `13202b12` に対する当時未コミット・未ビルド）: 単一Master OUTを宛先ごとに複製せず、bus毎宛先表（bus1 Master=voice＞mic-test、bus2直接共有=voice、bus252 Discord受信=discord＞voice）で分配し、discord claimはbus1/bus2宛先を決めずFluxer回路を吸わない。同種claimは先行所有者が勝ち第二ウィンドウは名前付き拒否（`pcm-target-same-kind-owner`）＋standby復帰で無条件置換しない。処理順序はFluxer優先（bus1/2同期転送、Discord送信tapは1 microtask遅延・順序保持・上限1000で超過は計数drop）。activityは窓所有（inCall/mic-test所有窓以外からの退出・gate・停止報告は名前付き競合計数で拒否、所有窓破壊で自旗のみ解除しエンジン再駆動、UI/メーター可視はsource×窓別）。入口行列1〜10＋activity所有4件をPcmTargetClaim 16 testsで証明、desktop tsc合格。実機全門未了、実機NG台帳未閉。 フェーズゼロ新規監査対応（06高2中高9中4、HEAD `991baf7c` に対する当時未コミット・未ビルド）: A-1 muted先行publishはpublish前にLocalAudioTrackをmute＋isMuted検証しAddTrack muted:true・sender disabledで開始、publish後も検証し不可ならfail-closed unpublish、リング側feed gateがmute確認前PCMをdrop・muted中無音置換・検証済みunmute後のみ実サンプルを通しmute失敗時も無送信。A-2 Master workletにstanding入力ASRCサーボ（±500ppm、Catmull-Rom補間、±100ppm×600秒合成でunderrun/trim/overflow 0）。A-3 Master専用AudioContext化＋statechange/devicechange/時計監視でcontext喪失時に再生成・muted再publish・意図復元再証明（48kHz不一致は1回再生成、2回目明示no-send）。A-4 gate epoch変化でworkletリングflush＋旧epoch drop計数しmute/PTT尾漏れを切る。A-5 seq/engineGeneration/gate epoch/gateOpenをmain→rendererへ伝播し未スタンプ/重複/逆転/旧epochをdrop計数、sender証明にchannelCount・duration/energy決定的ネガティブを追加。B-1 @discordjs/voice 0.19.2・opusscript 0.1.1を正確ピンし起動時形状契約probe（不一致は名前付き終端失敗・受信ブロック、counter契約はready判定）。B-2 RTP timestamp解析で欠落をフレーム化（最大3フレーム/パケット）、DTX無音分類、SSRCアンカー話者オフセット（RTCP不在のため絶対同期は不可と明記、再生FIFO維持）。B-3 opusscriptはdecode_fec到達不能でFEC不可を明記し偽FECなし、空入力デコードのlibopus PLCを実測採用（挿入フレームのみ計数、フォールバック計数）。B-4 適応jitter窓（p98スプレッド+20ms、30〜200ms、ギャップ時計は欠落seq束縛）。証明: app studio 348・Discord 158・desktop対象100 tests、desktop tsc合格。実機・実Discord・実SFU未確認、実機NG台帳未閉。 残件A-6〜A-9/B-5/B-6対応（HEAD `84dc0346` に対する当時未コミット・未ビルド）: A-6 合成Master trackはuserProvidedとしてデバイス切替・restartで実マイクへ差し替わらない（同一性・getUserMedia未呼出テスト）。A-7 送信は希望320kbps・RED・stereo・DTX無効をチャンネル上限内へRED→ビットレート→stereo順で劣化し、実測ビットレート・RED実態・encoding上限を診断へ露出。A-8 Master最終天井-1dBFSサンプルピーク（TPではない、膝下透過）をゲート後とDiscord合算へ適用し+6dB合算でも天井以下。A-9 renderer背圧はcredit未ack8＋drop-oldest4＋250msリースで200ms停滞後も滞留60ms以内に復帰し破棄を計数。B-5 Discord受信NACKは交渉定義がなく不可と確定し損失天井（適応窓30〜200ms・保持25pkt・宣言欠落最大3frame/pkt・話者キュー30frame・PLC減衰3+無音2）を仕様化、receiveNackAvailable=false・RTCP計数・回復不能欠落を露出。B-6 話者別サニタイズ/クリップをmix前必須化し話者別peak/underrun/非有限/クリップ診断で異常話者を隔離。証明: app360・desktop268・cargo167・Discord162 tests、desktop tsc合格。実機全門未了、実機NG台帳未閉。 Linux実地試験第13回（2026-12-17、HEAD `526434d4`、当時未コミット・Linuxビルドなし、VM疑似証明）: Master最終天井をPipeWire実駆動で証明（固定センターモノ+5.94dBFS入力でbus1/Discord bus253ともピーク0.891244≤0.891251・超過0、膝下0.5は0.499972で透過、render-loopbackは-12dB上限ちょうど0.125588、ゲート閉で完全無音、cargo 167合格）。PCMスタンプはengine stdout seq 0..7910単調・欠落重複逆転0・ゲート遷移で再始動なし、世代/gate epochはmainスタンプを単体＋配線追跡で確認（実Electron未確認）。ASRCサーボは実生成worklet合成±100/±500ppm×600秒でunderrun/trim/overflow 0、対照open-loopは枯渇。200ms停滞後の積分巻き上げバグ（starved凍結条件がtrickle回復で不成立、積分-427→+374・再整定約480秒）を実測し、ヒステリシス積分凍結ラッチで修正（停滞後積分84.8で学習継続、回帰テスト追加、worklet 21 tests合格）。天井CPU 0.04〜0.24%・ASRC約0.4〜3.0%/core（VMノイズあり）。180秒ソークRSS平坦・threads9/fds11不変・CPU約5.4%/core・欠落1。実HW・実Discord・実機ASRC未確認、実機NG台帳未閉。 Linux実地試験第14回（2026-12-17、HEAD `be497e7d`、当時未コミット・Linuxビルドなし、VM疑似証明）: bus252共有合算天井を2 null sink正規経路で実駆動証明（生合算ピーク1.861・天井2.09倍でDiscord合算ピーク0.891251以下・超過0、全サンプル再構成bus252=ceiling(bus1+bus2)誤差7.1e-08、PTT閉で共有単独も天井・共有継続、膝下0.60透過、seq欠落0）。その過程で合算前sanitize±1.5ハードクランプが100,018サンプルを平坦化する実バグを修正し素の合算→ソフトニー天井へ（回帰テスト追加、cargo 168合格）。直接共有bus2は±1.0ハードクランプのみで-1dB天井なし（実測ピーク0.979976、仕様文面と矛盾しないが非対称のため天井適用可否は04裁定残件）。番号ドメイン区別: エンジンstdoutのbus252はDiscord送信合算（Master＋直接共有）、IPC/renderer側bus252はDiscord受信再生であり同一番号の別ドメイン再利用（2026-12-15履歴行の「bus252=Discord受信再生のみ」はIPC側のみ）。StudioEngine parse層スタンプ断言12 tests新設（ワイヤseqバイト順・分割再同期・gate epoch/open・u32 wrap・バス特異性・実respawn generation・死子PCM drop）し、gate-ack仮解除中にスタンプが開になる実バグ（未証明サンプル通過・epoch消費）とbus253破棄無計数を修正（stamp14・StudioEngine98・credit/claim21 tests、desktop tsc合格）。Discord 253/252のgateスタンプ不在（mute前パイプ内フレーム・仮解除中）は共有継続仕様と衝突し意味論裁定残件。600秒ソークRSS平坦（7,816→7,820kB）・threads9/fds11不変・CPU約5.4%/core・正常終了、seq欠落12はドライバパーサ欠陥でエンジン帰属未断定、1時間ソーク未実施。実HW・実Discord未確認、実機NG台帳未閉。 Linux実地試験第15回（2026-12-17、HEAD `ce313d9f`、当時未コミット・Linuxビルドなし、VM疑似証明）: bus253破棄計数をStudioIpc `pcmRouting`へ配線し、mainパーサ無言だった破損ヘッダ再同期・破棄バイト・未知バス・コールバック例外を名前付き計数、Discord遅延フラッシュ1件例外で残り全喪失する実バグを例外隔離で修正、bus2ゲート落ち/送信オフDiscord無言ドロップ計数（128 tests・tsc合格、pcmRouting表示消費者は未確認で表示主張なし）。soakドライバ増分パーサ欠陥（未完成パケット破棄）を共有fxp2_parserで修正し合成全分割5809通り等で証明、300秒PipeWire再走seq 0..58594欠落重複逆転0・バイト厳密一致・短読み17回でも無欠落で第14回欠落12はドライバ帰属確定（300秒bus1のみ）、RSS 7,076kB平坦・threads9/fds11・CPU約5.8%/core。bus2 -1dB天井は裁定メモ用意（現状維持推奨・二重整形注意）し04裁定/io判断待ちで未実装、253/252ゲート刻印不在とMaster上流sanitize ±1.5平坦化も設計裁定残件。実HW・実Discord未確認、実機NG台帳未閉。 Linux実地試験第16回（2026-12-17、HEAD `7f43ab87`、当時未コミット・Linuxビルドなし、VM疑似証明）: pcmRouting表示消費者を新設（共有契約StudioPcmRoutingContract単一源泉＋パーサ、producer 1本化し登録副作用のないengine statusにもsnapshot、設定「音声ブリッジ診断」6行で宛先bus1/2/252・転送/宛先なし・破損再同期・遅延例外・credit破棄を表示、核カウンタ0常時表示・malformedは0埋めせず名前付き未知、material key除外でがたつき回帰防止）。Discord遅延フラッシュをDiscordPcmDeferredQueue単体化し実挙動10 tests（例外隔離・上限流入破棄・Fluxer同期優先・送信再確認）。バグ修正: targetStealsPreventedポーリング回数化→窓/エピソード毎1回、applied=0 ackがcredit lease延命、logger例外隔離漏れ。1200秒マルチバスソーク（1時間ではない）bus1 227,571・bus2 191,563・252+253結合227,571全seq欠落重複逆転0・garbage0、共有ON/OFF/復帰3切替のみ、競合区間t60-300sは実時間不足（総12,429pkt）だがt300-1140sは不足16pkt、RSS平坦・CPU約6.7%/core。Rust実バグ3件修正: リサンプラsinc→高速路で既出16フレーム再送＋入力レート4k-768kクランプ、補償遅延線再有効化で陳腐音声最大2秒再生、申告レイテンシ溢れ/報告不一致（飽和加算＋96,000単一定数）。証明: desktop631・app studio361・cargo170 tests、desktop tsc合格。裁定残件（bus2天井・±1.5・253/252刻印）未変更、1時間ソーク・実描画・実HW・実Discord未確認、実機NG台帳未閉。 Linux実地試験第17回（2026-12-17、HEAD `9d8fb42e`、当時未コミット・Linuxビルドなし、VM疑似証明）: クリーン900秒ソーク（1時間ではない）定常t30-900 bus1 173,997/174,000pkt（不足3pkt=15ms、17ppm）・26/29区間が厳密6000・tickLate最大4.66ms・全バスseq欠落重複逆転0・252+253 179,985・998,877,264 bytes=515,949×1936厳密一致・garbage/invalid 0、RSS位相平坦8,176→8,500kB（段差は再構成時のみ）・threads/fds 12/15復帰・エンジンCPU 7.40%/core、ホスト負荷3.88まででも区間厳密で第16回不足は並行コンパイル/テスト競合へ帰属。厳密な不足0は未証明で、遅れティック再同期は設計上音声時間を恒久的に失う。無音ギャップ帰属はpaplay 120秒WAV境界とt600/t720再構成が重なり曖昧。Rust: editor_load_attempts上限256・挿入順・構成中署名保護（最大48）・追い出しをeditorLoadAttemptEvictions計数、TickLateStats累計カウンタ、内蔵バイパス陳腐状態バグ（無音でEQ尾ピーク0.49982473→0.0、gate/compリセット）、補償遅延線idle/不在凍結で最大2秒陳腐再生→liveのみ保持。グラフキャッシュ割当最適化は10.21-10.31→10.38-10.49µs/blockで悪化し不採用・差し戻し。累計診断5項目（tickLateCount/tickLateTotalMs/tickLateLostTicks/editorLoadAttempts=現在件数/editorLoadAttemptEvictions）をTS型・パーサwhitelist・保持・設定表示へミラー（エンジン起動後累計と明記し区間値と混同せず、0/未報告は非表示、material key除外のまま）。TSバグ10件: claim再要求の偽claimed:true、steals-prevented計数捏造、releaseKind復帰無計数、credit overAck計数、pcmRouting契約の不可能なバス種別/小数カウンタ、Discordユーザー別音量一括同期merge→replace、通知台帳診断消費者＋loadFailures/catchupSkippedCapChannels/sinkExceptions、placeholder requestFrame欠落fail-closed、設定material key衝突のJSON構造化＋時計逆行due、worklet partialFrameSamples計数。FXP2パーサ高速化採用（magic fast path＋整列Float32Array.slice、20,000pkt中央値 1pkt/chunk 203.7→121.8ms・8: 200.9→104.2・32: 230.9→74.5、VMノイズ大・節約<約0.5%/core、主価値は二次走査除去）。証明: cargo 174合格/2 ignored・desktop 683/685（DiscordCache実時間flake2件、再走36/36）・app 582・desktop tsc合格、最終化対象StudioEngine 99・app診断/安定性19 tests合格。残件: 裁定3件（bus2天井・±1.5・253/252刻印）、通知読込失敗ラッチ保存が上書きし得る（計数のみ）、catchup 20件超の順序未検証、1時間ソーク未実施、実HW/Wayland/VST3/Discord/Electron未確認、実機NG台帳4件未閉。ビルド可否は2026-12-17 15:07指示により裁定残件が残るため06/04判定後。 Linux実地試験第18回（2026-12-17、HEAD `d8fad777`、当時未コミット・Linuxビルドなし、VM疑似証明）: 第17回残件2件（通知台帳読込失敗ラッチの上書き、catchup 20件超の順序未検証）に対応（上書きと順序は閉鎖、20件上限の限界は下記残件として計数）。通知台帳読込失敗: 読めなかったディスク台帳を既定値で上書きしない不変条件化。破損JSONは原本を一意な`.corrupt-…`へ隔離（既存隔離を上書きしない）してからのみ新規書込可、隔離rename失敗時は保存ブロック継続、破損バイト内の未読は部分JSON推測で救済せず手動回復のみ。IO失敗（ENOENT以外の読込失敗）は保存をブロック＋計数し、保存前・catchup時の再試行で読めたらその間のメモリ上通知とディスク台帳をmerge（一時ロックで旧未読も新通知も失わない）。未読込中はlive watermarkを未判定区間の先へ進めず、catchup走査自体を計数してスキップ（基準seedで未判定区間を飛び越えない）。明示破棄（トークン削除／通知OFF）のみ未読込ファイルの上書きを許し、後の読込で破棄済みを復活させない（トークン削除はDMチャンネル含み、後の通知OFFで降格しない）。カウンタ追加: `loadIoFailures`/`loadCorruptQuarantined`/`loadQuarantineFailures`/`loadRecoveredAfterFailure`（実際にparseできた回復のみ）/`savesBlockedUnloaded`/`catchupSkippedLedgerUnloaded`/`catchupTruncatedChannels`/`catchupPossiblyTruncatedChannels`。catchup順序: 導入済みdiscord.js契約はREST配列順のCollection複写のみで返却順も`after`ページのアンカーも約束しないことを実コードで確認し、ページをid dedupe＋snowflake明示ソート（等号0を返す全順序`compareDiscordSnowflakes`、旧comparatorは0を返さなかった）してから判定、watermarkは取得最大id。シャッフル／逆順／重複入りページで判定同一。20件上限の限界は分離命名: truncated（満杯ページ最大がlastMessageId未満、watermarkは取得最大までで次回ログイン再開＝遅延であって喪失ではない）、possibly-truncated（満杯でlastMessageId到達または比較不能。ちょうど20件と最新アンカーで下部ギャップを隠すページは契約上区別不能。watermarkを止めると毎ログイン同じページで進まないため取得最大まで進め、隠れたギャップがあれば再判定されない喪失として計数しcompleteと報告しない）。隣接修正: 履歴`listDiscordMessages`の`reverse()`（最新順前提・未検証。最古順ページは逆表示、シャッフルは崩れたまま）を同一`compareDiscordSnowflakes`による最古順明示ソート`sortDiscordHistoryMessagesForDisplay`へ置換（意図した表示順は維持、安定ソートで同idは取得順保持、桁違いsnowflakeで辞書順と逆になるケース含むテスト追加）。Rustバグ: pw-dumpフォールバック列挙が素のJSON parseで、グラフ変化時の第2配列追記（trailing characters）でアプリがピッカーから消えた→`parse_pw_dump`経由。列挙ツール出力上限stdout 64MiB／stderr 64KiB（EOFまで排水し子を詰まらせず、超過は切り詰め列挙を完全とparseせず名前付き拒否、不正UTF-8はlossyで列挙全体を捨てない）。VST3 MemoryStream: ベンダー制御seekのi64溢れ（debug panic／release巻き戻り）を飽和＋状態上限クランプ、write上限判定の飽和加算、終端外0バイト読込で範囲外ポインタを形成しない（Linux実テスト、WindowsミラーはCI未検証）。base64: パディング後のゴミ（接合された尾）と途中切断quantumを拒否し、接頭辞を保存状態として無言復元しない。TSバグ: LowSpecCapsの遅着getStateスナップショットがpush済み状態（自動劣化）を巻き戻した→push後はスナップショット不適用。IntersectionObserverは1コールバック内の複数レコードで最古`entries[0]`を読んでいたため、フレーム内に出て戻るとメーターが死んだままラッチ→最新レコード使用。証明: cargo 178合格・DiscordBotAdapter 151 tests（150＋履歴ソート1）・app対象LowSpecCaps/DynamicDisplayVisibility 11 tests・desktop tsc合格（app自前のvitestはローカル未導入でdesktopのvitestバイナリ＋app設定で実行、正規app vitestはCI）。残件: 裁定3件（bus2天井・±1.5・253/252刻印）未変更、possibly-truncatedの隠れギャップ喪失は計数のみで回復なし、破損台帳内の未読は手動回復のみ、1時間ソーク未実施、実HW/Wayland/実VST3/実Discord/実Electron未確認、実機NG台帳4件未閉・実機全門未了。ビルド可否は2026-12-17 15:07指示により裁定残件が残るため06/04判定後。 Linux実地試験第19回（2026-12-17、HEAD `2a4f5967`、当時未コミット・Linuxビルドなし、VM疑似証明）: StudioUiState書込黙殺を修正（IPC前pending消去＋catch黙殺＋{ok:false}/{persisted:false}未検査、読込失敗をuiState無しと誤認して陳腐ミラー上書き、load前patchでload不走行/キー喪失）。確認定義を明示し失敗snapshotを新変更の下へ保持、有限backoff 1/2/4/8秒・5試行上限、localStorageジャーナルで終了後も次回再生（他窓バイト不消去・quota/破損計数）、読込不明時は一切書かず移行は積極的不在のみ、設定診断1行へカウンタ/理由（値なし）。入口行列22 tests。EQ切替は単発type/enable/slope既存10msフェードで無クリック実証する一方、バイパス0.357（傾斜55倍）・フェード中再切替0.136・無効セクション変更の沈み込み・低域f32係数平滑化永久停止（DC0.2467停止）の実バグ4件を統一クロスフェード（現在ブレンド→新チェーン10ms、ドライ恒等、レイテンシ0）＋停止スナップで修正し通常傾斜水準・無効変更サンプル完全一致・低域目標正確到達、定常チェックサム不変。追加入力OFF内蔵状態凍結とencode_pcm_frame固定前提（u16巻き戻り）も修正。TSバグ: VST3スキャンキャッシュLRU逆転、キャッシュ破棄保存失敗で旧復活、同一classId複製への無条件付け替え＋保存失敗無音、SWR同期throwでpendingリーク、Monitor/プレースホルダタイマーリーク2件。dead TS ResamplerはSPEC明記の参照実装のため削除せず。証明: StudioUiState22含む91・desktop55・app17・cargo182合格/2 ignored、desktop tsc合格。残件: 裁定3件（bus2天井・±1.5・253/252刻印）、StudioEngine stdin backpressure設計、コンプ/ゲート/VST3バイパス瞬時、1時間ソーク未実施、実HW/Wayland/実VST3/実Discord/実Electron未確認、実機NG台帳4件未閉・実機全門未了。ビルド可否は2026-12-17 15:07指示により裁定残件が残るため06/04判定後。 Linux実地試験第20回（2026-12-17、HEAD `a521779a`、当時未コミット・Linuxビルドなし、VM疑似証明）: StudioEngine stdin背圧を有界ライター化（write false後はdrainまで最新意図のみ、configure/activity/always-on-top/ping各1・editorスロット別最終意図64上限名前付き拒否、flush順序configure→activity→editors→aot→ping、shutdownは終端で即書込、世代破棄非再生、stdinBackpressure計数露出。実子プロセス600ms未読で保留3件・回復後最新のみ、11 tests、対象125 tests）。バイパスクロスフェードをiCOMP/iGATE/iLIMIT/VST3へ拡張（共通BypassMix 10ms・生ドライ・レイテンシ0・収束ビット同一、段差0.19〜1.0→通常傾斜約0.0065、フェード中故障はfail-closed無音でドライ漏れなし、収束バイパスではVST3未実行、ロード時バイパス初回unbypass穴も修正、cargo 187合格/2 ignored）。バグ4件: LinuxプラグインパスへWindows大小文字/バックスラッシュ規則誤適用、VST3 bundle fingerprintが壊れたsymlink1件で全滅＋moduleinfo更新不可視、括弧付きclassIdブラックリスト不一致、Linuxツールtimeoutをヘルパーのパイプ保持で突破。残件: 裁定3件（bus2天井・±1.5・253/252刻印）、レイテンシ補償ディレイ変更フェード、EQホット信号継ぎ目、リミッタenable即時、stdin診断UI消費者、1時間ソーク未実施、実HW/Wayland/実VST3/実Discord/実Electron未確認、実機NG台帳4件未閉・実機全門未了。ビルド可否は2026-12-17 15:07指示により裁定残件が残るため06/04判定後。Linux実地試験第21回（HEAD `d59f0af8` に対する当時未コミット・Linuxビルドなし）: レイテンシ補償ディレイ再ターゲットを同一バッファ内タップ10ms smoothstepクロスフェード化（段差最大1.0000→≤0.0066、確定後サンプル正確・ビット同一、チェーン後タップのみでドライ混入なし）＋補償ライン常時駆動で初回有効化の無音・段差解消、EQホット信号継ぎ目0.5000→0.0016（±1.5境界不変）、リミッタenable/disableをdB線形10msフェード、ゲートrangeを既存平滑化へ、cargo 190合格/2 ignored。engine stdin背圧診断UI消費者: 共有契約StudioEngineStdinContract＋parser（malformedは名前付き未知・ゼロ埋め禁止・改名はコンパイルエラー）、既存engineStatus読みへ相乗りし設定音声ブリッジ診断へ2行（17種到達可能・material key除外・行数不変でがたつき防止）、app新規11・desktop stdin13 tests、desktop tsc合格。バグ3系統: エディタキュー32件無言ドロップを最新意図＋最古追い出し名前付きイベントへ、editor_options無制限成長剪定＋位置ラップ拒否、範囲共有クロップを真の交差化し未選択領域配信・NaN通過をfail-closed。残件: 裁定3件（bus2天井・±1.5境界・253/252刻印意味論）、範囲共有凍結フレーム継続配信の裁定、ライン年齢超補償の到達段差、1時間ソーク未実施、実HW/Wayland/実VST3/実Discord/実Electron描画未確認、実機NG台帳4件未閉・実機全門未了。ビルド可否は2026-12-17 15:07指示により裁定残件が残るため06/04判定後。Linux実地試験第22回（HEAD `88d052c2` に対する当時未コミット・Linuxビルドなし）: 範囲共有クロップnull/ソース映像なし時は凍結フレームを配信せず最後の有効寸法で黒塗り＋名前付き状態（black-crop-invalid/black-source-unavailable/ended-source）＋カウンタ公開、自動復帰、ソース終了は明示終了（RegionCrop 12 tests）。Rust: iEQ HP/LP共振ピークをフィードバック/自己キャプチャ静的上限へ計上しLoopGainGuard負allowanceを拘束（-12dB保証のEQ単独破りを閉鎖）、Linux VST3無音プラグインの前ブロック再生を出力事前ゼロ化＋silence flag尊重で解消、param editキュー最新意図合体、プラグイン自己申告バス/クラス数上限、configure/activityのプロファイル再パース一本化でconfigure約2.6倍・activity約18倍（計測採用）、cargo 195合格/2 ignored・windows-gnu check合格。TS: DM解決失敗コード別Mapを64件上限＋other集約＋非負安全整数のみ受理、共有IntersectionObserver同一コールバック二重購読/古い解除/observe例外残留を修正、FloatingUnreadIndicatorsの観測集合をMutationObserverで現在子要素へ常時一致、Viewport再生登録例外ロールバック（DiscordBotAdapter 153・SharedIntersectionObserver 7 tests、desktop tsc合格）。残件: 裁定3件（bus2天井・±1.5境界・253/252刻印意味論）、範囲共有黒塗り状態の送信者UIバッジ未実施、Linux VST3 performEdit未配線・kIoChanged形状再読なし、prefetch無言破棄・SWR429保持行上限、1時間ソーク未実施、実HW/Wayland/実VST3/実Discord/実Electron描画未確認、実機NG台帳4件未閉・実機全門未了。ビルド可否は2026-12-17 15:07指示により裁定残件が残るため06/04判定後。 Linux実地試験第23回（HEAD `353c754d` に対する当時未コミット・Linuxビルドなし）: Linux VST3 performEditを配線（分離型コントローラのエディタ編集が破棄されinputParameterChangesがnullだった→パラメータ毎最新意図合体キュー経由でsample 0点としてプロセッサへ、try_lock+swapで音声スレッド非ブロック、非有限編集は共有キューで破棄し最後の有限意図保持）。VST3 processの毎ブロック割当（通常ステレオ4割当/ブロック）を事前確保バッファ＋パラメータ変更プールで定常状態ホスト側割当0へ（ピーク超過時のみ一度成長し保持、ベンダ内部割当は対象外、Windows側は従来通り）。aux出力全チャンネル単一スクラッチ共有の上書き、poll_latency_changeのnull逆参照とkIoChanged無視（バス数再読・チャンネル1..=8クランプ・バッファ再構築）、バッファ長不足panicをfail-closedへ。pw-record対象消失は実測で無言無音より悪く、孤児化したpw-recordが既定ソースへ再リンクして再起動アプリ/モニター/マイクを誤捕捉し続けた→node.dont-reconnect=trueで対象死・不存在時に名前付き終了、1秒周期validator（serial+PID+class+リンク状態+identity+自己ツリー再検査、無効で子をkill/reapし有界backoff再解決）、確認前音声は有界保留し未確認の無音を健全証明にしない、対象はserialのみ（名前/id再利用・serial 0拒否、最低serial決定的選択）、PID identity（start-time+comm）でPID再利用誤捕捉を拒否し新PID再起動は自動捕捉せず再選択を明示、子プロセスは全経路kill+wait、相対PATH実行拒否。TS: Discord prefetch破棄/失敗を名前付き計数（queue上限64・空id・warming失敗・セッション跨ぎqueueクリア、hover失敗計数）、SWR 429保持行上限256で有効なnotBeforeを落とさない（期限切れ優先追放、全行有効時は最早期限をgate全体へ統合し計数）、SwrCache同時ロード後の上限超過残留をsettle時再evict＋背景更新失敗計数、範囲共有黒塗りの送信者UIバッジ（1秒持続後のみ理由名表示、VoiceControlBar隔離チップ＋ミキサー警告＋設定診断固定1行、material key除外でがたつき防止）。証明: cargo 209合格/2 ignored・desktop DiscordCache41+DiscordBotAdapter155・app RegionCrop14+StudioBridgeDiagnostics62+MixerRenderStability7 tests、desktop tsc合格、git diff --check合格。残件: 裁定3件（bus2天井・±1.5境界・253/252刻印意味論）、Linux input_events/process_context null（テンポ依存プラグイン）、Windows VST3毎ブロック割当、pw-record validatorの間接リンク/同一アプリ二重捕捉時の検出限界・新PID自動再捕捉は名前保持の設計判断、1時間ソーク未実施、実HW/Wayland/実VST3/実Discord/実Electron描画未確認、実機NG台帳4件未閉・実機全門未了。ビルド可否は2026-12-17 15:07指示により裁定残件が残るため06/04判定後。クリティカル再現ハーネス構築（2026-12-17、HEAD c1a9b6d6、当時未コミット・未ビルド）: hidden/critical-harness/ にSFU合成（muted先行publish・活性化・再接続adopt・ended、ホップ計数、muted窓peak=0）・PCM注入（FXP2生成/検証、天井-1dBFS、seq u32ラップ、負制御）・RTP再生（Discord受信reorder/宣言loss/PLC参照モデル13シナリオ＋JSONLリプレイ）・計数回収（実診断スナップショットからMaster/Discordホップ連鎖の断線候補名指し）・がたつき計測（material-gateモデル naive60→gated6再描画/60poll＋実機layout-shift計測スニペット）を構築し run-all.mjs 5系統全合格。合成証明のみで実機NG台帳4件未閉・実機全門未了、共有画面の相手表示は合成対象外で実機のみ。Windows適用（2026-12-17、HEAD 6adc48cbに対する当時未コミット・未ビルド）: Linux知見をWindowsミラーへ適用し、VST3 process毎ブロック割当（バス記述子/チャンネルポインタ/パラメータ変更Box）を事前確保＋プール再利用へ（再構築はload/kIoChanged妥当形状時のみ、編集ドレインtry_lock+swap、auxゼロ埋め削除、null/短バッファfail-closed、異常バス数宣言時は旧形状維持）、バスチャンネル数1..=8クランプ（load/kIoChanged、Linuxと同一）、param edit poison時もinto_innerで継続、process loopback対象をpid+生成時刻+イメージ名で同定し全（再）open前再検証＋1秒対象watch（対象終了/pid再利用/同定不能/自ツリーは名前付き終端拒否、既定出力へ代替しない）とした。ハーネスrun-all.mjs 5系統全合格（合成のみ）。証明: windows-gnu check（--tests含む）合格・Linux cargo 209合格/2 ignored・git diff --check合格。Windows実行・実プラグイン・実WASAPI対象消失挙動は未検証（保護対象は同定不能で拒否され得る）、実機NG台帳4件未閉・実機全門未了。.83ビルド失敗診断（run 50023167483、当時未コミット・再ビルドなし）: 両arch JS unit tests Step9でStudioEngine.stamp.test.ts:435のみ失敗（app853合格・desktop723合格/1失敗）。根本は製品でなくテスト絶対値断言で、Windows .cmdラッパーkill後にnode孫プロセスが陳腐PCM chunkを出し続けstaleEnginePcmChunksDroppedがx64 46・arm64 43となった（陳腐破棄は作動）。注入前後を同期測定し厳密に+1を断言へ修正し、疑似エンジンはstdin EOFで終了。証明: stamp 15 tests・desktop tsc合格。実機NG台帳4件未閉・実機全門未了、再監査全通過後にのみ再ビルド。ツリーkill終了証明追加（HEAD 1cf50a35に対する当時未コミット・再ビルドなし）: respawnテストは疑似エンジン実pid（Windows .cmd背後のnode孫）を記録し、Windowsはtaskkill /PID <wrapper> /T /F、POSIXは直接SIGKILLでツリーを殺し、ラッパー終了かつ記録pid不存在を証明してから再起動世代を見る（孤児PCM注入なし、陳腐注入は差分厳密+1維持・下限緩和なし）。同型点検: 外部killする実プロセス試験は当該テストのみで、StudioEngine.test.tsの疑似エンジンは自らexit／shutdownコマンドで終了（250ms、killタイマ2000ms前）、StudioEngineStdin.test.tsはnode直接起動、絶対値1断言は合成注入のみ。証明: stamp 15 tests・desktop tsc合格（Linux実走、Windows taskkill経路はCI未検証）。実機NG台帳4件未閉・実機全門未了、再監査全通過後にのみ再ビルド。同型sweepで疑似エンジン全系統に実pid記録・ツリーkill・不存在証明を追加した（Windows taskkill経路はCI未検証）。Linux実地試験第24回（HEAD 5d8674e6に対する当時未コミット・Linuxビルドなし）: Linux VST3 processのinput/output_events・process_context nullを空IEventList＋実ProcessContext（48kHz・120BPM・4/4・サンプル前進・bar floor）へ、0バス時もinputs/outputs非null化。リサンプラfast↔sincの17フレームレイテンシ段差がドリフト制御リミットサイクル（600秒1205遷移）を生んでいたのを両モード定常17フレーム（0.35ms）へ統一し2遷移へ、sinc内側ループ約13%・graph plan 110→14ns等の計測最適化採用。TSバグ4件: Discord通知台帳watermark/DM無制限をLRU 1000/200＋破棄計数・診断表示＋削除チャンネル掃除、subscribe失敗latchで受信/バッジ永久死を成功後latchへ、画面共有leaseタイマー残留停止、SessionScheduler originマップ剪定。証明: cargo 214合格/2 ignored・desktop 158・app対象115 tests・desktop tsc合格。残件: 裁定3件（bus2天井・±1.5境界・253/252刻印意味論）、Linux IHostApplication未移植・MIDI未配線、Windows bar_position追随、1時間ソーク未実施、実HW/Wayland/実VST3/実Discord/実Electron未確認、実機NG台帳4件未閉・実機全門未了。Linux実地試験第25回（HEAD 275a4073に対する当時未コミット・Linuxビルドなし）: Linux VST3 IHostApplicationをWindows実装から移植（getName/createInstance IMessage・IAttributeList、IPlugInterfaceSupport、factory setHostContext、component/controller initializeへ同一host、IConnectionPoint両方向connect/disconnect、結合型controller二重terminate修正、hostContext診断）。ProcessContextを共有モジュールへ一本化しWindows bar_position_music 0.0固定をLinux同一の小節頭floorへ追随（他フィールド乖離なし、saturating加算統一）。TSバグ3件: FavoritesCopier同一設定reconfigureで実行中コピー結果が無言破棄され再投入されないlatch、GatewayClient heartbeat_interval無クランプ（極小/タイマ範囲超で洪水）を1000〜300000msへ、DesktopInstanceCertificates problemsマップ無制限を256上限＋最古破棄へ。証明: cargo 218合格/2 ignored・desktop vitest 733・desktop tsc合格・windows-gnu check合格。残件: 裁定3件（bus2天井・±1.5境界・253/252刻印意味論）、Linux MIDI未配線・IPlugFrame/IRunLoop未実装、DesktopTrustedCertificates worker timeoutなし（未証明）、1時間ソーク未実施、実HW/Wayland/実VST3/実Discord/実Electron未確認、実機NG台帳4件未閉・実機全門未了。音声デバッグ欄（2026-12-17 20:50 JSTユーザー提案・20:53 JST拡張指示、当時未コミット・未ビルド）: 開発者モードのユーザー右クリック「ユーザーをデバッグ」直下に非操作の音声デバッグ欄を表示し、制限なしに原因究明へ必要な全問題情報を省略せず1Hzでその場確認できる。要約（送信トラック有無・Master OUT PCM到達・publish試行/成功・活性化試行/証明/失敗・送信/共有状態と鮮度・gate拒否全内訳・localEgressはSFU確認ではない明記）に加え、送信/共有状態全項目・join/activity/bridge/PCM/gateホップ計数・publish/活性化/reconcile/gate開放証明/gate ack（renderer+owner）/gate希望値全計数・エンジン全状態（levels・無音警告・スロット故障・レイテンシ・分離証明/抑止・activity・PCM parser/credit/routing・stdin背圧・取得ホップ計数）・Discord全状態（ログイン/ボイス/送信証明/Opus/DAVE・受信UDP/reorder/復号/PLC/FEC/sink/再生証明・通知台帳等。取得はclaimを動かさず秘密も復号しない副作用なし読み取り）・画面共有報告/lease・範囲共有・共有相手到達・ネイティブ捕捉・マイクテスト返し・Monitor・標準入力同期・入力レベル理由・メーター証明・設定画面描画・経路レイテンシ・UI状態保存を、欄内スクロールで全件表示する。個人情報・認証情報は表示しない: 名前/ID/パス/URL/プロセス・デバイス名/生エラー・メッセージ文/token・secret等の項目は除外し、IDキー付き内訳は匿名化して計数だけ残す。不明は0/なしと区別する。通常ユーザーメニュー・ギルドメンバー・グループDM・ボイス参加者メニュー（データ駆動カスタム表示項目、ボトムシート同描画）で同一欄。証明: AudioDebugFormat 4 tests合格・変更ファイル構文確認・desktop tsc合格（biomeはplugin欠落で未証明）。実表示・実機未確認、実機NG台帳4件未閉・実機全門未了。マイクテスト返し到達・ボイス/共有不達の経路差フェーズゼロ修正（2026-12-17 20:45 JST実機報告、HEAD `5bcf6d2a`に対する当時未コミット・未ビルド）: マイクテスト単独はsend_liveでないためミュート/PTT/masterSendBlocked/gate-ackの送信ゲートを迂回してMaster OUTが聞こえ、通話無音と両立する差分を特定。既知の閉ゲート（ミュート中/PTT未押下/送信ブロック中/ゲート未確認）はマイクテスト欄に理由名付きで「返しが聞こえても通話には送信されません」と表示し、未知初期値は誤警告しない。publishedでも未readyなMaster（PCM鮮度あり・ゲート開・bridge内要因）が持続/活性化失敗を重ねた場合は同一bridge再試行で固着せず、15秒間隔下限でfresh bridgeへ強制再起動する（意図的ミュート/PTT/ブロック・外部要因では再起動しない、計数露出）。共有bus2 AudioContextにもMaster同等の健全性回復（closed/クロック凍結/猶予超過suspended/レート不一致1回）を追加し、旧共有を先にunpublishしてmuted再publish＋placeholder再提示する（Masterバス不干渉、計数露出）。証明: StudioBridgeLifecycle 51・StudioPcmBridge 46・StudioVoiceGate/MicTestUnavailableReason 31・StudioVoiceGateReload 4 tests合格。実機未検証、実機NG台帳4件未閉・実機全門未了、問題解決までビルド禁止。Linux実地試験第26回（HEAD c1677665に対する当時未コミット・Linuxビルドなし）: Rustはpoison Ring証明カウンタ・pw-record確立証明のフレーム到達前発行・メーター/RMS非有限・VST3 addPoint/属性リスト無制限・ViewRect overflow・refcount非atomic/QI nullを修正しcargo 222合格/3 ignored。desktop TSはAccountEngine/NativeGateway preloadラッチ・子ウィンドウ権限復活・同一パス同時ダウンロード競合・背景メディア旧形式残留を修正。appはDesktopSourceLoader無期限ラッチ・pointercancelドラッグ漏れ・LocalMonitor開始無期限/ジェスチャ漏れを修正。対象tests合格、実機NG台帳4件未閉・実機全門未了。第26回追加（HEAD 88cbaaa6に対する当時未コミット・Linuxビルドなし）: Linux VST3 IPlugFrame/IRunLoopを配線（setFrame→attached、timer/fd登録上限64/64・refcount・pump service、resizeはeditor thread同一callstack onSize・他thread最新意図キュー、teardown順序固定）しeditor ViewRect overflowを両OS saturating/clamp統一、pan/天井定数はビット同一で計測効果はVMノイズ範囲と明記。desktop TSはTrustedCertificates worker 15秒timeout＋失敗非恒久化・forget/cleanup即settle、SystemTrustVerifier空結果非キャッシュ＋64 LRU、FavoritesCopiesIpc waiter除去＋上限64、preloadラッチ回復を修正。appはミキサーmaterial keyから揮発カウンタ/age/gate/clipを除外しJSON構造化（がたつき防止）、LastFrame/Scroll/StreamAudioPrefs等の無制限マップ上限・listener refcount/例外隔離を修正。証明: cargo 228合格/3 ignored・desktop対象13・app対象566 tests・desktop tsc合格。残件: 裁定3件（bus2天井・±1.5・253/252刻印）、Linux MIDI未配線・IRunLoopはframe経由のみ、Set型listener同型sweep、NotificationsIpc/MacTcc残件、1時間ソーク未実施、実HW/Wayland/実VST3/実Discord/実Electron描画未確認、実機NG台帳4件未閉・実機全門未了。.85ビルド失敗診断（run 50049148891、当時未コミット・再ビルドなし）: 両archともJS unit tests Step9のみ失敗（desktop 749合格/4失敗、renderer成功）。根本は2件で、(1) 同期範囲が88cbaaa6までで、並行作業の実装（DesktopSystemTrustVerifier.ts・FavoritesCopiesIpc.ts、7db97fd1で着地）が含まれずテストだけ先行したためinstanceAuthorityAnchorsFor/favoritesCopiesStatusWaiterCountForTests不在で3件失敗（現HEADでは8 tests合格）、(2) DesktopTrustedCertificatesテストがLinux前提でgateway=trusted+worker platformAnchorsを断言したが、workerのplatformAnchorsはLinux専用でwin32ではWindows中間ストア読取が置換する仕様のためpem-bが落ちた→テストをプラットフォーム仕様へ合わせwin32では置換・platformAnchors空を明示断言。証明: 対象3ファイル8 tests・desktop tsc合格（Linux実走、Windows CI再実行は再監査全通過後）。実機NG台帳4件未閉・実機全門未了。音声デバッグポップアップ化（2026-12-17 22:09 JSTユーザー指示、HEAD ef366113に対する当時未コミット・未ビルド）: 開発者モード「ユーザーをデバッグ」直下の入口から共有モーダル基盤のポップアップを開き、全問題情報を1秒更新（一時停止可）・取得時刻付きで表示し、「全てコピー」はクリック時に表示中の文字列そのものを共有クリップボード経路（Electron/navigator/textarea）でコピーして成功・失敗を明示する（本文は手動選択可、個人・認証情報は従来サニタイザで除外）。内部デバッグはレイテンシ以外ここへ集約し、設定の音声ブリッジ診断セクション（登録・検索・順序・コンポーネント）とDiscord DM/履歴/先読みカウンタ行を削除した。型付きPCMルーティング／stdin背圧判定・音声共有未評価期限・Discord画面側先読み失敗計数はポップアップへ移し、取得カウンタは閉じても保持する。レイテンシ表示・補正は設定に残し、黒画面・分離証明等のその場の警告バッジは操作表示として残す。証明: 対象93 tests合格・変更ファイル構文確認。実表示・実コピー・実機未確認、音声共有／音声アウトプット／Discordインプット未解決・実機NG台帳4件未閉・実機全門未了。深部洗い出し（2026-12-17 22:10 JST指示、当時未コミット・未ビルド）: 表層チェックを名指しし3経路を入口から出口まで実配線で再検証した。音声アウトプットは通常参加でMasterブリッジが一度も起動していなかった（LiveKit Connectedはconnect内部でpromise解決前に発火し、room保持はroomReady側のためmarkConnectedのstudio通知がroom=nullで永久欠落。joinAttempts=0・activity inCall未報告・bus1 claimなし・送信トラックなしと一致し、マイクテスト独立動作も説明できる）→冪等ensureStudioRoomConnectedをroomReady着地・markConnected・ensureMicrophone/enable/reconcileのstudio分岐（実room・Connectedガード）へ配線し本番順序（connected時room=null→roomReady）テストで証明。音声共有はsource/name/placeholderは正しく、(1)分離証明報告1Hz×期限1000msで毎秒proof-staleとなりbus2破棄・unpublishチャーン（wanted時250ms報告へ、期限不変・fail-closed維持）、(2)gateway self_stream force-sync欠落でstock相手にLIVE/カード不出（publish時force-sync＋未送信再送＋カウンタ、実共有非所有のwithdrawでfalse）、(3)RME TotalMix実入力ペア（Analog 1+2等の通常名2ch）が候補分類otherで除外され正当な選択肢が無かった（既知IFブランド通常名ペアをloopback候補化、hearsExclusiveDaw=false・Loopback有効化note明記、ブランド不明IFは裁定残件）を修正。DiscordインプットはselfDeaf/intents/EndBehavior/既定音量を否定し、@discordjs/voice 0.19.2実物のDAVE復号失敗回復がtransition 0をfalsy判定して例外→購読stream destroy→再購読も即destroyの恒久無音（断裂→全く届かない実機報告と一致）、DAVE未ready暗号化パケットをOpusとしてdecoderへ渡す汚染、平文Opusを復号失敗に数える加速、debug未購読でMLS失敗不可視、decoder生成失敗の恒久固定を修正（shape一致時のみdecrypt置換、transition 0含め回復、未readyはdrop、平文は通して失敗に数えない、DAVEカウンタ新設、debugは分類のみでraw非記録、decoderは1秒間隔再生成・連続50失敗で破棄）。証明: Lifecycle58・共有68+85・cargo proof7・DiscordReceiveTimeline26 tests、desktop tsc合格。未検証: 実機全経路（相手到達・stock LIVE/黒カード・RMEペア候補と非無音・実DAVE epoch・packaged davey/opusscript実解決・renderer monitor明示ensure/self-deaf gain・mesh solo sender proof）、実機NG台帳4件未閉・実機全門未了、問題解決までビルド禁止。06深部監査H-1〜H-7/D-2修正（HEAD ef366113に対する当時未コミット・未ビルド）: claim応答にowner/拒否理由/standbyを返し、preload ackを真実化（購読者0/全例外/全拒否/legacy void分離、renderer購読3系統は生存消費者処理時のみtrue）して消費停止claimを5秒/20フレームspanリースで失効・standby昇格・disqualifyし、reload猶予・renderer-gone即失効、claim/activity束縛を同一処理＋1Hz watchdogで修復する。forwardedはIPC送信成功のみとしoffered/IPC/ack/acceptedをbus1/2/252別、bus253はmain tapとして生成/deferred/gate/adapter/sent/opusを分離、creditは(window,bus)別、dropped-by-reasonとfirstZeroHopで切断点を一意化する。bridge orphanは無音証明付き10秒期限/rejoinで解放しcleanup2回失敗は強制停止、stampはunstamped/stale-epoch/重複逆行/feed-closed/gate-closed/muted分離＋持続stale/逆行200フレームでring flush再基準化（gate-closedは常時無音、unstampedはfail-closed明示）、bus2 proof5条件を個別計数しverdict/age/episode/capture/activityを同一debug本体へ、Discord受信はUDP→reorder→decode→offered→accepted→worklet drawn/rendered→出力、送信は生成→受理→push→実送信まで計数する。証明: desktop studio 19ファイル314 tests・desktop tsc、renderer studio 22ファイル430 tests、ack対象66 tests合格。未検証: 実機・実Discord・peer card/placeholder相手到達・実reload/crash・リース値実測、app全体tsc/biome既知不可。実機NG台帳4件未閉・実機全門未了、問題解決までビルド禁止。次は対応表本文付き06累積再監査。06再監査A/B/C・中高修正（HEAD 7cd37da9に対する当時未コミット・未ビルド）: 音声共有intentとeffectiveを分離しカード/placeholder/self_streamはintent追従でfail-open黒、bus2音声は証明ゲートでfail-closed、bus2もpre-muted publish+feed gateでpublish窓PCM不注入。音声デバッグ入口は開発者モード不要でFluxer各メニュー+Discordヘッダに置き、コピー本文に版/HEAD SHA・window同一性bool・全列最初の0要約（subscriber=0含む）を入れ、サニタイザはpath/snowflake/token/GUID/JWT/hexを遮断。中高/中: 同kind限定bus lease再選挙、Discord poll誤claim/失格迂回遮断、DAVE修正未導入時受信fail-closed、ack束縛/over-ack計数、bus ack停止、accepted≠consumed命名、firstZeroエピソード分離、世代後退200フレーム有限re-baseline、orphan解放証拠、A-3再生成3回有限。対象テスト合格（Lifecycle/Master71・PcmBridge50・lease25・debug93等）、実機・実LiveKit/Discord未検証、実機NG台帳4件未閉・実機全門未了、問題解決までビルド禁止。次は対応表本文付き06再監査。 2026-12-17深部再監査対応: placeholder失敗でも証明済み音声feedを止めず計数・単独再試行しカードはfail-open黒0fps、share-onlyはliveSharing単独でbus1/2 claim（生通話非奪取・Monitor単独claimなし）、ブランド不明IFは警告付き候補化し証明不可のみfail-closed、bus2にも-1dBFS tanh天井と超過計数（Master天井不変）、orphan解放はpublication終了・feed閉・context閉の全証拠必須、A-3再生成上限は健全10秒証明後のみリセット、A-4 gate flush迂回3経路閉鎖、デバッグ要約はホップ名other化せず捕捉/エンジン列とepisode/累積スコープ分離で最初の0を名指ししサニタイザ埋め込み漏れ封鎖・レイテンシ値は設定側のみ、consumer leaseは主バス死亡で副バス証明があっても再選出・再資格化は同一窓同一kindのみ・creditレーンは失効/reloadで破棄し未知ackで作らない、ピン3件の出典はfluxer_desktop/docs/PINNED-FILES.md。実機未検証・台帳4件未閉。 06再監査HEAD9c98158a対応（当時未コミット・未ビルド）: Monitor単独はclaimなし非奪取フォールバック宛先（bus1のみ、voice＞mic-test＞monitor、localMonitorフレームのみ転送・到達計数、第二窓非奪取・close/reload/destroyで昇格）で聞こえる形にし、音声共有enabledはintent&&証明済みのみtrue（未評価・blocked・staleはfalse、カードintent分離維持）、creditはkind所有全バスlaneを失効時に忘却し宛先遷移・stale ack・250ms超滞留を陳腐送出せず計数破棄、Discord適応窓/jitter p95レイテンシ値はデバッグコピーから除外し非レイテンシ証拠は保持、A-3 context再生成は例外も有限上限へ計数し名前付きno-send、再資格化は送信時kind・同一窓の証明済み受理でのみ行い配線だけでは消さない。証明: desktop対象168・lease30・app debug21/bridge52/routing10/localMonitor18 tests、desktop tsc合格（app全体tsc・biome既知不可）。実機未検証・台帳4件未閉・ビルド禁止維持。 現在地訂正（2026-12-17、HEAD `149fbabe`）: 上記各段落の「当時未コミット」表記は執筆時点の状態であり、C-2明示束縛対応まで含めてHEAD `149fbabe`（fix: c2 explicit）へコミット済みである。最新成功ビルドはWindows 2026.1216.86候補（run 50051052525、x64 338,024,573・arm64 335,855,970 bytes）／Linux 2026.1216.70（run 49900177591、333,190,099 bytes）のままで、それ以降の修正は未ビルド・実機未検証、実機NG台帳4件未閉・実機全門未了、問題解決までビルド禁止を維持する。A-3統合テスト（`StudioMasterContextRegeneration.test.ts` 2 tests、実ブリッジ＋fake participant/AudioContextで閉鎖→再生成→muted再publish→意図復元→再活性化と、再生成例外の計数・名前付きno-send・間隔後回復を証明）追加時に、再生成例外でunpublishが活性化意図を消し再試行がwantedActive=falseを再捕捉してmuted止まりになる不具合を発見し、pending意図保持（明示非活性化・意図フリップで消去、Master/Share対称）で修正した（HEAD `6f7a9f5f` に対する当時未コミット・未ビルド）。 C-2明示束縛（voice join/mic-test/share/Discord）は新エピソード→再選挙→主バス受理証明後にのみ有効化し証明前実音転送ゼロを計数、レイテンシGap/Buffered系をデバッグコピーから除外、A-3再生成統合試験で意図保持バグを修正（当時未コミット・未ビルド・実機未検証・台帳4件未閉）。 06再監査HEAD149fbabe対応（当時未コミット・未ビルド）: Prebuffer系レイテンシ値（本番形状prebufferTargetMs、他形状は防御的テスト形状で網羅主張なし）をデバッグコピーから任意深度で除外し件数・真偽・時刻の証拠は保持、explicit明示操作は自動再接続・hot-swap・共有自動復旧・mic-test自動再起動では発火せず明示join/start時のみone-shotで束縛、同一窓PCM ackはrole宣言＋supersedeで購読者身元に束縛しwrong-role/superseded/unboundのtrueを証明にしない、credit flushは送出直前に宛先・kind・失格/provisional・probe条件を再検査し最大4フレームの陳腐送出を計数破棄、A-3 Share側context再生成統合試験を追加。証明: AudioDebugFormat 23・desktop対象56+57・app lifecycle/monitor60・context再生成Master/Share4 tests、desktop tsc合格（app全体tsc・biome既知不可）。実機未検証・台帳4件未閉・ビルド禁止維持。 06再監査対応（AFK explicit、当時未コミット・未ビルド）: AFK自動移動はexplicitJoin:falseで明示joinとして発火せず消費者失格解除の契機にしない（AFK tick→moveToAfkChannel配線とexplicitJoin:false通知の無発火をテストで固定）、Prebufferレイテンシ除外の主張は本番診断形状prebufferTargetMsに限定し、他形状は防御的テスト形状であって網羅を主張しない、SPEC現在地表記は特定HEADへ自己参照せずGit履歴・STATE-LOGを正とする。証明: StudioBridgeLifecycle 59・AudioDebugFormat 23 tests合格。実機未検証・台帳4件未閉・ビルド禁止維持。 06再監査対応（SPEC陳腐化）: 現行要約中の過去修正に付くコミット前表記は当時の状態として訂正し、現在のコミット／ビルド状態は本要約へ自己参照せずGit履歴・STATE-LOGを正とする。実機未検証・台帳4件未閉・ビルド禁止維持。 06再監査対応（P2P retry explicit、04裁定）: P2P拒否retryとskip-confirm即時retryは自動originを保持しexplicitJoin:falseで明示joinとして発火せず消費者失格解除の契機にしない（失格解除はユーザー明示join/開始＋新エピソード＋再選挙＋証明のみ）。証明: StudioBridgeLifecycle 59 tests合格。実機未検証・台帳4件未閉・ビルド禁止維持。 .87診断候補（run 50077930638）失敗対応: 両archともfluxer_app JS testsのみ失敗（946合格/9失敗）。統合テスト4ファイルは5ms intervalで模擬PCMを供給していたがWindowsタイマ解像度約15.6msで実供給が約1/3レートとなりpublishゲートがrate-invalidで正しく拒否していた（実エンジン経路ではなくテスト供給の問題）ため、壁時計でdueフレームを追いつかせるcatch-up feederへ変更（手動feedは最低1フレーム・超過はdueで自己補正）。AudioDebugEntry配線テストはCRLF checkoutをLFへ正規化。証明: 対象5ファイル66 tests合格（Linux実走）。Windows CI再実行は再監査全通過後にのみ。実機未検証・台帳4件未閉。06再監査残件対応（waitFor内部状態・CRLF同型掃討、当時未コミット・未ビルド）: 統合4ファイル（Master/Share context再生成・placeholder失敗・bus2 muted publish）のwaitFor 28件をwaitForPublishへ置換し、timeout失敗メッセージへpublishCounters全スナップショットを併記（rate-invalid拒否とbridge死を失敗文単体で判別、waitFor延長なし）。CRLF同型掃討: fluxer_app/fluxer_desktopの*.test.ts 135ファイル中readFileSync呼出74件/25ファイルを分類し、リポジトリソース読み55件/18ファイル（既正規化AudioDebugEntry 1件含む）のうち54件へCRLF→LF正規化を追加、残19件は生成物JSON/ログ/package.jsonのparse用途でCRLF無感。改行リテラルを含む断言は2件のみ（AudioDebugEntry・OutputSinkRouting:211の否定断言）で、後者はCRLF checkoutで空転していたため正規化で実効化。証明: app対象17ファイル309 tests・desktop対象4ファイル103 tests合格（Linux実走）、waitForPublish失敗文へのpublishCounters併記を抽出プローブ1件で確認。Windows CI再実行は再監査全通過後にのみ。実機未検証・台帳4件未閉。 .88実機デバッグ計数（2026-12-18 01:00 JST、再現なし時）に基づく修正（当時未コミット・未ビルド）: 音声共有はプロセスループバック指定でexe名null化とエンジン検証必須の矛盾によりspawnが100%失敗していたためPID＋exe名保持と両PID時PIDのみ判定へ修正し、spawn失敗理由別計数・audioShareLastError保持・画面共有direct時のwanted定義一致・自分のpublicationを相手到達ホップから分離した。声は消費者失格の自己封鎖（自動拒否378＝不一致378）を単独消費者でも自動復帰せず通常UIバッジのワンクリック明示回復（無音プローブ証明）へ置換し、不良証拠の空白跨ぎ合算を止め、Masterプリバッファ60ms＋連続underrun10ms再プライムとunderrun回数・最長・reprime・ASRC計数露出を追加した。Discord受信は60msパケットを20ms前提で再生していたという間接推論（declaredLost414＝138×3、証明ではない）に基づき話者別パケット長学習（学習が60ms相当ならプリバッファ6・サーボ目標5）、話者保持500msでcredit保持、PLC連続減衰、peak最大値分離、退出時firstZero誤判定修正、パケット長別・tick PLC・underrun回数等の計数を追加した。実機未検証、実機NG台帳4件未閉。証明表記のデバッグ集約（2026-12-18 01:10 JSTユーザー指示、HEAD `c569afb1` に対する当時未コミット・未ビルド）: ミキサーの分離証明チップとメーター証明行（通話ミキサー／設定埋込ミキサー）をアクティブ画面から外し、音声デバッグポップアップの「分離証明・抑止」「メーター証明」節へ集約した。計数・判定・警告バッジ内の失敗理由は不変で、抑止チップは停止中ソース名のみ表示し判定・計数詳細はデバッグ側に置く。実機未検証、実機NG台帳4件未閉。無音（入力なし）等の入力レベル理由表示は通話バーから外し、ミキサー右側の固定占有枠（常設・visibility切替のみ）へ移して出現で他UIが動かない形にした（2026-12-18 01:12 JSTユーザー指示）。 06再監査残件対応（HEAD `c569afb1` に対する当時未コミット・未ビルド）: 共有spawn失敗はenum分類3種の和＝失敗総数とlast reason実在をvalidator必須化し、WASAPI open失敗をtarget-identity／device-resolve／client-activate／mix-format／stream-initialize／capture-service／stream-startの段別計数（合計は段和、spawn失敗へ混ぜない）で名指し可能にし、デバッグコピーはfree-text lastError／proof reasonを除きstage／openStage／HRESULT codeで読める形にした。wantedはengine intent（screen優先で除かない）・engine capture-needed（intentかつ非screen-direct）・main wanted（capture-needed同定義）の3定義を相互明示しvalidatorで関係を検証する。claim自動拒否は`pcmClaim:null`の無言ループをやめ名前付き拒否（理由・失格・明示回復必須・owner/standby）をrendererへ返し、voice自動再主張／refetch／bridge再起動をlatch停止、mic-test自動restartは即時名前付き失敗、provisionalは15秒期限で終了し失格保持・badge再回復可能（自動解除・証明前実音転送なし）とした。緑は04裁定どおり送信後段Master OUT実PCM区間ピーク（attack-60dBFS／sustain-66dBFS）でRMSと主張せず、標準マイクアナライザRMSと診断fieldを分離した。Discord 60msは間接推論で証明ではなく、exactパケット長bucket・学習話者集計・RTP timestamp-step学習・tick PLC／underrun計数で次コピーが証明／反証できる形にし、丸めで10msを20msと数える捏造を除去した。Master reprimeはburst前提・実機未検証と明示し閾値不変、episode長・入力chunk形状・unprimedコスト計数でburst／持続underrunを判別可能にした。証明表記のデバッグ集約は維持。実機未検証、実機NG台帳4件未閉・実機全門未了。デバッグ計測拡張（2026-12-18 01:26 JSTユーザー指示）: 音声デバッグへ実効ミュート・デフと、ポップアップを開いている間だけの軽量計測（250ms間隔イベントループ遅延・longtask・デバイス種別件数／devicechange・JSヒープ・表示／フォーカス／オンライン・能力フラグ・対応制約・デバッグ本文生成コスト／文字数／行数）を追加し全てコピー可能にした。最後のポップアップを閉じるとタイマー・observer・listenerを停止し計数は凍結、閉じている間のサンプリングはしない（デバイス名・IDは含めない）。証明: AudioDebugSession 2・AudioDebugEntry 7 tests合格。実機未検証、実機NG台帳4件未閉・実機全門未了。監査残件修正（HEAD b6138220に対する当時未コミット・未ビルド）: バッジ回復はclaimed応答時のみrenderer latchを解除し、claimed:falseはok:false＋理由名で返す。証明集約先は整形文でなく判定コード・hop・計数の構造化表示としother化とsource ID漏れを封止、無音固定枠はストリップ下フッターで重なりなし。Discord学習計数は丸め最大とexact60ms観測を分離し到着gap超過計数・単調時計化、provisional判定数と優先順位、鮮度単調時計、緑ピーク境界包含を明示。実機未検証、実機NG台帳4件未閉・実機全門未了。デバッグ計測完全性優先（2026-12-18 01:28 JSTユーザー指示、軽量制約を置換）: 音声デバッグ計測は重さより情報の完全さを優先し、コピー単体で停止段を名指しできる計測を省略せず貼り付け可能にする。ポップアップ表示中は50msイベントループ遅延分布（平均・p50/p95/p99・最大・閾値超過・直近値）、rAFフレーム間隔分布、buffered性能エントリ（longtask・long-animation-frame・layout-shift・paint・first-input・event）、直近事象リング（表示・フォーカス・オンライン・リサイズ・デバイス変更・エラー分類）、ヒープ最小/最大、無音AudioContext／OfflineAudioContextプローブ（状態・サンプルレート・チャンネル・時計前進・オフライン描画ピーク）、デバイス種別件数、対応制約全件、RTC送受信コーデック能力、画面・表示・能力フラグ、性能ナビゲーション／リソース集計（名前・URLなし）、デバッグ本文生成コスト分布を全てコピーへ含める。個人・認証情報、デバイス名・ID、URL、リソース名、生エラー文は含めず、レイテンシ値は設定表示のまま含めない。監査修正（当時未コミット・未ビルド）: buffered性能エントリは全種別で再開時二重計数を防ぎ同一開始時刻の別エントリは保持、event計測はdurationThreshold 16msで104ms未満の省略を解消、hadRecentInput付きlayout-shiftは名前付き計数、デバイス種別・リソースinitiator・コーデック・対応制約の不明形状はother化せず実名またはinvalid件数で表示、整形側の秘匿規則で消えていたmeasuring・namedDevices・firstContentfulPaintMs・domContentLoadedMsを例外登録して復帰、アクセシビリティ設定（reduced-motion／forced-colors）は障害推知の懸念から収集しない、デバイス列挙・オフライン描画は最新世代のみ採用し旧Promiseの遅延解決で上書きしない、AudioContextプローブは閉鎖時に状態と時計／壁時計前進を凍結し閉鎖失敗を計数、開始・停止の各段失敗は計数して半端な計測漏れを防ぐ、診断スナップショットはコピーを返す。証明: AudioDebugSession 9・AudioDebugFormat 25 tests合格。実機未検証、実機NG台帳4件未閉・実機全門未了。06再監査残件修正（HEAD `230bff4e`に対する未コミット・未ビルド）: 証明集約の漏れを封止し、抑止チップは状態・停止ソース名のみ、警告バッジは失敗理由のみで判定・計数・鮮度詳細は音声デバッグ集約先だけに置き、死んだ証明チップ文・表示判定は削除した。鮮度・開時間・イベントループ遅延・無音表示の継続判定は壁時計でなく単調時計で測る。無音（入力なし）等の入力レベル理由フッターは通話ミキサーと設定埋込ミキサーの両方へ接続し、ヘッダーはフッター行を予約して最小高でも潰さない。旧文の「黒画面・分離証明等のその場の警告バッジは操作表示として残す」「ミキサー右側の固定占有枠」「軽量計測」は本件と完全性優先・ストリップ下フッターの現行文に置換され、規範文として併存しない。実機未検証、実機NG台帳4件未閉・実機全門未了。06再監査（HEAD e00a081d 中高1・中10・中低7）残件修正（当時未コミット・未ビルド）: 04裁定A（回復バッジは理由名のみ通常UI・計数は音声デバッグのみ）／B（抑止未証明は警告バッジ理由）を確定し、title/aria/Tooltip計数・DiscordMode常時行の証明/計数/生id・抑止チップ虚偽表示を集約/是正、集約漏れ母集団をgit ls-files voice+設定タブ+action_menu tsx（除外AudioDebugMenuSectionとdiagnostics/のみ）で固定し候補65件を状態のみ57・非表示8・漏れ0・未分類0に分類して門テスト化した（証拠 fluxer_desktop/docs/ACTIVE-SURFACE-AUDIT-2026-12-18.md、申告grep0は不可）。無音フッターは固定14.75rem・ellipsis廃止で全17ラベル可読、実描画ハーネス6面（通常/最小80px/最小loading/最小狭幅/設定埋込720・480）で重なり0・下端切れ0・不動性0pxをVM疑似実測しスクリーンショット3枚を保存した（実機確認ではない）。claim例外時も条件付き巻戻しで名前付き失敗・即時再試行可とし非バッジ明示入口も同規律、占有/standbyは明示計数、複数kind失敗はkind別Map。鮮度入口（抑止/分離証明受入・レンダラ証明・main lease群・デバッグ表示年齢）は単調時計化し壁時計は表示のみ（StudioBridgeLifecycle期限系等は残件明記）。Discord 60msは間接推論で証明ではないと規範一本化。デバッグ計測はEntryGate破棄理由別計数、分布は生涯最大/超過と保持窓を分離、分位数type7定義明記、event allowlist名前別、リング種別上限、コーデック構造化（生idなし）、無音プローブは既存共有ボイスcontext観測＋Offlineのみで新規context生成・resume・closeなし（不在時はnull、fresh起動証明は未計測と明示）。実機未検証、実機NG台帳4件未閉・実機全門未了。
- 緑の発話インジケータは送信証拠であること（2026-12-18 04裁定、HEAD `1a6b8aa2`に対する未コミット・未ビルド）: 実機でミキサーミュート／入力音量0でも緑が消えなかった根本は検出器2箇所の固定`open: true`がレベル計測を短絡していたこと。固定openを全廃し、Studio Masterは送信後段そのもの（publish workletがdestination trackへ書いたrendered計数、ミキサーミュート／フェーダー／入力音量とpost-master通話ミュート・PTTゲートの後段、100ms報告）の可聴フレーム差分＋区間ピーク（累積ピーク不可）で点灯する。しきい値は保存VAD値を無断配線せず既存基準に明示: アタック区間ピーク-60dBFS（ミキサーメーター床）＋可聴差分>0（worklet可聴定義-80dBFS）、維持-66dBFS（6dBヒステリシス）、リリース保持180ms、報告350ms超陳腐化は凍結として即消灯。無音・音量0・ミュートは報告100ms＋保持180ms＋tick50msの有限時間で消え、カウンタリセットは消灯再基準化して差分で再証明、track終了／無効・publication不在・destination muted・context非running・抑制（self-deaf／実効ミュート=通話ミュート・PTT含む／publication不在・muted）は即消灯しミュート前の保持で再点灯しない。検出器は1本で毎50ms現在のStudio publication／標準trackを再解決し（開始時closure・終了track固定なし、遅れてpublishしたMasterも追随）、Studio在席時は標準trackを参照しない。標準マイクのみの場合は実際にpublishされたtrackそのもののアナライザRMS（既存可聴RMS 0.0003・リリース220ms、live／enabled／running必須、track入替で再接続・消灯開始）で、背後に数えるミキサー／workletホップが無い経路の送信track計測である。ローカル表示はSFU isSpeakingとのORを切り送信後段判定のみが支配し（陳腐化SFUで点き続けない）、リモートは従来のSFU／レベル和集合を維持する。音声デバッグにlocalSpeaking節（SFU／ローカル分離・抑制理由・source・計数と差分・区間ピークdB・しきい値・保持・報告／有音age・track live／current／enabled・context状態・再基準化、個人情報なし）を追加した。限界: 区間ピークが-60dBFS未満の実際に送られた極小音は点灯しない（メーター床契約、差分／ピークはデバッグで区別可能）。Discordモードの点灯は受信者表示（lastSpeakerId）で本件対象外。証明: VoiceLocalSpeakingEvidence 13・AudioDebugFormat 23・AudioDebugEntry 7 tests合格。実機未検証、実機NG台帳4件未閉・実機全門未了、本件は共有／Discord／音切れを直さない。
- §0.5の確定構成・門・実機受入順序は本書に残る。状態の詳細と履歴はSTATE-LOGと工程表を参照する。

## 1. 目的と優先順位

公式Fluxer Desktop（Electron、`fluxer_desktop/` + `fluxer_app/`）を基に、
画面・音声共有・§0.5の最小構成ミキサー（固定1本・追加入力1本・
ステレオBus（Bus1）1本・Master1本）・内蔵インサート4種・VST3ホスト・
追加入力（DAW等のアウトプット取り込み）・Discord Bot送信を備えた
完全機能ポータブル版を作る。シーン機能・DAW共有専用構造・タスクトレイ常駐は
同梱しない。状態ラベルは実装済み／配線済み／ビルド済み／発見可能／
実機確認済みを分けて示し、ビルド成功を実機確認の代わりにしない。

優先順位（衝突時は上位が勝つ、2026-12-16 01:15 JST変更:
機能 ＞ 安定性 ＞ ポータブル性 ＞ 軽量・低CPU/メモリ。旧順序は置換済み）:

1. **機能** — 決めた機能を実際に使える形で届ける。使えない機能は表示しない。
2. **安定性** — 通話が落ちないこと。失敗は経路ごとに隔離し、波及させない。
3. **ポータブル性** — ホストOSに痕跡を残さない。データはアプリと共に移動する。
4. **軽量・低CPU/メモリ** — 使っていない部分は非アクティブ。数値主張は実測のみ。

確定条件は優先順位変更でも不変: 故障時無送信＋明示表示（生マイク
バイパスなし）、見えているチェーン＝実際の信号の流れ、削除決定の
再提案禁止、実機未確認を解消扱いしない。

対象プラットフォーム: **Windows優先**（x64 / arm64）で、Windows側を完成まで進める。
**macOS／Linux版も作成予定**（2026-12-14 決定。Windows優先は継続し、他OSは予定として
全対応できる設計にする。LinuxはWindowsコンプリート後に再開し最小構成で配線し直した（§0.5）。macOSは署名・公証・実機検証が揃うまで配布対象にしない）。

OS別サポートマトリクス（2026-12-14、macOS／Linux作成予定。Windowsの合格を他OS対応済みと書かない）:

| OS | 実装 | ビルド | 発見可能性 | 実機確認 |
|---|---|---|---|---|
| Windows x64/arm64 | 進行中（門0〜5実装） | 最新成功2026.1216.86候補（run 50051052525、x64 338,024,573・arm64 335,855,970 bytes、実機未検証）。最新成功候補以降の修正は未ビルド（問題解決までビルド禁止。現在HEADは本表へ自己参照せずGit履歴・STATE-LOGを正とする） | 実機再確認待ち | 未了（門合格ではない、実機NG台帳4件未閉） |
| macOS | 作成予定（共通コア＋薄いプラットフォーム層、ScreenCaptureKit/CoreAudio、TCC権限） | 未着手 | 未着手 | 未了（署名・公証も未手配） |
| Linux x64 | 実装済み・配線済み（最小構成のままPipeWire/Pulseキャプチャ、monitor、pw-record・自ツリー除外、VST3 .so＋X11、Wayland/X11共有） | 最新ビルド2026.1216.70成功（run 49900177591、333,190,099 bytes、実機未確認）。以降はGitHubビルド／アップロードをせず（ローカルビルドは可）実地試験・修正・バグ検出・最適化専用（cargo 228合格/3 ignoredはVM合成証明） | 未確認（実デスクトップ未検証） | 未了（実デスクトップ音声・実プラグイン未検証） |

共通方針: キャプチャ・デバイス列挙・権限・パス・パッケージングだけOS別に隔離し、能力クエリでUIが正直に適応する。設定・プラグインパスはポータブルフォルダ相対、ホスト登録なし。受け入れテストはOS毎に実施する。

署名証明書は無い（テスト用も含め）。Windows配布物は未署名であり、
SmartScreenの案内を `PORTABLE.md` に明記する。

---

## 2. 不変条件（必須条件）


### 2.1 ポータブル

- インストーラ不要、管理者権限不要。`.portable` マーカーでポータブルモードになる。
- データはアプリ隣の `data/` に置く。黙ってAppData等へフォールバックしない。
- ポータブル時は `fluxer://` プロトコルハンドラをホストへ登録しない
  （`--fluxer-register-protocol` / `FLUXER_PORTABLE_REGISTER_PROTOCOL=1` の明示オプトイン時のみ。
  既存の通常版登録は奪わない・消さない）。Linuxの `.desktop` 生成も同様に抑止する。
- tempはポータブルフォルダ内（`data/fluxer/tmp/`）に完結させる。
  Electronのtempと子プロセス向け `TMPDIR`/`TEMP`/`TMP` を向け、7日超の残骸は起動時に掃除する。
- 起動時に実書き込みプローブ＋空き容量チェック（既定256MiB）を行う。
  書き込み不可・容量不足時は理由を表示し、続行（容量不足時のみ）／別フォルダ選択／
  明示同意時のみ通常フォルダ／終了を選ばせる。黙って切り替えない。
- 設定とプラグインのパスはポータブルフォルダ相対で保持し、レジストリに書かない。
  （プラグイン自体がAppDataやライセンス認証を使う点は対象外として明記する。）
- **公式アップデート機能は全面除去（2026-12-14）**。起動時・常駐中・手動のいずれでも
  アップデート確認／ダウンロード／自己更新の通信を行わない。更新は新しいポータブル
  ZIPへの手動置換とし、アプリ隣の `data/` はそのまま引き継ぐ（壊さない）。
  USB・ドライブレター変更・日本語/空白/長いパス・読み取り専用メディアを検証対象とする。
- **閉じる＝終了が標準（2026-12-14）**。タスクトレイ常駐は廃止し、トレイアイコンは
  生成しない。閉じるボタンは全プラットフォーム（macOS含む）で終了し、最小化で
  隠れることもない。終了時はスタジオエンジンとDiscord Botを停止する。

### 2.2 音声（必須条件）

1. **仮想オーディオデバイス／ドライバ／管理者権限は使わない。** ミキサーはアプリ内で完結させる。
   既にインストール済みの仮想デバイスは検出して「非対応」と表示するだけであり、
   推奨・要求・既定にしない。
2. **アプリ音声の取得はWASAPIプロセスループバック**（対象アプリ指定・子プロセス含む）。
   自プロセスの再生音は必ず除外し、相手の声を拾って送り返すエコーを防ぐ。
3. **ASIO出力のDAWはWASAPIループバックでは取得できない**（Windowsミキサー迂回の盲点）。
   この場合の入力として、オーディオインターフェースのループバック入力ペアを
   WASAPIキャプチャとして選べるようにし、無音検知時はその旨をUIで警告する。
   取得できているふりをしない。ループバックが無いIFではハードウェア・ループバック
   （出力ペア→空き入力ペアのケーブル）を案内する。
4. **VST3ホストはElectron本体に入れず、C++/Rustのネイティブ音声エンジンを別プロセスで動かす。**
   プラグインのスキャンは使い捨てプロセスで行い、クラッシュしたプラグインは
   ブラックリスト化する。故障スロットはドライ通過（バイパス）させず、
   そのトラックだけ無音＋！バッジ・理由表示とし、他トラックと通話は継続する（§0.5）。
   エディタは埋め込みでなくフローティングウィンドウでよい。
5. **プラグインのレイテンシを申告・表示し**、Master OUTや画面共有とのズレを補正できるようにする。
6. **送信は48kHzステレオ。** LiveKitのpublishでforceStereoと音楽用高音質プリセットを指定し、
   DTXは無効。MasterトラックではechoCancellation / noiseSuppression / autoGainControlを
   すべて無効にする。Master OUTを1本のステレオMicrophoneトラック「Master」としてpublishする（声／Mix別トラックは廃止、2026-12-15）。
   - A-6〜A-9（2026-12-17）: 合成Masterトラック（userProvided・Microphone source）は
     デバイス切替（switchActiveDevice／setDeviceId／restart）でgetUserMedia実マイクへ
     置換されず同一トラックを維持する。送信は希望320kbps・RED・stereo・DTX無効を
     チャンネル音声上限（ギルド機能でクランプ）内へRED→ビットレート→stereoの順で
     劣化させて収め、実測ビットレートとRED実態（交渉mimeType）を診断へ出す。
     Master OUTはミュート／PTTゲート後に-1dBFSサンプルピーク最終天井
     （ソフトニー、真ピーク／TPではない）を通り、+6dB合算でもピークは天井以下とする。
     main→renderer PCMはcredit（未ack 8フレーム／窓・bus）＋drop-oldestキュー
     （4フレーム）で背圧制御し、200msレンダラ停滞でも古いフレームを滞留させず破棄を計数する。
7. 設定とプラグインのパスはポータブル相対（2.1参照）。
8. **サンプルレート方針**: 入力はデバイスのレート（44.1 / 48 / 96kHz等）のまま受け取り、
   入力直後に48kHzへリサンプルし、以降のVST3チェーン・ミキサー・送信はすべて
   48kHzステレオで処理する。96kHzのまま内部保持はしない（Opus上限48kHzのため）。
   デバイスのレートが途中で変わっても落ちずに追従する。

### 2.3 経路の分離

- DAW等のアウトプットは追加入力トラック1本として取り込む（§0.5）。
  現在のコード／プロファイルに残る旧 `mixer-input` 等は門1以降で置換する
  旧構造であり、門0では送信へ使わずUIにも表示しない。
  専用のDAW共有構造・設定UIは持たない（2026-12-15削除）。
  **DAWを通話マイク経路の必須リレーにしない。**
- **入力選択は3グループ（2026-12-14修正）**: ①入力デバイス（IFループバック
  入力ペア等）、②出力デバイスのループバック（`wasapi-loopback`、レンダー
  エンドポイント指定可）、③アプリ出力（`wasapi-process-loopback`、対象pid・
  子プロセス含む・自ツリー除外、対象未選択／自プロセスは拒否し無音を装わない）。
  列挙はエンジン `studio-engine list-audio`（WASAPIキャプチャ／レンダー
  エンドポイントの実ID・フレンドリ名・チャンネル数、実行中プロセスpid／親pid／
  exe名）→ IPC `list-share-inputs`（自ツリー除去、DAW系を先頭）→ スタジオタブ。
  エンジン不在時はChromiumキャプチャ列挙へフォールバックし、その旨を表示する。
  選択は各ソース自身（`inputGroup`/`inputKind`/`deviceId`/
  `targetProcessId`/`channelPairStart`）に保存し、ミキサーI/O（In）で
  変更する。エンジンが入力毎にキャプチャを起動する。無音検知は入力に対して
  警告し、ASIO盲点とIFループバックペアへの切替をUIに表示する。
  状態: 実装済み（単体テスト＋Windowsターゲット型チェック）。実DAW・実IFでの
  ②③実音声確認は未了。
- DAW互換性（2026-12-14指定）: `capture_windows.rs` は全ストリーム
  `AUDCLNT_SHAREMODE_SHARED` のみ（排他取得なし、DAWのレート変更なし）。
  エンドポイント／レンダーはミックス形式そのまま＋20msバッファ＋
  `EVENTCALLBACK`（失敗時はポーリングへフォールバック）、プロセス
  ループバックは48kHz＋`AUTOCONVERTPCM|SRC_DEFAULT_QUALITY`。失敗は
  `classify_capture_error` で stage 分類（device-exclusive／
  device-invalidated／unsupported-format／service-not-running／
  endpoint-create-failed）し日本語案内付きで通知、同一エラーの再通知は
  抑制、バックオフ250ms→5s上限、10秒以上正常稼働後の失敗は
  バックオフを初期化。`list-audio` はエンドポイント毎に `sampleRate` も返す。
  状態: 実装済み（Windows型検査・Rustテスト54件）、実DAW確認未了。
- 追加入力の出力先はMaster／Bus1／OFFの3択、ステレオBusは1つだけとし、
  Bus1入力は固定トラックのポストフェーダーセンド（初期無音）と出力先Bus1の
  追加入力だけとする（§0.5）。任意ルーティング／Bus→Busは持たない。
  追加入力音声に内蔵ノイズ抑制／AEC／AGCをかけない。
- Fluxer送信とDiscord送信は同時可能で、片方の失敗が他方を落とさない。

### 2.4 Discord

- 公式Botのみ。self-bot禁止。ボイス参加・音声送信・投稿は明示的な
  ユーザー操作でのみ開始する（自動参加・自動投稿なし）。
- トークンのみで操作: Discordモード設定画面でトークン入力（safeStorage
  暗号化、平文・ログ・外部送信なし）→接続テスト
  （`discord-validate`: トークン検証＋Bot情報＋参加サーバー）／切断→
  Gatewayイベント＋RESTアクション。外部ホスティングは無く、オンラインは
  アプリ起動中のみ（UI明示）。招待URLは検証済みClient ID
  （BotユーザーID）から基本最小権限固定で生成（手入力も可。招待プリセット選択は2026-12-15削除）。
  エラーは `plainDiscordError` で平易な理由に変換する。
- プレゼンス不可視固定: `DISCORD_FIXED_PRESENCE`
  （invisible、アクティビティなし、設定項目なし）。クライアント生成時
  presence＋ログイン後＋`ready`/`clientReady`/`shardResume`/
  `shardReconnecting` で再適用。不可視でもイベント／REST／ボイス動作。
- Discordモード: ユーザーエリアの「Discordモード」ボタン
  （未読バッジ付き）→全画面専用ビュー
  （`fluxer_app/src/features/voice/components/discord/DiscordMode.tsx`、
  ログイン／状態・サーバー／チャンネル／メンバー・ボイス・メッセージ・
  モデレーション・チャンネル管理・招待／絵文字／イベント／ウェブフック・
  Bot DM）→「Fluxerに戻る」。ミキサー・設定は保持。
- Discordモード設定画面（2026-12-14）: 歯車（ヘッダー／左下ユーザーパネル）から
  2ペイン＋検索の設定画面（接続／招待／通知／案内、Escで戻る）。
  トークン貼り付け（書き込み専用・safeStorage・削除・接続テスト）、
  Application/サーバー/ボイスID、基本最小権限固定の招待URLコピー、通知ON/OFF、
  Discord送信ゲイン（正は `discord.gainDb` のみ。旧 `settings.discordGainDb` は移行時に一度だけ勝ち、その後削除）、
  手順・特権インテント案内を集約。Fluxerデザインシステム変数のみ。
  設定＞スタジオは入口リンク（設定モーダルを閉じて設定画面を開く）のみで、
  トークン入力・Bot操作パネル・招待・通知・ゲインの重複は削除。
  Discordモード本体の招待節も設定画面へ移動。
- 常時通知: トークン保存済み＋`discord.notificationsEnabled`
  （既定true）なら `StudioIpc` が起動時／トークン保存時／プロファイル
  保存時にGatewayログインし、`messageCreate`（メンション／Bot DM、
  DirectMessagesインテント＋Partials.Channel）・`voiceStateUpdate`・
  `guildCreate` を `fluxer-studio:discord-notification` で全ウィンドウへ
  放送。レンダラはバッジ＋トースト表示し、クリックで該当
  サーバー／チャンネルを指定してDiscordモードを開く。明示切断は
  自動ログインを抑制する（再ログイン／接続テストで解除）。
- DAVE E2EE必須（Discord公式: 2026-03-01以降DAVE非対応のボイス接続は
  拒否される。`@discordjs/voice` 0.19系がDAVE対応）。非対応アダプタは拒否する。
- 公式Change Log照合（2026-12-14確認、docs.discord.com）:
  ピン留めは2026-02-23以降専用権限 `PIN_MESSAGES`（`1<<51`）が必要で
  `MANAGE_MESSAGES` のみでは不可（2025-11-24権限分割）。能力マトリクス・
  事前権限チェックは `PinMessages` に追随済み。招待URLは基本最小権限固定のため、ピン留め等の追加権限はDiscord側のロールで付与する。`discord.js` は `PinMessages` フラグと新ピン
  ルートを含む `^14.22.0` 以上を下限とする。2026-11-16以降、Botに
  `VIEW_CHANNEL` が無いチャンネルは列挙から除外される（チャンネル
  難読化）ため、「見えないチャンネルは出ない」前提でUI・案内を書く。
  絵文字／イベントは一覧のみのため `CREATE_GUILD_EXPRESSIONS`／
  `CREATE_EVENTS` 分割の影響を受けない。
- Botトークンは平文でソース・ログ・設定に書かない。safeStorageで暗号化して
  ポータブルデータ内に保存する（ホスト鍵に紐付くため、別PCでは再入力が必要）。
- Bot作成・トークン入力・招待URL生成・接続テストをアプリ内で完結させる。
- Botアクション（2026-12-14、範囲確定）: `DiscordBotAdapter` はログイン常駐と
  ボイス接続／送信を分離する。IPC `discord-login/state/guilds/channels/members/
  join-voice/leave-voice/set-sending/send-message/messages/overview/action/
  set-receiving` で、招待済みサーバーのチャンネル（トピック／低速モード付き）・
  メンバー（ロール・所有者・タイムアウト・ボイス状態付き）・ロール・絵文字・
  イベント・ウェブフック・招待一覧と、Bot権限から評価した能力マトリクス
  （`src/studio/DiscordCapabilities.ts`、純粋モジュール＋単体テスト）を返す。
  `discord-action` はメッセージ削除／ピン／スレッド、キック／BAN／タイムアウト／
  ロール付与・剥奪、チャンネル作成・編集・削除、招待作成、ウェブフック作成・削除、
  メンバー移動／切断、サーバーミュート、Bot DMを、権限（チャンネル上書き含む）と
  ロール階層を事前確認して実行する。不足時は理由＋対処を `{ok:false,error}` で返し、
  UIは権限の無いボタンを無効化して理由を表示する。破壊的操作はUIで対象名を確認し、
  監査ログ理由を付ける。ウェブフックURLは秘密情報として一度だけ表示し保存・ログしない。
  ボイス受信は公式ゲートウェイの発言イベント＋ユーザー別ストリームで受信量と
  発言者を表示し、受信音声はOpusデコードして選択出力デバイスで再生する（下記2026-12-15）。
  1:1は同じサーバーのユーザーへのBot DMのみで、専用サーバー・一時チャンネルは作らない。
  旧 `discord-connect`（保存済みIDへ参加＋送信）は互換のため残す。
  失敗はFluxer通話へ波及させない。メッセージ／DM送信は2000文字上限＋短間隔抑止で
  レート制限を尊重する（discord.js側の制限処理も併用）。
- インテントは非特権のみ（Guilds／GuildVoiceStates／GuildMessages／
  DirectMessages）。Discordモード設定画面の案内に特権インテント案内を置き、
  必要な機能は理由付きで無効化／注記する。
  特権（GuildMembers／MessageContent／GuildPresences）は要求しないため、メンバー一覧は
  ベストエフォート、メッセージ本文が空の場合がある。能力マトリクス分類:
  Bot可能（上記一式）／OAuth2補助（自分のサーバー一覧、`guilds`スコープ、必須ではなく将来の任意機能・未実装）／
  承認必要（フレンド一覧、`relationships.read`はSocial SDK承認制）／
  不可能（グループDM・自分のDM・未参加サーバー・階層より上）。UI・文書に明示し、
  フレンド一覧があるふりはしない。招待権限は基本最小権限固定（表示・送信・履歴・接続・発言、Administratorなし）。追加権限はDiscord側のロールで付与する。
- ボイス送受信の実音声（2026-12-15）: 送信はMaster OUT（ゲート済み）＋指定出力の直接音声共有とし、宛先別
  複製チェーンは作らない（内部予約番号252〜254はレンダラ内部の別名前空間で、
  ミキサーのBus1やPCMフレームのバス番号1=Master OUT／2=直接共有とは
  混同しない）。Discord単独送信でも固定トラック→Master OUTで
  マイクをキャプチャする（エンジン `voice_capture_needed`）。
  AudioPlayerは `maxMissedFrames: 250`（既定5=100ms途切れで恒久停止し
  「送信中」表示のまま無音だった）＋noSubscriber Play、idle時は
  リソース再生成で復帰、停止理由を `voiceError` に表示。
  受信は `selfDeaf: false` で話者毎に購読しopusscriptで48kHzステレオ
  デコード、同時発話を20ms窓で合算し内部予約252でレンダラへ送り
  選択出力デバイスで再生（ローカルモニター内部予約254とは別プレイヤーで
  OS合算）。診断: `sentPcmBytes`／`playerStatus`／`receivedPcmBytes`。
  状態: 実装済み（型検査・単体テスト）、実Discord確認未了。
- 見えないチャンネル非表示（2026-12-15）: 一覧は
  `channel.permissionsFor(botMember)` のViewChannel（上書き含む、
  Administrator含意）で除外し `viewable: true` のみ返す。カテゴリは
  自身可視または可視の子ありの場合のみ。メンバーvoice参照・概要の
  イベント/ウェブフック/招待は `visibleChannelRef` 経由で隠れた
  チャンネルの名前・IDを出さない。Botメンバー/権限不明時のみ
  一覧全消し回避のためfail-open（操作時は権限再確認）。
- 状態: 実装済み、実Discord確認未了。

### 2.5 削除対象（同梱しない）

- Plutoniumショップへの案内・購入誘導・nagbar、課金/購読設定タブ。
- **起動時のフォントお知らせの全面削除（2026-12-14）**: Windowsシステムフォント化の
  nagbar（`WindowsFontNagbar`）・`NagbarType.WINDOWS_FONT`・表示条件
  （アカウント作成日時／未読判定）・スケルトン形状・既読保存値
  （`WindowsFont.nagbarDismissed`／`dismissNagbar`／変更日時定数）を削除する。
  既存保存データの `nagbarDismissed` は永続化対象から外れ読まれない。
  フォント切替設定（`useFluxerSans`、設定内のトグル）は残す。
  状態: 実装済み、Windows実機未確認。
- **VC接続時の左プロフィール欄上のカメラON／画面共有部分の削除
  （2026-12-14）**: `VoiceConnectionStatusInner` の `mediaSection`
  （`LocalParticipantControls`＋状態機械、専用CSS `.mediaSection`／
  `.mediaButton` 等）を削除し、左下プロフィール欄上の接続パネルに
  カメラON／画面共有ボタン列を表示しない。接続状態・チャンネル名・
  アバタースタック・切断は残す。
- **カメラ集約・単一画面共有（2026-12-14）**: `VoiceControlBar` の
  カメラボタン、チャンネルヘッダーのビデオ通話ボタン、モバイル
  ロビーのカメラボタン、右クリックのカメラプレビュー、到達不能な
  カメラ設定メニューを削除。通話バー順序はミュート／スピーカー／
  （ステージ操作）／ミキサー／画面共有／その他／切断で、画面共有は
  ミキサー右隣の1つだけ（カメラON時もアクティブ表示）。
  `ScreenSharePickerModal` タブはアプリ／画面／カメラ／スタジオ
  （デスクトップ橋がある場合）。カメラタブで選択デバイスのカメラ
  開始／停止とデバイス共有開始、スタジオタブでドラッグ枠の範囲開始（下記、通常の画面／アプリ開始では範囲無効化）、
  オーディオ共有と
  アプリ音声の切替を同一プロファイルへ保存する。画面共有メニュー
  からもカメラ／スタジオタブへ直接開ける。状態: 実装済み、
  Windows実機未確認。
- **Discord-Fluxerブリッジの全面削除（2026-12-14）**: 対応付けUI・
  中継ロジック／テスト・`discord.bridgeMappings` 型を削除し、旧値は
  移行で除去。Discordモード／Bot／Master OUT→Discordボイス送信（門4）は維持。
- ギフト機能、ネコ機能、アプリ内ヘルプセンター（例外: 過去メッセージに
  残る旧ギフトリンクの表示のみ残り得るが、機能・購入導線は同梱しない）
  （開発ドキュメント・README・リリースノートは対象外。インライン説明は残す）。
- 内蔵ノイズ抑制（モデル・ワーカー・依存含む）。ユーザーのVST3による処理は禁止対象ではない。
- 音量自動調節（AGC）全面削除（2026-12-14）: 設定UIなし、autoGainControl常時false、
  保存済みtrue移行無効化、有効化経路なし。ゲート固定位置設定も無し。
- 内蔵エコー除去（AEC）全面削除（2026-12-14）: echoCancellation常時false、
  トグル・保存値削除。自プロセス除外（§2.2-2）は維持。
- 内蔵プラグイン最終名称・表示・レンジは§0.5（iEQ／iGATE／iCOMP／iLIMIT、
  ms統一、iCOMP最短1ms、iLIMITアタック最短0.01ms・リリース最短1ms、
  4桁切り捨て修正）であり門3で実装済み、当時のWindows最新2026.1215.39（履歴）に含まれビルド成功・実機未検証。以下の旧名称・μs範囲は§0.5により廃止・置換済みで、
  現在のコード状態の記録であり最終形として読まない。門0ではプラグインUIを
  表示しない。
- 旧内蔵Voice FX一式の常設化。ストリップ常設は入力プリアンプのみ（出力プリアンプは2026-12-15削除）。
  EQ/コンプ/ゲート/ゲイン（リミッター内蔵）の4つ全部が同じ内蔵インサートシステムとして
  プラグインチェーンで使える（2026-12-15最終、旧「内蔵はゲートのみ」「ゲートは
  出力手前固定」を置換）。内蔵4種はVST3モジュールではなくスキャン/ヘルパー/classId/
  ブラックリスト経路を持たない直接DSPノードで、VST3と共有するのはスロットモデルのみ。
  即時ロード・レイテンシ0。EQは3セクションタイプ選択式（HP/ピーキング/LP、既定
  HP→ピーキング→LP）、コンプはパラレルミックス/サイドチェーンHPFなし、ゲートはしきい値/アタック/ホールド/リリース/レンジ
  （レンジ・しきい値下限-90dB＝-∞センチネル、閉時完全無音・GR表示-∞）・開閉GR表示・ステレオリンク・
  チャタリング防止、ゲインは-∞〜+48dB（既定0dB）＋後段リミッター部
  （`limiterEnabled`既定false、`limiterCeilingDb`既定-1、`limiterThresholdDb`既定-3、
  `limiterAttackMs`既定0.01（0.01〜100ms）、`limiterReleaseMs`既定100（1〜1000ms）。旧μs値は移行時にmsへ変換し最短値でクランプ、
  上限min(シーリング,しきい値)、GR・クリップ表示。
  TPモードは無し（旧`limiterTruePeak`は移行で破棄）。
  旧単体リミッター（アップワード含む）は削除し、旧スロットはProfileStore移行と
  エンジン`parse_builtin`の両方でiLIMIT（ゲイン＋リミッターON）へ変換、
  アップワード値は破棄）。範囲・既定値は
  `BUILTIN_PARAM_RANGES`＝`builtin-ranges.json`＝エディタノブ、
  `builtin-defaults.json`＝Rust既定の単一源で契約テスト固定
  （iLIMIT既定オフ・シーリング-1dB・しきい値-3dB・アタック0.01ms・リリース100ms、EQスロープ24スナップ）。既存プロファイルはストリップゲートを
  チェーン末尾のゲートインサートへ移行して音を保持、新規はゲート無し。最小位相IIR
  （RBJ biquad DF2T）・フィードフォワードダイナミクスで追加レイテンシ0サンプル、
  ルックアヘッドなし）、コールバック内アロケーション/ロック/
  IO/ログなし、デノーマルガード、パラメータスムージング、ステレオリンク。
  スロットは `builtinKind`/`builtinParams` でプロファイル保存、複数（ミキサープリセットは§0.5削除決定により置換済み。保存データは破壊せず保持）
  インスタンス・並び替え・複製・バイパス・削除可、ブラックリスト対象外。
  状態: 実装済み（単体テスト: インパルス遅延0・EQ応答・コンプ静特性・ゲインリミッター
  シーリング・アタック/リリースμs・ゲート-∞完全無音・バイパス透明・極端設定安定）、実機聴感・CPU実測は未了。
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
  2026-12-15に全面削除（UI・preload・検索・固定設定・`StereoCheck`。
  main IPCハンドラ撤去はIPC担当境界）。状態: 実装済み（単体テスト済み）、実機確認未了。
- **コミュニティを探す（探索／Discovery）機能の全面撤廃**（2026-12-14 決定）:
  探索ページ・ルート（discover／legacyDiscover）・ナビボタン・ギルド探索掲載タブ・
  参加導線を削除する（65ファイル、約-5,470行）。ログイン先インスタンス解決
  （インスタンス探索）と、掲載中ギルドに対するDISCOVERABLEモデレーション制約、
  過去の参加経路ラベルは対象外として残す。旧 `/channels/@explore` リンクへの
  リダイレクトは設けない。
- 設定UIはFluxerデザイン準拠・テーマ変数のみ（ハードコード色なし）・ライト/ダーク両対応・
  セクション/インサート種別（内蔵/VST3、EQ/コンプ/ゲート/ゲイン（リミッター内蔵））色分け＋ラベル併記
  （色だけに頼らない）・フォーカス可視・WCAG AA。ミキサー画面（Pro Tools準拠）は保つ。
  ミキサー画面でもストリップI/Oで入力変更可（入力デバイス/出力ループバック/アプリ出力、
  設定と同一プロファイル・即時反映）。
- プレミアム権限ゲート自体は残す。
- **公式アップデート機能の全面除去（2026-12-14）**: `DesktopUpdateGate/Poll/Prompt/Run`・
  `Updater`（main）・`ShellSelfUpdate`・`ShellUpdateCapability/Splash`・`AppImageUpdate`・
  `UpdaterDownloads/ApplyState`・`UpdateServerRetry` を削除し、Velopack依存・起動フック・
  梱包同梱、Electron `autoUpdater` ハンドラ、メニュー／トレイの「アップデートを確認」、
  `desktop-update:*` IPC・preload `desktopUpdate` API・`updater-check` IPC、
  レンダラのアップデート確認／モーダル（`features/updater/` 削除、レンダラ `Updater`
  ストアはバージョン表示のみの無効ストア化）・クラッシュ画面の更新確認・自動
  アップデート設定UIを除去する。`--fluxer-update` は無視する。モジュールシステムは
  ローカル同梱／インストール済みモジュールのみで起動し、更新サーバ接続・
  オンデマンド取得の経路自体を削除した（下記モジュール更新ネットワーク経路の削除）。
  更新は手動ZIP置換で `data/` を保持する。バージョン／ビルド情報表示は残す。
- **canary／developmentチャンネル除去・stable単一化（2026-12-14）**:
  `BuildChannel` は `'stable'` のみの型・定数。`Constants`／`DesktopIdentity`／
  `Logger`（debugレベル削除、常時info）／`UserDataPath`（データ名 `fluxer` 不変）／
  `DesktopConfig`（公式originはstableのみ）／`ChromiumRuntime`（Linux flags
  ファイル名はstableのみ）／`DesktopTray`（アイコン・GUIDはstableのみ）の
  チャンネル表を削除。development専用分岐（Autostart初期化・旧origin harvest
  スキップ・モジュールシステム無効化許可・`localDevelopmentInstanceUrl`）も削除
  （preloadは常時 `null`）。ビルドは `BUILD_CHANNEL` がstable以外でエラー
  （`scripts/build.mjs`・`electron-builder.config.cjs`・`fluxer_app/rspack.config.mjs`。
  rspack既定はcanary→stableに変更）。資産削除: `build_resources/icons-canary`
  （約1.9MB）・`icons-development`（約8.7MB）・canary／development用
  entitlements・`Fluxer_Canary.provisionprofile`・Flatpak canary一式・
  RPM canary掃除スクリプト。梱包は従来もstableアイコンのみ
  （electron-builder `extraResources`）で、canary資産はZIPに入っていなかった。
  レンダラは `RELEASE_CHANNEL` 常時stable（配信meta上書き削除）、
  `isCanaryDesktop` とBuildEnvironment nagbar一式を削除。
  残存（共存保護）: 他チャンネル `.desktop` 名一覧
  （`OTHER_CHANNEL_LINUX_DESKTOP_FILES`）、自プロセス除外用の製品名認識
  （`FluxerAudioIdentity`・native自己識別）、DesktopEntryTextテストのcanary例、
  i18n文字列・ClientInfo例文、metainfoの履歴文。sparse checkout外
  （`fluxer_common`・`desktop_ipc` 等）のチャンネル型は未変更。
- **モジュール更新ネットワーク経路の削除（2026-12-14）**: `ModuleUpdater` は
  ローカル起動専用に縮小（1,281→376行）。`ModuleManifestRepository`・
  `ModulePackageInstaller`・`ModuleDownloadRate`・`ModuleRollout`・
  `ModuleNetworkFetch`・`ModuleManifest`・`ShellDownloadFormats` を削除し、
  マニフェスト取得・パッケージDL／インストール・ステージング有効化・
  ロールアウト・更新プローブ・オンデマンド取得（IPCは常時 `DISABLED` 応答）を
  除去。起動判定は従来の `moduleUpdatesDisabled` 時と同一
  （同梱／インストール済みローカルモジュールのみ、フロア未満・描画物なしは
  ブロック）。`ModuleStore` の状態形式（staged／manifestメタデータ）は
  既存データ互換のため残すが、書き手・有効化経路はない。
- **タスクトレイ常駐の廃止（2026-12-14）**: `showTrayIcon`／`closeToTray`／
  `minimizeToTray`／`startMinimized` は既定・正規化とも常時 `false`（保存済み `true`
  は移行時に無効化）。`MainWindowClose` は常時 `quit`（終了処理中のみ `close`）、
  `window-all-closed` は起動待機ガードを除き常時終了、最小化は通常最小化。
  設定UIのトレイ関連トグル（アイコン表示／色／最小化・閉じてトレイ／起動時最小化）と
  設定検索項目を削除。`DesktopTray.ts` はアカウント切替／Dockメニュー用コントローラ
  としてのみ残し、トレイアイコンは生成しない（休眠）。終了時（`will-quit`）に
  `shutdownStudio()` でエンジン即時停止＋Discord Bot切断を行う。二重起動は
  既存ウィンドウ表示のまま。

- **クイックスイッチャーの全面削除（2026-12-14）**: モーダル／
  モバイルボトムシート（`features/search/components/quick_switcher/`・
  `bottomsheets/QuickSwitcherBottomSheet`）、状態・候補生成・結果生成／
  変換・選択・他アカウント結果（`features/search/state/QuickSwitcher*`）、
  コマンド（`QuickSwitcherCommands`）、モーダルユーティリティ、専用
  友達リスト（`FriendsListUtils`、利用箇所はボトムシートのみ）を削除。
  入口はDM一覧ヘッダー／モバイル検索ボタンとスケルトン、キー割当は
  `nav_quick_switcher`（旧Ctrl+K）／`nav_quick_switcher_accounts`
  （旧Ctrl+Shift+K）のアクション・既定・ハンドラ・モーダル抑制例外・
  設定表示順・設定検索キーワードを削除。起動時ロード／
  `preloadAfterMount`、AppポータルとCSS、ゲートウェイイベントの
  `recomputeIfOpen`、各所の開閉ガード（フォーカス・貼り付け・
  ピッカー懸架）も除去。保存済みカスタム割当の未知アクションは
  初期化・同期適用時に除去し、アカウント割当ストアも有効エントリのみへ
  剪定する。専用翻訳エントリは全ロケールから除去（共有文は保持し
  旧参照・コメントのみ除去）。他アカウント受信トレイが流用していた
  `OtherAccountAvatar` と切替・表示名・チャンネル名ヘルパーは
  `messaging/components/popouts/inbox/` へ移設して維持。メッセージ検索・転送先検索・他アカウント受信トレイと他のアクションは、初期未割当の割当可能アクションとして維持。状態: 実装済み（構文確認・残存参照grep）、実機確認未了。

### 2.6 CPU・メモリ効率

- **音声通話していない時は全プラグインを常時バイパス＋アンロード**し、
  ヘルパープロセスを終了してメモリを返却する。DAWキャプチャ・
  メーターも非アクティブにする（例外: ミキサー／スタジオ表示中の
  モニターモードは計測のみキャプチャし送信しない）。
- 通話中も必要な経路だけ起動する（DAWキャプチャは共有中のみ、合成は共有中のみ、
  Discordボイス送信は送信中のみ。ただし通知常時受信のため、トークン保存＋
  通知有効時はGatewayログインを常駐させる（プレゼンスはinvisible固定）。
  メーターはUI表示中のみ）。
- 起動は即時、停止は猶予付き（既定10秒）で、短い切断で読み込み直しを繰り返さない。
- プラグイン読み込み中も故障・未準備をドライ通過でごまかさない（§0.5:
  無音＋明示表示）。重いプラグインで通話全体を落とさない。
- ただし安定性が最優先であり、効率化のために通話経路へリスクを持ち込まない。

### 2.7 一ウィンドウ設計（2026-12-14 統一）

全機能は一ウィンドウで統一し、別ウィンドウは作らない。

- 本体設定＞スタジオタブに集約し、音声機能は標準オーディオ設定内へ
  入力→処理→ミキサー→出力→マイクテスト順（旧ルーティング節・通話テストは§0.5により置換済みで表示しない）、映像機能は標準
  ビデオ設定内へカメラ入力→画面共有範囲→品質ティア→画質・
  送信→詳細順に組み込む（2026-12-14指定）。導線は元の設定UI規則どおり
  左サイドバーのセクション一覧（レジストリ）で示し、各機能の設定は
  そのセクション内に集約して二重管理しない。
- ミキサーフェーダーは通話画面**下部**に表示（横並びストリップ＋縦フェーダー＋
  メーター＋ミュート/ソロ、表示/非表示ボタン、設定タブと同一プロファイル）。
- ミキサーUIはPro Tools Mixウィンドウに**機能的準拠**（2026-12-14、スキル
  `protools_mixer_ui`。Avid素材不使用、Fluxerテーマで独自描画。DAW共有の
  Pro Tools特化削除とは別）。ストリップ順序: 色/種別→入力プリアンプ（0%〜398%・最大+12.0dB・既定100%・%とdB併記・Altクリック100%・専用クリップ）→Inserts A-J（10スロット表示、空き表示。容量最大16段、11段目以降は領域内スクロール、フェーダー可視維持）→
  固定センド1系統（固定トラックからBus1宛てのみ、新規-INF、ポストフェーダー固定。追加入力／Bus1／Masterにセンド欄なし。旧Sends A-Jは廃止）→
  I/O→状態→Pan（C/L100/R100）→フェーダー+メーター一体（+12/0ユニティ/-inf、
  テーパー、dB数値）→S/M/モニター→名前。メーター: トラベル整列・スケール間置・
  0〜-60dB・-6dB黄・クリップ赤ラッチ・ピークホールド・L/R別・
  ポストフェーダー固定（Pre/Post切替は2026-12-15削除）。ミキサーストライプのGRメーター（バー＋GRラベル）は
  2026-12-14指定で削除し、内蔵プラグインエディタ内のGR表示のみ維持する。Solo Safe（固定／追加入力／Bus1。MasterにSolo・Muteなし）、Master右端固定・幅広・
  ナロー統一（Wide/Narrow切替は§0.5削除決定により無く、保存済み`mixerNarrow`値は保持のみ）。省略なし: 高さによらず全セクション（プリアンプ／インサート10枠／センド／I/O／Pan／フェーダー+メーター／S/M/OFF／名前）を常時表示し（Masterはメーターと名前のみで、インサート／センド／I/O／Pan／操作可能フェーダー／S/Mを表示せず、欠落セクションは同高空白とする）、ストリップバンク全体がパネル高さ制限内で縦スクロールする（インサート11〜16段目は領域内スクロールからバンクスクロールへ連鎖）。信号順序（直接入力）: 入力→入力プリアンプ→インサートチェーン（内蔵/VST3混在、ドラッグ＋キーボードで並び替え、状態保持・クリックなし・レイテンシ再計算）→Mute→フェーダー→固定センド（ポストフェーダー固定、固定トラックのみ）→Bus1／出力先3択→Master OUT（Masterはメーターのみ）。固定／追加入力／Bus1は入力プリアンプを持ちMasterはプリアンプ無し（出力プリアンプは2026-12-15削除、旧値は移行時に削除）。レイテンシーはMaster上部に見出しとI/O検出だけを置き、内訳はMasterの空きインサート欄へ1項目1行で分散表示する（§0.5）、エンジン処理順序も同一。常設は入力プリアンプのみで、EQ/コンプ/リミッター/ゲートは内蔵インサート。
- ミキサー操作（Pro Tools式、2026-12-14追加）: 空きインサート枠クリック／右クリックで
  プラグイン一覧（内蔵4種＋スキャン済みVST3、検索・カテゴリ別、WaveShellは個別
  プラグイン名+classIdで列挙し選択時にclassIdをスロットへ保持。WaveShellファイル
  自体は挿入不可で、選ぶとシェル内プラグイン一覧へ遷移。同一シェルの異なる
  プラグインを複数段可、ブラックリストはプラグイン単位）。使用中枠クリック／
  名前クリックでエディタ（Shift+クリックで追加エディタ）、Ctrl/Cmd+クリックでバイパス、▾/右クリックでメニュー（最上段No Insert／エディタ／バイパス／無効化（アンロード・CPU解放、バイパスと区別）／置き換え／複製／移動／削除
  （デインサート、確認なし・即時））、ダブルクリックでエディタ、×でも削除、
  Delete/Backspaceで削除、Bでバイパス、ドラッグ／Alt+上下で並び替え。
  センドは固定トラック→Bus1の1系統のみで送り先一覧・No Send・送り先変更は無い（旧センド枠操作は廃止）。Alt+ドラッグでインサートコピー、Altクリックで既定値リセット。
  パン／プリアンプ／フェーダーはAltクリックリセット・通常ドラッグ（修飾キーによるドラッグ微調整は廃止）・
  クリック数値入力（フェーダーは常時数値欄）。ミキサー下部の説明・Routes重複は廃止しストリップのみ表示。トラック操作: ストリップは固定／追加入力／Bus1／Masterの固定順で並び替え操作は表示しない。OFF（無効化: 音声停止・キャプチャ/処理解放・設定保持、ミュートと別。Masterは対象外）、色バーからパレットでトラック色変更。Bus1・Masterの改名操作は表示しない（Bus1表示名固定、§0.5）。旧`trackName`は移行時に削除する。可逆性要件: 全操作（OFF／色、インサート削除・置換・バイパス・無効化、固定センドのレベル／パン／ミュート、追加入力の出力先3択、ミキサー高さ／下部折りたたみ、設定）はプロファイル履歴で割当可能なミキサーUndo／Redoアクションまたはボタン（上限50、スライダー連続操作は集約）によりUndo/Redo可能。破壊的操作（初期化）は確認付き。固定センド自体は削除できない。OFF／無効化でも設定・状態は保持され再有効化で復帰し、不可逆な喪失を作らない。 監査是正（2026-12-14）: トラック操作は固定／追加入力／Bus1へ実際に配線し（Masterは色バー・名前とも非操作表示、インサート／センド／パン／プリアンプ／操作可能フェーダー／Solo・Muteなしでメーターのみ）、インサートは占有数+1の空き枠を容量16まで常時用意して11段目以降を領域内スクロール、センドは固定→Bus1の1系統のみ（旧A-J 10枠・No Sendは廃止）、No Insertはピッカー・メニューとも最上段、置換はバイパス/無効化状態を保持、WaveShellはモジュールファイル単位で個別classIdを安定IDで保持しシェル自体は選択不可、スキャンエラー・ブラックリストは理由表示のうえ選択可（再試行）、フィードバック上限は実効値のみで保存ゲインを書き換えない、履歴は上限50・同一項目800ms集約・離散操作は常時記録・無変更操作は記録せず・再読込で履歴破棄・Undo／Redoアクションは表示中サーフェス内のみ、パネル高さ上限min(1600,85vh,100vh-96)は下部オフセット込みで確保し表示縮小クランプは履歴に残さない。
- Mix Window監査（2026-12-14）: 1機能1コントロール。セクション見出し・状態文・I/O注記・下部Routes・再読込・Safeボタン・×削除・Compare重複を除去し、位置・名前・色で示す。警告は!バッジのみ。表示はナロー統一・メーター固定サイズとし、Wide/Narrow切替・メーターボタン（Meters）・Wide Meters／Ctrl+メーターによるメーターサイズ変更は無い（いずれも2026-12-15削除決定、§0.5により置換済み。保存済み`mixerNarrow`／`mixerWideMeters`値は保持のみで表示・配線しない）・Peak（Window 1-4構成保存は2026-12-15削除、表示状態は単一保存）。修飾文法: Alt=既定値/全ストリップ割当、Alt+Shift=選択ストリップ（名前クリック選択）、Ctrl=バイパス/Solo Safe（ドラッグ微調整なし）、Ctrl+Alt=インサート無効化、Altドラッグ=コピー、メータークリック=クリア、Alt+メーター=全クリア。VCA／グループ連動は2026-12-15指定で全面削除（旧オフセットは移行時に各メンバー `gainDb` へ焼き込み、退避フィールドも削除）。固定トラック名右クリックでFreeze/Unfreeze（有効状態保存・可逆）。説明は設定のみ、アクティブ面は状態のみ。実機ジェスチャ未検証。
  状態: 実装済み、実機確認未了。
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
- 画面共有統合: 既存Fluxer画面共有publish経路をベースに取り込みを改良統合。
  範囲取り込み（スクリーンショット式ドラッグ枠）、アプリ音声取り込み
  （プロセスループバック・自ツリー除外）。
- 音声共有: 自再生音を除外できるプロセスループバック（アプリ出力）、
  自再生音が乗っていないIF／TotalMixループバック入力ペア、および出力デバイスを
  画面共有（画面なし）で共有する。出力デバイスは再生先が既定経路かつ選択出力が
  非既定と分離証明できる場合のみ共有し、証明不能なら止めて理由を明示する。
  -12dB減衰再送はしない（§0.5確定構成が正、旧「のみ」記述は置換済み）。
  実行入口は画面共有ピッカーのスタジオタブ（指定＋開始／停止）。
  直接キャプチャし、ルーティング・ストリップ・マスター・PTTを
  経由しない。他音声はMaster OUT。障害隔離。
  黒画面プレースホルダ映像（ScreenShare source、特徴的寸法320x182）は
  指定＋有効化時点で音声PCM証明・unmuteより先にpublishし、PCM無しでも
  相手に画面共有カード／黒画面を出す。音声トラックはPCM／sender証明まで
  ミュートで、送信主張は証明後に限る。相手側判定はマーカー名単独に
  依存せずsource・寸法・音声との組で行い、プレースホルダ単独／
  ミュート音声併存でもカード表示する（実映像共有が優先）。
  `audioShareEnabled`はアプリ起動（セッション境界、main初回読込）で
  OFFへ初期化して永続化し、`audioShareOutput`指定は保持する。
  カウンタ: `shareVideoPublishesBeforeAudioActive`（PCM前カード公開）、
  bridge state `audioShare.sessionInit`（リセット回数・指定保持）。
  表示は証明モード連動で、証明前は「共有中」と表示しない。
- 設定項目追加: `screenShareRegion*`、
  `audioShareEnabled`＋`audioShareOutput`（旧 `screenShareAppAudio`／
  Destination／TrackNameは移行時に削除。旧アプリ音声OFFはmain実行時
  ヒントとしてピッカーが一度だけ標準設定へ移行し消費する）。
- 状態ラベル: 画面共有ピッカーのスタジオタブ「音声共有
  （画面なし）」指定＋開始／停止と、同一状態のミキサーAudio
  トグル＋指定アウトプットセレクタは実装済み。範囲クロップ実適用（fail-closed）と音声共有実
  publish／エンジンactivityは配線済み・実機未検証。Master単一トラックは固定（旧上限8・個別入力トラックは§0.5により
  置換済みで表示・配線しない）。PCMフレームのバス番号は1=Master OUT、
  2=指定アウトプット直接音声のみで、表示名Bus1とは別名前空間である。

### スタジオ設定と設定項目

- スタジオ設定は本体設定画面の「スタジオ」タブに統合・単一化（2026-12-14決定）。
  別ウィンドウは廃止。openStudioWindowは本体設定のスタジオタブを開く動作に置換。
  通話UIにミキサー表示/非表示ボタン＋パネル（同一プロファイル、即時反映）。
  UI最適化: 情報階層・折りたたみ・スライダー数値連動・メーター視認性・状態表示統一・
  キーボード・レスポンシブ・テーマ変数追従（ライト/ダーク）。
- セクション: 追加入力のI/O選択（DAW専用プリセット・検出／推奨は廃止）、ミキサー
  （固定／追加入力／Bus1のゲイン数値表示／パン／ミュート／ソロ／
  モニター音量、追加入力の出力先Master／Bus1／OFF、Masterはメーターのみ、
  初期化。ミキサープリセット保存・読込は§0.5削除決定により無く、保存済み
  `mixerPresets`は破壊せず保持のみ。旧ルーティングマトリクス・バス→バス
  再割当・複数publish集約は廃止）、共有インプット設定（追加入力1本のみ・
  複数同時取り込みは廃止・無音しきい値固定・レイテンシ補正、デバイス
  再スキャン・実測レート。旧モノ/ステレオ切替`source.mono`・共有先選択は
  削除済み）、VST3チェーン（最大16段、スキャン・追加・バイパス・並び替え・
  削除、ブラックリスト表示／解除、保存）、音声・配信設定、
  画質設定、ポータブル状態表示（通話テスト有効化パネルは§0.5により節・検索ごと削除）。
  DiscordセクションはDiscordモード設定画面への入口リンクのみ。
- 通話テストパネルは§0.5により削除済み（設定節・検索項目・
  検索語・死に経路なし。2026-12-14要望は置換済み）。
- 設定項目（プロファイル `settings` に保存、ポータブルフォルダと一緒に移動）:
  デバイス サンプルレート（自動／44.1／48／96kHz、内部処理は常時48kHzステレオ）、
  レイテンシ補正（ms）、DAW入力チャンネルペア開始番号
  （Discord送信ゲインはDiscordモード設定画面）、
  内蔵インサート4種のパラメータはスロット毎に保存。
  Master単一トラック・音楽プリセットON・無音警告ON（-70dB・3秒）・
  電源猶予10秒は固定値で設定項目ではなく、音声は希望320kbpsをチャンネル上限内へ劣化（A-7）し設定項目ではなく
  （旧個別トラック上限8・超過Master集約は§0.5により置換済み）、映像幅・高さ・fps・映像ビットレート・
  メーターfpsは品質ティア所有（固定10件＋ティア所有5件＝計15件。
  ステレオ固定設定は削除）。エコー除去は削除済み常時無効。
  低スペック（§2.8）: `qualityTier`（自動／高／バランス／低／最低）、
  `qualityTierLocked`、`heavyEffectsOff`。マシン検出値とティア変更理由は
  main実行時状態でプロファイルへ保存しない（旧検出値は移行時に削除し、
  現在PCの初回検出までの種としてのみ使う）。


### 2.8 低スペック動作（2026-12-14 追加、要件書 §8.5）

低スペック機で動くことは製品要件であり、優先順位は機能 ＞ 安定性 ＞ ポータブル性 ＞
軽量・低CPU/メモリ（2026-12-16変更）で、資源不足時は映像品質より音声継続を守る。
以下の環境・予算数値は**目標値であり未実測**。実低スペック機で計測するまで
最低環境の対応を主張せず、Windowsの結果をmacOS／Linuxへ流用しない。

最低／推奨環境（OS別）:

| 項目 | Windows 最低 | Windows 推奨 | macOS 最低（作成予定・未検証） | macOS 推奨（同） | Linux 最低（作成予定・未検証） | Linux 推奨（同） |
|---|---|---|---|---|---|---|
| CPU | 2コア 2.0GHz級（Celeron／Pentium／Athlon、Core i3 第8世代相当） | 6〜8コア（近年のCore i5／Ryzen 5級） | Apple M1、またはIntel Core i5 4コア | Apple M2級以上 | x86_64 2コア 2.0GHz級 | 6〜8コア（Core i5／Ryzen 5級） |
| RAM | 4GB | 16GB | 8GB | 16GB | 4GB | 16GB |
| GPU | DirectX 11対応iGPU（UHD Graphics 600級） | Iris Xe／Radeon 780M級以上、または単体GPU | Metal対応iGPU | M2級内蔵GPU以上 | VAAPI対応iGPU（無ければソフトウェアエンコードで最低ティア） | VAAPI対応iGPU／単体GPU |
| ハードウェアエンコーダ | 不要（無い場合は自動で一段低く制限） | QuickSync／NVENC／AMF | VideoToolbox | VideoToolbox | 不要（VAAPI推奨） | VAAPI |
| 空き容量 | 展開先に2GB（本体＋`data/`＋temp） | 4GB | 2GB | 4GB | 2GB | 4GB |
| OS | Windows 10 22H2 64bit／Windows 11 | Windows 11 | macOS 13 Ventura以降 | macOS 14以降 | Ubuntu 24.04 LTS相当（Wayland＋PipeWire。ubuntu-24.04生成のためglibc下限で引き上げ。下位は未検証） | Ubuntu 24.04 LTS相当 |
| ネットワーク（上り） | 音声のみ1Mbps、画面共有3Mbps | 25Mbps（高ティア12Mbps＋音声＋余裕） | 同左 | 同左 | 同左 | 同左 |

最低ティアでの予算（目標値・未実測）と計測方法:

| 項目 | 予算（最低環境・最低ティア） | 計測方法 |
|---|---|---|
| アイドル時メモリ／CPU | プロセスツリー合計RSS 700MB以下、CPU平均2%以下（全コア比） | 起動後5分放置。Windowsはタスクマネージャー／パフォーマンスモニター、macOSはアクティビティモニタ（メモリフットプリント）、Linuxは`smaps_rollup`でツリー合計を5分平均 |
| 通話中（音声のみ）メモリ／CPU | RSS 900MB以下、CPU平均25%以下（全コア比） | 2人通話＋内蔵インサート有効で10分平均。プラグインは警告目安（最低ティア4段）以内 |
| 起動時間 | コールド10秒以下、ウォーム5秒以下（操作可能になるまで） | 内蔵SSDとUSB 3.0メモリの両方で各5回、中央値 |
| 画面共有エンコード | 最低ティア854×480@15fpsでCPU追加30%以下（ソフトウェアエンコード含む） | 共有開始後5分のCPU平均から通話のみ平均を引く。ハードウェアエンコードは実効を確認 |
| ディスク書き込み | アイドル時平均1MB/分以下（ログ含む。設定保存時を除く） | OSのプロセスI/Oカウンタで10分計測 |
| 入力応答 | ミキサーフェーダー操作の反映遅延100ms以下 | 最低環境実機で操作し目視＋メーター応答で確認（自動計測は未整備） |

品質ティア（`src/studio/QualityTier.ts` の `TIER_SETTINGS` が正。
映像上限は品質ティア表が単一の正）:

| ティア | 映像上限 | 映像ビットレート | メーター／プレビューfps | アニメ／装飾 | simulcast | サムネイル上限 | PCMキュー上限（20msフレーム） | プラグイン警告目安 |
|---|---|---|---|---|---|---|---|---|
| 高 (`high`) | 1920×1080@60 | 12000kbps | 60／30 | 有効 | 3層 | 128MB | 50 | 16段超 |
| バランス (`balanced`) | 1920×1080@30 | 6000kbps | 30／15 | 有効 | 2層 | 64MB | 40 | 12段超 |
| 低 (`low`) | 1280×720@30 | 2500kbps | 20／10 | 無効 | 1層 | 32MB | 25 | 8段超 |
| 最低 (`minimum`) | 854×480@15 | 1200kbps | 10／5 | 無効 | 1層 | 16MB | 15 | 4段超 |

- `detectInitialTier({cores, totalRamGB, gpuName, hwEncoder})`: 数値しきい値で
  開始ティアを決める（2コア以下／RAM 4GB未満→最低、4コア以下／8GB未満→低、
  8コア以上＋16GB以上＋ハードウェアエンコーダ＋非弱小GPU→高、その他→バランス。
  ソフトウェアエンコードのみの中位機と弱小iGPUは低、検出失敗（0）は低）。
  検出値は設定に表示しユーザーが上書きできる。
- `applyTierToSettings(settings, tier, {hwEncoder})`: ユーザーの映像／
  メーター値をティア上限へ制限する（小さい値は尊重、アスペクト比維持・偶数化）。
  ただしメーターfpsはティア所有でティア値を直接適用し（保存済み旧値で
  頭打ちにしない）、ソフトウェアエンコードの段下げも適用しない。
  ソフトウェアエンコードのみの場合は一段低いティアの上限を先回り適用する
  （最低ティアでは最低の上限そのまま）。`hwEncodeRequired` は高ティアのみ真。
- 劣化ラダー `DEGRADATION_ORDER`: 装飾アニメーション／効果 → プレビュー／
  メーター更新 → 共有fps／解像度 → 任意処理。`PROTECTED_FROM_DEGRADATION`
  （声の音声・ミキサー操作・通話安定性）は最後まで守り、黙って落とさない。
- `AutoTierController`: CPU 85%以上／メモリ圧迫0.85以上／エンコード過負荷が
  3サンプル続くと一段下げ、CPU 60%未満かつメモリ圧迫0.7未満が10サンプル
  続くと一段戻す（開始時／手動ティアが上限）。手動ロック中は変更しない。
  戻り値 `{tier, reason, changed}` の理由はmain実行時状態としてUIに表示し、保存しない。
- 低スペックプリセット `lowSpecPreset()`: 低ティア＋`heavyEffectsOff`。
  未使用サブシステム停止は §2.6 の電源管理と組み合わせる。
- `pluginLoadWarning(slotCount, tier)`: 警告目安超過で警告文を返すのみ。
  プラグインの禁止・自動無効化はしない（10段以上要件は不変）。
- 設定項目（プロファイル `settings`、旧プロファイルは既定値マージで移行）:
  `qualityTier`（`'auto'` 既定／ティア固定）、`qualityTierLocked`、
  `heavyEffectsOff` のみ。検出値・変更理由は実行時状態。
- 状態ラベル: 純モジュール＋単体テスト＋マシン検出IPC（`machine-info`/`machine-load`）＋
  設定UI（スタジオタブ「低スペック・品質ティア」）＋映像／メーター上限への適用に加え、
  main側の実適用を配線済み（2026-12-14）: エンジンへティア上限適用済みメーターfps＋
  `effectiveQualityTier` 注入、PCMキュー上限のティア連動、通話／共有中の圧力サンプリング
  （2秒間隔、自動劣化は即時反映＋理由は実行時表示）、bridge stateへ
  エンコード／プレビュー／メーター／simulcast／サムネイル／アニメーション上限フック
  （`lowSpec`、`heavyEffectsOff` 含む）を公開。レンダラ共有側のフック消費と実エンコード
  適用は**未検証**（共有領域）。熱（サーマル）は測定手段が無く自動劣化の入力に含めない。
  予算・最低環境は**未実測・未検証**（実低スペック機＋30分持続負荷で確認する）。

---

## 3. アーキテクチャ

```
[入力デバイス/プロセス] --(デバイスレート)--> [48kHzリサンプル]
  固定IN ---> 入力プリアンプ -> インサートチェーン(内蔵4種/VST3混在, 最大16段) -> Master OUT（メーターのみ）
           +-> 固定センド -> Bus1（プリアンプ+チェーン） -> Master OUT
  追加入力 -> (IFループバック入力ペア / プロセスループバック) -> プリアンプ -> チェーン -> 出力先Master/Bus1/OFF
  画面/音声共有直接音声 -> 直接出力（Master・ミキサー・PTTを通さない）
仮想ミキサー(アプリ内・§0.5最小構成): 固定1・追加入力1・Bus1・Masterメーターのみ（旧ルーティング／多数ソースは廃止）
送信: Master OUT 1本のステレオMicrophoneトラック「Master」
      LiveKit forceStereo・音楽プリセット・DTX無効・APM全無効
      Discord公式Bot(DAVE)へも同一Master OUTを送信
```

- スタジオ中核はElectron非依存の純TypeScript（`fluxer_desktop/src/studio/`）とし、
  単体テストで検証する。Electron側はIPCとウィンドウの薄い殻に留める。
- ネイティブ音声エンジン（VST3ホスト・キャプチャ・内蔵インサートDSP・リサンプル・ミキサーDSP）は
  別プロセスで動かす（Rustクレート `native/studio-engine/`、2026-12-14実装）。
  Electronとはstdin JSON制御＋stderr JSONイベント＋stdoutバイナリPCMフレーム
  （'FXP2'、bus1=Master OUTステレオ（bus0なし）、48kHz）で通信する。
  詳細プロトコルは `native/studio-engine/README.md` が正。
  WASAPIキャプチャ（マイク／IFループバックペア／レンダーループバック／
  プロセスループバック自ツリー除外）、VST3ホスト（最大16段・故障時そのトラック無音＋！バッジ（ドライ通過しない）・
  レイテンシ申告・フローティングエディタ・使い捨てスキャン）、無音警告、
  電源管理配線（通話外はキャプチャ停止＋全プラグイン アンロード＋猶予後プロセス終了）、
  DiscordへのMaster OUT PCM投入まで実装済み。Windows実機・実プラグインでの検証は未了（§6）。
  純TypeScriptのDSP実装（VoiceFx / Resampler / Mixer）は参照実装・単体検証用であり、
  実運用の音声処理をElectron/レンダラのTSで回さない（CPU効率条件のため）。
- 「自プロセス」とはFluxerのプロセスツリー全体（main / renderer / helper）を指す。
  プロセスループバックの除外はこのツリー全体に適用する。
- デバイスのレート変更の検知主体はネイティブ音声エンジンであり、
  検知したらリサンプラへ新レートを通知して追従させる。
- 新規ファイル中心・上流ファイルへの最小フック・1関心1コミットで、
  上流の根本変更時にパッチを再適用しやすくする。

ストリップはナロー統一で、Wide/Narrow切替・自動Narrowは§0.5
削除決定により無い（保存済み`mixerNarrow`値は保持のみ）。プロファイル保存データの上限は固定／追加入力／Bus1インサート各16／
blacklist・crash strikes1024／プラグイン状態16MiB文字で、旧マスター5／
ミキサー入力8／source・strip・bus各64／route256／preset64は保存済み旧データの
保持上限にすぎず、表示・配線は§0.5最小構成だけとする（Masterインサート・
多数トラック／Bus・ミキサープリセットは表示・配線しない）、超過は警告付きクランプ（状態は丸ごと
破棄）、上限到達は `validateRouting` の `cap-exceeded` 警告。スキャンキャッシュ
4096・エディタ位置512は各所有モジュール。正規化は閉レコード（許可リストのみ）で
`source.mono`等の旧キーは再保存されない。設定検索は実コントロールへの
項目のみを登録する。

### モジュール対応表

| 仕様 | 実装 |
|---|---|
| ポータブル基盤・事前チェック・temp・プロトコル抑止 | `src/common/PortableData.ts`, `src/main/UserDataPath.ts`, `Bootstrap.ts`, `DeepLinks.ts`, `LinuxDesktopEntry.ts` |
| プロファイル（原子保存・バックアップ・秘密は名前参照・閉レコード正規化・上限警告クランプ・スロットID横断一意化） | `src/studio/Types.ts`, `ProfileStore.ts` |
| ミキサー検証（最小構成・循環/フィードバック・固定センド実状態警告） | `src/studio/Mixer.ts` |
| 常設プリアンプのみ、内蔵インサート4種EQ/コンプ/ゲート/ゲイン（リミッター内蔵）（型・範囲・既定値・応答曲線、NSなし） | `src/studio/VoiceFx.ts`, `Types.ts`（`BUILTIN_PARAM_RANGES`）, `fluxer_app/src/features/voice/studio/builtin-ranges.json`, `builtin-defaults.json`, `native/studio-engine/src/dsp.rs` |
| VST3（スキャン・classId再解決・最大16段・故障時そのトラック無音＋！バッジ・ブラックリスト・レイテンシ合算） | `src/studio/Vst3Host.ts` |
| 48kHzリサンプル | `src/studio/Resampler.ts` |
| 音声必須条件（プロセスループバック・無音警告・レイテンシ補正・publish計画・相対パス） | `src/studio/AudioPolicy.ts` |
| ミキサー入力分類・ASIO盲点 | `src/studio/WindowsAudio.ts`, `ProfileStore.ts`（旧`dawShare`移行） |
| Discord（Bot操作・DAVE必須・セットアップ・招待URL・能力マトリクス・キャッシュ） | `src/studio/DiscordCapabilities.ts`, `DiscordCache.ts`, `DiscordSetup.ts`, `src/main/DiscordBotAdapter.ts`, `StudioSecrets.ts`（ブリッジモジュールは削除済み） |
| 電源管理（通話外は全非アクティブ） | `src/studio/Activity.ts` |
| 低スペック動作（品質ティア・検出・劣化ラダー・自動劣化・上限適用・プラグイン警告） | `src/studio/QualityTier.ts` |
| 安定化（バックオフ・サーキットブレーカー・ハートビート監視） | `src/studio/Stability.ts` |
| IPC・スタジオタブ／下部ミキサー（ミキサー／インサート／設定／テストUI） | `src/main/StudioIpc.ts`, `StudioWindow.ts`（入口のみ）, preload、StudioTab／StudioMixerPanel |
| ポータブル梱包（ZIP・SHA-256・軽量化strip） | `scripts/package-portable.mjs` |
| ネイティブ音声エンジン（WASAPI・内蔵インサート・VST3・ミキサー・無音警告） | `native/studio-engine/`（Rust、別プロセス） |
| エンジン監督（起動・再起動バックオフ・ブラックリスト・PCM配線） | `src/main/StudioEngine.ts` |
| Master OUT publish計画（forceStereo・DTX無効・APM全無効） | `fluxer_app/src/features/voice/utils/AudioPublishOptions.ts` |

---

## 4. 現在の実装状態（履歴を含む。現行状態は§0.5が正）

本節には再設計前の記述が履歴として残る。§0.5と矛盾するもの
（故障時バイパス／ドライ通過、Sends A-J、ルーティングマトリクス、
DAW専用プリセット、複数同時取り込み、総合テスト、Preセンド、
多数トラック／Bus、Masterインサート等）は廃止・置換済みであり
現行設計として読まない。当時の状態（履歴。現行は§0.5冒頭1行）: Windows最新2026.1215.39成功、
HEAD `091c429f`、Linux CI最新成功427,106,599 bytes（ZIP二重化解消）。旧861,558,526 bytesは対象SHA固定前の
成果物で対応SHA不明、その後の監査残件修正はHEAD `de9bc3be` に含まれ未ビルド・実機未検証、実機全門未了。同型sweepで疑似エンジン全系統に実pid記録・ツリーkill・不存在証明を追加した（Windows taskkill経路はCI未検証）。画像／絵文字キャッシュは単独クリア実装済み
（.33）で上限値は未決定・未実装。

### 実装済み（単体テストで検証）

- ポータブル基盤＋3条件（プロトコル抑止・temp完結・書き込み不可案内）。
- スタジオ中核一式（ミキサー、常設プリアンプ＋内蔵インサート4種、汎用ミキサー入力、Discord状態機械）。
- VST3チェーン最大16段（10段以上の要件を満たす）、追加/削除/並び替え/複製、
  故障時はそのトラックだけ無音＋！バッジ（ドライ通過しない。§0.5）、
  ブラックリスト、レイテンシ合算。
- 48kHzリサンプラ（44.1/96kHz入力でピッチずれ・無音なしをテスト済み）、レート変更追従。
- 音声ポリシー（自プロセス除外の型強制、無音警告、レイテンシ補正、publish計画、相対パス）。
- 電源管理（通話外は全プラグイン バイパス＋アンロード、猶予付き停止）。
- Windows優先: DAW出力は追加入力トラックのI/Oで選ぶ（DAW専用プリセット・推奨は廃止）、
  Discord Botトークン入力（暗号化保存・招待URL・接続テスト・アダプタ）。
- スタジオ設定は本体設定＞スタジオタブに単一化し、通話画面下部ミキサーと
  同一プロファイルを共有する。ミキサー操作UI、インサートチェーン編集UI、
  電源プラン表示、音声・配信／画質の設定項目を含む（通話テスト有効化は§0.5により削除済み）
  （セルフテスト／ステレオ確認は削除済み）。電源管理・ポータブル相対
  パス・ブラックリスト永続化はプロファイル／IPC／UI／エンジンへ配線済み
  （実機確認は未了）。
- 探索（Discovery）撤廃: 65ファイル、約-5,470行。ルート・ナビ・掲載タブ・参加導線を削除。
  削除ファイルへのimport残りなしを確認済み。型チェック・フルビルドはCIで確認する。
- Phase 7削除: 185ファイル削除・136編集、抽出コピー実測で約-12.4MB。実ツリーではDeepFilterNet3モデル約24MB分が追加で減る見込み（未実測）。
- 軽量化梱包: ソースマップと英・日以外のロケールを除去し削減量を表示。
- canary／development除去・stable単一化（2026-12-14）: 95ファイル削除
  （アイコン資産78件含む、削除ファイル実測約10.7MiB。ただしアイコンは従来も
  ZIP未同梱）、差分約-3,100行。モジュール更新ネットワーク経路も削除。
  編集TS/TSXの構文チェック（bun transpiler）とelectron-builder設定読込
  （stableのみ・canary拒否）は確認済み。型チェック・フルビルド・実機は未検証。
- テスト: スタジオ中核・内蔵インサート・ルーティング・Discord能力等の単体テストを
  追加済み（件数は変更毎に変動）。UI／設定はCIビルドと実機で確認する。

### 配線済みだが実機未検証／一部配線未了（項目毎に明記）

- 電源管理・無音警告・レイテンシ補正・リサンプラはネイティブエンジンへ配線済み
  （2026-12-14）。publish計画はMix用オプション生成まで実装し、エンジンPCMを
  レンダラ橋渡しは実装済み（main: 20msバッチ・drop-oldest転送、preload
  `fluxerStudioPcm`、renderer: AudioWorkletリングバッファ→Master単一トラックpublish
  `StudioPcmBridge.ts`）。ただし音声エンジンのルームライフサイクルへの
  実publishと実機検証は未了。
  安定化ガード（Stability）の実挙動配線はエンジン再起動バックオフで代替済み。
- ブラックリストはプロファイルへ永続化し、表示／解除UIも配線済み。
  エンジンのload-failed／plugin-crashed／予期せぬ終了（未確認スロット）で
  自動登録し、再起動時はそのスロットを除いて継続する（2026-12-14）。
- ポータブル相対パス変換はプロファイル保存時に適用し、読み込み時に絶対化する
  （dataBase基準）。実プラグインでの移動後再解決は未検証。
- VST3スキャン: 設定UIスキャンはエンジンの使い捨てプロセス
  `studio-engine scan <path>` をプラグイン毎に実行する（15秒タイムアウト、
  クラッシュ/失敗はblacklistCandidateとして返す）。エンジンバイナリ欠落時は
  フォルダ走査＋moduleinfoへフォールバックする（2026-12-14）。スキャンキャッシュ
  （ポータブル内 `studio-vst3-scan-cache.json`、path+size+mtimeキー、バンドルは
  内側バイナリで判定、WaveShellは全classを一括保持、破損時は再構築）により
  未変更モジュールは再スキャンせず、並行スキャンは4並列に制限する。
- VST3プリロード（2026-12-14、履歴。ドライ通過は§0.5により廃止）:
  新規・変更スロットはプリロードスレッドで読み込み、ブロック境界で
  差し替える。並び替え・内蔵調整では既存VST3インスタンスを再利用する。
  エディタ要求もプリロード経由でキューする。モノ／補助バス付きプラグインは
  バスアレンジメント交渉（ステレオ→モノ→既定）＋全バス分のバッファで適応し、
  エディタは専用スレッドがHWNDとメッセージポンプを所有、`setComponentState`
  同期と `IComponentHandler`（restartComponent→レイテンシ再読取）に対応。
  実プラグイン／実Waves／エディタ実機確認は未了。
- ミキサーグラフ実経路（§0.5最小構成）: エンジンが固定→Master OUT、
  固定センド（ポストフェーダー、センドパン／followMainPan）→Bus1→Master OUT、
  追加入力→Master／Bus1／OFFだけを実音声経路として評価する（旧全ルート
  評価・バス→バス・バス→宛先・マスターゲイン／ミュート／パンは§0.5により
  廃止・置換済みで現行設計として読まない。Masterはメーターのみ、Solo Safeは
  固定／追加入力／Bus1）。実フィードバック循環は実効ゲイン上限-12dBで抑え、
  割当は保持する。出力ループバック自己キャプチャ（Fluxer再生音の
  再取得）は検出して警告＋実効ゲイン制限し、プロセスループバックは対象外。
  クロックドリフトはリング充填量→リサンプラ比率補正（±2000 ppm）で追従する。
  Master OUT PCMは単一信号で、Fluxer／Discord／マイクテストは同一信号を受ける。実機確認は未了。
- Waves WaveShell対応（2026-12-14）: エンジンスキャンはモジュール内の全classを
  列挙し（`moduleName`／`isWaveShell`付き）、IPCがAudio Module Class毎に
  展開して返すため、WaveShell内のWavesプラグインが個別（名前＋classId）に
  表示・検索・追加できる。標準フォルダにWavesインストールフォルダも含む。
  スロットはパス＋classId保持、エンジンは指定classを生成し、不在時は
  先頭classへ黙って落とさずロード失敗（そのトラックだけ無音＋！バッジ、ドライ通過しない）とする。classId無しの
  旧プロファイルは先頭class。ブラックリストキーは `classId|モジュール名`
  （TS `vst3BlacklistKey`／Rust `slot_blacklisted` 共通）で、旧・裸classIdは
  そのプラグインのみ、旧・裸パスはclassId無しスロットのみに一致する。
  モノ／ステレオ変種は別classとして列挙、レイテンシはスロット毎申告・合算。
  Wavesライセンス／AppDataはポータブル範囲外。実Waves実機確認は未了。 設定の旧インサート欄は「プラグイン読み込み」専用（フォルダ・スキャン・Waves含む結果・ブラックリスト・キャッシュ・エラー）とし、チェーン編集・パラメータの重複UIを設定から削除、ミキサーが所有する。 WaveShell表示不具合修正（2026-12-14）: スキャン失敗／タイムアウト結果をキャッシュせず再試行、WaveShellはポップアップ待ち無期限（背景継続・認証待ち表示）・出力16MBまで許容、失敗時は理由付きで表示し隠さない、シェル全体パスによるブラックリストで個別プラグインを無効化しない、標準フォルダにCommon Files (x86)\\VST3追加。
- オーソライズ情報・プラグインポップアップ（2026-12-14）: スキャンはfactory（vendor/url）とIPluginFactory2（vendor/version/subCategories/sdkVersion）およびmoduleinfoを読み、設定＞プラグイン読み込みで選択プラグインのメーカー・バージョン・分類・認証状態・案内を表示する。VST3標準にライセンス照会APIは無いため認証済みと偽らず、Wavesはunknown＋Waves Central案内、ライセンス系エラーはunauthorizedとして理由と対処を表示。DRM回避はしない。プラグインエディタ窓はスロット毎に複数同時表示（ミキサーのポップオーバー同時1つとは別）、開く／前面へ（既開はフォーカス）／閉じる、常に手前トグル（開いている窓へ即時反映）、閉じた位置をスロット毎に保存し次回同じ位置に開く。
- Waves表示・深層ホスティング（2026-12-14、スキル `vst3_plugin_hosting` 絶対ルール）: WaveShellが表示されない不具合を再監査し、標準フォルダは環境変数（CommonProgramFiles等）から解決してC:固定をやめ、シンボリックリンク／ジャンクションも辿り、ベンダーのstdoutバナー混入でもスキャンJSONを読み、エンジン不在・クラス0件・展開失敗でもシェルを理由付きで表示する（ピッカーは理由をインライン表示しクリックで再スキャン、設定はWaves個別件数とエラー件数を表示）。WaveShellはゲートウェイ（Common Files\\VST3）で、0クラスを未認証と推定せず、ホスト側列挙問題として診断（countClasses／Audio Module数／setHostContext結果／失敗段階）を出す。`IPluginFactory3::setHostContext` をクラス列挙・解決より前に実行し（WaveShellはその後にコントローラクラスが追加されインデックスがずれる）、classIdで解決して名前・IDを検証する。実ホストコンテキスト（`IHostApplication` 名前＋`createInstance` で `IMessage`/`IAttributeList` を供給＋`IPlugInterfaceSupport`）をfactory・component・controllerへ一貫して渡す。分離型は `IConnectionPoint` で双方向接続し終了前に切断、`setState` 後は `setComponentState` で同期。エディタは `IPlugFrame::resizeView`＋同一コールスタック `onSize`、ホストリサイズは `checkSizeConstraint`→`onSize`、キー／フォーカスをviewへ渡す。`performEdit` は `IParameterChanges` でプロセッサへ届ける。バスはメイン＋defaultActiveなaux／イベントバスを有効化し、未ルーティングaux／サイドチェーン／マルチアウトは有効な無音バッファを渡す（ルーティング割当UIは未配線）。ベンダーポップアップは隠さず・自動で閉じず・ユーザー待ちに上限を設けない（シェルスキャンは無期限で背景継続し、カタログには認証待ちとして表示）。ブラックリストは反復した確認済みクラッシュ（2回以上、class単位・可視・可逆）のみで、未認証・ポップアップ待ち・タイムアウトは登録しない。認証状態は unknown／authorized／unauthorized／popup-pending／crashed の状態機械で日時・方法付き。状態: 実装済み（Windowsターゲット型検査・単体テスト）、実Waves／実機確認は未了。コントローラ状態の分離保存とサイドチェーン／マルチアウトのルーティング割当は未配線。
- 入力エンドポイント分類はラベル文字列マッチのヒューリスティックで、IFループバックペアの
  確実な同定は未検証。
- 低スペック動作（§2.8）: `QualityTier.ts`（ティア定義・`detectInitialTier`・
  `AutoTierController`・`applyTierToSettings`・`pluginLoadWarning`・
  `resolveQualityTier`／`lowSpecHooks`）と設定項目・単体テスト・マシン検出IPC・
  設定UI・映像／メーター上限適用に加え、main側実適用（エンジンメーター上限、
  PCMキュー上限、圧力サンプリング自動劣化、bridge stateフック公開）は配線済み。
  レンダラ共有側のフック消費・実エンコード適用は未検証。予算・最低環境は未実測・未検証。
- 梱包時のロケール除去により、対応UI言語は英語・日本語に限定される。

### 未実装・未検証（正直に明記する）

- ネイティブ音声エンジンのWindows実機検証（実WASAPIデバイス、DAW＋IF、
  実VST3プラグイン、エディタ表示、IPlugView／IBStream IIDのSDK照合）。
  コードはWindowsターゲットでコンパイル確認済み、DSP単体テスト9件パス、
  ホスト上スモーク（プロトコル・PCMフレーム・無音警告）確認済み。
- 橋渡しの実publish実機検証、レンダラ側スタジオUI統合。
  （スタジオタブ内）。DiscordへのMaster OUT PCM投入は配線済み。
- フルビルド・型チェック（Node 26 + pnpm + Rustが必要。CIで実施する）。
- Windows実機検証（DAW + IF、Discord実接続、実VST3プラグイン、ステレオE2E）。
- macOS配布（署名・公証・実機検証が未了）。Linuxは本ブランチでは一度停止中（2026-12-14 決定。実装は`portable-linux`ブランチにあり未統合、§1マトリクス参照）。
- Phase 7後始末: 孤立依存 `@sapphi-red/web-noise-suppressor` は除去済み
  （lockfileはCIのno-frozen-lockfileで再生成）。lingui再抽出（探索/削除機能の
  .po残存）とテーマ変数再生成（`--discovery-card-*`）は未了で、生成系の
  実行環境（Node 26+pnpm）で実施する。

- 削除済み旧設定（移行時に読み取り後削除、保存継続しない）:
  `deviceSampleRate`、`screenShareAppAudio`、旧`mixerShowInserts/Sends/Io/State`、
  `mixerWindowConfigs`、マシン検出値、`currentTierReason`、音声共有旧宛先・
  トラック名、全 `legacy*` バックアップ（旧パン深度は
  バランストリム＋ゲインへ畳み込んで音を保持）。
  （全体バイパスの正は `voiceFx.bypassed` のみでエンジン配線済み。旧 `settings.voiceFxBypassed` は移行時に一度だけ勝ち、その後削除。声チェーンDry/Wetは2026-12-15削除済みで、旧実効値は削除・不適用）。
  レンダラ共有側の低スペックフック消費・実エンコード適用も未検証（§2.8）。

未検証の組み合わせは「未検証」と表示し、実測のない数値主張をしない。

---

### アクティブUI簡素化（2026-12-14、実装済み・実機未検証）

- 説明は設定のみ。Discordモードの説明注記・能力マトリクス表示を削除し状態表示のみ。ミキサーパネル下部説明・フッター説明を削除（Routesのみ）。
- 設定説明の短縮（2026-12-14）: `StudioTab.tsx`（DAW手順・各節Note・ミキサー長文・WaveShell・低スペック・レイテンシ内訳。旧ルーティング・通話テスト記述は§0.5により置換済み）、`DiscordMode.tsx`設定画面（接続・招待・通知・案内）、`StudioSections.ts`と本文セクション説明を原則1行へ要約。結果・制限・安全条件は保持。対象3ファイルの日本語文字数は約8901→約5609。実機表示未検証。
- オーディオ／ビデオ設定への組み込み（2026-12-14）: `StudioTab`が単一プロファイルのまま標準`AudioSettingsSection`／`VideoSettingsSection`／`InCallSettingsSection`をホストし、スタジオ節を段階スロットへ差し込む。オーディオは入力（標準入力・`studio-audio-share`改名「DAW・アプリ入力」・`studio-shared-inputs`へ無音／DAWペア全体値移動）→カスタム処理→`studio-vst3`→`studio-mixer`→出力（標準出力・入室音・`studio-quality`改名「音声出力」へオーディオ共有開始／指定アウトプット移動・`studio-discord`）→マイクテスト（旧`studio-routing`／`studio-tracks`／`studio-test`は§0.5により置換済みで表示しない）。ビデオはカメラ入力→`studio-screen-share`（範囲のみ）→`studio-low-spec`→カメラ／共有画質・fps・ビットレート→詳細。最後に通話動作（P2P確認＋接続ID表示）。`StudioSectionOrder.ts`がレジストリ順の単一の正で、サイドバー・スクロールスパイ・検索・ディープリンク（ID不変）が本文順と一致。標準`SettingsSection`／`SettingsTabSection`と1行説明へ統一。読込中／失敗時も標準節を表示。非デスクトップも同順。順序単体テスト追加。実機表示未検証。
- 警告「!」バッジ: ストリップ（無音・循環・固定センド二重化の実状態・I/O注記）とパネル（エンジンエラー・問題・フィードバック経路）。件数表示、無警告時も不可視バッジで場所確保（レイアウトシフトなし）、本文はポップオーバーのみ。
- 空きインサートウェル: プロファイルの `empty:true` プレースホルダ。`placeInsertAt/removeInsertAt/moveInsert`（MixerHistory.ts、単体テスト済み）で位置保持、エンジン `config.rs` が空きをスキップ。設定側チェーンも同じ意味論。
- ミキサー内パラメータ: `BuiltinParamEditor`（EQ3セクション/Gate/Comp/Limiter全項目）、ヘッダー（トラック・位置選択・置き換え▾・Target◎）、BYP/Compare/OFF。`onInsertParamChange` 経由で保存・履歴（連続編集は合体）。VST3はエディタ起動＋BYP/OFF。
- Pan Depth: 廃止し-3dB固定（2026-12-15）。`settings.panDepthDb`は移行時に削除し不適用。TS `panGains` / Rust `pan_gains_depth` は固定-3dBの同一式。
- デュアルパン＋ステレオメーター＋ステレオ受信（2026-12-14、全OS共通）: 追加入力／Bus1はL/R各ノブ（既定L100/R100、Altクリックで各既定へ、像の狭小可）、固定トラックは単一パン。マスターはPro Tools同様パンノブ無し（マスターパンは機能削除、旧値は移行時に削除）。旧単一パンはバランスとして保持し移行で音不変・可逆（Pan Depthは-3dB固定、新規はL100/R100でユニティ）。FMPはメインデュアルパンに追従（ポストフェーダータップは適用済みで二重掛けなし）、固定-3dBのパン法則は各ノブに適用。メーターはステレオL/R別（ピーク・クリップ各ch、ポストフェーダー固定、null安全）、声は1本、Bus1／Masterはポストフェーダー実測を二重加算しない。受信はモノラル化禁止: WebAudio destination／マスターソフトクリップ／出力ルーティングを明示2ch、mesh Opusはstereo=1＋sprop-stereo=1で交渉、LiveKitはforceStereo送信＋ブラウザ交渉（SDP改変なし）、リモート毎L/Rレベルをスプリッタで計測（マイク以外もメーターのみ、発話判定はマイクのみ）。実機受信分離は未検証。
- VCA／グループ連動・Ctrlクラッチは全面削除（2026-12-15）。FMPラベル（Preセンド青表示はPre/Post削除に伴い廃止）。
- 検証: Rust 49件・TS（MixerHistory 10件、Studio 48件）パス、対象TSX構文確認。Windows実機・実VST3/Waves・Discord実サーバーは未検証。
- 全画面整理（ui_declutter、2026-12-14）: 各要素を残す/短縮/移動/統合/開閉/削除で判定。アクティブ面はラベル・値・状態・操作のみ、警告は!バッジ、説明は設定の1箇所、1セクション1主操作、段階的開示、最短ラベル、入れ子フレーム禁止、色は意味のみ。Discordモードはカード枠廃止（区切りのみ）、メンバー/チャンネル/DMとメンバー一覧・概要は開閉式、ラベル短縮、主操作（ログイン）は強調色。ミキサー表示コントロールはヘッダー1行へ統合。設定スタジオは初期展開を画面共有/ミキサーの2節のみとし他は開閉式（ナビ選択で開いて移動）、節名短縮。機能・状態・警告は削除しない。実機未検証。
- Discord準拠UI（discord_style_ui、2026-12-14）: チャット面はDiscord慣習（サーバーレール、チャンネルサイドバー、グループ化メッセージ、ホバー操作、リアクション、返信、日付区切り、入力中、ボイス参加者の字下げ＋発話リング、タイルグリッド＋下部操作・赤い切断、設定2ペイン＋検索＋Esc、右クリック、ツールチップ）、ミキサーはPro Tools、説明は設定のみ。Discordモードも同じ骨格（レール＝Discordサーバー、サイドバー＝#/🔊チャンネル＋ボイス参加者字下げ、中央＝操作、ミキサー分割）。隠れた配置・死に操作・名称不統一・レイアウトシフトを修正対象とする。
- DiscordモードUI（2026-12-14指定）: Fluxerデザインシステム（テーマ変数・書体・角丸・影・部品）を基準とし、骨格・配置・慣習のみDiscordに寄せる（サーバーレール／チャンネルサイドバー／中央操作／右メンバー一覧／左下ユーザーパネル、ボイス参加者字下げ）。色・面・選択・入力はFluxer変数（tertiary/secondary/channel-header/modifier-selected/textarea）を使いハードコードしない。ウィンドウバー予約とミキサー分割（Pro Tools）は維持。狭幅ではメンバー一覧・サイドバーを畳む。左上戻るボタンの矢印はアイコン1つのみ（文字の「←」を重ねない）。中央操作・メッセージ・コンポーザーは`centerOpen`で基本格納（画面マウント毎に既定false、`hidden`で非表示）。格納時は`layoutCenterCollapsed`でカテゴリ別チャンネルサイドバーが伸び、中央は選択先・参加中ボイス・状態メッセージ・開閉ボタン（`aria-expanded`/`aria-controls`）の20rem帯のみ。`selText`/`selVoice`/`activeDm`の選択（通知先含む）と`openDm`で自動展開し、手動格納は次の選択まで維持。設定画面は対象外。実機確認未了。
- Discordモード表示名（2026-12-14）: 名前表示が原則で生IDは前面に出さない。アダプタが `botDisplayName/botUsername/botAvatarUrl`、サーバー `iconUrl`、メンバー `username/avatarUrl/status`（presenceは特権インテント未要求のため取得できた場合のみ）、メッセージ著者 `authorUsername/authorAvatarUrl`、概要の `channelName`（イベント/ウェブフック/招待）を供給し、画面はアバター＋表示名＋@ユーザー名/ステータスのユーザー行で表示。名前未解決時のフォールバックは一般名（メンバー/チャンネル/サーバー）でIDにしない。ID入力は設定「詳細（IDを直接指定）」折りたたみとDM直接入力のみ、指定中は名前を併記。実機確認未了。
- Discordモード使用感（2026-12-14）: Fluxerの使用感を保つ。サイドバーDM一覧（ユーザー行、クリックで`activeDm`選択＋コンポーザーフォーカス、メンバー行ダブルクリックでも開始、チャンネル/サーバー選択でDM解除）、本文下部sticky単一コンポーザー（DM/チャンネルで下書き分離・プレースホルダ切替、Enter送信/Shift+Enter改行/IMEガード、確認なし、失敗時下書き復元、チャンネル送信後`loadHistory`、文字数1800超表示）。メッセージ行`role=option`選択ハイライト・ホバー/フォーカス内クイック操作（ピン/削除、権限で無効）・右クリックメニュー（Esc capture優先・外側クリック閉鎖・画面内クランプ）・上下矢印移動、レール/サイドバー/メンバーは`data-nav`矢印/Home/End移動、履歴リストは最新へスクロール（max-height 40vh内スクロール）。DM ID入力は詳細折りたたみ。CSSはテーマ変数のみ、reduced-motion/forced-colors対応。実機未検証。
- DiscordモードUXのFluxer化（2026-12-15）: `DiscordMode.tsx`は重複セレクト（サーバー／ボイス／テキスト／メンバー／メッセージ）を廃止し選択表示のみ。`useRovingFocusList`をレール／サイドバー／メンバー／設定ナビに適用（`data-nav`、選択`aria-current="page"`が入口）。標準`Tooltip`へ全置換（無効ボタンはspan包みで理由表示＋aria-label）。汎用コンテキストメニュー（項目配列、矢印/Home/End、フォーカス復帰）をサーバー／チャンネル／DM／メンバー／メッセージに配線。`requestDiscordNav`登録制で割当済み`nav_channel/guild/unread/mention_*`・`message/chat_focus_textarea`・`misc_open_context_menu`を`defaultHandlers`がDiscordモード表示中のみDiscord側へ振り分ける。下書きは宛先キー別`drafts`。メッセージ本文とトピックは`SafeMarkdown`＋`discordMarkdown`（メンション／絵文字／タイムスタンプを表示名・ローカル日時へ解決、生ID非表示）。日付区切り・ローカル時刻・5分グループ化・最下部追従＋ジャンプピル・空/読み込み状態。ボイス行はFluxer本体（`ChannelItem`＋`usePendingVoiceConnection`）準拠で、既定はシングルクリック／Enter／Space（ボタンclick）で選択と同時に参加し、参加中は開くだけ・別チャンネルは移動・接続中は再参加しない（`DiscordVoiceJoinBehavior.resolveDiscordVoiceActivation`＋同チャンネル参加中IPCガード）。Fluxerアクセシビリティ設定 `voiceChannelJoinRequiresDoubleClick` 有効時のみシングルクリックは選択・ダブルクリックで参加し、`confirmBeforeJoiningVoiceChannels` 有効時のみ参加前確認（ダブルクリック／右クリック参加は明示操作として確認なし、中央参加ボタンは確認対象）。選択はテキスト／ボイス／DMで一系統（相互に解除）、サーバー切替で前サーバーのチャンネル／メンバー選択を解除し、参加中サーバーへ戻ると参加中ボイスを選択する。通話タイル発話リング（`lastSpeakerId`）・プレゼンスドット、丸型コントロール（送信/受信`aria-pressed`、退出赤）、サイドバー接続パネル。状態行に`sentPcmBytes`/`playerStatus`/`receivedPcmBytes`診断。狭幅はサイドバー縮小（非表示にしない）、メンバーは64rem以下で畳む。初期フォーカス選択サーバー、閉鎖時モードボタンへ復帰。非表示チャンネルはアダプタ除外＋`viewable !== false`防御フィルタ、空カテゴリ非表示。実機未検証。
- 重複統合（2026-12-14）: 開始操作はピッカー一本化（設定の第二ピッカー削除、設定は範囲のみ（旧共有先/トラック名は置換済み））、アプリ音声は標準`shareAppAudio`が正（スタジオ旧ミラーの拒否権廃止）、通常画質は標準ビデオ設定・映像上限は品質ティア（幅/高さ/fps/映像kbps/メーターfpsの正）、音声kbpsは希望320・チャンネル上限内劣化（A-7）、レイテンシ/DAWペアはエンジン実効の全体値・無音は固定-70dB/3秒（未配線の入力毎エディタ・共有先削除）、Bus1音量はミキサーBus1ストリップ（ルーティング節削除）、内蔵編集はミキサー（到達不能な設定側編集器削除）、テスト統合（通話テスト・セルフテストは削除済み、マイクテストはMaster OUTモニター）、冗長保存ボタン削除（自動保存）、共有インプット登録＋未登録節統合でレジストリ＝本文順（ルーティング節は廃止）。同一状態の文脈別入口（ミュート/PTT/デバイス/画質/ミキサー開閉/オーディオ共有/PTTキー記録はキーバインドのみ）が意図的として残す。未解決: マイクID同期、プロファイル全体保存競合、Discordゲイン二重フィールド、型複写。実機未検証。
- ウィンドウバー予約（2026-12-14）: 上部Fluxerウィンドウバーは予約領域。内容・操作・パネル・オーバーレイ・分割・ミキサーは重ならず圧縮せず、レイアウトはバー下から開始。高さは下側から取る。ドラッグ・タイトル・ウィンドウ操作は常にクリック可能。`--window-bar-reserved`（ネイティブ時32px）でDiscordモード、ミキサー高さ上限、オーバーレイ、PiP、着信、通話全画面、設定モーダルをバー下へ配置。
- ミキサー模倣（protools_mixer_mimicry＋protools_mixer_ux_mimicry、2026-12-14、全OS共通）: 一続きの暗いコンソール面、髪線区切り、カード・隙間・影・装飾グラデーションなし。ストリップはナロー統一幅（Masterのみ広く右固定。Wide/Narrow切替は無い）、セクション固定高で全ストリップ横整列（欠落セクションは同高空白）、空きスロットは凹みウェル、バイパスは減光、無効化は灰色斜体、フェーダー溝＋中心線キャップ＋スケール、メーター緑／黄（-6dB〜）／赤はクリップのみ＋ラッチ、小型四角ボタン（S黄・M橙・I緑）、名前プレートはトラック色。Avid素材は使わない。操作は直接操作・修飾文法統一（Alt既定/全割当、Alt+Shift選択、Ctrlバイパス/センドミュート/Solo Safe（ドラッグ微調整なし）、Ctrl+Alt無効化、Altドラッグ複製、メータークリック消去）、適用ボタンなし即時反映、Undo/Redo＋Compare A/B、警告!バッジで静かな面、配置・幅・高さ・分割割合を保存復元、通話/Discordとも分割表示。各タスク1ジェスチャ/1メニューで到達。実機ピクセル/ジェスチャ未検証。
- ミキサー操作感改善（2026-12-14）: フェーダーは掴んだ位置からの相対ドラッグでクリック位置へ音量が飛ばず、ドラッグ中のみ0dB近傍（±0.25dB）へ軽く吸着、Altクリック／ダブルクリックで0dB。パン中央・プリアンプ100%もドラッグ中のみ軽く吸着。修飾キーによるドラッグ微調整はユーザー決定で廃止を維持（Pro Tools一般論より優先）。パン／プリアンプ数値は1クリックで入力。空きスロットはホバー／フォーカスで＋表示。Escは内側（メニュー／ポップオーバー／文字編集）から閉じ、素のEscでのみミキサーを閉じる。ホバー／ドラッグ中／押下の状態表示はレイアウトを動かさない。実機ジェスチャ未検証。
- UI/UX統合監査（ui_ux傘、2026-12-14）: 優先順位は正文書＞表面最新決定＞表面所有スキル＞共通不変条件。修正: ミキサーポップオーバー/メニュー/背景をウィンドウバー下へクランプ、メニュー矢印/Home/End/Escキーボード、Discordモード説明文を設定へ移動、Discord開閉状態を保存復元、エンジン/保存状態に完全なaria-label。警告!バッジ・説明は設定・可逆・状態可読・配置保存・キーボード同等を維持。実機スクリーンショット/キーボード未検証。

## 5. 配布

- 当時のWindows最新2026.1215.39（履歴。現行は§0.5冒頭1行。x64、337,640,931 bytes、HEAD `091c429f`）ビルド成功・GitHubアップロード済み・実機未検証。.39最終チェック残件修正は未ビルド。
  Linux CI最新成功427,106,599 bytes（ZIP二重化解消）。旧861,558,526 bytesは対象SHA固定前の成果物で対応SHAは
  不明。ZIP二重化は.33でupload対象をZIP＋SHAのみへ修正済み。対象SHA
  固定・glibc ZIP検査・サンドボックス起動スモークはコード修正済み・
  未ビルド（CI実走・実機未検証）。
  同梱Electronはstock Electronである（自前ビルドではない。ZIP内
  `BUILD-METADATA.json`と同梱`LINUX-STARTUP.md`にも開示する）。macOSは署名・公証要件のため現時点では対象外。
- 成果物はポータブルZIP＋SHA-256。未署名でありSmartScreen警告が出る旨を案内する。
- **CI追加手順（必須）**: portable-releaseワークフロー（mainブランチ）で
  electron-builder実行前に、対象アーキ毎に
  `node fluxer_desktop/scripts/build-studio-engine.mjs --target x86_64-pc-windows-msvc`
  （arm64は `aarch64-pc-windows-msvc`）を実行し、
  `native/studio-engine/dist-bin/studio-engine.exe` を生成する。
  electron-builderは存在する場合のみ `resources/studio-engine/` へ同梱する
  （無ければ警告して継続するが、音声エンジン無し配布になるためCIでは必須）。
- フォーク側リポジトリではワークフローはmainブランチに置き、
  ソースツリー（`portable-phase1`）からはワークフローを除く
  （GitHub App権限でワークフローファイルを含むpushが弾かれるため）。

---

## 6. 受け入れテスト

音声再設計の受入は§0.5の門0〜門5を順に通すこととし、以下の旧項目は
該当する門で配線・表示された範囲にだけ適用する。表示されていない機能の
受入を先取りして合格扱いにしない。門0では標準参加／切断／再接続／
デバイス切替／相手音声／標準マイク送信／マイクテスト（標準入力）と、
使えないミキサー／ルーティング／プラグイン／Master／Discord送信／
入力音量／VADしきい値／手動テストが表示されないことを確認する。

実機項目はWindowsビルド後に検証する。単体で確認できるものはテスト済みと明記する。

- [ ] 左右に振ったトーンが相手側でステレオのまま届く
- [ ] アプリ内ステレオ確認は無く（削除済み）、ステレオ到達は相手側実測で確認。マイクテストは最終出力（Master OUT）を選択出力デバイスでモニターできる
- [ ] ASIO出力のDAWをWASAPIループバックで選ぶと無音警告が出る（単体: 警告判定テスト済み）
- [ ] 入力選択の3グループ（入力／出力ループバック／アプリ出力）でDAW出力を
  入力として共有できる。追加入力は1本のみで複数同時取り込みは廃止（実DAW未了）
- [ ] 相手の声がエコーバックしない（単体: 自プロセス除外の型強制テスト済み）
- [ ] プラグインをクラッシュさせても通話が継続し、そのトラックだけ無音＋！バッジになる（ドライ通過しない）
- [ ] 44.1kHz、48kHz、96kHzの切り替えで落ちない（単体: レート変更追従テスト済み）
- [ ] 96kHzデバイス入力で無音・ノイズ・ピッチずれが起きない（単体: リサンプル テスト済み）
- [ ] 通話外でプラグインが全バイパスされCPU/メモリを占有しない（単体: 電源管理テスト済み）
- [ ] ポータブルフォルダを移動・ドライブレター変更しても設定とプラグインパスが追従する
- [ ] 書き込み不可メディアで案内が出て、黙って通常モードにならない
- [ ] USB・日本語/空白/長いパス・読み取り専用メディアで起動と案内が正しい
- [ ] 追加入力の出力先（Master／Bus1／OFF）と固定センドが保存・復元され、
  出力→入力割当（出力ループバック/アプリ出力）が警告なく通り、循環時のみ
  経路表示・実効ゲイン-12dB上限・ワンクリックミュートが出て割当が保持される
  （Bus出力・任意ルーティングは無い。単体テスト済み、実機未了）
- [ ] シーン機能が無く、旧プロファイルのシーン値は無視され再保存されない
- [ ] Discord Botへ接続・送信でき、失敗してもFluxer通話が継続する
- [ ] Discordボイス参加後、受信音声が選択出力デバイスから実際に再生され診断量（受信／再生）が増える（送信のみでは合格にしない）
- Discordモードでもミキサー表示可（全OS共通）: ヘッダーのミキサーボタン／割当済みの場合のミキサーショートカットで同一プロファイルのミキサーを下部に分割表示し、Discord画面が上部へ縮小する（被らない）。割合は通話画面と共通で保存。Escはミキサー優先で閉じる。
- [ ] Discordモード遷移／復帰、モード外通知（バッジ・トースト・クリック遷移）が動作する
- [ ] Discordモード中央表示が既定で格納され、選択／手動で開閉できる
- [ ] 不可視プレゼンスのままイベント／REST／ボイスが動作し、再接続後も不可視
- [ ] トークンのみで接続テスト・Bot情報・参加サーバー・招待URLが得られ、終了でオフライン
- [ ] Botログイン後にサーバー／チャンネル／メンバー一覧、確認付き参加・Master OUT送信・投稿、直近メッセージ表示が実サーバーで動作し、フレンド不可視の限界表示がある
- [ ] 削除対象（Plutonium誘導・ギフト・ネコ・ヘルプ・内蔵ノイズ抑制・探索・常設プリアンプ＋内蔵インサート4種以外の常設内蔵音声処理）が同梱されていない
- [ ] Discord-Fluxerブリッジ（対応付け・中継・テンプレート）が無く、旧プロファイルの対応付けは無視・除去され、Discordモード／Bot／Master OUT送信は動作する
- [ ] クイックスイッチャーが無く、Ctrl+K／Ctrl+Shift+Kで何も開かず、DM一覧に入口が無く、設定＞ショートカットにも項目が無い（メッセージ検索自体は残り、そのアクションも初期未割当から割当できる）
- [ ] 新規／全割当解除後は全アクション未割当で、既存カスタムは保持され、任意アクションを割当・解除でき、競合相手が表示され、ミキサー／追加機能の現在割当と固定操作が設定・一覧・ツールチップに表示される
- [ ] VC接続時、左プロフィール欄上の接続パネルにカメラON／画面共有ボタン列が無く、通話バーはミキサー右隣の画面共有1つのみで、カメラ開始／停止はピッカーのカメラタブ内でのみでき、範囲・オーディオ共有もピッカーから選べる
- [ ] クリーンなWindows環境でポータブルZIPが展開・起動でき、設定＞スタジオが開ける
- [ ] ドラッグ枠の範囲取り込み（移動・リサイズ・キャンセル・マルチモニター／混在DPI）・アプリ音声・オーディオ共有（単独/同時）が実機で動作する
- [ ] ゲートのしきい値／アタック／ホールド／リリースが実音声に反映される
- [ ] 内蔵インサート4種がピッカーから追加でき、パラメータ変更・GR/クリップ表示・
  複製/バイパスが実音声に反映され、レイテンシ表示が0のまま
- [ ] 内蔵EQ→外部コンプ→内蔵ゲート→外部リバーブ→内蔵ゲイン（リミッターON）の混在チェーンが
  ドラッグとキーボードで並び替えでき、状態保持・クリックなし・合計レイテンシ再計算
- [ ] 低スペック（§2.8、単体: 検出／上限適用／自動劣化／ロック／警告テスト済み）:
  最低環境／制限プロファイルで起動・通話・ステレオ・最低ティア共有ができ、
  自動劣化＋理由表示＋回復、手動ロック、低スペックプリセット、
  プラグイン警告（自動無効化なし）が実機で動作する。予算は計測方法どおりに
  測ってから主張する（現時点は未実測）

---

## 7. パッチ系列

上流 `3f98a80` に対するコミット列（1関心1コミット）:

| コミット | 内容 |
|---|---|
| `9001e5b` | ポータブル基盤＋3条件 |
| `917836e` | ホスト分離ガード＋スタジオ中核 |
| `0deb1f3` | スタジオIPC＋ポータブル梱包 |
| `adfbd5d` | 設計ドキュメント＋配布CI |
| `5c3a0eb` | 生きた仕様書＋保守手順 |
| `d1c9408` | Phase 7削除（Plutonium/ギフト/ネコ/ヘルプ/内蔵ノイズ抑制） |
| `e987358` | Windows優先: DAW共有プリセット、Discordトークン設定、スタジオウィンドウ |
| `fe2a357` | Discord Bot音声アダプタ |
| `65f9dcb` | CIをWindowsのみに絞りRustセットアップ明示 |
| `be0958f` | VST3チェーン最大16段・部分バイパス（当時の履歴。現行は故障時そのトラック無音、§0.5） |
| `d8f6db6` | 軽量化梱包strip＋安定化ガード |
| `71b3126` | 電源管理（通話外は全非アクティブ） |
| `e1b9de9` | 音声必須条件・48kHzリサンプル・ブラックリスト |
| `e54147f` | 仕様書全面改訂・仮想デバイス方針整合 |
| `48bb174` | Discord依存をメインバンドルから外部化 |
| `6c0e9e0` | 配線（電源管理・相対パス・ブラックリスト）＋ミキサー／VST3 UI |
| `b85ff4e` | スタジオ設定を通常起動で表示（`--fluxer-studio` 不要化） |
| `0dc4a7d` | 通話テスト（機能有効化）パネル＋左右テストトーン |
| `546740d` | 音声・配信／Voice FX／画質の設定項目 |
| `f137b1d` | スタジオウィンドウ生成の堅牢化（ready待ち・preload解決・エラー表示） |
| `1ed0410` | 内蔵音声処理をゲートのみに単純化 |
| `1956740` | コミュニティ探索（Discovery）全面撤廃 |
| `d5af16f`〜`2f99ca1` | 要件書v0.2同期、ネイティブ音声エンジン実装 |
| `590c408`／`b9bddd7` | VST3 IIDをSDKヘッダ照合で修正 |
| `8b395f8`／`878452f` | エンジンPCM→LiveKit Masterトラック橋渡し、ライフサイクル接続・使い捨てスキャン |
| `2d8f844`〜`ebca1a0` | スタジオタブ単一化・下部ミキサー・一ウィンドウ設計・画面／オーディオ共有 |
| `6aded4e` | Pro Tools準拠ミキサーUI・入出力プリアンプ（後に出力削除・入力+12dB化） |
| `873f164` | 閉じる＝終了、公式アップデート・canary／development除去 |
| `883ee26`／`52854e4` | 優先順位訂正、macOS／Linux作成予定・OS別マトリクス |
| `d39b643` | 低スペック品質ティア・マシン検出 |
| `195c84b`／`8cf23f7` | DAW出力を入力選択可能に（3グループ）、WaveShell個別列挙 |
| `e42287f` | 内蔵EQ／コンプ／リミッター／ゲート、直接入力のみ処理、全設定UI統一 |
| `58d25c6`／`cd2151c` | プロファイル保存fsync・ミキサーモニター／メーター、パネル高さ可変・通話参加でエンジン起動 |
| `ae42d7b` | 出力を入力に割当可能（循環時のみ警告・-12dB上限） |
| `a9aef5e`〜`a829810` | Discord Botアクション・能力マトリクス・Discordモード・常時通知・不可視プレゼンス、バグ検閲修正 |

## 8. 変更履歴（履歴。見出し含め廃止・置換済みの旧設計を含む）

- 変更履歴全文の単一記録は `~/workspace/fluxer-portable/CHANGE-HISTORY.md`（2026-12-16 13:20 JST裁定で移管）。要件変更は要件書、設計変更は仕様書を正とし、他方は索引行のみとする。
- 2026-12-16 CI診断回収のartifact化（設計変更、本書が正）: arm64起動証明3回連続失敗（.49〜.51）の三回詰まり裁定により、両workflowは証明ステップ後に `if: always()` でbreadcrumb／diagnostic／stdout／stderr／proof／attempt-manifest（実行コマンド・開始終了時刻・終了コード）をワークスペース配下へ回収し、絶対パス・バイト数・中身をCIログとジョブサマリへ二重出力したうえで `if-no-files-found: error` の診断artifactとしてアップロードする。artifact自体が空・欠落なら停止段階は「回収ステップ」と名指しする。表示はWrite-Host（Get-Content -LiteralPath -Raw -Encoding UTF8）でコンソール直行とし、関数内素Get-Contentの戻り値捕捉（診断不可視・Test-StartupProof合否汚染）を禁止してpwsh fixtureで固定する。証明定義は緩和せず、arm64未証明の間は診断ビルドのみ可。
- 2026-12-16 workflowテスト改行正規化（設計変更、本書が正）: Windows CRLFチェックアウトでstartup-proof-workflow.test.mjsのLF前提regexが不一致となり.52がJS unit tests段で停止したため、workflow読込直後にCRLF→LF正規化し全assertと関数抽出を正規化済み文字列で実行する。regex自体は緩めず、合成CRLF入力の回帰テストで固定する。workflow／テキスト読込テストは改行正規化を規約とする。
- 2026-12-16 rendererConfirmed診断（設計変更、本書が正）: .53診断artifactでarm64停止段階がrendererConfirmed未到達と確定したため、confirmLaunchの棄却理由（untrusted sender document／live main window不在／senderがmain window webContentsでない／sender frame origin不一致）をメインログへ名指しし無言returnを廃止する。証明モード（FLUXER_STARTUP_PROOF_FILE指定時）はレンダラconsoleをメインログへ転送し、レンダラは起動段階（entry／boot-frame-settled／domain-migration-done／storage-start／storage-done／runApp-start／runApp-done／confirm-preload-absent／confirm-call／confirm-resolved／confirm-rejected／bootstrap-error）をconsoleへ記録する。preload不在はrunApp解決後のconfirm-preload-absentで区別する。confirmLaunchはrunApp解決後のままで前倒しせず、証明の意味は変えない。
- 2026-12-16 レンダラentry未実行診断（設計変更、本書が正）: .54診断artifactでarm64はwindowReady到達・レンダラ段階entry未実行（x64は全段階到達）と確定し高・実信号1となったため、証明モード時はメイン側でwebContentsライフサイクル全イベント（did-start-loading／will-navigate／did-start-navigation／did-navigate／dom-ready／did-frame-finish-load／did-finish-load／did-fail-load等）をURL・isMainFrame・isLoading・現在URL付きで記録する。プロトコルはdocument（index）要求の受付と応答status・所要時間、index応答内のbootStatePrewarmed／bootSession各待機の決着を記録し、期限切れ診断にはメインウィンドウのisLoading／isLoadingMainFrame／現在URLを含める。次artifactで候補（ナビ未commit・index応答待ち／チャンク評価停止／GPUハング）を一意化してから根本修正する。証明モードのみのdisable-gpuは行わず、証明定義は緩和しない。
- 2026-12-16 チャンク評価停止診断（設計変更、本書が正）: .55診断artifactでarm64はdid-navigate 200・dom-ready・did-finish-load到達、index boot待機settled、現在URL `/channels/@me` でもレンダラentry未実行と確定したため、証明モード時はプロトコルの全資産要求をpath・destination・status・所要時間で記録し、NOT_FOUNDは証明モード外でも常時警告する。index配信時はCSP nonce付きインラインスクリプトでバンドル前マーカー（inline-pre-bundle）とerror／unhandledrejection／リソース失敗捕捉を刻み、entryチャンクはindex-entry段階とvoid importのcatch段階（indexMain-import-rejected）を記録する。次artifactで資産取得失敗／importグラフ未決着／グラフ例外／V8 codeCacheを一意化してから根本修正する。証明モードのみのcache無効化は行わず、証明定義は緩和しない。
- 2026-12-16 import未決着診断（設計変更、本書が正）: .56診断artifactでarm64はinline-pre-bundle・index-entry到達、全資産23件200、window-error／unhandledrejection／import-rejected無しでもindexMainのentry未到達（importグラフ未決着）と確定し高・実信号1（同一系統escalation、技能はelectron_portable_desktopのRenderer startup and module-loading diagnosis節）となったため、entryチャンクはindexMainの直接import16件をその静的import順に逐次eager importし、各importの開始・完了・棄却を経過ms・所要ms付きで記録して最後にindexMain自体を読み込む。5秒heartbeatがpending中のimport名・経過ms・完了数を記録し、heartbeat継続は非同期待機（トップレベルawait／循環import等）、停止は同期評価ブロックを示す。次artifactで停止モジュールを名指ししてから根本修正する。証明モードのみのcache無効化は行わず、証明定義は緩和しない。
- 2026-12-16 RuntimeConfigEffects同期ブロック二分診断（設計変更、本書が正）: .57診断artifactでarm64はZodJitless／AbortSignalPolyfill／DomainMigrationPreMount完了後、RuntimeConfigEffectsのimport-start（elapsedMs=34）で停止しheartbeatが一度も出なかったため、非同期待機ではなく同期評価ブロックと確定し高・実信号1となった。entryチャンクはRuntimeConfigEffectsの直接依存6件（InstanceSnapshotStore／RuntimeConfig／RuntimeDocumentBranding／RestTransport／NativeUtils／mobx）をその静的import順に `RuntimeConfigEffects/<name>` ステップとして逐次eager importし、開始・完了・棄却を経過ms・所要ms付きで記録してからRuntimeConfigEffects自体を読み込む。heartbeatは継続する。最後のimport-start（import-done無し）が停止依存を1件に名指しし、全6件完了後にRuntimeConfigEffectsで停止すればEffects本体と確定する。次artifactで名指ししてから根本修正し、証明モードのみの無効化・期限延長のみの対処は行わず、証明定義は緩和しない。
- 2026-12-16 RestTransport同期ブロック二分診断（設計変更、本書が正）: .58診断artifactでarm64はInstanceSnapshotStore／RuntimeConfig／RuntimeDocumentBranding完了後、RestTransportのimport-start（elapsedMs=35）で停止しheartbeatが一度も出なかったため、同期評価ブロックの停止依存がRestTransportと確定し高・実信号1となった。entryチャンクはRestTransportの値import依存15件（AccountRestriction／DesktopLocalAppRuntime／AccountScopedWork／EndpointError／URLOriginUtils／AppLogger／NativeUtils／ApiErrorCodes／Headers／HttpConstants／DateConstants／LocalAppRouteContract／RecordGuards／@lingui/core／@lingui/core/macro、type-only importは評価しないため除く）をその静的import順に `RestTransport/<name>` ステップとして逐次eager importし、開始・完了・棄却を経過ms・所要ms付きで記録してからRestTransport自体を読み込む。heartbeatは継続する。最後のimport-start（import-done無し）が停止依存を1件に名指しし、全15件完了後にRestTransportで停止すれば本体と確定する。次artifactで名指ししてから根本修正し、証明モードのみの無効化・期限延長のみの対処は行わず、証明定義は緩和しない。
- 2026-12-16 macro診断段の人工停止と除去（設計変更、本書が正）: .59診断artifactで両archとも `RestTransport/lingui-core-macro` のimport-startで停止しheartbeatが出なかった。macroはコンパイル時変換であり実行時モジュールとして決着しないため、診断段自体の人工物と確定した（高・実信号1はarm64 RestTransport同期停止のまま、中高・証明診断1を追加）。macro段を除去し他14件の順序は不変とし、macro・型のみ・コンパイル時変換を診断段へ入れない機械検査を `StartupImportDiagnostics.test.ts` に追加した。全14件完了後にRestTransport本体で停止すれば本体トップレベルと確定する。証明定義は緩和しない。
- 2026-12-16 RestTransport本体停止の根本分離（設計変更、本書が正）: .60診断artifactでarm64は値import14件全完了後、RestTransport本体のimport-startで停止しheartbeatが出なかったため、停止点が本体トップレベルと確定した（高・実信号1、監査未通過）。本体のトップレベル実行はmsg変換結果・Logger・Set生成・class定義・`http = new RestClient()`・キャンセル登録のみで無限ループ等は無く、実行行かコンパイル／codeCache生成（`v8CacheOptions: 'bypassHeatCheck'`＋プロトコル`codeCache: true`）かは未分離である。本体先頭（body-start）・class定義後（class-defined）・http生成後（http-generated）・末尾（body-end）にマーカーを置き、body-start未出力なら評価未開始（コンパイル／codeCache）、出力後の停止なら最後のマーカーが実行停止点を名指しする。次artifactで分離してから根本修正し（コンパイル／codeCache確定なら製品仕様として構造修正、実行行なら遅延・分割）、証明モードのみの無効化・期限延長のみ・表層マーカー追加の先送りは行わず、証明定義は緩和しない。
- 2026-12-17 eagerコンパイルpreamble除去（設計変更、本書が正）: .61診断artifactでarm64はRestTransport本体先頭マーカー（body-start）未出力のまま停止し、評価未開始＝コンパイル／codeCache生成側と確定した（高・実信号1、監査未通過、x64成功337,950,801 bytes）。併存三要因のうち `v8CacheOptions: 'bypassHeatCheck'`（Window.ts）とプロトコル `codeCache: true`（LocalAppProtocol.ts）はキャッシュ生成を許可・強制するのみで、チャンク内全関数のコンパイルを評価前に強制するのはrspack minimizerのeagerコンパイルpreambleだけであるため、主因をpreambleと名指しし、製品仕様として除去した（証明モードのみ無効化ではない）。遅延コンパイルとcodeCache自体は維持し、初回起動のコンパイル負荷を評価に必要な分へ戻す。再追加禁止を `StartupImportDiagnostics.test.ts` で機械検査する。x64起動影響は次診断ビルドのx64継続で計測し、arm64 proof全項目通過＋x64継続で閉鎖する。証明定義は緩和しない。
- 2026-12-17 bypassHeatCheck一変数分離（設計変更、本書が正）: .62診断artifact（run 49829476980、対象HEAD `ded16aaf`）でarm64はpreamble除去後もRestTransport本体先頭マーカーbody-start未出力のまま停止し、preamble主因説は棄却された（高・実信号1、監査未通過、x64成功337,943,890 bytes）。残り二要因のうち、初回起動でキャッシュ生成を強制する `v8CacheOptions: 'bypassHeatCheck'`（Window.ts）を製品仕様として既定の `'code'` へ戻す一変数変更を行う（証明モードのみ無効化ではない）。body-start到達で主因確定として固定しx64起動影響を計測する。なお停止する場合はプロトコル `codeCache: true` 除去を次の一変数とし、両方外しても停止する場合はチャンク分割・CDPプロファイルへ進み同じ試行を繰り返さない。再追加禁止を `StartupImportDiagnostics.test.ts` で機械検査する。要因名指しは一変数実測を必須とする。証明定義は緩和しない。
- 2026-12-17 codeCache特権一変数分離（設計変更、本書が正）: .63診断artifact（run 49834928039、対象HEAD `cbf0f11c`）でarm64はbypassHeatCheck既定化後もRestTransport本体先頭マーカーbody-start未出力のまま停止し、preamble説に続きbypassHeatCheck説も棄却された（高・実信号1、監査未通過、x64成功337,945,040 bytes）。残る一要因としてプロトコル `codeCache: true` 特権（LocalAppProtocol.ts）を製品仕様として除去する一変数変更を行う（証明モードのみ無効化ではない）。body-start到達で特権が根本として固定しx64起動影響を計測する。なお停止する場合はキャッシュ系三要因全棄却としてチャンク分割／CDPプロファイルでコンパイル対象を名指しし、同じ試行を繰り返さない。再追加禁止を `StartupImportDiagnostics.test.ts` で機械検査する。棄却仮説は新証拠なしに復活させない。証明定義は緩和しない。
- 2026-12-17 CDPスタック取得診断（設計変更、本書が正）: .64診断artifact（run 49840688185、対象HEAD `a80d7c50`）でarm64はcodeCache特権除去後もRestTransport本体先頭マーカーbody-start未出力で停止継続し、キャッシュ系三要因（preamble・bypassHeatCheck・codeCache特権）は全棄却された（高・実信号1、監査未通過、x64成功337,944,946 bytes）。根本はチャンク自体のarm64コンパイル／特定構文／規模のいずれか。証明モード時のみ、rendererConfirmed未到達のまま25秒経過したらwebContents.debuggerでDebugger.enable→Debugger.pauseし、Debugger.pausedのcallFrames（関数名・URL・行・列、上限30）を診断JSONのcdpStackとbreadcrumb（cdp-stack）へ記録して必ずresume・detachする。pausedスタックがコンパイル中関数・チャンク位置を名指しすれば特定構文／規模、5秒以内にpausedが来なければidle-timeoutとして未決着promise側と確定する（反証観測の事前固定）。次artifactで停止対象を1点名指ししてから構造修正（分割固定・構文回避・遅延読込等を製品仕様として）し、同じ試行を繰り返さず、棄却仮説は新証拠なしに復活させない。証明定義は緩和しない。
- 2026-12-17 チャンク二分診断（設計変更、本書が正）: .65診断artifact（run 49846002605、対象HEAD `6be76b1e`）でarm64はCDPがidle-timeout（未決着promise側）だがheartbeat無出力（同期ブロック示唆）と矛盾し根本未確定（高・実信号1、監査未通過、x64成功337,944,641 bytes）。キャッシュ系三要因は全棄却済みで復活させない。RestTransportを初期チャンクからモジュール境界で二分する診断専用分割（rspack cacheGroup `restTransportBisect`、enforce）を入れ、body-start到達なら初期チャンクの規模／構造、未到達ならRestTransport側チャンクへ停止が追随したと名指しする。各段でheartbeat（ticks付き）・CDP・body-startを同時記録して矛盾を解消する。二分ビルドは診断専用で配布せず、分割は構造修正で除去し修正として残さない。証明定義は緩和しない。
- 2026-12-17 RestTransport内部二分診断（設計変更、本書が正）: .66診断artifact（run 49851813251、対象HEAD `919f3cfd`）でarm64は二分後もbody-start未到達、停止は初期チャンク規模ではなくRestTransport側チャンクへ追随と名指し（高・実信号1、監査未通過、x64成功337,947,624 bytes）。RestTransportのトップレベル初期化部（msg変換結果・Logger・定数・Set）を `RestTransportInit.ts` へ分け別チャンク（cacheGroup `restTransportInitBisect`）としinit-start／init-endマーカー、class／helper／http半分は既存bodyマーカーで判定する。init-start未出力なら初期化半分、init-end出力後body-start未出力ならclass／helper／http半分へ追随。各段heartbeat ticks・CDP・body-start同時記録。診断専用分割は配布せず構造修正で除去し修正として残さない。棄却仮説は復活させない。証明定義は緩和しない。
- 2026-12-17 初期化部内部二分診断（設計変更、本書が正）: .67診断artifact（run 49857192081、対象HEAD `b7ade41f`）でarm64はinit-start未出力、停止は40行の初期化半分へ追随と名指し（高・実信号1、監査未通過、規模説はさらに後退）。初期化部を定数／Set側（`RestTransportInit.ts`）とmsg／Logger側（新規 `RestTransportInitMsg.ts`、cacheGroup `restTransportInitMsgBisect`）へ分け各別チャンク・init／init-msgマーカーで判定する。init-start未出力なら定数／Set半分、init-end後init-msg-start未出力ならmsg／Logger半分へ追随。各段heartbeat ticks・CDP・body-start同時記録。診断専用分割は配布せず構造修正で除去し修正として残さない。棄却仮説は復活させない。証明定義は緩和しない。
- 2026-12-17 msg／Logger遅延生成の構造修正（設計変更、本書が正）: .68診断artifact（run 49862639803、対象HEAD `32e51668`）でarm64はinit-end到達・init-msg-start未出力、停止はmsg／Logger半分へ追随と名指し（高・実信号1、x64成功337,946,449 bytes）。通し修正として、msg descriptor（'Too many requests. Try again later.'）とLogger('RestClient')を初期モジュール評価で生成せず初回使用時に遅延生成・キャッシュし、定数／SetはRestTransportへ復帰、診断分割cacheGroup（restTransportBisect／restTransportInitBisect／restTransportInitMsgBisect）・Init/InitMsgモジュール・RestTransport固有診断段/マーカーを除去する。一般起動証明診断（逐次import・heartbeat・CDP等）は維持。i18nメッセージとログ挙動は不変。棄却仮説は復活させない。証明定義は緩和しない。arm64 proof・実機全門は未了。
- 2026-12-17 lingui macro import除去の構造修正（設計変更、本書が正）: .69（run 49889363861、対象HEAD `0f61a7c1`）でx64成功337,939,651 bytes、arm64はRestTransport importが'The macro you imported from "@lingui/core/macro" is being executed outside the context of compilation.'でrejectされ、msg macro importがarm64ビルドで未変換であることが根本として明示された。RestTransportから@lingui/core/macro importを完全除去し、descriptorはplain MessageDescriptor {message: 'Too many requests. Try again later.'}（locale msgidはメッセージ自体、ja訳あり）とする。Logger遅延生成は維持。macro import不在・descriptorメッセージ保持を機械検査する。証明定義は緩和しない。arm64 proof・実機全門は未了。
- 2026-12-17 共有x64レンダラー＋未変換macroガード（設計変更、本書が正）: 監査未通過（対象HEAD `cb1b30bb`、高・実信号1）を受け、根本をarm64ビルド（windows-11-arm）でのlingui SWC macro変換欠落と確定した（macro使用ファイルは984件、単体除去では停止が移るのみ）。レンダラーJSはarch独立のため、portable-release／portable-linux両ワークフローはx64ジョブで共有レンダラーを一度だけビルド（`build.mjs --shared-assets`、artifact名はsourceSha付き）し、各archジョブは同一の証明済み`dist/renderer`を`package:dir --use-shared-renderer`で梱包する。version／sourceShaアンカーと共有レンダラー証明は維持し、梱包前に再証明する。併せて未変換macroスタブ（`being executed outside the context of compilation`／`@lingui/core/macro`）を`.js`で検出する`RendererUntransformedMacroError`ガードを証明三実装（`fluxer_desktop/scripts/build.mjs`／`fluxer_app/scripts/build-desktop.mjs`／`fluxer_desktop/scripts/package-verify.cjs`、共有ヘルパーはbyte同一、source mapは除外）へ追加し、変換欠落したレンダラーを出荷前に名前付きで失敗させる。証明定義は緩和しない。arm64 proof・実機全門は未了。
- 索引: Discord-Fluxer bridge（削除・置換済み）
- 索引: ショートカットキー登録（全OS共通、2026-12-14標準割当全面削除）
- 索引: 最終統合（2026-12-14深夜。履歴。マスターインサート等の旧設計は§0.5により置換済み）
- 索引: 通話音声のマスター出力＋モノラル音声（2026-12-15）
- 索引: MasterIN / Out ルーティング（2026-12-15・同日統一。履歴。任意ルーティング／Masterインサート記述は§0.5により置換済み）
- 索引: プッシュ・トゥ・トークはマスター後（2026-12-15）
- 索引: 音声共有＝指定アウトプットの画面共有（画面なし）（2026-12-15）
- 索引: バス入力のミキサー内変更（2026-12-15。履歴。Bus入力セレクタは§0.5により削除済みで、Bus1入力は固定センドと出力先Bus1の追加入力のみ）
- 索引: ミキサーと重なる設定項目の削除（2026-12-15）
- 索引: レイテンシー・操作遅延・CPU・容量の原因特定（2026-12-15）
- 索引: 安定性優先のレイテンシー・操作・CPU・レイアウト改善（2026-12-15）
- 索引: 声チェーンDry/Wetの全面削除（2026-12-15）
- 索引: 不要設定の削除・固定値化、VCA全面削除、Discord単一トグル（2026-12-15）
- 索引: 設定項目の重複削除・単一の正（2026-12-15）
- 索引: 範囲共有ドラッグ枠（2026-12-15）
- 索引: シーン機能完全削除（2026-12-15）
- 索引: DAW共有専用構造削除（2026-12-15）
- 索引: ミキサー／設定／UI配線監査是正（2026-12-15）
- 索引: 音声／マスター／PTT／共有／ルーティング監査是正（2026-12-15）
- 索引: Discord／プラグイン／プロファイル／移行監査是正（2026-12-15）

## 2026-12-15 Discord/ミキサー/設定修正・形骸削除（実装済み・実機未確認）
- Discord: チャンネルアイコン1.25rem・Fluxerサイドバー/メンバー幅。`DiscordMarkdown`（SafeMarkdown＋markup＋絵文字画像）、Embed/添付/リアクション（message-react能力）/スレッド（kind=thread、親配下）/ロールグループ（hoist/color）/右ペイン選択チャンネル・接続中一覧。通知バッジはguild/category/channel/DM集計。操作カードはDiscord設定「操作」カテゴリへ移設、中央はチャットのみ。ポップオーバーは`createPortal(document.body)`、内蔵z1150+。ボイス送信プライム60ms・滞留160ms上限→80ms、受信話者FIFO 20msペーシング・bus252ジッタ60ms。
- マスター: 内部単一インスタンス（宛先コピー・`sync_master_param_edits`削除、後段分割）、構造変更即時再構築＋読み込み中プレースホルダ（読込中はそのトラック無音、ドライ通過しない）。コンパクトレイテンシー行。既定プロファイルのバス入出力ルートなし（§0.5最小構成）。ゲートRange下限-90dBセンチネル=-∞（正確無音）。内蔵ゲイン`gain`（-∞〜+48dB、現行iLIMIT）。
- 設定: スタジオ上部バナー削除。`PAN_DEPTH_DB=-3`固定（TS/Rust、設定項目削除、固定15件）。音声チェック直前に`MixerStripBank`埋め込み（同一プロファイル）。範囲共有音声は`audioShareOutput`選択＋直接共有、`includeAudio:false`で二重防止。
- PTT: `modifierSide`左右区別、Windows既定右Ctrl、記録済み選択が既定を抑制、クリア/復元可。Discord側トグルは同一`transmitMode`共有。SEは`PushToTalkSound`生成トーン、ローカル出力のみ、単一ボイス＋40msデバウンス、設定`pushToTalkSoundEnabled/Volume`（既定ON/35%）。
- 形骸削除: トレイ（DesktopTray等・設定6項目）削除しアカウント/ドックメニューのみ`DesktopAccountMenu`へ、死にモジュール/IPC/項目/CSS/export、エンジン未読設定・死にプロトコル項目削除（警告0）。クラッシュ特定は`identifyCrashCulprit`（容疑者一意時のみストライク、2回でブラックリスト。そのトラックだけ無音でドライ通過しない、§0.5）。
- 状態: 実装済み（desktop vitest/tsc、Rust 84件、app関連テスト）、Windows実機・実Discord・実プラグイン確認未了。

### Windowsビルド失敗修正（2026-12-15、run 49401573284）

- 失敗箇所: 両arch「Build unpacked app」→
  `pnpm --filter fluxer_app build:desktop` → `pnpm codegen` →
  `tsx scripts/GenerateColorSystem.ts` が
  `BRAND_PRESSED_RATIO` のmissing-export SyntaxErrorで終了。
- 原因: 形骸削除が `ColorSystemPalette.ts` から
  `BRAND_PRESSED_RATIO`（90）と `brandTintMix` を削除したが、
  コード生成スクリプトが `--brand-primary-pressed` と
  `--brand-tint` / `--brand-tint-hover` 生成に両方を使う。
- 修正: 両exportを元の定義で復元し、コード生成専用コメントと
  `ColorSystemPalette.test.ts` 回帰テストを追加。
  他の削除exportに `scripts/` からの参照が無いことも確認済み。
- 状態: 実装済み（単体テスト）、再ビルド・実機確認は未了。

### 項目別レビュー状態（2026-12-15 全体レビュー対応）

**本表は2026-12-15全体レビュー時点の履歴であり、現行設計ではない。**
マスター5枠・多数入力／Bus・μs範囲・Monitorセンド・明示バイパス等の行は
§0.5により廃止・置換済みで、現行として読まない。現行状態は§0.5を正とする。

要件書 §14 と同内容。状態ラベルは実装済み／配線済み／ビルド済み／
発見可能／実機確認済みを分け、以下はいずれも実機確認済みではない。

| 項目 | 状態 | 備考 |
|---|---|---|
| セルフ／ステレオテスト削除 | 実装済み・配線済み | UI・preload・検索・固定設定（計15件）・`StereoCheck`削除。main IPCハンドラも撤去。マイクテスト最終出力モニター維持 |
| 内蔵4種の範囲・既定値単一源 | 実装済み | TS＝`builtin-ranges.json`＝エディタノブ、既定値JSON＝Rust既定を契約テストで固定。ゲート-90＝-∞完全無音・GR-∞表示、ゲインリミッター既定オフ・-1/-3dB・アタック0μs・リリース100000μs、EQスロープ24スナップ |
| TS/Rust自己キャプチャ差分 | 実装済み | render-loopbackは種別ORグループ、Monitor終端はマスター不算入、未設定Outは循環なし、coherent数は全render入力×自source送り数 |
| 正規化の閉レコード化 | 実装済み | 許可リストのみ。`source.mono`削除、`source.enabled`は実使用のため維持、`soloSafe`厳密boolean |
| 上限の整合 | 実装済み | 声16／マスター5／入力8／source・strip・bus各64／route256／blacklist・strikes1024／preset64／状態16MiB文字。警告付きクランプ＋`cap-exceeded`検証警告 |
| Narrow自動 | 実装済み | 実効＝手動ORバンク幅960px以下、保存値不変、死にCSS幅・props削除 |
| スロットID一意性 | 実装済み | 声＋マスター横断で一意化（重複は改名、保持） |
| 設定検索 | 実装済み | 実コントロール項目＋正確なキーワード |
| 文書伝播 | 実装済み | 内蔵4種／Pan Depth-3／バス空／DAW共有・シーン・トレイ無し／モジュール表／マスター例外／Discord受信再生／状態ラベル・受け入れ／削除リスト |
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
| Discord通知バッジ | 実装済み・配線済み | モジュールストアで開閉保持、サーバー/カテゴリ/チャンネル/DM/ボイス位置、対象を開いた時だけ消去。メンション/DM/サーバー追加はmain永続台帳で既読・未読判定（ログイン外・再起動跨ぎ、ログイン時追いつき走査）、VCは非保持で別扱い |
| Discordボイス途切れ | 実装済み | 受信PLC/フェード無音・ドリフトサーボ、送信段階ドリフト、worklet再プライム抑制 |
| Discord偽成功／死にアクション | 実装済み | server mute/deaf/speak理由返却、メソッド欠落・thread失敗は失敗、設定保存失敗ロールバック |
| ブリッジ／音声共有ペア／I/O検出 | 実装済み・配線済み | 再試行・停止失敗保持・出力identityキー、IFペア選択保存、検出エラー時前回保持 |
| Discordキャッシュ上限 | 実装済み | main SWRキャッシュLRU256件（guild/channel/message等のキー合算、ピン留めは上限超過可）、世代掃除、limit正規化。画像／絵文字ディスクキャッシュ上限は未実施（下記） |
| process失敗／spawn失敗 | 実装済み | クールダウン再試行・再構築、spawnはstrikeなし再試行 |
| 維持項目 | 維持 | フリーズ、プリセット（ミキサープリセットは2026-12-15削除決定、§0.5）、エディタ位置、品質手動ロック、演出オフ、WASAPI、マイクテスト |

- 内蔵エフェクトポップアップ可動範囲（2026-12-15）: `clampBuiltinEditorPosition` は右端 `viewport.width-96`、下端 `viewport.height-48` まで許可し、左8px・上はウィンドウバー予約を維持。初期アンカーは全体表示、保存位置の部分画面外は保持。共通 `ChannelStrip`／bodyポータルのため通話・設定内ミキサー・Discordモードで同一。状態: 実装済み（単体テスト）、Windows実機確認未了。

### 実機問題修正（2026-12-15）
- 初期ストリップ Mic→Bus1〜Bus6→Master、汎用バスのみ（voice-bus等特殊処理削除）、＋入力（上限8）／＋Bus。OUT宛先はバス＋Masterのみ、Monitorはキュー。旧宛先はMasterへ正規化・並行畳み込み。
- Master OUTは単一ステレオMicrophoneトラックpublish。masterRoutedで到達判定し未到達時は無送信＋明示表示（明示バイパス旧方式は§0.5で廃止）。標準IOガード、AudioContext running確認。
- 音声共有マーカーにより相手側画面共有プレースホルダ合成。
- Discord受信キャッチアップ最大12フレーム、ジッタ120ms、保持30秒、再プライム60ms。
- Discord履歴forceはIPC経由でmainキャッシュ無効化、エラー表示、中央は既定格納で、行クリック・右クリック・通知・明示履歴取得・常設「操作を開く」で開き、格納中も履歴証明／失敗表示（§0.5）、履歴ボタン、テーマ変数のみ。
- 状態: 実装済み・配線済み、ビルド／実機確認未了。

### Discord遠隔受信の安定化（2026-12-15）
- `@discordjs/voice` receiverはUDP到着順にOpusをpushしRTP seq非公開・並び替え/欠落検出なし、復号失敗で話者ストリーム破棄。同一ホスト安定・遠隔受信ブツブツの原因として、join直後（UDP attach前）に `receiver.onUdpMessage` をRTP並び替え層でラップする（形状不一致・例外時は素通し）。
- `RtpReorderBuffer`（SSRC別）: 順序通りは即時解放、順序外は80ms窓で保持し欠落到着で連続解放、窓超過は欠落宣言（上限25パケットで強制解放）、遅延/重複破棄、16bit wrap対応、窓超ジャンプは再同期。
- 欠落はSSRC→user解決し、次パケット復号直前にopusscript空ペイロードPLC（60ms戻りの先頭20ms、最大5フレーム、500ms超の古い欠落は挿入なし）を挿入。復号エラー時は発話中（最終受信2秒以内）に500msレート制限で即再購読。
- 診断カウンタ `receivedLostPackets/receivedReorderedPackets/receivedLatePackets/receivedPlcFrames` を状態とDiscordモード表示へ追加。状態: 実装済み・配線済み（単体26件・tsc）、実Discord遠隔確認未了。
- B-5 NACK可否と損失天井（2026-12-17、一次資料で確定）: Discord公式Voiceドキュメント（gateway v8）のSelect Protocolはアドレス／ポート／暗号モードのみで、Bot音声にRTCPフィードバック・RTX SSRC・再送は交渉されず、輸送暗号はAEAD rtpsizeでSRTCP鍵付けも定義されない。固定`@discordjs/voice` 0.19.2もUDP送信はkeepalive／IP discovery／暗号化音声のみで、receiverはOpus以外のペイロード型を破棄する。よってGeneric NACKを載せる交渉済み経路は無く、未交渉の平文RTCPを投機的に送ることは禁止する（`receiveNackAvailable=false`、`receiveNackRequestsSent=0`固定、受信RTCP形状パケットPT200〜207は`receiveRtcpPackets`で計数のみ）。宣言欠落フレームは最終であり、回復は次パケットのin-band FEC（現行opusscript 0.1.1は到達不能）のみ、他は隠蔽が天井: 並び替え待ちは適応窓30〜200ms・保持25パケットまで、宣言欠落は最大3フレーム/パケット、隠蔽挿入＋credit＋FEC保留＝宣言欠落と厳密一致、話者キュー上限30フレーム（600ms、古い順破棄を計数）、飢餓タイムラインはPLC減衰3＋無音2フレームで話者破棄。回復不能欠落は`receiveUnrecoverableLostFrames`（宣言欠落−FEC回復）で明示し、回復した音声とは主張しない。
- B-6 話者別サニタイズ／クリップ必須（2026-12-17）: Discord受信ミックスでは全話者フレーム（実音声・PLC・音量0含む、迂回路なし）が合算前に話者別音量ゲイン→非有限サンプル0化→[-1,1]ハードクリップを通る。1話者のNaN／過大フレームが他話者や共有リミッターを汚染・駆動してはならず、PLC元フレームも浄化して保存する。話者別診断`receiveSpeakerDiagnostics`（ゲイン後クリップ前ピークdBFS、underrunフレーム、非有限数、クリップ数）と合計`receiveSanitizedNonFiniteSamples`/`receiveSanitizedClippedSamples`を状態とDiscordモード診断へ露出し、episode単位でリセットする。異常話者隔離は単体テストで証明する。

### レビュー残件・単一Master確定（2026-12-15）
- PCMバスは bus1=Master OUTステレオ（Fluxer単一Masterトラック／Monitor／マイクテスト共通）、bus2=音声共有direct、bus253=Discord（同一Master OUT）、bus252=Discord受信再生のみ。bus254/255と `monitor_cue` は削除。Monitorルートはローカル再生スイッチ（gain/pan保存保持・信号なし）。
- `StudioSendPolicy` が送信モードを決める（旧master／bypass／bypass-required／inactiveと明示バイパス時の標準マイクpublishは§0.5で廃止。現行は門0標準土台、門1以降Master／無送信）。標準入力グラフ（VoiceInputProcessor等）は削除し、権限・デバイス・UI状態のみMasterへ一方向に渡す。
- ミュート／PTTは `apply_master_out_gate_for_send` でマスター後Master OUTへ1回適用。ミュート同期プランナーはstudio所有トラックを除外。`DeferredProfileSave` は失敗中scheduleでバックオフ（上限30秒）を維持。
- Discord: 通知unreadは単一経路で起動時履歴も場所別バッジ化。受信stream error/endはキュー保持＋PLC/フェード＋50ms→5sバックオフ再購読。renderer guild32/history64/generation128、main SWRピン留め、discord.js manager上限＋sweeper、prefetch/受信map上限。画像ディスクキャッシュはアプリ所有なし（残件）。
- エディタ位置は現状維持（剪定なし）。死にアクション／コード削除はscripts/codegen参照確認済みのもののみ。
- 状態: 実装済み・配線済み（単体テスト）、ビルド／実機確認未了。

### 内蔵リミッターのゲイン統合・アタック/リリースμs化（2026-12-15。履歴。μs表記は§0.5により廃止しms統一、iLIMITが現行）
- `BuiltinKind`はeq/compressor/gate/gainの4種。`GainParams{gain_db, limiter_enabled,
  limiter_ceiling_db, limiter_threshold_db, limiter_attack_us, limiter_release_us}`。
  信号順はゲイン（平滑化）→リミッター（サンプルピーク検出、アタック平滑化、
  dB域指数リリース、ステレオリンク）。リミッターオフ時はGR0・透明（クリップ表示のみ）。
- TPモードは削除（`true_peak_estimate`・`limiterTruePeak`・TPトグル無し）。
  アタック0〜100000μs（既定0）／リリース0〜1000000μs（既定100000）。
  `envelope_coeff_us`は0μsで係数1（即時）、1μsでも1サンプル以内に収束。
  アタック0/1μsは上限超過なし、1000μsは初回超過後に収束、リリース0/1μsは
  次フレームでGR0を単体テストで固定。エディタノブは立方根テーパー（`us`）、
  矢印キー1μs刻み、数値入力μs。
- ゲートレンジ-∞（-90センチネル）は閉時ゲイン0で完全無音、GRは-90を報告し
  エディタは-∞と表示（GRスケール90dB）。
- 移行: TS `migratePluginSlot`/`normalizeBuiltinParams`とRust `parse_builtin`が
  旧`builtinKind:"limiter"`と旧`limiterReleaseMs`をμsへ変換し、`limiterTruePeak`を破棄。
  `upwardGainDb`報告経路・Up表示・関連CSS削除。
- 状態: 実装済み（Rust/TS単体・契約テスト）、ビルド／実機確認未了。

### 2026-12-15 音声再設計・門0（§0.5の実装記録）

- 本書のこの日以前の多数トラック／多数Bus（`mixer-input`、`input-1`等）、
  `MASTER_INSERT_CAPACITY=5`、Masterミュート／フェーダー→インサートA–E、
  Mic→Bus1〜Bus6→Master、＋入力（最大8）／＋Bus、
  `StudioSendPolicy` の `master / bypass / bypass-required / inactive`、
  明示バイパス時だけ標準マイクpublish、標準入力グラフ削除、内蔵旧名称・μs記述は
  §0.5により廃止・置換済み。履歴として残る箇所も現行設計として読まない。
- 門0実装済み（記録時点で未ビルド・実機未検証。後に2026.1215.22成功）: `StudioSendPolicy` は
  `VOICE_SEND_GATE=0` と `standard / master / unavailable / inactive` を持ち、
  門0ではMaster準備状態によらず `standard`、門1以降はMaster準備時のみ `master`、
  未準備時は `unavailable`（無送信＋明示表示）とする。門1で固定トラック→Masterへ
  差し替える継ぎ目はこの判定と `StudioBridgeLifecycle`／メディア実行アダプタの
  1系統に限定する。`StudioPcmBridge` のpublish計画は門0でMasterをpublishせず
  指定直接音声共有だけをpublishし、二重送信しない。
- `VoiceTeardown`（`runBoundedTeardown`／`withVoiceTimeout`）により、切断・
  チャンネル移動・ログアウトの画面共有停止は2.5秒で打ち切り、失敗・遅延・
  ハングでも最終状態クリアを1回だけ必ず行う。接続アダプタのdisconnect／移動／
  reset／abort／cleanup／unload／hot-swap各経路は例外時も状態遷移する。
  E2EE準備10秒、LiveKit `room.connect()` 15秒で打ち切り、遅れて成功した
  旧roomは切断する。ボイスサーバー更新処理の失敗は接続中表示に固まらず
  失敗表示＋再試行へ遷移する。接続スロットルで弾かれた明示参加は1回だけ
  待って再試行する。
- 相手音声は標準受信経路を維持し、スタジオ通知失敗で接続・受信状態を止めない。
  旧プロファイルのMaster OUTローカルモニター（バス1）は門0で再生せず、
  Discord受信バス252は維持する。
- 使えない機能は表示しない: 表示範囲は `StudioSendPolicy` の可視性判定
  （ミキサー門1、ルーティング門2、プラグイン門3、Discord送信門4、直接音声共有門0、
  標準入力音量門1、VADしきい値は配線設計まで非表示）で決める。設定セクションは
  サイドバー／検索／深いリンクのいずれからも隠れた節へ入れない。ショートカット
  設定でも未配線アクションを表示せず、保存済み割当は保持する。Discord送信が
  前ビルドで有効だった場合は門4前に不可視送信を止める。表示されるUIの見た目は
  現在のものを維持する。
- マイクテストは門0では `StandardMicTestMonitor` で標準入力（AEC／NS／AGC無効、
  標準ステレオ設定に従う）を選択出力デバイスへ出す。門1以降はMaster OUTを聞く。
- 門1〜門5は未着手（門0記録時点）。旧構造はコード／プロファイルに残るが門0では送信・表示に使わない。

### 2026-12-15 音声再設計・門1（§0.5の実装記録）

- 状態: 門0はWindowsビルド2026.1215.22（x64、337,606,347 bytes）成功・
  実機未検証。門1は実装済み（記録時点で未ビルド。後に2026.1215.23成功）・実機未検証。門2以降は未着手（記録時点）。
  `VOICE_SEND_GATE=1`（レンダラ `StudioSendPolicy` とメイン
  `fluxer_desktop/src/studio/Gate.ts` を同時移動）。
- 信号: 標準入力デバイス設定→固定トラック入口センターモノラル化
  `(L+R)/2` を左右同量→入力プリアンプ→フェーダー／パン／ミュート／ソロ→
  Master OUTステレオ1トラックpublish。標準マイク並行送信なし。
  48kHzステレオ、forceStereo、DTX無効、音楽用高音質、AEC／NS／AGC無効。
- 入力音量は固定ストリップ `preampPercent` が正。設定・音声メニュー・
  ボトムシートは `FixedInputVolume` 経由で同じ状態を操作する。旧
  `VoiceSettings.inputVolume` は移行フラグ付きで一度だけ乗算折り込みし、
  保存成功後に100へ中立化する。
- メインプロセス `RuntimeProfile.projectRuntimeProfile` が門1実行時射影を
  行い、保存プロファイルを変更せず固定トラック・正規Master経路・固定
  モニタースイッチ・直接音声共有だけをエンジンへ渡す。隠れたプラグイン／
  Masterゲイン／追加入力／Bus／ルーティングは音へ効かない。Discord送信・
  プラグインスキャン／エディタ／ブラックリスト操作は門到達前にIPCでも止める。
- Masterは `meterOnly` 描画でメーター／目盛りのみ。全体ミュート／PTTは
  Master OUT直前1回。マイクテスト／モニターはMaster OUTバス1を選択出力で聞く。
- 固定入力取得失敗は `fixedInputError`、標準デバイス未特定は
  `standard-mic-unresolved` として無送信＋明示表示。PCM停止は監視で
  無送信へ落とし、復旧で再有効化する。生マイクバイパスはない。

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
- 文書: 実機受入順序と受入件数（手順書73件が正、要件書§12＋§8.5の49件・仕様書32件は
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
- 訂正（04裁定）: 消費者失格の単独消費者自動復帰は不可。通常UIに「！停止中（無送信）」バッジと短い理由名のみを表示し（自動拒否／破棄等の計数は音声デバッグ欄のみ。2026-12-18 01:40 JST 04裁定Aで旧文「理由・計数を通常UIに表示」を置換。title/aria/Tooltipへの計数残置禁止）、抑止未証明は警告バッジの理由として出し（同裁定B）、ワンクリック明示回復のみが新エピソード＋再選挙＋無音プローブ証明を開始する。証明前実音転送ゼロ、自動解除なし。
- バッジ明示回復のclaimが拒否された場合は、claim結果前に開始済みの仮エピソード（provisional）をそのエピソードに限り条件付きで巻き戻して失格を保持し、通常UIのバッジに拒否理由名（巻戻し時はその旨）を表示して即時再試行可能に戻す（証明待ち表示のまま期限まで固定せず、claimed時は巻き戻さない）。
- 接続詳細集約・レイテンシ表示先（2026-12-18 01:57 JST 04裁定、HEAD `5cc8380f`に対する未コミット・未ビルド）: 裁定1 上流接続詳細ポップアウトのping/bitrate/パケットロス/jitterは音声デバッグ欄「接続詳細（ping/bitrate/ロス/jitter）」節へ集約し、別ポップアウト残置禁止（VoiceDetailsPopout削除、VoiceCallView stats入口・VoiceConnectionStatusInner Popout/ping数値Tooltip・VoiceLobbyShared詳細行除去、通常UIは短い状態・理由名のみ。旧「状態のみ／明示詳細」分類とscan免除規則は置換・削除、母集団312・候補47で状態のみ39・非表示8・漏れ0・未分類0）。裁定2 Discord適応窓/jitter p95・tickLateTotalMsはレイテンシ表示群（設定レイテンシ行、engine.latency不在時も表示）へ配線し表示先なし禁止、レイテンシ値はデバッグ欄へ入れない（例外は裁定1の接続ping/jitterのみ正確なキー名の明示例外、適応窓/jitter p95/tickLateTotalMsはsanitizer除去をテスト固定）。将来方針（2026-12-18 02:00 JSTユーザー指示）: デバッグ情報は安定後、開いていない間は動かさず影響を与えないよう限定する予定であり、適用時期は安定後で、現行の完全性優先（同01:28 JST指示）は今は変えず今回挙動変更しない。証明: 対象53 tests＋scan門1 test合格、desktop tsc合格。実機未検証、実機NG台帳4件未閉・実機全門未了。06再監査残件修正（HEAD `c37ce189`に対する未コミット・未ビルド）: scan門パターンへping/endpoint/connectionIdを追加し負例フィクスチャ（接続詳細行の再導入は未分類で門が落ちる、typingは非候補、connectionId表示は利用者が有効化した上流設定の2面だけファイル限定で状態のみ）を固定、母集団312・候補68で状態のみ45・非表示23・漏れ0・未分類0。鮮度・期限・年齢・再試行判定は単調時計（performance.now）へ移行し（StudioBridgeLifecycle/StudioPcmBridge/StudioPcmContent）、壁時計は表示用時刻（publishedAtMs/lastProofAtMs/shareLastAdvancedAtMs/sender-proof atMs/publish試行時刻）とworklet年齢の旧形式fallbackに限って分類明記、壁時計±ステップ注入でもMaster鮮度判定不変をテスト固定。claim明示回復は拒否・例外の全出口で条件付き巻戻し一所有（claim成立後は巻戻さず、巻戻し再試行1回、通知/記録例外で巻戻しを妨げない）をテスト固定。抑止チップは証明済み＋発効中のみ表示し、legacy absentは抑止未証明として警告バッジ理由へ回す（04裁定B維持）。実機未検証、実機NG台帳4件未閉・実機全門未了。06再監査残件修正（HEAD `77858654`に対する未コミット・未ビルド）: scan門迂回3経路を封止した。迂回1同行免除は、免除規則が自らの一致スパン内のパターントークンだけを被覆し別種トークンを含むスパンは何も被覆しない形へ改め、免除をファイル/行形限定にした（memberCount/showVoiceConnectionId/descriptor文字列/keyテンプレートに相乗りしたデバッグ値は未分類で門が落ちる。showVoiceConnectionIdの一般免除は廃止し、設定タブvalue形と利用者有効化2面の条件/表示行形だけを状態のみとする）。迂回2シンク欠落は、JSXテキスト補間・children/content/subtitle等の表示prop・ラベルコロン補間を表示シンクへ追加した。迂回3大文字・変種形は、PING_MS/CONNECTION_ID/connectionID/ENDPOINT/PACKET_LOSS/JITTER/BITRATE等をパターンへ追加した（typing/TYPINGは非候補）。3迂回それぞれ負例テストで全て未分類化を固定し、新規候補は全件分類して母集団312・候補86で状態のみ54・非表示32・漏れ0・未分類0、証拠文書fluxer_desktop/docs/ACTIVE-SURFACE-AUDIT-2026-12-18.mdの分類・コマンド生出力と一致する。証明: scan門テスト5件合格、scan実走exit0。実機未検証、実機NG台帳4件未閉・実機全門未了。06再監査残件修正（HEAD `7e517ff7`に対する未コミット・未ビルド）: scan門新規迂回a-dを封止した。a実語彙PATTERN外は、デバッグ節・計数型・hop名から洗い出した実語彙語幹receiveWorkletOverflow/declaredLost/plcCount/proofVerdict/captureLive/firstZeroHop/speakingStarts/tileRendered/videoPublished/audioPublished/masterPublished/subscribed/consumerMismatch/claimUnverified/noTarget/seqGap/silenceSubstituted/adaptiveWindow/tickLate/arrivalGap/lossConcealment/keepalive/daveTransitions/notEvaluated/shareable/localEgress/workletTrimmedと大文字形PACKETS/FRAMES/COUNTERS/ATTEMPTS/DROPPED/UNDERRUN/OVERFLOW/FAILURES/REFUSALS/RESYNC/BYTES/PROOF/VERDICT/HOP/WORKLET/PUBLISHED/SUBSCRIBED/KEEPALIVE/TRANSITIONS/FIRST_ZERO/DECLARED_LOST/CAPTURE_LIVE/PLC_COUNT/TICK_LATE/SEQ_GAP/NO_TARGETをパターンへ追加した。b hopCounters描画の非表示分類は、logger/読取行形だけを非表示とし描画は未分類で落ちる形へ改めた（sendProof/receivePlaybackProofの裸描画・到達計数読取描画も同様）。c免除トークン部分文字列一致は、免除スパンが識別子の一部（memberCountDebug等）の場合は何も被覆しない識別子境界一致へ改めた。d SINK/コメント免除残穴は、コメント/import接頭辞は全体がコメント/importの場合のみ免除し接頭辞後の描画は候補とし、text/label/title/value/tooltip/ariaLabel/body/headingのオブジェクトpropを表示シンクへ追加した。a-d各負例テストで全て未分類化を固定し、新規候補は全件分類して母集団312・候補97で状態のみ57・非表示40・漏れ0・未分類0、証拠文書fluxer_desktop/docs/ACTIVE-SURFACE-AUDIT-2026-12-18.mdの分類・コマンド生出力と一致する。証明: scan門テスト9件合格、scan実走exit0。実機未検証、実機NG台帳4件未閉・実機全門未了。
06再監査（HEAD 4ec8a649、中高1・scan門新規迂回a-d）修正（未コミット・未ビルド）: aホップ接尾辞等PATTERN外（masterPublishes/consumerAccepted/bus1Forwarded/汎用Count/rttMs/snake_case）は、語彙の手作業追加を止めて機械収穫を実装した。収穫スクリプトactive-surface-vocabulary-harvest.mjsが収穫元11ファイル（音声デバッグ集約先・デバッグ節builder3・診断format5・計数スナップショット生成側2）から識別子を抽出し診断形738語をactive-surface-vocabulary.generated.mjsへ収穫元ハッシュ付きで固定し、門テストが収穫再実行と固定ファイルの完全一致を要求する（収穫元に新しいデバッグ計数が増えて再生成を忘れると門が落ちる）。加えて汎用計数接尾辞規則（Count/Frames/Packets/Publishes/Accepted/Forwarded/Dropped/Attempts/Overflow/Underrun等と小文字・数字に続くMs・rtt/RTT）とsnake_case計数形規則をパターンへ取り込んだ。b免除前方境界なし（xmemberCount）は免除スパンの前後両識別子境界一致へ改めた。c免除呼出引数相乗り置換形は、免除スパンが被覆できるのは規則内に文字として名指しされたパターントークンだけとし、Discord状態行免除を実引数形だけへ絞った（discordVoiceSendStatusText({currentPingMs})・Array.from({length: currentPingMs})は未分類）。d SINK残穴はdangerouslySetInnerHTML/innerHTML/innerText/textContent/outerText/insertAdjacentHTML/document.write/new Notification/showNotification/汎用JSX属性を表示シンクへ追加した。a-d各負例テストと機械収穫ピンテストで全て未分類化・一致を固定し、新規候補は全件分類して母集団312・候補228で状態のみ146・非表示82・漏れ0・未分類0、証拠文書fluxer_desktop/docs/ACTIVE-SURFACE-AUDIT-2026-12-18.mdの分類・コマンド生出力と機械一致する。証明: scan門テスト14件合格、scan実走exit0。限界: 収穫元に無く汎用接尾辞にも当たらない新規語幹は候補にならず収穫元へ入った時点で捕捉する。実機未検証、実機NG台帳4件未閉・実機全門未了。
06再監査（HEAD a6557b76、中高1・scan門新規迂回a-d）修正（未コミット・未ビルド）＋04裁定2026-12-18 02:29 JSTによるscan門合格条件の有限化: 合格条件は実語彙＋代表迂回負例の固定＋既知限界の明記とし、語彙追加の反復と完全性の主張は禁止する（件数は母集団内候補の分類結果であり漏れ不存在の絶対証明ではない。AST技能は07成長促進側で未了）。a収穫元手選び11ファイルの生産者欠落は、収穫元を機械決定へ改めた（生産者ホームvoice/studio・desktop studio・desktop main Studio/Discord生産者で内容にデバッグスナップショットマーカーを含むもの、音声デバッグ集約先、voice diagnostics/Debug・Diagnosticモジュール。現行31ファイルでStudioIpc/StudioEngine/DiscordBotAdapter/PcmTargetClaimを含みaudioShareMainWanted/targetClaimsを収穫）。抽出形は短縮キー・分割代入・宣言・名前付き宣言・定数メンバー・ブラケットアクセス・JSX prop名・テンプレート補間頭へ拡充し、EXCLUDE裸語は廃止して診断裸語proof/wanted/shareable/total/latency/hop/claimsを収穫する（除外は一般プログラミング語のみ）。b汎用接尾辞不足はTotal/Percent/Depth/Stall/Queue/Latency/Claimsと裸latency/LATENCYを代表追加し、レイテンシ表示群の値は状態のみとして描画漏れと混同しない。c SINK残穴はreturn文字列・テンプレート、createElement、fillText/strokeText、append/appendChild/prepend/replaceChildren、文字列連結を表示シンクへ代表追加した。d免除が描画を非表示分類する形は、inviteEndpoint/Endpoints/shareable/audioShareEnabled・audioShareSuppressedの免除を構築・条件・設定形だけへ限定し、描画は未分類で落ちる。a-d代表負例テストで固定し、新規候補は全件分類して母集団312・候補356で状態のみ225・非表示131（母集団内分類結果）、証拠文書fluxer_desktop/docs/ACTIVE-SURFACE-AUDIT-2026-12-18.mdの分類・コマンド生出力と機械一致する。証明: scan門テスト18件合格、scan実走exit0。既知限界: 行単位ヒューリスティックで複数行描画は母集団外、.tsヘルパの文字列組み立ては母集団外、収穫元外でマーカーもDebug/Diagnosticファイル名も無い新規スナップショット名の生産者は収穫元へ入るまで捕捉しない、AST解析は未導入。実機未検証、実機NG台帳4件未閉・実機全門未了。06再監査（HEAD 4d5f8597、中低1・低1）残件修正（未コミット・未ビルド）: 中低d残件として、suppressionSnapshotAgeMs等の裸トークン免除がトークン自体の描画を非表示に分類していた形（06プローブ実測）を是正した。該当規則と同系統の裸トークン非表示規則（insertSlotDisplayCount、requestAnimationFrame/focusScrollerOverflow、microphoneEnableTimeouts、submenuDepth、styles命名）を条件・代入・読取形限定へ改め、裸トークン描画11形は未分類で門が落ち、実条件・prop・provider形は非表示を維持することを負例テストで固定した。低1は内訳未着のため、同系統の裸トークン非表示規則を全数精査して上記6規則を同じ形で是正した分を本修正に含め、それ以外の低指摘は未着として残す。scan再実行は母集団312・候補356で状態のみ225・非表示131（母集団内分類結果、完全性は主張しない）、証拠文書fluxer_desktop/docs/ACTIVE-SURFACE-AUDIT-2026-12-18.mdの分類・コマンド生出力と機械一致する。証明: scan門テスト19件合格、scan実走exit0。04有限化裁定（実語彙＋代表迂回負例固定＋既知限界明記、語彙追加反復・完全性主張禁止）は維持。実機未検証、実機NG台帳4件未閉・実機全門未了。06再監査（HEAD d84ef161、低1）残件修正（未コミット・未ビルド）: 素の数値return（識別子なしの数値リテラル／計算結果だけのreturn）が候補外であることは既知限界として証拠文書fluxer_desktop/docs/ACTIVE-SURFACE-AUDIT-2026-12-18.mdとscanスクリプト冒頭に明記した。SINK化は母集団の全数値returnを候補化し04有限化裁定（実語彙＋代表迂回負例固定＋既知限界明記、語彙追加反復・完全性主張禁止）に反するため選ばず、識別子を伴う数値描画は従来どおり候補とする。前回の末尾900字一致申告は三文書共通末尾の実測642字へ是正し、今後の同一文・末尾一致の字数申告は実測値で行う。scan再実行は母集団312・候補356で状態のみ225・非表示131（母集団内分類結果、完全性は主張しない）、証拠文書の分類・コマンド生出力と機械一致する。実機未検証、実機NG台帳4件未閉・実機全門未了。06再監査（HEAD 5d383413、低1）残件修正（未コミット・未ビルド）: 前回の限界明記は名指し形とずれ、return currentPingMs形は候補外のまま「識別子を伴う数値描画は候補」と誤って示していたため、条件(b)を採り、戻り式全体が計数/証明識別子・メンバーアクセスの形を表示シンク化した（return currentPingMs/proofVerdict/x.currentPingMs/x?.hopCounters/(currentPingMs)/条件付きreturnの負例6形は未分類で門が落ちる。素の数値リテラルreturnは従来どおり既知限界として候補外、条件式中のパターン語・比較・呼出形はこのシンクではない）。新規候補1件（return queued.promise、エンジンアダプタが呼出元へ約束を返す形）は非表示に分類し、scan再実行は母集団312・候補357で状態のみ225・非表示132（母集団内分類結果、完全性は主張しない）、証拠文書fluxer_desktop/docs/ACTIVE-SURFACE-AUDIT-2026-12-18.mdの分類・コマンド生出力と機械一致する。証明: scan門テスト20件合格、scan実走exit0。04有限化裁定（実語彙＋代表迂回負例固定＋既知限界明記、語彙追加反復・完全性主張禁止）は維持。実機未検証、実機NG台帳4件未閉・実機全門未了。Windows 2026.1216.89（run 50118141046）ビルド失敗の診断・修正（未コミット・再ビルド禁止）: 両archともStep 9「JS unit tests (fluxer_desktop)」のみ失敗し、desktop 867件中3件失敗（app側1023件合格、パッケージング・起動証明未到達）。原因は2系統で、(1)CRLF同型（.87と同型）として、scan門がWindows CRLFチェックアウトで分類・収穫ピンの両方を崩していた。scanは行末\rで末尾アンカー規則（counters: {）が反転して未分類1件となり、収穫ピンは源泉ハッシュと生成ファイル等値比較が改行コードで不一致となった。分類・収穫・ピン比較を改行コード不変へ改め、CRLF負例（分類反転形・識別子return形・CRLF源泉収穫の同一ピン）を門テストへ固定した。同型掃討としてdesktopのscripts/srcで改行正規化なしに読む箇所を全数確認し、残りは生成JSON/ログのparse等で改行無感のものだけであることを確認した。(2)配線assert陳腐化として、PcmConsumerLease配線テストがpcmConsumerDebugSnapshot()の旧呼出形を期待していたが、実装はDiscord状態を1回読みで共用する形（pcmConsumerDebugSnapshot(discord)）へ変わっており、テストが追随していなかったため期待値を現行形へ是正した（製品挙動の変更なし）。監査見落としは、Linux実走合格をWindows改行環境の証明と混同したこと（.83/.85/.87と同型）と、引数追加時に配線assertの追随確認を対象テスト実走で閉じなかったこと。証明: scan門21件・PcmConsumerLease41件・desktop全54ファイル868件合格、scan実走は母集団312・候補357で状態のみ225・非表示132（母集団内分類結果、完全性は主張しない）。有限クリア条件は、再監査通過後の診断候補1回でWindows両arch Step 9通過とパッケージング・起動証明到達。実機未検証、実機NG台帳4件未閉・実機全門未了。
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
