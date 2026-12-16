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
| Windows x64/arm64 | 進行中（門0〜5実装） | 2026.1216.40成功（HEAD `7bc707de`）・対象HEAD `4708304a` に対する未コミット修正は未ビルド | 実機再確認待ち | 未了（門合格ではない） |
| macOS | 作成予定（共通コア＋薄いプラットフォーム層、ScreenCaptureKit/CoreAudio、TCC権限） | 未着手 | 未着手 | 未了（署名・公証も未手配） |
| Linux x64 | 実装済み・配線済み（最小構成のままPipeWire/Pulseキャプチャ、monitor、pw-record・自ツリー除外、VST3 .so＋X11、Wayland/X11共有） | エンジンテスト132件（Xvfb下・VM合成）合格、Linux最新ビルド2026.1216.40成功（332,986,507 bytes、HEAD `09e6eea1`、CIスモーク証明通過、実機未確認。旧427,106,599 bytesは履歴） | 未着手 | 未了（実デスクトップ音声・実プラグイン未検証） |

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
  電源猶予10秒・音声320kbpsは固定値で設定項目ではなく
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
成果物で対応SHA不明、その後の監査残件修正はHEAD `de9bc3be` に含まれ未ビルド・実機未検証、実機全門未了。画像／絵文字キャッシュは単独クリア実装済み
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
- 重複統合（2026-12-14）: 開始操作はピッカー一本化（設定の第二ピッカー削除、設定は範囲のみ（旧共有先/トラック名は置換済み））、アプリ音声は標準`shareAppAudio`が正（スタジオ旧ミラーの拒否権廃止）、通常画質は標準ビデオ設定・映像上限は品質ティア（幅/高さ/fps/映像kbps/メーターfpsの正）、音声kbpsは固定320、レイテンシ/DAWペアはエンジン実効の全体値・無音は固定-70dB/3秒（未配線の入力毎エディタ・共有先削除）、Bus1音量はミキサーBus1ストリップ（ルーティング節削除）、内蔵編集はミキサー（到達不能な設定側編集器削除）、テスト統合（通話テスト・セルフテストは削除済み、マイクテストはMaster OUTモニター）、冗長保存ボタン削除（自動保存）、共有インプット登録＋未登録節統合でレジストリ＝本文順（ルーティング節は廃止）。同一状態の文脈別入口（ミュート/PTT/デバイス/画質/ミキサー開閉/オーディオ共有/PTTキー記録はキーバインドのみ）が意図的として残す。未解決: マイクID同期、プロファイル全体保存競合、Discordゲイン二重フィールド、型複写。実機未検証。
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

以下は履歴であり現行設計ではない。§0.5と矛盾する記述は廃止・置換済みである。

- 2026-12-14: 整合性監査（docs/Discord/全体）。Linuxマトリクスの
  ブランチ差（`portable-linux`実装・本ブランチ未統合）を明記し要件書と
  対応付け。ミキサー信号契約の旧センド未配線記述をグラフ実経路へ置換、
  publish上限を`maxTracks`既定8／1..16へ統一。死んだ表示切替トグル削除、
  未配線設定（サンプルレート選択・Dry/Wet・画面共有アプリ音声
  ソース）のUI明記、全体バイパスのエンジン配線、Discord手順の
  トークン単独化（ID手入力任意・設定パネル併存の明記）、通知OFFで
  配信も停止。実機・実Discord確認は未了。

- 2026-12-14: 整合性監査・バグ検閲第二巡（Area C）。Discord公式Change Log
  照合で、2026-02-23以降ピン留めに専用権限 `PIN_MESSAGES`（`1<<51`）が
  必要なのに能力マトリクス・当時の招待プリセット・事前チェックが旧
  `ManageMessages` 前提だった問題を修正（`discord.js` 下限 `^14.22.0`、
  回帰テスト追加）。ボイス受信が `selfDeaf: true` で無音化していた問題、
  ログイン失敗時の半開Gatewayセッション漏れ、チャンネル編集の部分適用、
  `@everyone` ロール操作、招待 `maxAge` 非整数、エラーコード誤判定を修正。
  2026-11-16チャンネル難読化とDAVE必須化（2026-03-01）を§2.4へ明記。
  陳腐化文書（`STUDIO_PORTABLE.md` Phase 0状態、`MAINTENANCE.md` の
  Velopack／gate-only等）と状態ラベル見出し、モジュール表のパスを現行化。
  実機・実Discord確認は未了。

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

- 2026-12-14: 例外として出力→入力割当を明示許可。循環時のみ経路警告＋実効ゲイン-12dB上限（TS/Rust同一）＋ワンクリックミュート、割当保持・自動無効化なし。実機確認未了。

- 2026-12-14: 全設定項目のUI統一（カテゴリ色分けはテーマ変数アクセント＋カテゴリ名・アイコン・選択太字/バー併用、ライト/ダーク、フォーカス表示、検索ハイライトのテーマ追従、セクション見出しアクセント。共有レイアウト層で全タブへ適用、ミキサー画面UIは不変更。実機目視は未了）。

- 2026-12-13: 初版。要件書v0.1＋追加条件（ポータブル3条件、Windows優先、署名なし、
  VST3 10段以上、軽量・安定・低CPU、音声必須条件8項目＋サンプルレート方針）を統合し全面改訂。
  仮想ケーブル推奨の旧記述を必須条件1に合わせて修正。
- 2026-12-14: Linux実装を一度停止しWindows側を完成まで進める。スタジオ設定の
  `--fluxer-studio` 不要化、ミキサー／VST3チェーンUI、各種設定項目、
  通話テスト（機能有効化）パネルを追加。
- 2026-12-14: 内蔵音声処理をゲートのみに単純化（ゲイン／HPF／EQ／コンプ／リミッター削除）。
- 2026-12-14: コミュニティを探す（探索／Discovery）機能を全面撤廃。
- 2026-12-14: ネイティブ音声エンジン実装（Rust別プロセス、WASAPI／VST3／ゲート／
  ミキサー／無音警告／電源管理／Discord PCM配線、Mix publish計画）。
  Windows実機受け入れは未了。
- 2026-12-14: 一ウィンドウ設計で統一（§2.7）。画面共有へ範囲取り込み＋アプリ音声統合、
  オーディオ共有を別枠追加、ミキサーフェーダー下部表示、機能別設定集約＋アンカーナビ。
  スキル `studio_one_window_ui` 自作・適用。
- 2026-12-14: 運用ルール追加。追加要件は全て反映し、要件書
  （`~/workspace/fluxer-portable/REQUIREMENTS.md` v0.2）と本仕様書を精査して並行編集する。
- 2026-12-14: ミキサーUIをPro Tools Mixウィンドウに機能的準拠（§2.7、共通
  チャンネルストリップを下部パネルとスタジオタブで共有）。入出力両方に内蔵プリアンプを追加した（当時0%〜200%。2026-12-15に出力側削除・入力側0%〜398%最大+12.0dBへ改訂）。
- 2026-12-14: 閉じるボタンで終了を標準化しタスクトレイ常駐を廃止。公式アップデート
  機能周りをすべて除去（§2.1・§2.5）。更新は手動ZIP置換、`data/` 保持。
- 2026-12-14: canary／developmentチャンネルを除去しstable単一化（§2.5）。
  モジュール更新のネットワーク経路自体も削除しローカル起動のみとした。
- 2026-12-14: DAW出力を入力として選べない問題を修正（§2.3）。エンジン
  `list-audio` 列挙＋IPC `list-share-inputs`＋3グループ選択UI＋複数入力同時
  取り込み合算＋無音警告表示。実DAW確認は未了。
- 2026-12-14: 低スペック動作を追加（§2.8、要件書 §8.5）。最低／推奨環境と
  最低ティア予算＋計測方法を数値定義し、品質ティア4段・劣化ラダー・
  自動劣化＋手動ロック・低スペックプリセット・設定項目を仕様化。
  中核モジュール `QualityTier.ts`＋検出／設定UI配線済み、予算は未実測。
- 2026-12-14: Waves WaveShell対応。スキャン全class列挙＋IPC展開＋検索UI、
  classId指定ロード（不在時は失敗）、ブラックリストclass＋モジュール単位化。
  実Wavesライセンス／実機確認は未了。
- 2026-12-14: ミキサーモニターモード＋ソース別メーター＋ルート反映。スタジオUI／
  ミキサー表示中は通話外でもキャプチャとレベル計測を行い（送信はしない）、入力・
  ルーティング変更を即時エンジン再構成。エンジンはソース別レベルと状態
  （信号あり／無音／未ルーティング／未選択）を報告し、ルート有効・ゲインを
  音声経路へ反映。実機確認は未了。
- 2026-12-14: ミキサーパネル高さ可変（上端ドラッグ／上下キー・Shift・Home/End、
  80〜1600px（下限は旧320pxの1/4）、画面高85%かつ上部96px確保が上限でハンドル常時到達可能、縮小・復元時クランプ、ダブルクリックで既定へ、`settings.mixerPanelHeightPx` 保存、高さ不足時は省略せずバンク縦スクロール、下限80pxでもヘッダー到達可能・通話バー非侵食）。
  ボイスチャンネル接続でエンジン停止のままだった不具合修正: 接続フック
  （markConnected/markReconnected/disconnectFromVoiceChannel等）から
  `source:'voice'` でinCallを報告し、`ActivityAggregator` が報告元毎に
  フラグ所有を分離（モニターモードのUI表示と手動テストを壊さない）。
  エンジン状態にdesiredRunning/stopReason/activeSourcesを追加しUI表示、
  アクティビティ遷移をログ。実機確認は未了。

ミキサー信号契約（audio_mixer_engineering、2026-12-14）:
- 信号順序（直接入力）: 入力→入力プリアンプ→インサートチェーン→Mute→
  フェーダー→Pan→Sends（ポストフェーダー固定、2026-12-15にPre/Post切替削除。
  全てミキサーを通る前提で、センド・メーターともミュート／フェーダー／
  パン／ソロ後。旧`preFader`／`mixerMeterMode`／`mixerWindowConfigs`は移行時に削除し不適用、
  FMPは維持、入力モニターもポストフェーダー経由）→出力割当。
  他経路は入力プリアンプ/フェーダー/パン/ルーティングのみで処理を持たない。
