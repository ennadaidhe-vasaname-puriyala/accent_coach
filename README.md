# Accent Coach

Free American-accent practice that runs entirely on your phone. Say a word or sentence and it
scores every sound against American English. It shows exactly which sounds came out
accented (dental T, tapped R, V/W, flat vowels and so on), with mouth diagrams and an
intonation chart.

- No account, no subscription, no server. GitHub Pages only hosts the files.
- The listening model is `facebook/wav2vec2-lv-60-espeak-cv-ft` at full precision (1.26 GB),
  downloaded once from Hugging Face and kept on the phone.
- Recordings never leave the phone. Progress is saved on the phone.

## Use it

1. Open this site's GitHub Pages address on your phone over Wi-Fi.
2. Tap **Download (1.26 GB)** once and keep the screen open until it finishes. If it stops, tap **Resume**.
3. Allow the microphone when asked.
4. Add it to your home screen:
   - Android Chrome: menu ⋮ → **Add to Home screen** / **Install app**.
   - iPhone Safari: Share → **Add to Home Screen**.

## Files

| File | What it is |
| --- | --- |
| `index.html` | The app |
| `engine.js` | Scoring engine: runs the model, compares your sounds to American English |
| `cmu.json` | American pronunciation dictionary (CMUdict, 125k words) |
| `refpitch.json` | American intonation for the built-in words and phrases |
| `vocab.json` | The list of sounds the model can hear |
| `sw.js`, `manifest.webmanifest`, `icon-*.png` | Let it work offline and install like an app |
