# Trivia speed

A bot for live multiple-choice quizzes in the browser (Mentimeter-style). It watches the quiz page. When a question and its options appear, it asks several language models at the same time and clicks the first answer that matches one of the options.

> Use it only in a quiz where the host allows bots, or in your own practice quizzes. In a competition that is about what people know, using it is cheating.

## How it is fast

- **Reads the screen the moment it changes.** A `MutationObserver` inside the page sends the question and options to Node in the same tick, with no polling or debounce.
- **Starts before the options appear.** When only the question is on screen, it already asks for a short answer and matches it to the options once they load.
- **Races the models.** Gemini Flash-Lite (one or more models), a Groq-hosted open model and an OpenRouter typed-choice model all run in parallel. The first answer that matches an option wins. A low-confidence pick waits 350 ms for a second opinion.
- **Keeps connections warm.** It uses kept-alive HTTP/2 connections and sends small metadata pings every 15 s, so no question pays for a TLS handshake.
- **Clicks directly.** It sends a real mouse click at the option's centre, after checking that the option is the top element at that point, and presses Submit if the quiz shows one.
- **Never clicks other buttons.** A skip list keeps it off buttons like Menu, Recent and See results.

## Setup

Needs Node 20+ and Google Chrome (or Playwright's Chromium).

```sh
npm install
./set-key.sh gemini        # macOS Keychain; any mix of gemini / groq / openrouter
./start.sh --selftest      # each model's speed and accuracy on 8 questions, no browser
./start.sh --mock          # a local fake quiz (mock.html): joins, answers 3 questions, prints the log
./start.sh "1234 5678" "My Team"     # a quiz code or the participant link, and the name to join with
```

On Linux, or without Keychain, set `GEMINI_API_KEY`, `GROQ_API_KEY` or `OPENROUTER_API_KEY` instead. `--headless` runs without a window, and `BROWSER_CHANNEL=chromium` uses Playwright's own browser. `TRIVIA_GEMINI` and `TRIVIA_GROQ` choose the models.

## Limits

- Option text must match the model's answer after normalising. Image-only options and free-text questions are skipped.
- The page reader looks for a heading plus buttons, labels or radio options. A quiz app with an unusual layout needs `--debug` to see what it reads, and probably a tweak to the selectors.
- Speed depends on your network and each provider's latency on the day. Run `--selftest` first.
- Models are wrong sometimes, mostly on recent or local facts.

## License

MIT. See [LICENSE](LICENSE).
