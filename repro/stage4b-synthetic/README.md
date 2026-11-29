# 4-B 合成観測と実機接続の準備

合成コーディネーターは生成済みのNode Workerだけを使用します。4-B4ではPlaywrightのページ観測、LinuxのELF照合、所有する子プロセスの監視を追加しています。実機開始は `BLOCKED (NO_APPROVED_REAL_RUNNER)`、実機結果は `NOT_TESTED`、総合は `PARTIAL`、根本原因は `UNKNOWN` です。

## 4-B4 実機開始条件

| 確認項目 | 実装・確認範囲 | 開始に必要な根拠 |
| --- | --- | --- |
| ページ観測 | `browser-adapter.cjs` は既に開かれた空ページ上で固定のHTMLマーカーを1回読みます。Playwright互換の代替ページで確認します。 | 新規のオフラインContextと空ページを所有し、期限内に破棄する起動元。 |
| ELF事前照合 | `elf-identity.cjs` はLinuxの通常ファイルを1つ開き、SHA-256とGNU Build IDを期待値と比較します。テストは専用にビルドした無害なELFを使います。 | 信頼できる配布記録から対象ごとの期待値を確定し、照合済みファイルと起動後の実体を結び付ける証拠。 |
| プロセス観測 | `process-monitor.cjs` は生成直後に所有する `ChildProcess` に接続し、PID、起動通知、終了コード／シグナル、標準出力・エラーのクローズを記録します。期限到達は観測の打ち切りです。 | ブラウザと対象子プロセスの帰属、接続の切断、停止後の回収確認。監視先の外にあるプロセスについてはUNKNOWN。 |
| 原票整合 | GitのHEAD・tree・親、CI run・attempt・イベントSHA、試験のTAP原ログと終了コード、合成6条件の観測内容を検査します。不整合時も原票の目録と理由を保存し、CIは失敗します。 | 独立審査時は、当該HEADと同じ版の正式CIおよび保存先の証拠で確認する。 |
| 承認 | 実機入口は終了コード2で拒否します。 | 先行条件を満たした固定HEADに対する独立審査と所有者の開始承認。 |

4-B4のオフライン試験はLinux、Node 24、GNU `readelf` とCコンパイラを使います。ELFの一致は照合した時点のファイルについての結果です。ブラウザ実行中に読み込まれた実体の一致には、別途プロセス側の証拠が必要です。

- Maximum observation entitlement is 15 s per case, 60 s per suite, one attempt each. A separate cleanup wait is capped at 1 s. Defaults are 2 s, 12 s, and 0.5 s. The earlier deadline wins; ties are recorded as suite deadline. Deadlines use the host monotonic clock. These are cooperative scheduling bounds for the coordinator, not hard real-time OS execution guarantees.
- An isolated worker thread emits fixed events. Reports include run/case, frame and document IDs, request IDs, sequence, snapshots, host receipt time, streams (exact captured bytes in Base64), and worker exit/cleanup. Thread exit is not an external process exit; an exit or timeout does not imply a browser crash.
- Header receipt is not body completion. Events from mismatching identities, invalid ordering, duplicate records and late former document data are quarantined. Receipt records remain present for review. A partial observation or unconfirmed cleanup is not a successful case. A worker constructor failure retains all earlier rows, records the failed launch separately and blocks later starts. A termination exception preserves events and the primary stop reason; its error is recorded separately. Unconfirmed cleanup blocks further launches; the OS's actual subsequent process state is not attested.
- Build and run details, standard output/error, and manifest sizes and SHA-256 are separated from acceptance. The fresh output directory is exclusive at the workflow boundary, and report/manifest files cannot be overwritten through the entry point. A parent process abruptly killed before emitting its report may leave evidence incomplete; it cannot be treated as a successful case. No detached system process is launched.
- The small 4-A patch records an RNG exception as identity ERROR with null ID, and does not stop later listener events or fabricate an ID from a counter or clock. Missing RNG is separately UNSUPPORTED.

From the repository root, with directories dedicated to this run:

    mkdir -p .work
    mkdir .work/stage4b-checks .work/stage4b-synthetic
    TEST_SCRATCH="$PWD/.work/stage4b-checks" node --test --test-reporter=tap repro/r2215-stage4a/observer.test.cjs repro/stage4b-synthetic/*.test.cjs
    node repro/stage4b-synthetic/evidence.cjs synthetic .work/stage4b-synthetic

完全な原票の生成と検査は専用CIの手順を使用します。目録の完全性検査には同一HEADのGitとCIメタデータが必要です。TAPでは中断、件数、試験名の重複、必須試験名を確認します。観測原票では、受信時刻・観測終了・全体経過の関係と期限を確認します。旧原票は当時の書式で扱います。

The tests cover complete evidence, headers only, missing and foreign identity, old-document events, a synthetic worker error, observation and suite deadlines, fixed case admission, rejected real start, batch rejection of missing or incorrect negative-control evidence, constructor and termination exceptions, and manifest input guards. A partial manifest hashes the files that exist without implying the expected evidence is complete. Synthetic PASS is limited to those contracts.
