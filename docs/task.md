## 🗺️ 開発手順書

---

### STEP 1: 環境準備

#### 1-1. Pythonのインストール確認

ターミナル（またはコマンドプロンプト）で以下を実行：

```bash
python --version
```

バージョンが表示されればOK。表示されない場合は[python.org](https://www.python.org)からインストール。

#### 1-2. 必要なPythonライブラリのインストール

```bash
pip install mido
```

#### 1-3. フォルダ構成を作る

```
darling-piano/
│
├── index.html
├── style.css
├── main.js
├── audio/
│   └── darling.mid       ← ダウンロードしたMIDIファイル
├── data/
│   └── notes.json        ← STEP2で生成するファイル
└── scripts/
    └── midi_to_json.py   ← STEP2で使うスクリプト
```

---

### STEP 2: MIDIファイルをJSONに変換する

#### 2-1. MIDIの中身を確認する

`scripts/midi_to_json.py` に以下を記述して実行：

```python
import mido

mid = mido.MidiFile('audio/darling.mid')

print(f"テンポ情報 BPM確認用")
print(f"トラック数: {len(mid.tracks)}")
print(f"ticks_per_beat: {mid.ticks_per_beat}")
print()

for i, track in enumerate(mid.tracks):
    print(f"=== Track {i}: '{track.name}' ===")
    for msg in track:
        if msg.type in ['note_on', 'note_off']:
            print(msg)
```

```bash
python scripts/midi_to_json.py
```

#### 2-2. 出力結果を教えてください

どのトラックが右手・左手かを確認し、次のスクリプトを一緒に作ります。

#### 2-3. JSONに変換する（2-2の確認後に作成）

出力例：

```json
[
  {
    "time": 0.0,
    "note": "C4",
    "duration": 0.5,
    "hand": "right"
  },
  {
    "time": 0.0,
    "note": "C3",
    "duration": 1.0,
    "hand": "left"
  }
]
```

---

### STEP 3: 鍵盤UIを作る

#### 3-1. index.htmlの作成

```html
<!DOCTYPE html>
<html lang="ja">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>ダーリン ピアノ練習</title>
    <link rel="stylesheet" href="style.css" />
  </head>
  <body>
    <!-- モード選択 -->
    <div id="mode-select">
      <button id="btn-right">右手モード</button>
      <button id="btn-left">左手モード</button>
    </div>

    <!-- バーが降るエリア -->
    <canvas id="game-canvas"></canvas>

    <!-- 鍵盤UI -->
    <div id="keyboard"></div>

    <script src="main.js"></script>
  </body>
</html>
```

#### 3-2. 鍵盤の表示範囲（暫定）

| モード | 鍵盤範囲 | 鍵盤数 |
| ------ | -------- | ------ |
| 右手   | C4〜B5   | 24鍵   |
| 左手   | C2〜B3   | 24鍵   |

※ STEP2のMIDI確認後に正確な範囲に調整します。

---

### STEP 4: バーのアニメーションを実装する

#### 仕様

| 項目           | 内容                                |
| -------------- | ----------------------------------- |
| **バーの色**   | 通常：青系 / 正解時：黄色〜緑に光る |
| **落下速度**   | 曲のBPMに同期                       |
| **バーの長さ** | 音符のduration（長さ）に比例        |
| **判定ライン** | 鍵盤の直上に判定ラインを表示        |

#### 実装イメージ（疑似コード）

```javascript
function update() {
  notes.forEach((note) => {
    note.y += fallSpeed; // バーを落下させる
    drawBar(note); // バーを描画
  });
  requestAnimationFrame(update);
}
```

---

### STEP 5: タップ判定 + 正誤判定を実装する

#### 判定ロジック

```
タップした鍵盤 === 現在判定ラインにあるバーの音
        ↓ YES          ↓ NO
    バーが光る       何もしない（or 軽く揺れる）
```

#### タイミング許容範囲

| 判定       | タイミング                |
| ---------- | ------------------------- |
| **正解**   | 判定ラインから ±200ms以内 |
| **不正解** | それ以外                  |

---

### STEP 6: 音の実装

#### 6-1. BGM（原曲）の再生

```javascript
const audio = new Audio("audio/darling_bgm.mp3");
audio.play();
```

※ BGMは「MIDIをDAWやMuseScoreでMP3書き出し」したものを使用

#### 6-2. タップ時のピアノ音

Web Audio APIを使って鍵盤ごとの音を生成：

```javascript
const audioCtx = new AudioContext();

function playNote(frequency) {
  const oscillator = audioCtx.createOscillator();
  oscillator.type = "sine";
  oscillator.frequency.setValueAtTime(frequency, audioCtx.currentTime);
  oscillator.connect(audioCtx.destination);
  oscillator.start();
  oscillator.stop(audioCtx.currentTime + 0.5);
}
```

※ よりリアルなピアノ音を使いたい場合は音源ファイル（mp3）を用意する方法もあります。

---

### STEP 7: 右手/左手モード切り替え

```javascript
let currentMode = "right"; // or 'left'

document.getElementById("btn-right").addEventListener("click", () => {
  currentMode = "right";
  setupKeyboard("right");
  setupNotes("right");
});

document.getElementById("btn-left").addEventListener("click", () => {
  currentMode = "left";
  setupKeyboard("left");
  setupNotes("left");
});
```

---

### STEP 8: デザイン仕上げ・動作確認

#### チェックリスト

- [ ] タブレット横画面で鍵盤がちょうど収まるか
- [ ] スマホ横画面でも崩れないか
- [ ] バーのタイミングがBGMとズレていないか
- [ ] 正誤判定が気持ちよく反応するか
- [ ] 右手/左手の切り替えがスムーズか

---
