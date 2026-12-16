# DECISIONS.md — kumiko 設計判断記録

各判断は「複数案を比較し、長期的に最良と考えたもの」を記録。夜間自律作業中に下した判断を含む。

> 2026-12-16 時点の注意: D1-D13、直後の「夜間作業の状態」、および v0.1 時点の「既知の問題(ISSUES)」は歴史記録である。現在の機能状態・検証方法・制約は `AGENTS.md` と `docs/agent/` 配下の annex を正典とするので、これらの節を未解決問題や現行仕様として扱わない。

## D1. space切替時にwebviewを殺さない方式: 「駐車グループ」方式

**問題**: DockAreaはレイアウトから外れたパネルのコンテンツ(webview)を破棄する。space切替でビューポート構成を入れ替えると、全ページが破壊されてしまう。

**案**:
- (a) 切替時に全タブを破棄し状態保存して復元 — 実装は簡単だが、切替のたびに全ページリロード。フォーム入力・JS状態も消える。却下
- (b) 全spaceのsubtreeを1本のツリーに同居させvisible切替 — ドラッグ操作がsubtreeを跨ぐとcanonicalizeが地獄。却下
- (c) **採用**: 覚醒タブのパネルは常にレイアウト内に居続ける。非カレントspaceのパネルは`visible:false`の「駐車グループ」にまとめる。切替時はレイアウトツリーを「現在spaceのarrangement + 駐車グループ」で**毎回新規生成**する。ツリー手術ではなく生成なので単純かつ決定論的。パネルはレイアウト内に居続けるためwebviewは生存する

**トレードオフ**: arrangementテンプレートは「viewportグループのリスト+各グループのタブ順」に平坦化して保存。入れ子スプリットの軸・サイズはv0.1では失われる(横並び均等分割に再構成される)。視覚的な配置の完全な保存は将来の課題

## D2. お気に入りはspace切替時に「ついてくる」

**問題**: お気に入りは全space共通の同一インスタンスという要件。space Aのビューポートに開いたお気に入りは、space Bに切り替えるとどうあるべきか。

**案**:
- (a) 開いていたspaceに留まる(駐車される) — だが「全space共通」の実感とズレる。別spaceでタイルをクリックした時に「どこかにある」状態になり混乱
- (b) **採用**: 覚醒しているお気に入りは切替時にカレントspaceのarrangementに含めて再配置される=ユーザについてくる。常駐タブという意味論と整合。「どのspaceにいてもお気に入りはそこにある」

## D3. アドレスバーは非制御+editing signal のハイブリッド

NSHのInputは`key`プロパティを持たない(リストはListコンポーネントのkeyExtractorで管理)。URL表示の更新はcontrolledな`value`と`editing`signalで行う: タイプ中はeditingが優先、ナビゲーション完了でeditingをnullにリセットして実URL表示に戻る。タイプ中の再レンダリング上書きを避けるため

## D4. WebViewは常時レンダリング・命令的ナビゲーション

**問題**: url==""の新規タブでWebViewを条件付きレンダリングすると、初回ナビゲーション時にwebviewが存在せずloadも効かない。また`src`をリアクティブにすると「ページ内遷移→entity更新→src変更→リロード」のループ危険がある。

**採用**: WebViewは常時レンダリングし、初期srcはマウント時のurl(なければabout:blank)で固定。以後のナビゲーションは`web.load()`で命令的に行い、`src`は更新しない。ページ内遷移は`onNavigationStateChange`でentityに同期するのみ

## D5. タブの複数選択は明示的な○/●トグルボタン

`onPress`イベントが修飾キー(⌘click)を報告するか未検証。検証コストを避け、各タブ行に選択トグルボタンを置く方式にした。macOS流仪の⌘clickは後日検証して追加する

## D6. ページ内検索は`window.find()`駆動(v0.1)

