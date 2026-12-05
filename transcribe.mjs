// AmiVoice 文字起こしパイプライン（Zennfes第3テーマ用）
// 使い方（Mac上で実行する想定。Node.js 18以上、依存パッケージなし）:
//   node transcribe.mjs [録音フォルダ] [出力フォルダ]
//   例: node transcribe.mjs ./recordings ./transcripts
//
// 前提:
//   - 録音ファイル名は boss-01〜20 / wife-01〜20（拡張子 wav/mp3/m4a など）
//   - APIキーは ~/.amivoice_api_key（chmod 600）に保存済み。チャットや
//     ログ、出力ファイルにはキーを出さない。環境変数 AMIVOICE_API_KEY でも可。
//   - 2026-12-02に疎通確認済みの同期HTTP（nolog）を使う:
//     POST https://acp-api.amivoice.com/v1/nolog/recognize
//     multipart の順序は u（キー）→ d（エンジン名）→ a（音声、最後）が必須。
//     順序を取り違えると "illegal service authorization" になる（2026-12-02の実績）。
//
// 出力:
//   - transcripts.json … 全ファイルの文字起こし＋信頼度集計（ルーター入力用）
//   - transcripts.md … 記事用の集計表（話者別・件別）
//   - voice-tests-boss.json / voice-tests-wife.json … 文字起こし文を
//     tests.json の expected と突き合わせたルーター用テスト（router.mjs の
//     tests.json と同じ形。使うときは tests.json と差し替えて実行）
//   - raw/<ファイル>.json … AmiVoiceの生レスポンス（再集計用。キーは含まない）
//
// 信頼度の扱い（2026-12-02の疎通テストで確認）:
//   - レスポンスは text（全体）＋ results[].tokens[]（単語ごと）で、
//     各tokenに written / spoken / confidence(0〜1) / starttime / endtime。
//   - 成功は code === ""。code が空でない場合はエラー。
//   - 合成音声のテストでは「フォーム」→「ホーム」の誤認識で confidence 0.64、
//     他は 1.00 だった。低信頼度（既定 <0.8）を一覧化し、ルーティングの
//     特徴点（最小・平均・低信頼度語数）として集計する。
//   - 注意：単語そのものが脱落した誤りは token が存在しないので信頼度では
//     拾えない。脱落の検出は別途、原文との突き合わせが要る。

import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, basename, extname } from "node:path";

const ENDPOINT = "https://acp-api.amivoice.com/v1/nolog/recognize";
const ENGINE = "-a-general"; // 会話_汎用
const AUDIO_EXTS = new Set([".wav", ".mp3", ".m4a", ".aac", ".flac", ".aif", ".aiff", ".ogg"]);
const SPEAKERS = ["boss", "wife"];
const LOW_THRESHOLD_DEFAULT = 0.8;

function usage() {
  console.log("使い方: node transcribe.mjs [録音フォルダ] [出力フォルダ] [--threshold 0.8] [--dry-run]");
  console.log("  --dry-run: ネットワークを使わず、2026-12-02の疎通テスト相当の");
  console.log("             サンプル応答でパーサーだけ自己テストする");
}

function readKey() {
  const fromEnv = (process.env.AMIVOICE_API_KEY || "").trim();
  if (fromEnv) return fromEnv;
  const keyFile = join(homedir(), ".amivoice_api_key");
  if (!existsSync(keyFile)) {
    throw new Error(`APIキーが見つからない: ${keyFile} か環境変数 AMIVOICE_API_KEY を用意してください`);
  }
  const key = readFileSync(keyFile, "utf8").trim();
  if (!key) throw new Error(`APIキーファイルが空です: ${keyFile}`);
  return key;
}