- パン法則: モノラル／センド／旧バランスはバランス法則、ステレオは
  デュアルパン行列（各chに同一法則、Pan Depth-3dB固定、旧バランスは後段保持）。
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
  評価する（§4「ミキサーグラフ実経路」: ポストフェーダー固定センド・センドパン・
  バス→バス・バス→宛先・マスター・Solo Safe）。旧「声／DAW／Live経路のみ
  モデル化」はコンプリート精査で置換済み。Master OUT PCMは単一信号で、Fluxer／Discord／マイクテストは同一信号を受ける。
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
  - **2026-12-15追加改善**: `BLOCK_FRAMES` 480→240、ティック5ms
    （絶対期限、遅れは診断記録して再同期、追いつきバーストなし）、
    キャプチャ谷240・トリム480フレーム（2パケット規則維持）、
    ワークレット3面（送信／ローカルモニター／マイクテスト）目標
    960・上限1920・容量3840フレーム、Discord滞留上限約25ms、
    ポーリング2ms。予算基礎値55ms→35ms。levelsに実測
    `tickLateMs`／`captureRingMs` を追加し設定に表示。PCMフレーム
    バッファは再利用。実機未検証。
- モニターモード: スタジオUI/ミキサー表示中は通話外でもキャプチャと
  メーターを動かし送信はしない。無音は理由（無音/ASIO盲点、未ルーティング、
  未選択、ミュート、エンジン停止理由）を表示する。

- 2026-12-14 コンプリート精査: 範囲クロップ実適用、オーディオ共有実publish、maxTracks/trackFallback、センド実経路（グラフ評価）、低スペック実適用、VST3スキャンキャッシュ／プリロード／バス交渉／エディタスレッド、クロックドリフト、フィードバック全段上限、自己キャプチャ循環検出、hotswap E2EE、Discord PIN_MESSAGES権限追随を実装。実機・実Discord・実VST3・予算実測は未検証。
- 2026-12-14追記: 設定＞スタジオ＞画面共有欄に取り込み式共有（画面/ウィンドウ/アプリ/カメラ/範囲、サムネイル選択・プレビュー・開始/停止・ピッカー）とオーディオ共有（画面共有システム／publish基盤を再利用する別枠・独立開始、通話ミキサーAudioボタンでも操作）を同一欄に表示。アプリ音声トグルは開始経路に配線（OFFで映像のみ）。実画面共有publish状態をactivity（source screen）へ報告。

- 2026-12-14: ミキサーは分割表示（`--studio-mixer-split-height`でAppLayout縮小、被せない）。割合はドラッグ／キー、保存、ダブルクリック既定45%、上限で通話バー到達。UXライティング適用（設定説明1行、警告=問題→対処、エラー=事象→次操作）。

内蔵4種エディタは外部VST3エディタと挙動を統一した独立ポップアップ窓（`BuiltinEditorPopups.ts` 状態機械＋`ChannelStrip.tsx`）で、スロットID単位に複数同時表示、背景幕なし、再クリック／Enterで前面化（閉じない）、ヘッダードラッグ移動（右・下は最小可視96×48pxを残して画面外へ寄せ可、通話・設定内ミキサー・Discordモード共通の `clampBuiltinEditorPosition`）・位置は `pluginEditorPositions` へ保存し、×／Esc／メニューで閉じ、並び替え追随・削除／外部置換で自動閉鎖、メニュー／ピッカーは窓より前面（z 1200、窓は1100+正規化z）。共通枠で可視化を最大化し、EQハンドル（ドラッグ周波数/ゲイン、Qは数値/スライダー）、Comp伝達曲線とGR、Gain天井線とGR表示、Gateしきい値・ヒステリシス帯・開閉ランプを持つ。周波数/時間は対数、ゲインは微細テーパー、数値入力・Alt/ダブルクリック既定値対応（ホイール調整なし）。認証状態は列挙・実体化結果・ベンダーポップアップ・環境ヒント（Waves Central/iLok License Manager検出）のみで示し、Wavesはプラグイン個別、iLokはUSB/マシン/Cloud案内。未認証も一覧・選択可、失敗は永続キャッシュせず再試行、故障スロットはそのトラックだけ無音＋!バッジ警告（ドライ通過しない、§0.5）。ベンダーパスワード/コードは収集しない。ライセンス等はポータブル範囲外と設定に一度明記。
画面ガタつき対策（2026-12-15）: ミキサー内の全フォーカス（メニュー／検索／数値／改名／警告／内蔵窓）は `focus({preventScroll:true})` とし、入れ子スクローラー（バンク／インサート領域／設定）の自動スクロール跳びを防ぐ。バンク・インサート領域・ピッカー・メニュー・ポップアップ・パネルヘッダーは `scrollbar-gutter: stable`。パネルヘッダーは折り返し禁止＋横スクロール、保存状態は固定幅・等幅数字、Audioトグルは最小幅固定で動的ラベル変化による再折り返しを防ぐ。トラック色パレットは絶対配置の浮動表示。状態: 実装済み（BuiltinEditorPopups単体4件・bun構文・diff確認）、Windows実機の操作感確認未了。
マスターレイテンシー表示（2026-12-15、§0.5で分散配置へ更新）: `MasterLatency.ts` が整形し、Master上部は見出しとI/O検出だけ、内訳はMasterの空きインサート欄へ1項目1行で分散表示する。`StudioMixerPanel.tsx` がエンジン `latency.path`／`slots` と levels の `captureRingMs`／`tickLateMs` を渡し、ストリップバンクがスロット名へ解決してホバー／aria内訳（キャプチャ・ブロック・プラグイン・補正・再生、ティック遅れ、プラグイン別申告）を作る。等幅数字・固定幅・折り返しなしで値変化によるガタつきを防ぐ。ヘッダー／状態行の重複表示は削除。状態: 実装済み（MasterLatency単体テスト・構文確認）、Windows実機表示確認未了。
マスターI/O検出集約（2026-12-15）: Master上部の見出し欄に `MasterIoDetect.ts` 整形の「I/O検出」ボタン＋状態を置く。押下でストリップバンクの `loadShareInputs`（`listShareInputs`: capture／render／processes）を再実行し、固定／追加入力ストリップのI/O選択へ同時反映する（Bus1はIN欄にBus1表示、MasterにI/Oは無い）。各ストリップの再検出ボタンは削除し、未検出注記もマスター上部を案内する。状態は件数 `INn OUTn APPn`（コンパクトは `n/n/n`）／検出中／未検出／エラー（!＋前回件数保持、詳細はtitle／aria）で、ボタン幅・行高固定のため状態変化でレイアウトは動かない。設定DAW複数選択リスト取得用検出は廃止し、追加入力1本のI/O選択へ一本化する（要件書と一致）。状態: 実装済み（MasterIoDetect単体テスト3件・bun構文確認）、Windows実機表示・検出確認未了。


### Discord-Fluxer bridge（削除・置換済み）

- **削除（2026-12-14）**: チャンネル対応付けによる双方向テキスト／
  ボイス中継は機能ごと削除。Discordモード設定画面のブリッジ節、
  `DiscordFluxerBridge`（中継判定・ループ防止・メッセージ対応・
  自動提案・テンプレート解析）とそのテスト、型の
  `discord.bridgeMappings` を除去した。IPCに中継用経路は無かった
  （対応付けはプロファイル保存のみ）ため、IPC表面の変更はない。
- 旧プロファイルの `discord.bridgeMappings` は
  `migrateStudioProfile` で無視・除去し、次回保存で消える。
  旧localStorage対応付けの移行も行わない。
- 維持: Discordモード、公式Bot操作、ミキサーMix→Discordボイス
  送信（Botボイス、DAVE）とPCMブリッジ。状態: 実装済み、
  Windows実機未確認。

### ショートカットキー登録（全OS共通、2026-12-14標準割当全面削除）
- アクションカタログ（`InputKeybind.ts`）は割当可能アクションと表示名だけを持ち、通常アクションのコンボは全て空。新規プロファイルと「全割当を解除」後は未割当から一から組む。既存カスタム割当は保持し、旧builtin-disableマーカーだけを読み込み・同期・アカウント側で除去する。ブラウザ予約キー、CtrlAlt既定、キーボードレイアウト既定、グローバル移行、builtin無効化状態/APIは持たない。
- 全ての非情報アクション（既存アクション、ミキサー表示/非表示、スタジオ設定、Discordモード、Discord設定、ミキサーUndo／Redoを含む）を設定＞ショートカットで割当・追加・個別解除できる。ミキサー／Discord系4アクションは `allowGlobal` で、デスクトップ側 `GlobalShortcutActions` にも登録してグローバル割当・ポータル表示できる。
- ミキサー内の固定キー／ジェスチャ（B/I/Delete/Enter/Alt+矢印、F2、Alt+左右、Esc、Altクリック既定値、Solo Safe、メーター消去、ドラッグ操作等）は `informationalOnly`＋`shortcutDisplayText` の情報行として設定とショートカット一覧に表示し、対応ツールチップにも明記する。割当対象にはしない。
- 競合検出（`KeybindResolution.ts`）はカスタム同士と固定コンテキストキーに対して行い、key/code正規化、CtrlOrMetaとCtrl/Meta、マウス／ゲームパッドを含む。単体テスト `KeybindResolution.test.ts` 3件パス。
- 変更は即時反映、ポータブルデータへ永続化。ミキサー／Discordボタンのツールチップは現在割当に追従し未割当時はキー表示なし。一覧は割当済みと固定操作だけ表示。Electronメニューの明示acceleratorと旧 `CommandOrControl+Shift+S` グローバル登録は削除。OS標準編集／ウィンドウroleの暗黙キーはOS操作として残る。
- クイックスイッチャーのキー割当は登録しない。他のアクションは未割当のまま割当可能として維持。状態: 実装済み（構文・単体テスト確認）、実機キー確認未了。