WKWebViewネイティブの`findInteraction`(macOS 13+)は正規の解だが、nshmのRustクレートで独自NSViewを登録する必要があり工数が大きい。`window.find()`はWebKitがサポートしinjectJavaScriptで駆動できる。v0.1は後者。既知の制限: ハイライトの見た目がブラウザ標準と異なる場合がある、iframe内は検索されない、shadow DOM未対応。将来native crateで置き換える

## D7. スクロール位置は常時レポート方式

sleep直前にJS注入で取得する方式は、injectJavaScriptの戻り値を受け取れない可能性とタイミング競合がある。代わりに`injectedJavaScript`でスクロールリスナー(400ms throttle)を仕掛け、`window.nsh.postMessage`で常時entityに記録する。コストは軽微。復活時はonLoad後に`window.scrollTo`を注入

## D8. 検索エンジンはGoogle直書き(v0.1) — 廃止済み

v0.1 当時は、アドレスバーにURLでない文字列が入力された場合`google.com/search?q=`に流していた。現行実装は `src/searchengine.ts` のプリセット方式であり、この節は歴史記録として残す。

## D9. v0.1から除外/後回しにしたもの(夜間判断)

- **スナップショットサムネイル**: WKWebViewスナップショットAPIはnative crateが必要。sleep表示は💤テキストで代用。native crate着手時に実装
- **ダウンロードの捕捉**: NSH WebViewのダウンロード挙動は未検証。WKWebViewデフォルトではdownload delegateがないとナビゲーション扱いになる可能性。要検証issue化
- **コンテキストメニュー**: WebView上の右クリックをフックするAPIの有無が未確認。要検証issue化
- **自動sleepの音声/カメラ除外**: NSHにメディア状態APIはない。v0.1は「各グループで表示中のタブはsleepしない」「pinned/favoriteは対象外」のみ。音声再生中タブの誤sleepは既知の制限
- **⌘Wでのpinned**: pinnedは閉じられないので⌘Wはsleepにフォールバック

## D10. ドッキング領域の構造的制約は入れない方針に修正

検討時は「ブラウザパネルはcenter限定、ツールはdocks限定」のcanonicalize案があったが、実装して分かった通り駐車グループ方式ではcenter内に駐車グループも同居する。ツールパネルをcenterにドラッグした場合の扱いは**現状未制約**(space切替でcenterが再生成されるとツールパネルがcenterから消える=レイアウトから外れてしまう！)。→ これはバグ級の既知問題。修正方針: space切替のcenter再生成時に、center内のツールパネルを検出して退避し再配置する(ISSUE-001)

## 既知の問題(ISSUES)

- ISSUE-001: ツールパネル(tabs/favorites/extensions)をcenterにドラッグ後にspace切替すると、center再生成でツールパネルがレイアウトから消失する。再生成時にツールパネルを退避・復元する必要あり
- ISSUE-002: ダウンロードの挙動未検証
- ISSUE-003: 右クリックコンテキストメニュー未実装(フックAPIの確認から)
- ISSUE-004: pinned化のUIがない(タブをpin/unpinする操作が現状ない)。データモデルは対応済み
- ISSUE-005: arrangement復元は横並び均等のみ(入れ子split・サイズ非保存)
- ISSUE-006: 音声再生中タブも自動sleepしてしまう
- ISSUE-007: 複数ウィンドウ未対応(v0.3以降の予定通り)
- ISSUE-008: ⌘digitは「フォーカス中グループのn番目」だが、フォーカス追跡が甘い場合別グループに効く可能性

## D11. NSHリアクティビティの重要な動作ルール（検証済み）

