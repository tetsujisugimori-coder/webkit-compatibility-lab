# Stage S1: ブラウザ横断の状態同期（修正候補）
Refs #28, #27. #18 / PR #26 とは独立。基準 main `251d5eddc272e62335b459575868b61fa09971ee` / tree `4bebe719b4f3bdac7567fa9bd47b7d38af771d90`。
## 根拠
Issue #27 / Atlas #61, PR #62（d60befd966cdc994741a0e979b624ec08cc7898c）、Run 46249707856 / 46284600822。360/360最終展開、旧判定3件早期読取り、20,224検査・独立50/50は既存報告の引用であり、新規実測・原ログ照合ではない。内部時差の根因UNKNOWN。
## 観測契約
試行ごとに対象ID、単調時刻の起点と絶対期限、遷移世代（連番）、初期文書ID、hash/document種別を固定。順序は欠番のないseqと非減少t。URL/hash、hashchange、DOMContentLoaded/load（新規文書のみ）、選択、details.open、対象本文の可視性、rAF（描画機会であって画面提示完了ではない）を別観測とする。新規文書では同じ外部単調時計に正規化し、文書IDと両ライフサイクル到達を確認する。各snapshotは同一サンプリング内の実観測値と各状態の更新世代を含む。世代をURLから推定して一括付与してはならない。文書間の時計・状態世代はS2アダプタ未実装。
判定器は最初の適格snapshotでPASS。同じ対象・世代のURL、選択、展開、可視性がすべて成立し、文書条件も満たすこと。期限ちょうどは許容。新規文書のsnapshotでは `domContentLoaded` と `load` の実測した真偽値が必要。初期文書のsnapshotにはこの2値を要求しない。新規文書モードのライフサイクルイベントには文書IDが必要。同じ新規文書のイベントとsnapshotを時系列で照合し、到達状態の逆行、DOMContentLoadedより先にloadが到達したことを示す矛盾、必須値の欠落は観測不備とする。

期限でのTIMEOUTには、有効な画面snapshotが1件以上あり、観測不備がなく、期限ちょうどの `end.complete === true` が必要。画面観測ゼロ、欠落、中断、時系列矛盾、期限記録なしはUNKNOWN。観測不備の後は正常なsnapshotが来てもPASSにしない。観測したcrashはABNORMAL_STOP。観測器が期限までの観測完了を確かめ、期限イベントを確定して後着を別記録に残す。観測器側で確かめる完了条件はS2の期限監督の契約に含める。

`transition-start` の世代は正の安全な整数とし、不正値や欠落は観測不備とする。イベントに対象IDがあるときは空でない文字列とし、試行契約や同じ世代の遷移開始イベントと対象が矛盾すれば観測不備とする。snapshotの各状態の世代は初期状態の0を含む非負の安全な整数とする。より新しい遷移世代を観測したら旧世代へ戻ってもPASSにしない。終端後のイベントは別記録とし、PASSの意味は最初の適格snapshotまでに限る。固定sleep・自動再試行は使わない。fixtureの遅延は故障・状態更新の制御専用。
## 実行
`node --test repro/stage-s1/*.test.cjs`。依存なし。元の23ケース、初回独立審査の13ケース、複合10ケース、再審査後の追加8ケースとHTMLのhashchange模擬検査1件を含む。fixture.html は外部通信不要で、同一文書内の遅延展開・抑止・誤対象・旧世代応答・再選択を操作できる。hashchangeはイベントが持つ旧URLと新URL、新URLから得たhash、受信時の現在hashを記録する。HTMLの実ブラウザ動作、新規文書アダプタ、期限監督と原票回収は未検証で、S2開始前に確認する。fixtureのraw traceは診断材料として扱う。
## 現行判定
初回候補の独立審査は [PR #29のレビュー](https://github.com/tetsujisugimori-coder/webkit-compatibility-lab/pull/29#pullrequestreview-6111066581) を参照。現候補の改修担当によるNode合成試験は判定器54/54とHTML模擬1/1。正式CI、原証拠の長期保持確認、実ブラウザ比較は未完。S1限定受入HOLD、S2開始NO、総合PARTIAL、根因UNKNOWN。