- 修正（2026-12-14）: ブラックリストはスロット名指しの確認済みクラッシュ（plugin-crashed）のみ。読み込み／スキャン／ライセンス失敗と、 culprit を名指しできないエンジン異常終了では永続ブラックリスト化しない（理由表示・そのトラックだけ無音・再試行可。ドライ通過しない、§0.5）。既存の誤判定エントリは、エディタを開く／前面へ、またはピッカーで挿入・置換する明示操作でそのプラグイン分だけ解除して再試行し、解除した旨を表示する。設定の全解除も維持。ミキサーのスクロール（ホイール）による数値調整は全廃（フェーダー／パン／プリアンプ／内蔵パラメータ／EQ Q）し、ホイールはミキサー／インサート領域のスクロール専用。調整はドラッグ／キーボード／数値入力のみ。 修正（2026-12-14）: ミキサー上でホイールスクロールが無効化される問題。原因はストリップバンクの `overscroll-behavior: contain` で、設定内埋め込み（バンク高さ=内容高で自らは縦スクロールしない）ではホイールが設定側スクローラーへ連鎖せず飲み込まれていた。バンクは縦連鎖（auto）・横のみcontainとし、実際に縦スクローラーであるパネル内バンク（bankFill）だけcontainで背後の通話画面へ漏らさない。インサート領域・プラグイン一覧・ポップオーバー・警告ポップオーバーも端で連鎖。ホイール数値調整の全廃は維持（ホイールはスクロール専用）。状態: 実装済み（CSS確認）、実機確認未了。
- 修正（2026-12-14）: Waves表示再監査＋深層ホスティング絶対ルール適用（環境変数フォルダ、setHostContext先行、実IHostApplication/IMessage/IAttributeList/IPlugInterfaceSupport、IConnectionPoint接続、IPlugFrame/キー/リサイズ、performEdit→IParameterChanges、メインのみバス有効化、ポップアップ無期限待ち、反復クラッシュのみブラックリスト、認証状態機械）。実Waves実機未検証。

- 統合設定（2026-12-14、同日訂正で逆方向）: スタジオタブ内に標準音声/ビデオ節（デバイス・マイクテスト・カメラ・画面共有品質・通話動作）＋スタジオ節を単一表示（`StudioSettingsTab`がホスト、`VoiceVideoSections`を内包）。デスクトップで別「音声・ビデオ」タブは出さず、入口・検索・ディープリンク・セクション登録の正は `studio` のみ（旧 `voice_video` は入口エイリアスとしては削除し、保存済みナビ／旧ディープリンクの移行解決でのみ `studio` へ着地させる）。非デスクトップは従来の音声・ビデオタブ。マイクテストはMaster OUTそのものを選択出力デバイスで聞く（§0.5。モニター専用バス255・折り込み・標準マイクグラフへのフォールバックは削除済み。故障時は無送信＋明示表示）。UIはテーマ変数のみ（ミキサー面除く）。 ミキサー以外の追加UI（`StudioTab.module.css`／`DiscordMode.module.css`／設定レイアウト追加分）はFluxerデザインシステムへ統一: `--spacing-*`・`--radius-*`・`--shadow-*`・`--font-sans`／`--font-mono`・テーマ色変数のみで固定色なし、ボタンはButton部品（高さ2.25rem・0.8125rem・secondary面／brand primary）、入力・選択はFormInput部品（最小高2.75rem・0.875rem・focus境界色）の寸法と状態遷移に一致。Discordモードは骨格のみDiscord寄せで、レールは `--layout-guild-list-width`、ヘッダーは `--layout-header-height`、サイドバーは `--layout-sidebar-width` 上限15rem。reduced-motionで遷移停止、forced-colorsで境界・フォーカスをシステム色へ。ミキサー面はPro Tools準拠のまま対象外。実機の明暗・狭幅表示は未検証。 細かなUI統一（2026-12-14）: `DiscordMode.module.css`／`StudioTab.module.css` を標準部品寸法へ一致（Button secondary hover式・active選択面・disabled 0.5、FormInputラベル／placeholder、FocusRing `--focus-primary`、行hover／選択 `--surface-interactive-*`、MentionBadge小、ContextMenu／MenuItem寸法と危険・無効色、設定サイドバー項目寸法、チャンネル名1rem/500・カテゴリ0.875rem/600・小見出し0.9375rem/600・説明0.875rem/1.35、余白 `--spacing-*`、角丸lg/md、scanCard境界0.0625rem）。追加スクロール面（Discord本文／レール／サイドバー／メンバー／設定／履歴、ルーティングマトリクス）はテーマスクロールバー式（`scrollbar-color`＋webkit thumb/track 1rem・0.25rem透明境界・角丸lg、overscroll contain）。ミキサー面はPro Tools準拠のまま対象外。title属性ツールチップ（Discord 16件・スタジオ15件）の標準Tooltip置換は未了。CSS括弧対応・`git diff --check`確認、実機表示・tsc・CI未検証。
- 音声処理カスタムのみ（2026-12-14）: `VoiceProcessingMode='custom'`単一。Focused voice／Direct inputの選択UI（設定ラジオ・通話ステータスのモーダル/ボタン・音声メニュー・モバイルボトムシート）、`VoiceSettings.voiceProcessingMode(ByDeviceLabel)`状態とコマンド、focused voice用ノイズゲートbackend一式（`noise_suppression/`、入力グラフのsuppression slot、backend診断・同期）、direct input時PTT無効化、speech/music contentHint、外部プロセッサ切替案内を削除。入力グラフは入力→カスタム音声検出ゲート→音量→ソフトクリップのみ。キャプチャ制約はechoCancellation/noiseSuppression/autoGainControl常時false（呼び出し側要求も無視）。移行: 旧`voiceProcessingMode(ByDeviceLabel)`は`voiceProcessingLegacyBackupV1`へ verbatim 保存してから削除し可逆、カスタム設定（VAD・ステレオ・PTT）は不変。診断は`processingMode:'custom'`固定。実機確認未了。
- 左下プロフィール欄横PTT切替（2026-12-14）: `UserArea` の旧ミュートボタンを `HandTapIcon` のプッシュ・トゥ・トーク切替へ置換（通話バーは対象外）。クリックで `Keybind.setTransmitMode('voice_push_to_talk'|'voice_activity')`＋`VoiceRuntime.engine?.handlePushToTalkModeChange()` を即時実行（KeybindManagerのモード反応でも同期）。オンは `aria-pressed`＋`--control-button-active-*`＋塗りアイコン、ツールチップはホールドキー／未割当案内／必須理由を表示し、未割当でも設定画面は開かず切替のみ（案内はツールチップのみ、2026-12-14指定で自動表示廃止）。PTT必須（`isPushToTalkRequired`）時はオン固定で無効化。右クリック音声設定メニューは維持し、不要になった `UserAreaState`（ミュート状態選択）は削除。ミュートは通話バー・参加者メニュー・ロビー・`voice_toggle_mute` ショートカットに残す。実機確認未了。
- Discord mode speed: SwrCache (guilds 30s, channels/members 15s, overview 60s, history 10s), stale instant + background refresh, in-flight dedupe, per-guild/channel renderer cache, lazy full overview (events/webhooks/invites parallel on open), rate-limited prefetch on login/notification. Before: 3-6 REST per guild open; after: 0 within TTL. Real Discord timing unverified.
- Discordチャンネル表示・順序・高速化（2026-12-14実機報告、順序は2026-12-15訂正）: アダプタはカテゴリ（type4）含む全チャンネルを`parentId/position`付きで返す。画面はFluxerの`organizeChannels`準拠でルート→カテゴリ（カテゴリはposition順、折りたたみ保存、折りたたみ中も選択・参加中・未読は表示）とし、`DiscordChannelGroups`がルート・カテゴリ内ともテキスト→ボイス順、各種類内はDiscord position順に並べる（旧「カテゴリ内はposition通りテキスト/ボイス混在」は置換）。未読は通知からチャンネル別に太字・ドット・件数バッジ（カテゴリ集計あり）、選択で消去。表示名のみ。読み込みはチャンネル単独先行（メンバー/概要は遅延背景）、Gatewayキャッシュ優先でRESTは空の時のみ、channels TTL60s、レンダラ30s鮮度でIPC省略、レールhover/focusプリフェッチ、全サーバーのチャンネルのみ250ms間隔プリフェッチ、DM一覧20件上限＋展開、行`content-visibility`。REST計測は`restCalls`（キャッシュ済みサーバー切替はチャンネルREST 0）。実機未検証。
- Discordボイス接続（2026-12-14実機報告「接続できない」）: 参加はReady（ボイスGateway＋DAVE完了）到達で初めて成功。事前にチャンネル種別・見る/接続権限（上書き込み）・満員・依存ライブラリ（`generateDependencyReport`）を検査し理由を平易に表示（発言権限なしは参加可・送信不可を明示）。`error/stateChange`購読、切断時は5秒の再接続待ち後に破棄して再参加可能に、半開接続を再利用しない。状態`voiceStatus/voiceError`を画面表示、接続中は参加ボタン無効、送信はReady時のみ。実機未検証。
- Discord連携ライブラリ同梱（2026-12-14実機報告「含まれていない」）: 原因は`files`ホワイトリストにdiscord系`node_modules`が無く、ロックにも未登録だったこと。`discord.js/@discordjs/voice/@snazzah/davey/prism-media/opusscript/@noble/ciphers`と依存閉包を`discordRuntimeFilePatterns`で同梱（asar、`.node`はunpacked）、`opusscript`（純JS Opus）と`@noble/ciphers`（転送暗号）を依存追加、ロック更新。afterPackで必須6パッケージの同梱を検証し欠けたらビルド失敗。ポータブル相対のみ。実ビルド・実機未検証。
- Discordメンバー同期（2026-12-14）: GuildMembers特権インテントはPortal有効時のみ使えるため、まず付きでログインし`disallowed intents`なら無しで再試行（ログイン失敗にしない）。有効時はメンバー追加/削除/更新イベントでキャッシュ無効化、無効時はREST `GET /guilds/{id}/members` 1000件ページング（最大5ページ）＋キャッシュのボイス状態重ね合わせ（従来の`members.fetch(limit:100)`はインテント無しでは部分キャッシュだった）。チャンネル/サーバー/ボイス状態イベントでも無効化し、画面は30秒毎に背景更新。プレゼンスはGuildPresences未要求のため取得できた場合のみ表示し、同期方式（同期中/REST同期）をメンバー見出しに明示。実機未検証。

