# rag-router-experiment-amivoice

Zenn記事「声でモデルを選ばせる —— AmiVoice × ローカルLLMルーターを、話者2人で測った」の実験コード。

[rag-router-experiment](https://github.com/7thCode/rag-router-experiment) のテスト20件を話者2名が読み上げ、
AmiVoice API で文字起こししてルーター（判定役 gpt-oss:20b）に入力し、テキスト直接入力との一致率を比較した。

## 使い方

前提: Node.js 18+、AmiVoice Cloud Platform のAPIキーを `~/.amivoice_api_key`（chmod 600）に保存。

```
# 録音（m4a）を素のWAVへ変換（AmiVoiceはm4aと拡張形式WAVを受け付けない）
for f in recordings/*.m4a; do ffmpeg -y -i "$f" -ac 1 -ar 16000 -c:a pcm_s16le "wav/$(basename "$f" .m4a).wav"; done

node transcribe.mjs ./wav ./transcripts
```

出力: `transcripts.json` / `transcripts.md`（文字起こし＋信頼度集計）、
`voice-tests-{boss,wife}.json`（ルーター用テスト。rag-router-experiment の tests.json と差し替えて使う）。

音声データそのものは公開していません。記事には集計値と誤認識の例のみを載せています。