- **コンポーネント本体のJS分岐（三項演算子/if）はリアクティブではない**。初回評価のみ。構造の切り替えは必ず`<If when={...}>`を使う
- JSX内の`{expr}`とprops（`layout={layout()}`等）はリアクティブに再評価される
- `<Each of={items} key={...}>`には`key`がある（任意のJSX要素にあるReact式の`key`プロパティではない）。行はkeyで保持され、`key="index"`は位置で保持、関数`(item, index)=>unknown`はその値で保持する。子の`(item, index)`は値ではなくaccessorなので、行の現在値は`item()`/`index()`で読む。2026-12-15にNSH 0.9.0 (24aaed6)の`.nsh/types/nsh/globals.d.ts`とR1の`<Each>`移行・`nsh test --trace`で再検証。旧ルール「keyプロパティは存在しない」は陳腐化していた — 「検証済み」ルールもNSHバージョンと日付を記して再検証する
- signal writeは即座にreadに反映される（batchingで遅延しない）

## D12. DockAreaレイアウトの制約（検証済み）

- **centerのルートは必ず`{type:"split"}`**。tabsグループを直接置くと無効化される
- 空のグループはtidyingで消える → 初期レイアウトは「最初のタブのパネルを含めた状態」で構築するのが正しい手順
- headlessテストのウィンドウは狭く600pt未満 → コンパクト表示になりドックは引き出し化して非表示。ドックの検証は実機GUIかウィンドウサイズ指定が必要
- `onLayoutChange`は初期tidyでは発火しない様子

## D13. 検証方法論: ヘッドレステスト+実機スクリーンショットの二本立て

- `nsh test`のヘッドレスハーネスは高速（3秒/回）でconsole.logが見える。ただしwebviewの実レンダリングとドックは検証できない
- 実機GUIは`screencapture`で検証可能。ホットリロードはmodule-level副作用（bootstrap等）を再実行しないため、大きな変更時は`nsh run`を kill&restart する
- Input要素はaccessibility tree/texts()に現れないが、`type`/`submit`はplaceholderやtestIDでマッチする。**controlled valueが空でない入力はplaceholderでマッチしない**（表示テキスト優先）→ テストでは`testID`を使う
- 常駐している実機`nsh run`には、stepsのJSをstdinへ流す`nsh test --attach=8790`でattachできる。スクリーンショットと`layout()`を実アプリ状態のまま取得でき、ホットリロード後の検証に速い

## 夜間作業の状態（朝のユーザーへ）

**動作確認済み**: アプリ起動 / DockAreaレイアウト描画 / ビューポート毎アドレスバー / URLナビゲーション（example.com実ロード） / ページタイトルの垂直タブへのリアクティブ同期 / お気に入りタイル・spaceスイッチャー・アクション行の描画 / 型チェック・ヘッドレステスト通過

**実装済み・未検証**: タブクリックのfocus-follows-tab / sleep・復活（手動） / 自動sleepタイマー / ⌘T⌘W⌘L⌘F⌘数字 / コピー・ペースト一括 / space切替+駐車グループ / セッション永続化（v4キーで保存中） / ページ内検索バー / スクロール位置保存

**未着手**: pin操作UI / コンテキストメニュー / ダウンロード / nsh packageの.appビルド / 拡張機能置き場の中身 / AIチャット(v0.2)

## 2024-12: vertical-only tabs + custom drag (phase 1+2)

### Browser viewports have no horizontal tab strip
Model decision (user): tabs live ONLY in the vertical list, Arc-style. The strip is collapsed by
returning a zero-size view from `renderTab` for `tab:` panels — the bar sizes purely to content,
so it vanishes. Tool panels keep normal tabs, so their drag rearrangement still works natively.
`tabBarClass` must carry no vertical padding/border, or a line survives on collapsed bars.
Update 2025-12-11: the strip still has no visible tab ui, but browser tabs keep a zero-width
12pt spacer so the bar row survives as the island's top inset; see the focus-ring entry below.

### Node ids must be allocated by the app
DockArea assigns missing node ids internally but NEVER reports them into the controlled layout
the app holds (onLayoutChange does not echo programmatic changes). Every `id` was undefined,
silently breaking group-keyed operations. Fix: `newNodeId()` allocator + `ensureNodeIds` backfill
at bootstrap; every creation site assigns ids.