- Waves診断: scan_pluginはsetHostContext後にcountClasses/getClassInfo（元index保持）で列挙のみ行いdiagnostics（shellPath/dllPath/countClasses/audioModuleCount/categories/hostContext/failedStage）を返す。StudioIpcはcache/force-rescan/timeout/blacklistMatchingを付加し設定UIに表示。zero classesを未認証と断定しない。スキャンキャッシュv2で旧形式破棄、シェル単体キャッシュ不使用。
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

- クイックスイッチャー削除（2026-12-14指定）: §2.5のとおりUI・
  ショートカット・状態・翻訳まで削除し、他のアクションは初期未割当の割当可能アクションとして、メッセージ検索・他アカウント受信トレイとともに維持。実機確認未了。
- 追加設定UIの元ルール整合・導線整理（2026-12-14）: `StudioSections.ts`にスタジオ内トップセクション9件（studio-discord／audio-share／screen-share／mixer／vst3／low-spec／quality／tracks／test）を本文順で登録（audience primary、デスクトップのみ表示、キーワード・1行説明付き）。旧汎用`studio`節と外側ラッパー、コンテンツ内アンカーナビ、独自details＋色分けは廃止し、`StudioTab`のSectionは元の`SettingsSection isAdvanced`（入れ子はcompact `Accordion`）へ置換。`useScrollSpy.scrollToSection`が`fluxer:settings-open-section`を発しAccordionが開くため、サイドバー小項目・検索・ディープリンク着地で閉じた見出しに止まらない。テスト節は末尾へ移動し登録順＝本文順。統合方向の旧バナー文言（音声・ビデオへ統合）を訂正。タブラベルはmsgディスクリプタ化、`formatUserSettingsPath`はデスクトップで旧voice_video保存値をstudioへ移行解決する（入口としては存在しない）。非デスクトップでは標準音声／ビデオ節が従来タブでレジストリ解決する。Discordモード設定検索は一致カテゴリへ追随＋空表示、見出し寸法・ナビ幅・余白をFluxer変数へ一致。実機確認未了。
- ミキサーGRメーター削除（2026-12-14）: `ChannelStrip`のストリップ
  メーター横GRバー・読み取り行GRラベル・専用CSSを削除。`builtinGr`は
  内蔵プラグインエディタ（BuiltinHero）のGR表示用に維持。実機確認未了。
- 外部プラグイン無効化不具合（2026-12-14、Dry/Wet部分は2026-12-15削除で置換）: `chain_key` に `voiceFx.bypassed`／`voiceFx.dryWet` を含め全体バイパス切替で必ず再構築。`EngineConfig.chain_dry_wet` を追加し音声ループでチェーン前後のDry/Wetブレンドを実適用（従来は保存のみ）。`ensure_editor_chain_slot` のplaceholderとエディタ用preload attach時の bypass を設定値へ同期（従来placeholderは bypassed 固定）。当時のbus1折り込み方式は§0.5により置換済みで、現行マイクテストはMaster OUTそのものを聞く（別経路・折り込み・標準マイク並行送信は無い）。levelsイベントに `chainSlots`（slotId/loaded/bypassed/failed/processed/inDb/outDb）を追加し、StudioEngineで型付きパース、設定＞スタジオにスロット毎の状態と入出力dBを表示。Rustテスト59件パス、Windowsターゲット型検査・TS構文確認済み、実機確認未了。
- マイクテスト返し無音（2026-12-14）: 当時のバス255方式は§0.5により置換済みで、現行マイクテスト／モニターは別経路・専用バスを持たずMaster OUTそのもの（bus1、公開トラックと同一信号）を選択出力デバイスで聞く。配線不可・故障時は成功を装わず、生マイクへフォールバックせず無送信＋明示表示とする。実機確認未了。
- 内蔵プラグインUI EQIII／DynIII準拠化（2026-12-14）:
  `ChannelStrip` の `BuiltinParamEditor`／`BuiltinHero` を動的
  グラフ＋回転ツマミ（`ParamKnob`、role=slider）へ置換し横
  スライダー（旧ParamRange）を削除。EQはグリッド・塗り曲線・
  セクション色分け番号ハンドル（ドラッグ／矢印キー、選択連動
  タブでFreq/Gain/Q/Trimツマミ）、ダイナミクスは伝達曲線・
  ユニティ対角・ニー／ヒステリシス（3dB）／Upward帯・天井線・
  しきい値／シーリングハンドル・GRバー（builtinGr連動、
  ストリップGR削除は維持）。ツマミは上下ドラッグ160px全域・
  矢印1%／Page10%・Home/End・Alt/ダブルクリック既定値・数値
  入力、対数（周波数・時間・Q・レシオ）／log0（Hold）／中央
  微細（ゲイン系）テーパー、ステップ吸着。ホイール調整と
  修飾キー微調整は廃止のまま。ポップオーバー幅24.5remへ拡大
  （ウィンドウバー予約・画面内クランプ維持）。DSP・保存形式
  不変、描画オリジナル。実機確認未了。
- 内蔵エフェクト動的表示の連続化（2026-12-14）: `BuiltinHero`は
  表示パラメータとライブ値をref保持し、rAFで指数補間
  （パラメータτ30ms・周波数は対数空間、GR／入出力は
  アタックτ18ms／リリースτ90〜110ms）してpath d・帯・天井線・
  ハンドルcx/cy・動作点と軌跡・GR／IN／OUTバーのscaleXを
  直接DOM更新する（React再描画なし、旧GRバーのwidth
  transitionは廃止）。エンジンlevelsの`builtinGr`は報告間の
  保持ピーク（grDb最小・upwardGainDb最大・clip OR・
  inDb/outDb最大）と`gateOpen`（ゲートのみ、他はnull）を
  含み、StudioEngineが型付きで通す。バイパス時は動作点が
  ユニティ対角上（in=out）・GR 0。350ms無報告で床へ減衰し、
  非表示（visibilitychange）・画面外（IntersectionObserver）・
  静止＋陳腐化でループ停止、復帰で再開。
  prefers-reduced-motionは補間なし即時表示。音声経路不変。
  Rustテスト61件・Windowsターゲット型検査・TS構文確認済み、
  実機確認未了。
- 設定画面外部リンク削除（2026-12-14）: `DesktopSettingsView`／
  `MobileSettingsView` の What's new／Submit feedback／Donate
  項目を削除し、`Routes.patchNotes`／`feedback`／`donate` と
  対応する共通ラベル定義も削除。規約・プライバシー・
  サインアウトは維持。実機確認未了。
- 全体高速・効率化（2026-12-14）: `ProfileStore`にmtime+size指紋の
  読込キャッシュ（共有オブジェクトは不変扱い、外部編集で再読込）、
  同一内容保存の書込み省略、既知正常ファイルの.bak rename
  ローテーション（クラッシュ時は.bakへフォールバック）、mkdir結果
  キャッシュ。`StudioIpc`: ブリッジ状態の同一内容再送抑止、
  machineInfoのGPU探査キャッシュ（空きRAMのみ更新）、スキャン
  キャッシュ保存の500ms集約+並行統合、カタログのブラックリスト
  1回読み+Set判定、Discord状態のプロファイル/秘密読込各1回、
  listShareInputsのin-flight集約+2秒キャッシュ、起動時のスタジオ
  設定自動オープンを廃止（二重起動はフォーカスのみ）。
  ローカル計測: 読込200回20→1ms、保存50回26→18ms。実機未検証。
- ミキサーメーターFPS（2026-12-14）: 旧経路はエンジン30fps上限でも
  レンダラ250msポーリングで実質約4fps。現行はエンジンがティア別
  （高60／バランス30／低20／最低10、auto未解決20）で`levels`を送り、
  10msティック上の小数期限（`levels_deadline`）で平均レート維持＋
  送信間ピーク保持（`accumulate_peak`、クリップOR、非表示時は保持
  破棄）。main（`StudioIpc`）は表示中・非最小化ウィンドウへ
  `fluxer-studio:levels`をプッシュし、preload `onLevels`経由で
  ストリップバンクが購読、`publishMixerLevels`がReact外ストアへ
  配信する。各`StripMeter`はrAF集約（中間フレーム破棄）＋
  transformのみ描画、即時アタック／24dB/sフォール、350ms無更新で
  床へ減衰、静止時はrAF停止、ピーク／クリップは生値でラッチし
  再描画はクリップ切替・ピーク0.5dB以上変化時のみ。内蔵GR
  （`BuiltinHero`）も同ストア購読。250msポーリングは状態・警告用に
  残し、メーターは使わない。実機滑らかさ・CPU未検証。
- 不可視時の動的表示停止（2026-12-14）: `ActivityState.metersVisible`
  （表示専用、面毎に集約）を `studioUiVisible`（モニター用
  キャプチャ／チェーン起動）から分離。レンダラは
  `DynamicDisplayVisibility`（document hidden＋IntersectionObserver＋
  祖先のCSS可視性）でミキサー／設定面の実可視性を報告し、不可視中は
  エンジンがソース／バス／声・Live／チェーン診断のピーク計算・
  保持・`levels`送信を行わず（内蔵保持GR／クリップは破棄）、mainは
  IPCプッシュせず、ストリップメーター／`BuiltinHero`はフレーム受付・
  新規ピーク／クリップラッチ・rAFを止め（既存ピーク／クリップ保持、
  3秒保持時計は停止）、ミキサー250ms／設定1s・5sポーリング、
  Discord発話・状態3s／メンバー30sポーリング、マイクテストレベル
  rAFも止める。復帰時は即時再開・再取得。キャプチャ、内蔵／外部
  プラグイン処理、ミキシング、PCM送信、Discord送受信・通知、
  モニター音声は不可視でも継続する。旧ペイロード（`metersVisible`
  無し）は `studioUiVisible` へフォールバック。実機未検証。

### 最終統合（2026-12-14深夜。履歴。マスターインサート等の旧設計は§0.5により置換済み）

要件書「最終統合」節の実装対応。状態: 実装済み（下記テスト）、
Windows実機・実プラグイン・実Discord未検証。

- 削除: `fluxer_app/src/features/app/state/Updater.ts`、
  `UpdaterIcon.tsx`、`fluxer_desktop/src/preload/StudioPreload.ts`、
  `QuickSwitcherConstants.ts`、`fluxer_desktop/src/studio/DiscordBridge.ts`
  （型 `DiscordBridgeConfig`→`DiscordBotConfig`）、OperatorPass
  showcase画像。死に参照grepでは移行コード（`bridgeMappings` 破棄、
  `masterPan`（削除）、`discordGainDb`/`voiceFxDryWet`
  一度勝ち、`busAssignment` 対象解決、保存済み `voice_video` の
  `studio` 移行解決）のみ残存。
