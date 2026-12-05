# Stage T4-A 合成検証と正常終了対照の準備

[Issue #30](https://github.com/tetsujisugimori-coder/webkit-compatibility-lab/issues/30) の新規作業。T2の親プロセス監視、逐次同期、排他的な原票作成と状態分離を設計上の基準にした。このディレクトリは main を基点に独立して動く。旧 [Draft PR #31](https://github.com/tetsujisugimori-coder/webkit-compatibility-lab/pull/31) の保全審査は HOLD。

## 合成試験

Node.js 24 で実行する。Windows の作業ログは Node.js 24.20.0。専用の空ディレクトリを T4A_EVIDENCE_DIR に指定すると、試行別の原票と受領票を保存する。

```sh
node --test repro/stage-t4a/trial.test.cjs
node repro/stage-t4a/matrix.cjs /absolute/path/to/new-matrix-directory
```

M01–M08 は Chromium／WebKit × main／PR × 単独／先行条件あり。各ラベルを一意の合成試行IDに結び付ける。全行が同一の合成正常通知を使い、実ブラウザ、製品、先行操作とも接続しない。

監督プロセスは子実行器から受け取った通知を逐次同期し、IPC受信順、監督側単調時計、送信側単調時計を記録する。期限、入力損失およびプロセス終了を同じ原票に残し、正常な終端が欠けた試行には PARTIAL を返す。LATE、REVERSED、MISSING は通知の観測結果で、根因は UNKNOWN。異なるプロセスの単調時計を比較しない。Linux の期限時停止は子のプロセスグループまで。別セッションの子孫やホストI/O停止に対する強制回収は未検証。

## Ubuntu の正常終了対照

正式ログの基準は Ubuntu 24.04.5、Node.js 24.22.3、Playwright 1.58.2。配布メタデータは WebKit 26.0 r2248、Chromium Headless Shell 145.0.7632.6 r1208。専用 Ubuntu 24.04 x64 環境で候補を構築する。正常対照を開始する前に、別プロセスグループのブラウザも停止できる隔離・回収手段を環境側で確認する。Node は事前に固定版を用意する。以下のインストールは実験専用環境で行う。

```sh
export PLAYWRIGHT_BROWSERS_PATH="$PWD/.t4a-browser-cache"
npm install --no-save --ignore-scripts --no-audit --no-fund playwright-core@1.58.2
./node_modules/.bin/playwright-core install --with-deps chromium webkit
node repro/stage-t4a/environment.cjs "$PWD/t4a-baseline.json"
export T4A_BASELINE="$PWD/t4a-baseline.json"
node repro/stage-t4a/trial.cjs control chromium page "$PWD/t4a-control-chromium-page-01"
```

同様に Chromium と WebKit で page／context／browser を各2回、新しい出力先で実行する。対照は about:blank と意図した正常終了だけを用いる。完了後250msまで通知を観測する。実行基準は Node と配布パッケージ・ブラウザキャッシュのバイト、OSリリース、dpkgインベントリーおよび選択した環境設定。実プロセスに読み込まれた共有ライブラリの実バイト、実ブラウザPIDと開始識別子、正式CIのイメージ同一性は別途実測が必要。現段階の環境ロックは候補。

## 受入

この便の実測範囲は Windows 合成試験。Ubuntu 実機、r2248正常終了対照、実際の009は未実測。T5開始判断は **NO / HOLD**。Ubuntu 環境の実証、実バイナリ・ロード済み依存の固定、正常対照、実行環境での監督・保全能力の独立確認が未達。旧T3保全例外は [中央 Issue #37](https://github.com/tetsujisugimori-coder/git-preservation-gate/issues/37) を参照。