### Refs: use the callback form
`let x!; ref={x}` does not bind. The working pattern is `ref={(r) => { x = r; ... }}`
(examples/gallery uses it everywhere). Registration side effects belong in the callback.

### measure()/onLayout report NaN width/height (probe technique)
`ref.measure()` returns valid `pagePosition` but `bounds.width/height` are NaN — even on a plain
view, even in onLayout (at least on the headless platform). Workaround: a 1x1 invisible probe view
absolutely pinned at the viewport's bottom-right corner; size = probePos - rootPos.
Positions are consistently valid.

### Custom drag & drop from the vertical list (replaces strip dragging)
- Pan gestures fire on mouse drags: `pan={{x,y}}` + `onPanStart/onPanEnd` (exact origin/translation).
  There is no `onPan` move event — continuous position comes from polling the bound
  AnimatedValues (`getValue()`, ~30fps), which also drive the preview's transform natively.
- Hit-testing copies DockArea's own zones (outer 35% horizontally, then vertically; middle joins).
- Drop applies through layout surgery: `moveTabToGroup` / `moveTabToSplit`.
- The overlay renders ABOVE webviews without issue (verified on device), with
  `pointerEvents: "none"` in style (it is a ViewStyle, not a ViewProp).
- Open watch item: rows capture pans, which may fight vertical scrolling of the tab list.
  If scrolling suffers, constrain with `panActivation`.
- このpolling方式はその後廃止し、scroll viewとのmain-thread negotiationのため
  list container側のresponder + `panActivation` に移行した。現在の整理は末尾の
  tab drag engineの追記を参照。

## 2025-12-10: fallow at strictest settings (dead code gated clean)

- package.json exists now, but only for dev tooling (fallow). kumiko has no runtime
  npm dependencies: NSH is the whole toolchain — bundler, typechecker (TypeScript 7
  native), test runner, module manager (nshm). Do not add runtime deps via npm.
- `.fallowrc.jsonc`: strictest viable config — strict duplication, complexity ceilings
  (cyclomatic 10 / cognitive 8 / unit 40 lines), all dead-code rules at error.
- `App.tsx` is the only runtime `entry`; standalone NSH tests are explicit
  `supportEntry` files because they do not ship in production. New standalone
  test files need an entry there. Anything exported but unused app-internally
  is dead, since no outside consumer exists.
- Health (complexity) findings are baselined in `.fallow-health-baseline.json`
  and duplication in `.fallow-dupes-baseline.json`: `fallow audit` gates only
  NEW problems. Dead code stays at zero, unbaselined.
- measure() `size` does not exist on its result type at all (bounds/pagePosition only,
  sizes NaN): the probe technique is the only way. Confirmed again for the find field.

## 2025-12-11: フォーカスリングは renderToolbar + content overlay

**旧2ピース実装の失敗原因はクリップではなくタブ幅だった。**DockAreaのタブはhorizontal scroll view内でshrink-to-fitされる。`renderTab`が返すviewの`width: "100%"`はグループ幅に解決されず、レイアウト上は実質0幅になる（最小probeでは`width: "100%"`でview自体が`count=0`、固定`width: 200`では描画されることを確認）。高さだけは残るため「見えない12ptバー」は存在していた。`borderTopWidth`自体はmacOS実機で描画される。content overlayやin-flowバーの実験で見えた水平線はisland上端ではなく、その12pt下にあるcontent frameの上端だった。したがって`overflow: hidden`や角丸クリップが上辺だけを消しているわけではない。

**採用方式**: browserタブは横タブUIを出さないまま、先頭タブだけ幅0・高さ12ptのspacerにしてタブバー行を残す。フォーカスリングの上辺と左右の上端はDockAreaの`renderToolbar`で描く。toolbarはtab stripの後ろで`flexGrow(1)`/`flexShrink(0)`を持つbar partなので、幅0のタブが残す全幅をDockArea自身のレイアウトで埋められる。下3辺は従来通りcontent overlayが描く。measure()やレイアウト往復を使わないため、resize時に測定ラグ・座標ズレが起きない。