- 保存: `ProfileStore`（revision main所有・単調増加・同一内容
  省略・`applyProfilePatch` 部分更新・破損配列正規化・
  ストライク2回未満ブラックリスト破棄・重複フィールド削除・
  フリーズslotId化・VCA全面削除（オフセット焼き込み）・trackName分離）、`StudioIpc`
  （古い全体保存の競合拒否、ブラックリスト／ストライクmain所有で
  レンダラ値を無視、スキャン世代 `scanGeneration`/
  `forceScanGeneration`）。レンダラ側は `ProfilePatch.ts` で
  基準revisionとの差分だけ送る。
- ルーティング／信号: `Types.ts`（`mainOutput`、`MASTER_INSERT_CAPACITY=5`、
  `uiState`、`discord.autoLoginEnabled`）、
  `Mixer.ts`（main判定はmainOutputフラグ）、
  `ChannelStrip.tsx`（I/O OUT=mainOutputルート、モニター=
  `local-monitor` 非mainルート）、エンジン `config.rs`/`graph.rs`
  （master_slots最大5、フェーダー→インサート→出力、
  旧masterPan・旧出力プリアンプ不読、
  グラフ計画はrevision＋入力キーでキャッシュしrevision 0は
  キャッシュしない、自プロセスツリー除外 `own_process_id`）。
- PCMバス: 1=Master OUTステレオ（Fluxer／Monitor／
  マイクテスト共通。専用バス254/255は§0.5により削除）、
  2=音声共有direct、253=Discord宛て（同一Master OUT）、
  252=Discord受信再生のみ。`StudioEngine.ts`/`StudioIpc.ts`/
  `StudioLocalMonitor.ts`/`StudioPcmBridge.ts`（単一声送信
  `voiceSend: separate|single-bus|none`、ミュート/PTTは可聴送信へ）。
- マイク／ティア: `MicDeviceSync.ts`（標準ID↔WASAPI ID同期・
  曖昧バッジ）、`LowSpecCaps.ts`（main単一コントローラのcapsを
  上限として消費、保存値不変、共有/カメラ/ビットレート/キャプチャ枠）。
- Discord: `DiscordCapabilities.ts`（能力マトリクス・基本最小権限固定の招待権限・
  PinMessages・階層ガード）、`DiscordCache.ts`（SWR・in-flight集約・
  無効化）、`DiscordBotAdapter.ts`（権限不足は型付き失敗で返す）、
  自動ログイン／通知の独立スイッチと旧導出。
- カメラ: 入口は `ScreenSharePickerModal`（Devices）のみ。
  `CameraPreviewModal` は開始ボタンを既定非表示。
- エンジン運用: `StudioEngine.ts` エディタ保持
  （`EDITOR_HOLD_MIN_MS=120000`＋表示中無期限、終了中要求は
  再起動後再生、再アクティブ化で再スポーン）、PCMウォッチドッグ
  （`PCM_WATCHDOG_MS=5000`、宛先ライブ中のみ）。
- UI状態: `StudioUiState.ts`（`settings.uiState` が正、
  localStorageは起動キャッシュ／移行元、部分更新で書込み集約）。
- 梱包: `scripts/package-verify.cjs`（beforePack/afterPack/ZIP検証、
  失敗で梱包失敗）＋`package-verify.test.ts`。
- ロケール: `lingui extract --clean` 再実行済み（8443メッセージ）。
- 検証（2026-12-15）: cargo test 66件パス、fluxer_desktop
  vitest 184件パス（12ファイル）、fluxer_desktop `tsc --noEmit`
  クリーン、fluxer_app bun test（LowSpecCaps/StudioPcmBridge/
  DynamicDisplayVisibility）10件パス。fluxer_app `tsc --noEmit` は
  86件残存するが、ミキサー／スタジオ設定／Discord等の今回変更
  ファイルはクリーンで、残りはコード生成未実行（I18n 44件等）と
  既存の未使用変数・未生成モジュール等（今回の並行作業由来では
  ないことをdiffで確認）。統合修正としてDAW Share表示名期待値
  （プリセットは既存名 `DAW Share` を保持しデバイスラベルだけ
  更新）とブラックリスト移行期待値（ストライク無し項目は破棄）を
  仕様へ合わせ、ChannelStrip未宣言props・送り先ピッカーの
  グローバル `event` 参照バグ・ProfileStore型・Discord権限失敗型・
  `onOpenStudioSettings` 型宣言を修正した。

### 通話音声のマスター出力＋モノラル音声（2026-12-15）

- 信号経路（共有除く）: §0.5最小構成（固定／追加入力／
  Bus1→Master OUT。Masterはメーターのみでインサート・
  操作可能フェーダー無し）。Master OUT単一信号を
  Fluxer／Discord／マイクテストが同一に受ける
  （宛先別複製・分割処理は無い）。
- マイクテスト: Master OUT bus1そのもの（単一マスター後信号、
  Discord送信と同信号）。levelsに
  `masterLeftDb`／`masterRightDb` を追加しマスターストリップ
  メーターはタップ実測（旧エンジン時はLiveへフォールバック）。
- マスターインサート可視化（§0.5により廃止・置換済み。Masterプラグイン機構なし、保存値は表示・配線しない。当時の記録）: マスターストリップへ
  `masterInserts`（5枠へ空きウェル補完）と共通インサート
  ハンドラを配線し「MASTER INS A-E」ラベルを表示（従来は
  `inserts={[]}` で未描画）。設定／通話／Discord共通部品。
- モノラル音声: `settings.voiceInputChannel`
  （`left`既定／`right`／`stereo`、移行で不正値は`left`）を
  エンジンが読み、キャプチャ直後・プリアンプ／チェーン／パン前に
  選択チャンネルをL/R複製（`duplicate_mono_voice_channel`）。
  設定UIは音声出力節に選択欄＋1行説明。
- 共有所有権分離: スタジオブリッジ所有トラック登録を
  `StudioBridgeTracks.ts` へ分離。共有音声取得・上限・再公開
  選択・ミュート同期・スナップショット・差し替えはスタジオ
  トラックを除外し、共有停止はスタジオ公開中は実共有トラック
  のみ手動解除する（LiveKitのソース単位解除でマスターを
  落とさない）。共有音声自体はドライのまま（例外）。
- 検証: cargo test 67件パス（モノ複製・マスター前宛先の
  回帰テスト含む）、Windowsターゲット `cargo check` パス。
  実機確認未了。
- 出力プリアンプ削除＋入力プリアンプ上限+12dB（2026-12-15）:
  ストリップ／バス／マスターの出力プリアンプをUI・エンジン・
  信号経路から全面削除（旧出力プリアンプ値は移行時に削除し不適用、
  プリセット旧値も同様）。入力プリアンプは0%〜398%リニア
  （398%=+12.0dB、既定100%ユニティ、既存%値はゲイン不変で保持、
  ツマミは平方根テーパーでユニティ中央、数値入力・矢印・
  Altクリック/Homeで100%）。信号順序は入力→入力プリアンプ→
  インサート→Mute→フェーダー→Sends（ポストフェーダー固定）→出力、
  マスターはミュート／フェーダー→インサートA-E→出力。
  フィードバック循環上限の計算も入力プリアンプ（最大+12dB）＋
  フェーダーのみで、旧出力値は算入しない。状態: 実装済み、
  実機確認未了。
- 操作遅延改善＋Fluxer慣習統一（2026-12-15）: 保存はリセット型
  デバウンス（パネル120ms／設定900msでドラッグ中・離散操作まで
  エンジン未反映）から最大待ちスロットル（パネル80ms／設定150ms、
  離散・Undo即時）へ。ドラッグは `useDragChange` でrAF集約
  （フェーダー／パン／プリアンプ／ノブ／EQ・ダイナミクスグラフ／
  パネル高さ、矩形キャッシュ、同一値破棄、離した瞬間確定）。
  ポーリング（パネル250ms／設定1s／Discord3s）は表示変化時のみ
  反映し全画面再描画しない。プラグイン候補・循環警告は内容キー
  メモ化、名前解決Map化、プロファイル複製は `structuredClone`
  （約492KBでJSON往復2.07ms→0.10ms合成実測）、Discord送信
  ゲイン保存は400msデバウンス、メンバー／メッセージ行は
  `content-visibility`。main側: Discordチャンネル／メンバー解決は
  キャッシュ優先（送信・履歴・アクション各−1 REST）、メンバー
  ロスター（SWR30s）とボイス／プレゼンス重ね合わせを分離し
  ボイス変化で最大5ページ直列RESTを踏まない、概要は
  `SwrCache.expire()` ソフト無効化（即表示＋背景更新、自分の操作は
  hard無効化）、権限評価はチャンネル毎1回（5000人×500ch合成
  15.5ms→0.48ms）。エンジンconfigureは1回stringify・同一
  スナップショット再送なし、重複activity早期リターン、自動
  ログイン判定は関連変更時のみ、broadcast重複削除、二重
  マイグレーション回避、エンジンバイナリ探索2秒キャッシュ、
  PCM／メーター送信先ウィンドウキャッシュ。保存fsyncは耐久性
  要件で維持。Fluxer慣習: Mix送信トグルの確認ダイアログ削除、
  メニューEscでフォーカス復帰、DM選択でテキスト／ボイス選択解除、
  単行フォームEnter送信（IME除く）、設定検索Escは検索消去優先、
  カテゴリ右クリックメニュー、設定数値入力は確定時コミット。
  検証: desktop tsc通過・vitest192件、app関連16件、変更ファイル
  新規tscエラーなし。実機体感・実Discord実測未了。残り:
  Discordモード／ミキサーのコンポーネント分割、確認モーダル統一、
  ミキサー内titleツールチップ標準化。

### MasterIN / Out ルーティング（2026-12-15・同日統一。履歴。任意ルーティング／Masterインサート記述は§0.5により置換済み）

