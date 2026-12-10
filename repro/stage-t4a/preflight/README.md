# AX〜BF 合成の回収確認票

`recovery-review.cjs` は、開始前に固定した試行集合と、合成の回収・観測・保存・操作記録を照合する。標準入力に `planned` と `acquired` 配列を持つJSONを渡す。両方の行に runId、trialId、environmentId、scopeId を入れる。計画に environmentManager、取得行に environmentState、manager、confirmation、observation、preservation、operation を入れる。照合資料の例はテストにある。

- 管理者の回収報告と独立した残存確認は別の記録。各記録を試行・環境・範囲に結び付ける。
- 保存失敗があっても回収結果を保持する。回収失敗でも取得済みの保存結果を保持する。
- 未取得・未予定試行を出力し、出力された回収・観測・保存・操作の状態を個別に保持する。
- 終了コードは、合成入力全件で必要な状態に達した場合0、欠損・不一致や未確定がある場合1、入力構造不正の場合2。

```sh
node --test repro/stage-t4a/preflight/recovery-review.test.cjs
```

このツールの出力は `SYNTHETIC_ONLY`。実行権限の付与、対象操作、ホスト回収、保存先アクセス、証拠の真正性の認定を行う仕組みは組み込まれていない。担当者のラベルと資料参照は実験受付時に真正な外部資料に照合する。