**検証**: `focus-ring-cap`/`focus-ring-sides`のtestIDを持つheadless regression testが、初期サイズと`setViewport`後で両ピースのx/width一致とcap下端=sides上端を確認する。実機PIL計測では、focus移動後のリングが対象groupだけを囲み、角丸・上下辺・左右縦線が連続することを確認。compact width(<600pt)でも同様に描画される。

**追記: toolbarをbrowser handleにし、角丸半径はislandの外側半径に合わせる。**先頭タブを幅0にしたことで、従来透明タブが兼ねていたDockArea native dragの当たり判定は失われた。ただし固定幅タブで戻すと、scroll strip内の2000pt幅・reveal時の負座標・右端クリップという元の問題が戻る。そこで全幅に伸びるtoolbar自体をbrowser handleにし、statelessなresponder propsから共通のtab drag engineを起動する。通常clickはgroup focus、ドラッグはjoin/split/reorder/favorites dropをvertical listと同じ規則で行う。headlessに加えmacOS実機ターゲットでも、一方のviewport handleから別viewport中央へのドラッグでgroupがjoinすることを確認した。

**tab drag engineの整理**: vertical-list専用だった名前と構造を、`tabDrag` / `startTabDrag` / `updateTabDrag` / `finishTabDrag` の共通engineに改めた。browser handle用の`viewportHandleDragHandlers`とvertical row用の`rowDragHandlers`は入力adapterに過ぎず、drop/reorder/favorites判定は共通engineが担当する。両adapterともPanResponder objectを保持せず、再renderされてもidentityに依存しないstatelessなresponder propsを返す。row側だけは、scroll viewとの negotiationをmain threadで済ませる`panActivation`を維持するためcontainerがresponderを持ち、rowはtouchstartでsource idを報告する。plain touchではtouchend/cancelでsourceを清め、active dragではcontainerのrelease/terminateで清める。drag開始時のmeasurementは並列で行い、generationでinvalidateされなかった場合だけ一括commitする。これにより、速いrelease/terminateや開始の重なりで古いmeasurementが新しいdragを上書きしない。

角丸は`borderRadius: 8`では欠けて見えた。ringはgroupの外縁にflushで、group自体は半径10のrounded clipを持つ。角では半径8の外側弧が半径10のclip円の外側へ出るため、親のclipに削られる。ringのradiusは内側の見え方ではなく外側半径として`ISLAND_RADIUS`(10)に統一する。上下ピースで同じ定数を使い、groupStyleの`borderRadius`ともずれないようにした。

## 2026-12-15: R6 pan-value overlay probe — no migration (NSH 0.9.0 (24aaed6))

Throwaway real-macOS probe (`pan-probe.tsx` / `pan-probe.test.tsx`, removed after the run) compared a responder-only control with a `pan={{x,y}}` target under the same `panActivation` active offsets. Evidence:

- With kumiko's current responder shape (`onResponderGrant` returns true), pan values and responder events did **not** coexist: the multi-move 80pt drag delivered the expected grant and every move, but zero `panStart`/`panEnd`. The native side queues `SetJsResponder { block: true }` for that grant shape, which prevents or ends the native pan.
- With only that blocking return removed in the probe, coexistence did work. The 80pt drag's responder stream was identical to the control: 8 moves at dx 10,20,…,80; dy all 0; coalesced counts all 0; one grant and one release. The same run produced one `panStart` after the first move and one `panEnd` with translation `(80,0)` and bound value `(80,0)`.
- Activation/slop boundaries are not identical to a pure overlay binding: a 3pt drag activated nothing; a 5pt drag produced responder grant/move but no native pan; an 8pt one-move drag still produced no native pan because the platform deliberately reserves the first move for the JS responder veto (`js_pending`), so a pan can start only from a later move.
- Pixel evidence from the nonblocking probe: the magenta chip center was `(440,80)` initially and after the one-move 8pt drag, then `(520,80)` after the 80pt drag (2× screenshot pixels converted back to points), exactly the pointer displacement. Thus animated-value transform binding can follow correctly once the pan is running.