- 内部ID `master-in`（`MASTER_IN_ID`）。出力候補からFluxer／
  Discord個別の出口を除去し、I/O OUT・センド宛先はバスと
  `MixerDestinations.ts` の **Master／Monitor（Master OUT再生スイッチ）** のみ（旧 `fluxer-voice` 等は移行正規化のみ）。マスター
  ストリップINはMasterIN固定で非表示（同高空白）、OUT欄は
  「Fluxer+Discord」表示＋説明title。共有音声のみ例外で、
  非共有音声は全てMasterINへ集約し直行バイパスは無い。
- `masterDestination` はルーティングラベル
  （`local-monitor` キューのみ、旧宛先は移行正規化）。
  Master単一トラックだが、どのストリップがMasterへ
  入るかはルーティングで変更可能（種別既定なし）。欠落／
  不正は未設定として送らず「Out·未設定」表示。旧Discord宛て
  （直接／`masterDestination: discord-bot`）はLiveへ正規化し、
  既存Liveルートと重なる変換分は二重送り防止で落とす。
  移行は `ProfileStore` で常時正規化し、オーディオ共有先
  選択と旧宛先・トラック名項目は削除。設定UIの共有先・
  公開トラック名・個別publishも削除し、出力節はMaster OUT
  説明のみ。
- エンジン: グラフは前マスター成分（`master`）とキュー専用成分
  のみを返し、Monitor専用成分・直行合算は無い。単一マスター段
  （ミュート／フェーダー→インサートA-E、1スロット=1インスタンス）
  を1回だけ適用し、**Master OUT** をFluxer（bus1ステレオ単一
  Masterトラック）、Discord（bus253）、マイクテスト（bus1）、
  マスターメーターへ出す。MonitorはMaster OUTそのもののローカル再生（専用バスなし）。Discord専用ルート／遅延線／
  フォールバック警告、声／Mix別トラック／共有先の設定
  フィールドは削除。ブリッジは
  Masterを常時publishし、ソース割当・旧設定・共有先で抑止／改名しない（名前はMaster固定）。検証・
  フィードバック上限・キャプチャ要否・ソロ／ミュート到達
  判定は正規化ラベルを実効宛先とし、Discord到達は
  Master到達と同義。MasterINは送り元不可。
- 検証: MixerDestinations 5件・ブリッジ4件・移行テスト・
  Rustグラフ／キャプチャテスト。Windows実機確認未了。
- 内部統一・計測値（個数指標、CPU実測ではない）:
  `GraphOutput` は `master`（前マスター成分）のみを返し、呼び出し側が
  `apply_master_stage` 1回→PTT→bus1ステレオ／bus253／
  bus1へ出し、MonitorはMaster OUTそのもののローカル再生。マスターチェーンは
  `master_chain: Vec<ChainSlot>` のみで、宛先別チェーン・
  `sync_master_param_edits`・宛先別プリロードキーは削除。
  プリロードキーは `master:<slotId>` で外部スロット1件=
  インスタンス1。最大インスタンス15→5、プリロード
  3件／スロット→1件、マスター処理2回／ブロック
  （Monitor時3回）→1回、同期0。削減66.7%／66.7%／
  50%（Monitor時66.7%）。ソロはMasterを単一送信
  マスターとして判定。検証: cargo test 85件パス
  （単一インスタンス・同期なし・キュー排他・ソロ・PTT）。
  Windows実機・受信側でMasterが1回だけ聞こえることは未確認。

### プッシュ・トゥ・トークはマスター後（2026-12-15）

- Activityは `voiceSendMuted`（PTT除く自己／サーバー／
  スピーカーミュート／権限／プッシュ・トゥ・ミュート／
  マイク無効化）と `pushToTalkGated`（PTTモードかつキー
  未押下）を分離して集約する。どちらもvoice面所有。
  通話退出は前者だけ消し、後者は現在状態として保持する。
  レンダラはPTT押下／解放・モード切替で即時報告し
  （ミュート／スピーカーミュート中・Fluxer通話なしでも）、
  Discord送信開始時にも現在値を再報告する。
- エンジン: `voice_send_muted` はグラフで声入力をマスター前
  ゲート。`push_to_talk_gated` は単一Master OUTへ
  マスター段適用後、`apply_push_to_talk_gate` で1回適用
  （5ms線形ランプ、初回ブロックは即時。ランプ位置は
  整数フレーム数で保持し、閉端は完全無音・開端は
  正確にユニティ）。適用条件は送信中
  （inCall／liveSharing／discordSending）のみ。結果は
  bus1、Discord bus253、マイクテストbus1、
  マスターメーターへ同一に反映。マイクテスト単独は
  ゲートせず、直接共有bus2／画面
  直接音声は通らないため止まらない。Discordは
  ゲート後Master OUT＋直接共有音声。
- 検証: Activity所有権テスト、Rustゲートテスト
  （閉開始で漏れなし・開閉ランプ・単一バッファ）。
  Windows実機確認未了。

### 音声共有＝指定アウトプットの画面共有（画面なし）（2026-12-15）

- 入口は画面共有である: `ScreenSharePickerModal` スタジオタブ
  「音声共有（画面なし）」で指定アウトプットを選んで開始／停止
  する（開始／停止成功でピッカーを閉じ、共有中は指定名と
  「音声共有を停止」を表示、共有中の指定変更はその場で切替、
  保存失敗はピッカー内に理由表示して閉じない）。ミキサー上部の
  Audioトグル＋セレクタも同一状態の入口。両面とも共通部品
  `AudioShareControl.tsx`（候補列挙は表示中のみ・セレクタ）と
  `audioShareIsActive` を使い、編集するのは
  `settings.audioShareEnabled`＋`settings.audioShareOutput`
  （`ShareInputSelection`）だけ。候補は出力デバイス／アプリ
  出力／IFループバック入力ペアのみ。`saveProfilePatch` は
  音声共有フィールドを含む保存確定を
  `AUDIO_SHARE_PROFILE_EVENT` で通知し、表示中ミキサーは
  確定値を採用してピッカーの開始／停止／指定変更へ即時追随
  する（保存中・保留中は確定結果側で追随）。ピッカーは
  スタジオタブ表示時にプロファイルを読み直す。
  `ProfileStore` 移行は旧プロファイルで選択済みDAW／
  アプリ出力の先頭を継承し、明示nullは未指定のまま。未指定では
  開始ボタン無効で、activity・ブリッジ・エンジンとも公開しない。
- Activityは `shareAudioDirect`／`screenShareAudioDirect` を
  音声共有・画面共有別所有で集約する。画面側はスタジオ所有で
  ないScreenShareAudio公開が実在する時だけ直接とし、画面映像
  のみでは直接扱いしない。
- エンジン: `audio_share_capture_needed` で指定アウトプット
  専用キャプチャ（`Captures.audio_share`、プロセスループバック
  検証・自ツリー除外はミキサー入力と同一）を生のまま予約バス2へ
  出力。ルーティング・ストリップ・バス・マスター段・PTTは
  通らない。ブリッジは「音声共有: アウトプット名」
  ScreenShareAudioトラック（映像なし）として公開し、bus2割当は
  予約で上書き不可。Discord用bus253はゲート後Master OUT＋
  指定アウトプット（画面直接時は加算しない）、マイクテスト
  マスターメーターはMaster OUTのみ。
- 二重防止: `audio_share_suppressed_source_ids` が指定と一致する
  ミキサー入力だけをグラフ評価でバス・マスターから
  除外（割当保持・停止で復帰、別入力は鳴り続ける）。画面直接中は
  全 `daw-share*` を除外し、バス2送出とmain転送を止めて直接
  トラックを1つに保つ。他の音声はMaster OUT経由。
- 検証: 指定候補／有効判定／移行／ブリッジ計画／Rust
  キャプチャ要否・グラフ二重防止・保存確定イベントの
  単体テスト。Windows実機確認未了（ピッカーからの
  開始／停止・ミキサー表示追随・実到達）。

### バス入力のミキサー内変更（2026-12-15。履歴。Bus入力セレクタは§0.5により削除済みで、Bus1入力は固定センドと出力先Bus1の追加入力のみ）

- バスストリップIN欄は `BusInput.ts` の
  `busInputCandidates(profile, busId)`／`setBusInput(routes, …)`
  で、バス宛て `routes[]` を送り元チェック一覧として編集する。
  候補は全ストリップ＋全バス（自身含む）、マスター除外。
  チェック済み＝有効かつ未ミュートの入力ルートあり、
  メイン出力ルートは「OUT」表示。IN要約は有効送り元名の
  連結（無ければ「—」）、固定高ボタン＋ポップオーバー
  （Esc／矢印キー、背景クリックで閉じる）。
- 編集は同一プロファイルの1回の `edit(..., immediate)` で、
  即時保存・エンジン再構成・Undo対象。新規ルートは0dB・
  `followMainPan`・非メイン出力。既存ルート再有効化は
  ゲイン／パン保持（-60dB以下は0dBへ）、解除は無効化＋
  メイン出力降格でルート保持。送り元側I/O OUT／センド表示は
  同じ `routes[]` から導出されるため常時一致する。
- フィードバック: 自身／循環候補は一覧に「!」と経路title、
  有効化中はバスの警告バッジにも経路を表示。割当は保持し、
  エンジン／`Mixer.ts` の実効ゲイン上限-12dBが効く。
  `feedbackLoopPath`／上限定数は `BusInput.ts` へ移し、
  `ChannelStrip.tsx` から再export（既存import互換）。
- 検証: `BusInput.test.ts` 5件パス（候補・作成・再利用・
  解除／再チェック・循環経路）、ChannelStrip構文確認。
  Windows実機確認未了。

### ミキサーと重なる設定項目の削除（2026-12-15）

- `StudioTab.tsx` からルーティングマトリクス節、設定内
  `MixerStripBank`/`MixerViewControls`/Undo・Redoボタン、上部
  Masterメーター＋chainSlots診断＋ピーク保持、プラグイン
  ポップアップ開閉一覧、オーディオ共有開始トグルを削除。
  エンジン状態ポーリングの再描画キーからもレベル/chainSlotsを
  外し、設定タブの無駄な再描画を減らす。
