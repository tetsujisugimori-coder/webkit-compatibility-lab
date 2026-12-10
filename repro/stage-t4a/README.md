# Stage T4-A 終了通知と停止・回収の対照

[Issue #30](https://github.com/tetsujisugimori-coder/webkit-compatibility-lab/issues/30) の対照用コード。実ブラウザの対照は `about:blank` と意図的な終了、外部取消、観測経路の途絶を扱う。009の8条件は合成ケース台帳に限定する。旧 [Draft PR #31](https://github.com/tetsujisugimori-coder/webkit-compatibility-lab/pull/31) は保全審査 HOLD。

## 合成試験

Node.js 24 を使用する。専用の空ディレクトリを `T4A_EVIDENCE_DIR` に指定すると試行別の原票と受領票を保存する。

```sh
node --test repro/stage-t4a/trial.test.cjs repro/stage-t4a/environment.test.cjs
node repro/stage-t4a/matrix.cjs /absolute/path/to/new-matrix-directory
```

M01–M08 は Chromium／WebKit × main／PR × 単独／先行条件あり。各ラベルを一意の合成試行IDに結び付ける。

## Ubuntu の実ブラウザ対照

現在の開始判定は HOLD。[回収設計と開始条件](RECOVERY-REVIEW.md) を満たした構成で対照を始める。

Ubuntu 24.04 x64 の専用実行先で Node.js 24.22.3、Playwright 1.58.2、Chromium Headless Shell 145.0.7632.6 r1208、WebKit 26.0 r2248 を使う。対応するブラウザ配布物とシステム依存を実験用の隔離先に用意する。既知のローカル指紋を読み直し、実体が一致したときに試行を進める。

```sh
lab="$PWD/repro/stage-t4a"
evidence="$(mktemp -d)"
export PLAYWRIGHT_BROWSERS_PATH="$PWD/.t4a-browser-cache"
npm install --no-save --ignore-scripts --no-audit --no-fund playwright-core@1.58.2
./node_modules/.bin/playwright-core install --with-deps chromium webkit
cc -std=c11 -O2 -Wall -Wextra -Werror "$lab/guard.c" -o "$evidence/guard"
export T4A_BASELINE="$evidence/fingerprint.json"
node "$lab/environment.cjs" "$T4A_BASELINE"
node "$lab/control-study.cjs" "$evidence/guard" "$evidence/study" 20
```

初回校正で両エンジンのファイル裏付け付き実行ELFを採取し、ローカル参照を作る。以後の各対照で、PIDと開始時刻、実行ELFのBuild IDとSHA-256、実行可能マッピングのファイル実体を照合する。設定済み、展開のみ、設定途中のパッケージを `dpkg` の原票に含める。ローカル指紋の一致、依存設定の完全性、正式CIの同等性はそれぞれ記録する。

Linuxのガードは子プロセスの回収を引き受けるカーネル機能を使用する。ガードが通知収集の監督プロセスを起動し、監督プロセスがブラウザ操作ワーカーを起動する。監督プロセスが終了すると、ガードはカーネルが自身の子と確認できるプロセスを、プロセスグループをまたいで停止して回収する。`guard.jsonl` の `scope.empty` はガードの子の回収完了を示す。監督プロセスとワーカーの終了結果を別々に記録する。

監督プロセスはワーカーの通知を受信順に同期保存し、stdoutとstderrも別々に保存する。ワーカーには同期済みの準備通知を返す。外部取消とIPC切断の対照はPARTIALになる。監督プロセスの途絶対照では、ガードが所有する監督プロセスに終了を指示し、ガードの原票と監督原票の保存済み部分を確認する。正常終了時の `ON_TIME` は従来どおり通知の発生順の判定で、別に同一監督時計で測った受信差分を `closeReceiveNs` に保存する。250 msは今回検証する候補の期限で、正式CIや別負荷条件での採用判断には追加の根拠が要る。

## 環境指紋の読み取りと比較

指紋のスキーマ3は Ubuntu ユーザー空間の版・パッケージアーキテクチャとホストカーネルの版・アーキテクチャを個別に保存する。Node.js、配布npm、Playwright、Chromium Headless ShellとWebKitの配布版・revision、実行ファイルのSHA-256、dpkgのバージョン・状態・監査出力・未完了一覧も記録する。取得不能な項目は比較で `UNKNOWN` とする。設定値の `null` は明示的な未設定。フィールドの欠落とは区別する。

```sh
node "$lab/environment.cjs" "$evidence/local.json"
node "$lab/environment.cjs" --compare-local "$evidence/local.json" "$evidence/reference.json"
node "$lab/environment.cjs" --compare-ci "$evidence/local.json" "$evidence/ci-reference.json"
```

`identity` は比較対象フィールドの一致状態を示す。`equivalence` は、その範囲で一致が確認でき、両者で依存設定が完了した場合に `PASS` となる。既知の相違は `FAIL`、一部の一致・依存設定未完了は `PARTIAL`、比較根拠がない場合は `UNKNOWN`。同じ未完了状態を含む承認済みのローカル対照は、既存の起動方式で同じ環境を固定できる。スキーマ2の既存承認はローカル起動前照合で従来の記録項目に適用し、比較用の新規記録にはスキーマ3を使用する。

正式CI比較には、既存の正式Runに由来するスキーマ3の参照値を使用する。参照側に `scope: FORMAL_CI_REFERENCE` と `source` の `repository`、数値文字列の `runId`・`jobId` を記録する。runnerのイメージと版、agent、provisioner、両エンジンの既存ELF計測を比較する。指紋採取のファイル引数に Chromium、WebKit の既存ランタイム参照JSONをこの順で続けると、両エンジンの既存計測記録も添えられる。比較コマンドは添付したELF計測も比較する。起動前照合の対象は起動前に取得できる指紋で、実行中のELFには既存の実行時照合を使用する。参照JSONの来歴と採取時点を実行記録に残す。比較コマンドからブラウザは起動しない。正式CIの原票が不足していれば、分かる項目ごとの結果を残す。判定範囲は記録済みフィールドであり、VM負荷や全時点のロード状態は別途検証が必要。

## 通知の収集と段階保存

通知には試行IDと論理対象ID、発行側の連番・単調時計、収集側の受信単調時計を付ける。発行側の原票はワーカー内で同期保存し、IPCで受けた内容は監督側の受信原票へ同期保存する。監督側は従来の判定用原票も保存し、再読取で3経路を照合する。対象IDは試行内の page・context・browser の論理対象を示す。ブラウザ内部の識別子や内部発行は UNKNOWN。

| 段階 | ファイル・判断 |
| --- | --- |
| 発行記録 | `emitted.jsonl`。ワーカーがIPC送信前に同期保存 |
| 受信・判定用記録 | `received.jsonl` は監督のコールバック入口。 `events.jsonl` は検査後の判定用記録 |
| 標準出力・標準エラー | `stdout.log` と `stderr.log`。各ストリームの終了・バイト数を記録。途中打切りは保存PARTIAL |
| 保存完了 | `receipt.json` の `capture` が5ファイルのサイズとSHA-256を結び付ける。再読取に失敗した場合は保存PARTIAL |

受信・期限・観測完結・保存完了を個別に記録する。250 ms は受信時計で close.request を受けた時点を起点とし、同じ時計の通知受信時刻で判定する。発行時計と受信時計の差は計算しない。期限がまだ経過しておらず、期待通知が未着の試行では期限判定を UNKNOWN とする。通知が観測されても、それ以前の異常や原票の問題は残る。旧原票の再生は可能で、新しい段階保存の確認欄には `LEGACY_UNVERIFIED` を出す。

発行原票と受信原票は別プロセスで保存する。受信と判定用記録には同じ監督プロセスが関与し、監督停止時の受信継続やホスト障害時の永続性は別途検証が必要。

## Actions Reliability Lab との観測試作

Actions Reliability Labの [R6-A 固定版](https://github.com/tetsujisugimori-coder/github-actions-reliability-lab/tree/cac3f45388880ef3bb84afe4507c47efa1f149b1/supplement/r6a) を取得し、コアを変更せずに既存原票を再生する。

```sh
node "$lab/common-replay.mjs" /absolute/path/to/r6a/core.ts "$evidence/study" "$(git rev-parse HEAD)" "$(git rev-parse 'HEAD^{tree}')" --summary
```

`--summary` はバッチ判定と各試行の配列を返す。省略時は従来の各試行の配列を返す。新形式は実行前に同期保存した `study-plan.json` を予定集合とし、取得・照合・出力の集合を比較する。完了台帳 `study.json` の種別・エンジン・対象・終了結果を実際の原票・受領票に照合する。欠損・不整合がある場合のバッチは `PARTIAL`、終了1。起動前台帳がなければ網羅性 `UNKNOWN` とし、取得できた個別原票の結果を表示する。終了2は構文、形式、解析不能な台帳等の入力エラーに使う。旧資料の列挙と再生は `LEGACY_UNVERIFIED` で維持する。

`guardJournalSchema: 1` の試行台帳は、起動ごとに一意な `trialId` を持つ。ガード原票の全行と監督原票の開始行に同じ試行ID・ガードPIDを記録する。起動側の `guard-receipt.json` は両原票のサイズ・SHA-256とガードの終了コード・シグナルを記録する。再生では台帳、両原票、受領票を照合し、混在や矛盾を拒否する。新形式で起動側の受領票が欠けた場合は `RECEIPT_UNAVAILABLE` とし、ガード原票の終端から回収完了を確定しない。旧形式のガード原票は従来の投影を再生し、関連付けを `LEGACY_UNVERIFIED` と示す。`RECEIPT_MATCHED` はファイル間の整合確認で、外側の回収記録は別に必要となる。

起動前台帳には計画版のHEADとtreeを記録する。ガード受領票の `acquisition` には別に採取前後のcheckout版、対象ソースの作業ファイルとGit内原バイトのサイズ・ハッシュ、ガード実行ファイル、観測器・記録器の情報を記録する。再生時の引数は照合相手と共通スキーマへの投影に使う。採取時記録を欠く原票の取得版は `UNKNOWN`。採取時のスナップショットの一致は実読込みや意味的利用の証明とは別で、`actualLoadedSource` は `UNKNOWN`。再生器の照合用ハッシュ、独立審査版、Git統合候補は各工程で別に記録する。

## 受入範囲

T5開始判定は **NO / HOLD**。正式CIと同等な依存状態、旧T3保全、正式な実行承認の確認が必要。保存要件は [中央 Issue #37](https://github.com/tetsujisugimori-coder/git-preservation-gate/issues/37) を参照。