**Verdict: do not migrate the drag overlay.** In kumiko this is not an overlay-only change: making the pan run requires removing the responder's native-scroll blocking return, whose scroll-negotiation equivalence was not proven inside the probe timebox, and exact visual fidelity would still need a hybrid fallback for the first-move/pre-measurement interval. Both are input/interaction semantics changes outside the permitted overlay-follow layer. Hit-testing and overlay positioning therefore remain responder-driven. Revisit only if NSH provides an own-pan exception compatible with blocking responders, or another way to bind the overlay natively without changing responder negotiation or losing first-move fidelity.

## 2026-12-15: R8 security-adjacent non-actions

**Speculative beforeunload delegate: documented non-action.** The V3 delegate/enum code is already absent: `git log -S` shows it added in `d4352a9` and removed in `d344c28`, and the current `ext/kumiko-native/src` tree has no `runBeforeUnloadConfirmPanelWithMessage` or `WKBeforeUnloadConfirmResult` remnants. Xcode 27.2's shipping `WKUIDelegate.h` still does not expose the API; the only local SDK header match is the different synchronous legacy WebKit1 `WebUIDelegate` selector. WebKit PR #84568 has since merged into upstream `main` with availability still marked TBA, but upstream merge is not a shipping Apple SDK. Do not re-add anything unless a shipping SDK header exposes the exact API; any such re-examination must also redesign the close path, because the old delegate alone never covered kumiko's unmount-based tab close. The existing synthetic close probe remains unchanged.

**Shim boilerplate sharing: skipped deliberately.** The repeated bridge `post` helper and bridge-ready boot loop live inside installer functions that are serialized with `.toString()` and injected into pages. The unmodified tests require each serialized installer to have no obvious free identifiers, so these bodies cannot reference module-scope shared helpers. The alternatives — parameter-passed helpers whose test and production paths diverge, generated/`eval`ed installer source, or weaker self-containment — cost more security-reviewability than the small duplication is worth. `vaultcapture.ts` remains untouched by design.

## 2026-12-16: tool/browser panelのvisible grip

**tool panelのnative tab幅は固定60ptにする。**`renderTab`の transparent grab stripを`width: "100%"`にすると、DockAreaのhorizontal scroll strip内では幅が循環解決できず0幅になり、見えないだけでなくdrag自体を開始できなかった。かといって2000pt級の広幅固定に戻すと、bottom dockの`history`/`downloads`/`extensions`のようなmulti-panel groupでは後続tabが遠くへ押し出され、insertion slot判定とselected tab revealを壊す。測定でpanel幅へ合わせる方式も、測定ラグ・multiwindow・group移動を伴うため採らない。そこでhit targetはnative tabのまま60x12ptに固定し、中央に28x3pt・`bg-muted-foreground/45`のpillを置く。pill自体は`pointerEvents: "none"`で、hit targetは常に60ptのstrip全体。stripにはpanel名のaccessibility labelと`cursor: "grab"`を持たせる。

**browser panel側はtoolbar中央に同じpillを出す。**browser tabは引き続き幅0のspacerだけにしてhorizontal tab UIを出さず、full-widthの`renderToolbar`をbrowser handleにする設計は変えない。toolbarはscroll strip内のtabと違ってDockArea layout上の残り幅へ実際に伸びるため、ここではmeasurementなしでpillを水平中央に置ける。drag engineやdrop規則は従来通り`viewportHandleDragHandlers`に任せ、gripはvisual affordanceとtest hookだけを追加する。

**regression test**: `dock-grips.test.tsx`が、tool strip/gripの寸法と色、bottom dockの複数strip共存、downloads stripのnative dragによるcenter移動、browser gripの水平中央配置、split後の2個表示、grip自体からのviewport dragを確認する。実機macOS screenshotでも表示を確認した。