- 設定「ミキサー」節は、音声チェック上の実ミキサーで直接編集
  できること（通話ミキサーと同一状態）の案内、`setStudioMixerOpen(true)`
  で設定を閉じてミキサーを開く入口＋初期化/全体バイパスのみ。
  ミキサープリセットは§0.5削除決定により置かない。公開トラック名・個別publish・共有先は削除し、
  `studio-tracks` はMaster OUT説明のみ。`studio-routing` は
  StudioSections/StudioSectionOrder/StudioIndex とマトリクスCSS
  から削除し、サイドバー・検索・順序を一致させる。
- ルーティングの正は従来通り `routes[]` で、編集面はミキサーの
  I/O OUT・センド（並行ルート含む）と警告バッジのみ。
  状態: 実装済み（構文・順序テスト確認）、実機確認未了。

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

### 声チェーンDry/Wetの全面削除（2026-12-15）

- `StudioTab` のDry/Wetスライダー・数値入力・注記、検索索引の
  Dry/Wetキーワード、ミキサー初期化・プリセット保存での生成を削除。（ミキサープリセットは§0.5削除決定により置換済み。保存データは破壊せず保持）
  旧プリセット読込は `voiceFx.dryWet`／`legacyDryWet` を削除し不適用。（ミキサープリセットは§0.5削除決定により置換済み。保存データは破壊せず保持）
- 型・既定値: `VoiceFxChain.dryWet` と既定プロファイルの生成を削除し、
  `ProfileStore` 移行は旧Dry/Wet実効値・ライブ `dryWet`・設定複写をすべて削除する
  （冪等、新規生成なし）。
- エンジン: `EngineConfig.chain_dry_wet`、プロファイル読込、
  `chain_key` の `chainDryWet`、音声ループのチェーン前後ブレンドを
  削除。声チェーン出力は常に完全ウェットで、旧 `dryWet`／
  旧Dry/Wet値は再構築も音も変えない。レガシー
  `GateProcessor` もブレンドなしでゲートゲインのみ適用する。
- 状態: 実装済み（単体テスト・構文確認）、実機確認未了。

### 不要設定の削除・固定値化、VCA全面削除、Discord単一トグル（2026-12-15）

- `Types.ts` の `FIXED_STUDIO_SETTINGS`（13件）が固定値の単一正:
  `publishSeparateTracks`／`musicPreset`／`silenceWarningEnabled` はON、
  `silenceThresholdDb` -70、`silenceWarnAfterMs` 3000、`powerGraceMs`
  10000、`audioBitrateKbps` 320、`maxTracks` 8、`trackFallback` mix、
  固定10件＋ティア所有5件＝計15件
  （`TIER_OWNED_FIXED_SETTING_KEYS`: `meterFps`／`videoWidth`／
  `videoHeight`／`videoFps`／`videoBitrateKbps`）はティア表のみ。
  合計18件（`FIXED_STUDIO_SETTING_KEYS`）を `ProfileStore` 移行が
  全件、現行フィールドと旧退避を削除し、
  新規プロファイルは生成しない。`StudioIpc` のブリッジ値は定数を参照、
  エンジンは無音警告・電源猶予・Master単一・上限・音楽プリセットを
  固定値で持ち、`meterFps` はティア注入のみ。ソース毎の旧
  `silenceThresholdDb` と旧退避は削除。
  設定UI・検索に固定項目の操作は無い。契約テストが18件全件の
  移行・現行フィールド不在・消費側定数参照を検証する。
- `qualityTierLocked` / `heavyEffectsOff`、フリーズ、
  プリセット、範囲取り込み、オーディオ共有は維持。VCAは維持せず（ミキサープリセットは§0.5削除決定により置換済み。保存データは破壊せず保持）
  全面削除（下記）。
- VCA全面削除: ChannelStripのVCAストリップ／グループバッジ、
  `Mixer.ts` の実効ゲイン計算、エンジン `config.rs` のオフセット
  適用、型の現行 `groupId`／`mixerVcaGainDb` を削除。移行は分離保存形
  （マーカー有効）で `gainDb + offset` を-60〜+12dBクランプして
  焼き込み、二重保存形（マーカー無し）は `gainDb` を変えない。
  旧グループ・オフセット・退避は削除・未適用で、再移行しても
  二重焼き込みしない。旧プリセット（`vcaGainDb`）読込も焼き込み＋
  削除、新規プリセットは保存しない。状態: 実装済み（契約テスト）、（ミキサープリセットは§0.5削除決定により置換済み。保存データは破壊せず保持）
  実機未検証。
- Discord: `notificationsEnabled` 単一トグルが通知配信と
  起動時自動ログインを制御。`autoLoginEnabled` は型・既定値・
  DiscordMode UI/state・bridge状態から削除。移行は通知を正とし、
  通知未保存時のみ旧自動ログイン値を採用してから削除する。
- 状態: 実装済み（単体テスト・構文確認）、実機確認未了。

### 設定項目の重複削除・単一の正（2026-12-15）

- `MotionTab` の `stayInteractiveWhenUnfocused`、高度設定の到達不能な
  `chat-settings-convert-emoticons` 直接コントロール登録を削除（正は高度設定／
  チャット→入力）。メディア添付ダウンロードは「Show media download button」へ改名。
- `ScreenSharePickerModal` の旧オーディオ共有／アプリ音声トグル削除。
  音声共有は画面共有から実行する機能としてスタジオタブに
  指定アウトプット＋開始／停止を置き、ミキサーAudioと同一
  プロファイル状態（意図的入口）。アプリ音声は標準
  `shareAppAudio` が正。`StudioTab` の無音警告二重表示・単一選択DAW
  プリセット・デバイス再スキャン・範囲有効トグル・単独左右トーン・
  死にコード（`endpointIndex`／`deviceInfo`／`rescanDevices`／`playLeftRightTones`／
  `shareDestination`）削除。VST3ボタンは「強制再スキャン（追加フォルダ含む）」と明示。
- `UserVoiceTab` はPTTキーを記録せず現在値表示＋キーバインドへ移動。デスクトップでは
  標準ステレオマイクスイッチを隠し、`StudioTab.setSetting('voiceInputChannel')` と
  初期化が `VoiceSettings.stereoMicrophone` へ派生同期する。
- `SettingsSearchIndex.createSearchableItems` は同一タブ（アカウント配下は正規化）＋
  同一セクション（`_`/`-` 正規化）＋同一ラベルのレジストリ項目を、詳細索引がある場合に落とす。
- 死にコントロール `inlineEmbedMedia` スイッチ削除（サーバー同期フィールドは互換保持）。
  旧シーン関連値（`scenes`／`activeSceneId`／`screenShareSceneSource`／
  `sceneWidth`等）は型・既定・UIを削除し、`ProfileStore` が読み捨てる。
- 残す: 標準音量とミキサーゲイン（別段）、画質の文脈別入口（同一状態）、VST3読み込み
  管理（割当はミキサー）。音声共有旧宛先・トラック名は直接出力化で削除。
- 状態: 実装済み（構文確認）、実機確認未了。

- Discordボイス送受信監査（2026-12-15）: `joinDiscordVoice`は
  参加前にBotメンバー未キャッシュならRESTで1回取得する
  （discord.jsのVOICE_STATE_UPDATE→voice adapter転送条件。
  GuildMembers特権インテント無しのsignalling停滞対策）。
  Gateway `voiceStateUpdate`でBot自身のself/server mute・deafを
  追跡し`discordVoiceBlockReason`で理由表示。診断は
  `sentFrames/sendPeakDb/droppedSendBytes/receivedPackets/
  decodedPackets/decodeErrors/receivePeakDb/connectionStatus/
  rejoinAttempts`を`DiscordBotState`へ追加しDiscordモード状態行に
  数値表示。受信ストリーム`error`は`decodeErrors`へ数えて購読のみ
  終了（main未処理例外防止）。サイドバー接続パネルに受信トグル追加
  （中央格納既定でも到達可能）。`StudioLocalMonitor`はsuspendedな
  AudioContextをフレーム到着時にresume試行。送信はMaster OUT
  （bus253）→`pushDiscordPcm`→s16le Raw→prism Opus→DAVE、
  受信は`selfDeaf:false`→speaker購読→opusscript復号→bus252再生の
  既存経路を維持。単体テスト7件・desktop tscクリーン、実機未検証。

### 範囲共有ドラッグ枠（2026-12-15）

- `RegionSelectOverlay.ts`（main）が全ディスプレイへ透明・最前面の
  オーバーレイ窓を1枚ずつ出す。枠外暗転・枠内明瞭・実pxサイズ・
  ハンドル8点・移動／リサイズ・矢印／Shift+矢印・Enter／
  ダブルクリック／「共有開始」で確定、Esc／右クリック／
  「キャンセル」で取消。専用preload（`region-select.cjs`、
  `RegionSelectPreload.ts`）は確定矩形／取消のみ送り、mainが
  送信窓と数値を検証する。窓が閉じる（画面切断等）と全体を取消。
  Waylandは理由付きで開始しない。
- `RegionSelectGeometry.ts` がDIP→実px変換を1回だけ行い、
  `displayId`／`scaleFactor`／実px／正規化割合を返す。ピッカーは
  `display_id` 一致の画面ソースを通常開始フローで開始し、範囲を
  プロファイルへ保存する。`RegionCrop.ts` は正規化割合を優先して
  実フレームへ写すためDPI・縮小に追随し、旧数値のみはフレームpx。
  適用不能はfail-closed（全画面フォールバックなし）。
- ピッカーは前回範囲をサムネイルクロップ＋pxでプレビュー表示。
  設定（`StudioTab`）の数値・プリセット編集は削除し前回範囲表示のみ。
- 状態: 実装済み（`RegionSelectGeometry.test.ts`・
  `RegionCrop.test.ts`、構文確認）。Windows実機・マルチモニター／
  混在DPI・受信側一致は未検証。

### シーン機能完全削除（2026-12-15）

- `Scenes.ts`、設定 `studio-scene` 節・編集UI、ピッカーのシーン選択、
  プロファイル `scenes`／`activeSceneId`、電源プランの
  `sceneCompositingActive` を削除した。画面・ウィンドウ・アプリ・
  カメラ・範囲・音声共有は維持する。
- 品質ティア映像上限は `videoWidth`／`videoHeight`／`videoFps` に
  改名し、画面共有・カメラ上限として数値不変で維持する。
  レンダラ `LowSpecCaps` とmain bridgeも同名で受け渡す。