// multipart を手組みする（FormData だと追加順が実装依存になりうるため、
// u → d → a の順序をここで明示的に保証する。a が最後でなければならない）。
function buildMultipart(key, engine, audioBuffer, filename) {
  const boundary = "----amivoice-" + Math.random().toString(36).slice(2);
  const enc = new TextEncoder();
  const part = (name, value, file) => {
    const head = file
      ? `--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`
      : `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
    return enc.encode(head);
  };
  const chunks = [
    part("u", key),
    part("d", engine),
    part("a", null, true),
    audioBuffer,
    enc.encode(`\r\n--${boundary}--\r\n`),
  ];
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

// AmiVoiceの生レスポンス → { text, tokens, minConf, meanConf, low }
// tokens は results[] を横断して集める（発話区間は最大15秒で分割される）。
function parseResponse(data) {
  if (typeof data !== "object" || data === null) throw new Error("レスポンスがJSONオブジェクトではありません");
  if (data.code !== "") throw new Error(`AmiVoiceエラー code=${JSON.stringify(data.code)} message=${data.message ?? ""}`);
  const tokens = [];
  for (const r of Array.isArray(data.results) ? data.results : []) {
    for (const t of Array.isArray(r.tokens) ? r.tokens : []) {
      tokens.push({
        written: t.written ?? "",
        spoken: t.spoken ?? "",
        confidence: typeof t.confidence === "number" ? t.confidence : null,
        starttime: t.starttime ?? null,
        endtime: t.endtime ?? null,
      });
    }
  }
  const text = typeof data.text === "string" && data.text
    ? data.text
    : tokens.map((t) => t.written).join("");
  const confs = tokens.map((t) => t.confidence).filter((c) => c !== null);
  const minConf = confs.length ? Math.min(...confs) : null;
  const meanConf = confs.length ? confs.reduce((a, b) => a + b, 0) / confs.length : null;
  return { text, tokens, minConf, meanConf, low: tokens.filter((t) => t.confidence !== null && t.confidence < LOW_THRESHOLD_DEFAULT) };
}

function selfTest() {
  // 2026-12-02の疎通テスト相当：「フォーム」→「ホーム」誤認識、confidence 0.64
  const sample = {
    code: "",
    text: "ホームのバリデーションが空欄で通ってしまう問題を直す",
    results: [{ tokens: [
      { written: "ホーム", spoken: "ホーム", confidence: 0.64, starttime: 0, endtime: 500 },
      { written: "の", spoken: "ノ", confidence: 1.0, starttime: 500, endtime: 600 },
      { written: "バリデーション", spoken: "バリデーション", confidence: 1.0, starttime: 600, endtime: 1200 },
    ] }],
  };
  const out = parseResponse(sample);
  if (out.text !== sample.text) throw new Error("self-test: text不一致");
  if (out.minConf !== 0.64) throw new Error(`self-test: minConf=${out.minConf}（期待0.64）`);
  if (out.low.length !== 1 || out.low[0].written !== "ホーム") throw new Error("self-test: 低信頼度語の抽出に失敗");
  console.log("self-test OK: text / minConf=0.64 / 低信頼度語「ホーム」を正しく抽出できた");
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) { usage(); return; }
  if (args.includes("--dry-run")) { selfTest(); return; }
  const threshold = Number(args.find((a) => a.startsWith("--threshold="))?.split("=")[1] ?? LOW_THRESHOLD_DEFAULT);
  const positional = args.filter((a) => !a.startsWith("--"));
  const recDir = positional[0] ?? "./recordings";
  const outDir = positional[1] ?? "./transcripts";
  if (!existsSync(recDir)) { console.error(`録音フォルダがありません: ${recDir}`); usage(); process.exit(1); }

  const key = readKey(); // 以後、キーはログにも出力にも出さない
  const tests = JSON.parse(readFileSync(new URL("./rag-router-experiment/tests.json", import.meta.url)));
  mkdirSync(join(outDir, "raw"), { recursive: true });

  const files = readdirSync(recDir)
    .filter((f) => AUDIO_EXTS.has(extname(f).toLowerCase()))
    .sort();
  const wanted = SPEAKERS.flatMap((s) => Array.from({ length: 20 }, (_, i) => `${s}-${String(i + 1).padStart(2, "0")}`));
  const byStem = new Map(files.map((f) => [basename(f, extname(f)), f]));
  const missing = wanted.filter((w) => !byStem.has(w));
  if (missing.length) console.log(`未着の録音 ${missing.length}件: ${missing.join(", ")}（ある分だけ処理します）`);

  const rows = [];
  for (const stem of wanted) {
    const file = byStem.get(stem);
    if (!file) continue;
    const [speaker, num] = stem.split("-");
    const idx = Number(num) - 1;
    const audio = readFileSync(join(recDir, file));
    const t0 = performance.now();
    const { body, contentType } = buildMultipart(key, ENGINE, audio, file);
    const res = await fetch(ENDPOINT, { method: "POST", headers: { "Content-Type": contentType }, body });
    const data = await res.json().catch(() => { throw new Error(`HTTP ${res.status}: JSONでない応答`); });
    const parsed = parseResponse(data);
    const ms = Math.round(performance.now() - t0);
    writeFileSync(join(outDir, "raw", `${stem}.json`), JSON.stringify(data, null, 2));
    const low = parsed.tokens.filter((t) => t.confidence !== null && t.confidence < threshold);
    rows.push({
      speaker, n: Number(num), file, text: parsed.text,
      expected: tests[idx]?.expected ?? null, pattern: tests[idx]?.pattern ?? null,
      original: tests[idx]?.task ?? null,
      minConfidence: parsed.minConf, meanConfidence: parsed.meanConf === null ? null : Number(parsed.meanConf.toFixed(3)),
      lowConfidence: low.map((t) => ({ written: t.written, confidence: t.confidence })),
      latencyMs: ms,
    });
    console.log(`${stem}: 「${parsed.text}」 min=${parsed.minConf} 低信頼度${low.length}件 (${ms}ms)`);
    await new Promise((r) => setTimeout(r, 200));
  }

  writeFileSync(join(outDir, "transcripts.json"), JSON.stringify(rows, null, 2));
  for (const speaker of SPEAKERS) {
    const voiceTests = rows.filter((r) => r.speaker === speaker).map((r) => ({ task: r.text, pattern: r.pattern, expected: r.expected }));
    if (voiceTests.length) writeFileSync(join(outDir, `voice-tests-${speaker}.json`), JSON.stringify(voiceTests, null, 2));
  }
  const summary = (speaker) => {
    const rs = rows.filter((r) => r.speaker === speaker);
    if (!rs.length) return null;
    const mins = rs.map((r) => r.minConfidence).filter((c) => c !== null);
    return { speaker, n: rs.length, meanMin: Number((mins.reduce((a, b) => a + b, 0) / mins.length).toFixed(3)), lowest: Math.min(...mins) };
  };
  const lines = [
    "# AmiVoice 文字起こし結果",
    "",
    `- エンジン: ${ENGINE}（会話_汎用） / 低信頼度しきい値: <${threshold}`,
    `- 処理件数: ${rows.length}件（boss ${rows.filter((r) => r.speaker === "boss").length}件 / wife ${rows.filter((r) => r.speaker === "wife").length}件）`,
    ...SPEAKERS.map((s) => summary(s)).filter(Boolean).map((s) => `- ${s.speaker}: ${s.n}件、最小信頼度の平均 ${s.meanMin}、全体の最低 ${s.lowest}`),
    "",
    "| # | 話者 | 文字起こし | 最小信頼度 | 低信頼度語 |",
    "|---|---|---|---|---|",
    ...rows.map((r) => `| ${String(r.n).padStart(2, "0")} | ${r.speaker} | ${r.text} | ${r.minConfidence} | ${r.lowConfidence.map((t) => `${t.written}(${t.confidence})`).join("、") || "—"} |`),
    "",
  ];
  writeFileSync(join(outDir, "transcripts.md"), lines.join("\n"));
  console.log(`\n完了: ${rows.length}件 → ${outDir}/transcripts.json, transcripts.md, voice-tests-*.json`);
  if (missing.length) console.log(`未着 ${missing.length}件が揃ったら再実行してください（ある分は上書きされます）。`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
