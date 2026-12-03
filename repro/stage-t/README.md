# Stage T2 終了イベントの合成検証

[Issue #30](https://github.com/tetsujisugimori-coder/webkit-compatibility-lab/issues/30) の T2-A（判定器）と T2-B（観測器）の開発便。仕様の起点は [L0 観測契約](https://github.com/tetsujisugimori-coder/webkit-compatibility-lab/issues/30#issuecomment-7344127783) と [Stage T 追補](https://github.com/tetsujisugimori-coder/webkit-compatibility-lab/issues/30#issuecomment-7370537843)。旧L01〜L20を維持し、開発中に見つけた反例には別IDを付けた。

## 実行

Node.js 24 で実行する。パッケージ追加、外部通信、ブラウザの起動は不要。プロセス監視の対照は、この試験が起動した短命のNode.js子プロセスを使う。

```sh
node --test repro/stage-t/stage-t.test.cjs
STAGE_T_EVIDENCE_DIR=/absolute/path/to/new-directory node --test repro/stage-t/stage-t.test.cjs
```

後者は未作成の出力先を指定する。合成JSONLは受信順で残る。JSONのケース設定・判定とNodeの試験ログを組み合わせて照合する。実ブラウザ・製品への接続はT3以降の対象で、開始NO、実行結果NOT_TESTED。

## 観測と判定

- `observer.cjs` はページ外で受信連番、単調時計による受信時刻、UTCを付与する。別時計の発生時刻と送信側連番はそのまま保持する。引数のmanifestが実行・試験・操作・対象階層・時計領域・観測範囲を固定する。該当しない階層IDはnullとし、イベントと対象の対応表から適用範囲を決める。
- `work.switch.begin/end`、`evaluate.begin/end/error`、`cleanup.begin/end`、対象別のclose要求・結果をホスト側から `ingest()` で記録する。旧 `switch.request/complete`、`teardown.*`、`cleanup.close.*` は対応する名前に正規化する。同じ観測点にはどちらか一方の呼び名を使用する。呼出元、理由、相関ID、phase、操作ID、対象IDを保持する。
- `attach()` は登録済み対象へ購読を設定し、Worker生成通知と既存Workerの列挙を突き合わせる。終了の通知が届くよう後片付け中も購読を残す。対象未登録、購読失敗、監視途絶は欠落として記録する。実行側から範囲の開始、終了、観測欠落を記録し、最終化後に結果を読む。実際のAPI配送と購読網羅性はT3で検証する。
- `journal.cjs` はファイルを排他的に作り、最大1 MiB、1行最大8 KiBで逐次追記・同期する。上限到達・書込み失敗・中断時は記録済み行を保持し、正常終端とSHA-256・行数・サイズが一致する同期成功票が揃ってからCOMPLETEとする。同期I/OのOS障害時に経過時間の上限を保証する仕組みはT3以降で検証する。子プロセス監視は最大5秒、stdout/stderr各64 KiB。プロセス終了とstdio終了を別記録し、監視期限時はPARTIALとして扱う。プロセスの停止や子孫プロセスの列挙は実行側の責任。T2でプロセス終了を起点候補とするには、非正常終了形式、同一の監視対象・起動識別子、影響対象への紐付け、対象側の後続異常を要する。終了コード0も終了の観測として保持する。
- `verdict.cjs` は観測済み終了対象、終了起点、操作結果、証拠品質、根因を独立に出力する。発生順は同じ時計領域の単調時刻で確認する。受信順や同時刻、時計領域が異なる候補間の比較では起点を確定しない。要求・結果・通知の対象が一致し、根拠が時系列で確認できたときだけ、明示closeや正常後片付けを認定する。根因は本便では常にUNKNOWN。先行する操作異常は後続の成功で消さない。
- 汎用のTarget closedエラーは当該操作のFAILとして扱う。同一ページで開始済みのevaluateが確認済みの試験期限をまたぎ、エラー後にランナーがTIMEOUTを確定した場合は、期限後の閉鎖通知としてTIMEOUTを保持する。終了対象・起点は、通知や監督記録で裏付けられた範囲に限る。DOM・画像等の取得不能は欠落理由と証拠IDを記録し、閉鎖後に取得できる前提を置かない。Worker通知と旧・現世代への配送判定は終了起点から独立して保持する。

## 再利用

| 既存資産 | T2での利用 |
| --- | --- |
| [PR #26・270201ad](https://github.com/tetsujisugimori-coder/webkit-compatibility-lab/pull/26) | 所有子プロセス監視を移植。範囲上限、stdout/stderrの有界回収、exitとcloseの分離を継承し、T2原票に接続した。 |
| [PR #29・c32a3d7e](https://github.com/tetsujisugimori-coder/webkit-compatibility-lab/pull/29) | 連番・単調時計・欠落・世代を確認する考え方を採用。元の状態同期判定器は単一時計のため、終了分類の実行時依存には含めなかった。 |
| [Actions Reliability Lab Issue #2](https://github.com/tetsujisugimori-coder/github-actions-reliability-lab/issues/2)・`b7fd9627` | ページ外の追記、排他的作成、同期書込み、有界回収、取得不能状態を採用した。 |
| [Stage L 設計原票](https://github.com/tetsujisugimori-coder/webkit-compatibility-lab/issues/30#issuecomment-7344127783) | L01〜L20を固定条件として実装。入力と期待値を判定器の定義から独立したfixtureに置いた。 |

## 既存正式CIとの照合

Math-Art-Lab PR #64 の [既存Validate job](https://github.com/tetsujisugimori-coder/Math-Art-Lab/actions/runs/46662998140/job/142697304504) の原ログを直接読んだ。Ubuntu 24.04.5、WebKit 26.0 r2248、検証用マージ `69a274c3c93364b88288d0f6d82cbfa83e1f82da`、ロック版Playwright 1.58.2。基準main `448c8356`、PR HEAD `2cd2d95b`、実行版とも、対象ファイルのGit blobは `6264b06dbe512ca8ef52df441693fa6589eadd79`。ログのテスト名に付く174:1と、失敗スタックの実行箇所24:13は区別する。23行目の波紋選択の次にWorker記録準備の `page.evaluate()` が汎用の閉鎖エラーを返した。25行目の再マウントと26行目の合成エラー注入より前。617成功、2スキップ、1失敗。本番スモーク未到達。最初の終了主体、終了起点、根因はUNKNOWN。