- 旧プロファイルのトップレベルシーン値は既知キーでないため読み捨て、
  再保存しない。旧 `sceneWidth`／`sceneHeight`／`sceneFps`／
  `screenShareSceneSource` 設定値は移行時に削除。
- 状態: 実装済み（移行・順序・契約テスト、構文確認）、実機確認未了。

### DAW共有専用構造削除（2026-12-15）

- `profile.dawShare`、`settings.dawChannelPairStart`、`DawShare.ts`、
  設定のDAW・アプリ入力専用節・複数選択・プリセット・ガイド、
  `apply-daw-share-preset`／`apply-multiple-share-inputs` IPCと
  preload APIを削除した。代替は (1) ミキサー入力ストリップの
  I/O（In）で選ぶ汎用ミキサー入力（`kind: 'mixer-input'`、
  `input-1`／`input-2`…、①入力デバイス②出力ループバック
  ③アプリ出力）、(2) 音声共有の指定アウトプット
  （`settings.audioShareOutput`、画面なし直接共有）のみ。
- 選択の単一の正は各ソース自身の
  `inputGroup`/`inputKind`/`deviceId`/`targetProcessId`/
  `targetProcessName`/`deviceName`/`channelPairStart`。
  設定の「ミキサー入力」節はソース毎モノラル／チャンネルペアと
  案内のみで、選択はミキサーI/O、音声共有指定はピッカー／
  ミキサーAudio。
- キャプチャ経路・警告・除外は維持: IFループバックペア
  （ASIO排他でも聞こえる）、出力ループバック、プロセス
  ループバック（子プロセス含む・自ツリー除外・PID再利用拒否）、
  無音警告＋ASIO盲点案内、レンダーループバック自己
  キャプチャの実効ゲイン上限、音声共有／画面共有直接音声との
  二重防止（同一出力のミキサー入力のみ抑制）。
- 移行: `ProfileStore.migrateLegacyDawShareProfile` が旧
  `dawShare.inputs[]`／スカラーと `daw-share(-N)` ソースを
  `input-N` へ変換し、ストリップ・ルート（`route-daw-live`→
  `route-input-live`）・全体チャンネルペア（各ソースへ畳む）・
  音声共有指定継承を保持して、`dawShare`／
  `dawChannelPairStart` を再保存しない。エンジンも未移行
  プロファイルを直接受けた場合は同じ変換で合成する。
- 状態: 実装済み（移行・エンジン・UI単体テスト、構文確認）、
  実機確認未了。

### ミキサー／設定／UI配線監査是正（2026-12-15）

- マスターSolo Safe: `ChannelStrip` のSボタンは
  `onSoloChange` 無しでも `onSoloSafeChange` があれば表示し、
  マスターではSolo Safe切替専用（aria-label/titleも明示）。
  マスター例外（パン・プリアンプ・センド・OFF・並び替え・
  改名・色なし、インサート5、上部レイテンシー＋I/O検出、
  MasterIN非表示）は従来どおり。
- インサート: 置換は `bypassed` と `enabled`（Inactive）を
  両方保持。`placeInsertAt` は容量長で占有位置へ挿入する際
  空きウェルを消費し、末尾占有スロットを切り捨てない
  （単体テスト追加）。Move ↓は空きウェルでも有効。
- 音声共有: ミキサーAudioは未指定時に `audioShareEnabled`
  を武装せず、未指定からの選択（ミキサー／ピッカーとも）は
  旧プロファイルの武装済み有効化を解除して自動開始しない。
- 表面間同期: `ProfilePatch` が確定保存を
  `PROFILE_SAVED_EVENT`（`{profile, source}`）で通知。
  ミキサーパネルは保存中／保留中以外、設定タブは未保存／
  保存中以外で、より新しいrevisionを採用しUndo履歴を破棄。
  自表面の保存はsourceで除外。ドラッグ確定flushも通知する。
  ブラックリスト解除は `vst3Blacklist` のみ取り込み、
  未保存編集とdirty状態を保持して他表面へ通知する。
  設定のソース毎パッチはindexでなくsource idで当てる。
- プリセット: ミキサープリセットは§0.5削除決定により保存・
  読込・一覧を表示も配線もしない。保存済み `mixerPresets`
  データ（`mixerJson.master.panDepthDb` 等を含む）は切り捨て・
  整形・書き換えをせずそのまま保持するだけである。
- `studio_mixer_group_clutch`（VCA／グループ削除済みの
  死に表示）をInputKeybind・KeybindCommands・
  keybinds_tab sharedの全登録簿から削除。
- 状態: 実装済み（MixerHistory／ProfilePatch単体テスト追加）、
  実機確認未了。

### 音声／マスター／PTT／共有／ルーティング監査是正（2026-12-15）

- PTTスナップ: `apply_push_to_talk_gate_for_send` が送信ライブ
  遷移を保持し、無送信（マイクテスト単独含む）で開いたランプが
  送信開始時に閉PTTなら初回ブロックを即時無音化する。送信中の
  キー開閉は従来どおり5ms整数ランプ。
- 音声共有の活動所有: `ActivityAggregator` のshare所有は
  `shareAudioDirect` のみで `liveSharing` ではない。
  `syncAudioShareActivity` は有効＋指定をdirect状態として報告し、
  エンジン `audio_share_capture_needed` は実送信
  （inCall／liveSharing／discordSending）でのみキャプチャする。
  指定アウトプットは `channelPairStart` を型・移行・
  `parseAudioShareOutput`・セレクタ再選択で保持し、エンジンの
  同一出力判定（ペア一致）まで通す。
- ブリッジ再起動キー: `StudioBridgeLifecycle.bridgeKey` は
  ビットレート／音楽プリセット／音声共有有効・指定名／
  追加割当のみ。`lowSpec`／`currentTierReason` の変化では
  Masterを再公開しない。
- グラフ: ルートタップはポストフェーダー／パン前
  （ミュート／OFFは無音、フェーダー-60=-∞は完全無音）。
  行列はメイン出力／FMPでストリップのデュアルパン、FMPオフの
  センドで独自バランスパン。Solo判定は最終宛先キー
  （即時宛先＋下流の同一送信マスター／Monitor（Master OUT再生スイッチ））で行い、ソロ信号の
  運搬バスとソロバスへの入力を除外する。マスターフェーダーも
  `fader_gain_db` で-60完全無音。`parse_slots` の容量は
  空きウェル込み（マスターA-E／声16）で、枠外スロットは鳴らない。
- 電源プラン: `powerPlanFor` は通話／共有／Discord送信の
  いずれでもVST3・Voice FX・入力キャプチャ有効。
  マスター例外（インサートA-E、パン／プリアンプなし、
  上部レイテンシー＋I/O検出）は不変。フリーズ／エディタ位置の保存形式は変更していない（保存済みプリセットデータは§0.5により保持のみ）。
- 検証: cargo test 78件、fluxer_desktop vitest
  （Studio／WindowsDiscord／EngineRoutingAudit）103件、
  fluxer_app bun test（AudioShareOutput／StudioPcmBridge）7件
  パス。Windows実機確認未了。

### Discord／プラグイン／プロファイル／移行監査是正（2026-12-15）

- 維持: フリーズ、ミキサープリセット（2026-12-15削除決定、§0.5により置換済み）、エディタ位置保存
  （セルフテスト／ステレオテスト維持は2026-12-15に取消し削除）（有限位置は正確に保持、
  不可能な座標・prototypeキー・無制限増加のみ除去）。
- `DiscordBotAdapter.invalidateMembers` の自己再帰を除去
  （メンバー追加／削除／更新・モデレーション後の無効化で
  スタックオーバーフローしていた）。`guildCreate` で
  サーバー一覧キャッシュも無効化する。
- ログインは in-flight 集約＋世代管理: 切断／トークン差し替えは
  進行中ログインも無効化し、旧試行は自身を破棄して復活せず、
  失敗時の後始末が後継セッションを消さない。ボイス参加も
  世代管理し、退出・新しい参加・切断後の旧参加は状態を
  書き換えず、参加中は二重参加を受け付けない。
- 通知＋自動ログイン単一トグルOFFでセッションも切断する
  （配信停止のみで不可視オンラインを残さない）。トークン保存は
  進行中ログイン含め旧セッションを必ず切断してから差し替える。
- チャンネル直接アクセス（履歴／投稿／アクション）は一覧と
  同じ非表示規則を守り、他サーバーのチャンネル、DMチャンネル
  生ID、他サーバー／非ボイスへのメンバー移動を拒否する。
  サーバー／チャンネル取得失敗とメンバーRESTページング途中
  失敗を空／部分リストとして正常キャッシュしない。
- `DiscordMode` の履歴読み込みは選択中チャンネル以外へ
  反映せず、Discord設定保存は直列化して旧ベース同士の
  上書きを防ぐ。
- エディタ終了時の位置保存は `latestProfile`（遅延保存中の
  編集含む）へ統合してから保存し、保留編集を破棄しない。
- 移行硬化: Discord設定は閉じた集合（applicationId／guildId／
  voiceChannelId はsnowflake、tokenSecretName は単純識別子、
  gainDb／notificationsEnabled のみ。トークン／ブリッジ／
  旧自動ログイン／未知キーは再保存しない）。中核設定
  （ゲイン・ティア・ピークホールド・範囲・UI状態等）、ソース
  （kind・デバイス・チャンネルペア・対象プロセス）、スロット
  （stateBase64型、通常VST3の残留builtinParams除去）、
  保存済みプリセットデータ（そのまま保持・未配線）、ブラックリスト重複と
  ストライク範囲を検証し、有効値は保持して移行冪等性を守る。
  `StudioSecrets` も秘密名を検証し、一意temp＋fsync＋renameで書く。
- 状態: 実装済み（`DiscordProfileAudit.test.ts`・
  `DiscordBotAdapter.test.ts`・desktop型検査）、実Discord／
  Windows実機確認は未了。fluxer_app型検査はコード生成物不足の
  既存エラーがあり、DiscordMode起因のエラーは無いことを確認。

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
| Discord通知バッジ | 実装済み・配線済み | モジュールストアで開閉保持、サーバー/カテゴリ/チャンネル/DM/ボイス位置、対象を開いた時だけ消去 |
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
